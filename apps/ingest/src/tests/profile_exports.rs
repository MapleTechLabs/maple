use super::*;
use crate::profile_ingest::*;
use maple_ingest::decode_budget::{self, OtlpSignal};
use maple_ingest::profiles;
use maple_ingest::usage_metrics::billable_gb;
use opentelemetry_proto::tonic::collector::profiles::v1development::{
    ExportProfilesServiceRequest, ExportProfilesServiceResponse,
};

use crate::admission::{INGEST_ROWS_EXCEED_QUEUE, INGEST_ROW_EXPANSION};
use crate::config::largest_decode_request_bytes;
use crate::sources::SOURCE_ID_ATTRIBUTE;
use crate::PROFILES_FEATURE_ID;

/// A real export of the Maple SDK's Node profiler: 498 samples, each of them a
/// row, since every one is on a span or a stack of its own.
const PROFILES_SDK_EXPORT: &[u8] = include_bytes!("../testdata/profiles-sdk-node.json");
pub(super) const PROFILES_SDK_ROWS: usize = 498;

/// A gateway that takes profiles and writes them to a fake Tinybird with room
/// for an export's rows.
pub(super) async fn profiles_test_state(
    store: Arc<FakeKeyStore>,
    queue_dir: PathBuf,
) -> (AppState, TinybirdImports) {
    profiles_test_state_with_org_queue(store, queue_dir, 64 * 1024 * 1024).await
}

/// `profiles_test_state` whose pipeline holds `org_queue_max_bytes` per org.
async fn profiles_test_state_with_org_queue(
    store: Arc<FakeKeyStore>,
    queue_dir: PathBuf,
    org_queue_max_bytes: u64,
) -> (AppState, TinybirdImports) {
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    let config = TinybirdConfig {
        queue_max_bytes: 64 * 1024 * 1024,
        org_queue_max_bytes,
        ..test_tinybird_config(queue_dir.join("profiles"))
    };
    let imports = store_in_fake_tinybird(&mut state, config).await;
    (state, imports)
}

fn profiles_headers(raw_key: &str, content_type: &'static str) -> HeaderMap {
    let mut headers = bearer_headers(raw_key);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers
}

pub(super) async fn send_sdk_profiles(state: &AppState, raw_key: &str) -> Result<usize, ApiError> {
    handle_profiles_inner(
        state,
        &profiles_headers(raw_key, "application/json"),
        Bytes::from_static(PROFILES_SDK_EXPORT),
    )
    .await
    .map(|accepted| accepted.stored_rows)
}

/// The next `count` rows the fake Tinybird is sent, which must be profiles.
async fn imported_profile_rows(
    imports: &mut TinybirdImports,
    count: usize,
) -> Vec<serde_json::Value> {
    let mut rows = Vec::new();
    while rows.len() < count {
        let (datasource, body) = tokio::time::timeout(Duration::from_secs(5), imports.recv())
            .await
            .expect("the rows should reach Tinybird")
            .expect("the Tinybird channel should stay open");
        assert_eq!(datasource, "profiles");
        rows.extend(
            body.lines()
                .filter(|line| !line.is_empty())
                .map(|line| serde_json::from_str(line).expect("each line is a row")),
        );
    }
    rows
}

async fn no_profiles_are_stored(imports: &mut TinybirdImports) -> bool {
    tokio::time::timeout(Duration::from_millis(200), imports.recv())
        .await
        .is_err()
}

#[tokio::test]
async fn a_profiles_export_reaches_the_profiles_datasource_on_either_route() {
    let queue_dir = unique_main_test_dir("profiles-export");
    let key = "maple_sk_test_profiles";
    let store = private_key_store(key, "org_profiles", false);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    let base = serve_profiles_routes(Arc::new(state)).await;
    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();

    // OTLP/JSON, as the Maple SDK sends it, on the development path.
    let response = client
        .post(format!("{base}/v1development/profiles"))
        .bearer_auth(key)
        .header(CONTENT_TYPE, "application/json")
        .header(profiles::VERSION_HEADER, "1")
        .body(PROFILES_SDK_EXPORT)
        .send()
        .await
        .expect("the gateway answers");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.text().await.unwrap(), "{}");
    let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
    assert_eq!(rows.len(), PROFILES_SDK_ROWS);

    // The keys are the ones the insert mapping selects, on every row, plus the
    // gateway's `retention_days`: only the managed table has that column, and an
    // org's own ClickHouse skips the key (`input_format_skip_unknown_fields`).
    let mapping = maple_ingest::clickhouse_insert_mappings::mapping_for("profiles")
        .expect("the profiles mapping");
    let mut selects: Vec<&str> = mapping
        .selects
        .iter()
        .copied()
        .filter(|select| *select != maple_ingest::clickhouse_insert_mappings::ORG_PLACEHOLDER)
        .chain(["retention_days"])
        .collect();
    selects.sort_unstable();
    for row in &rows {
        let mut keys: Vec<&str> = row
            .as_object()
            .expect("a row is an object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, selects);
        // The managed table reads its `OrgId` from here.
        assert_eq!(row["resource_attributes"]["maple_org_id"], "org_profiles");
        assert_eq!(row["service_name"], "checkout-api");
        assert_eq!(row["sample_type"], "cpu");
    }
    let total: i64 = rows.iter().filter_map(|row| row["value"].as_i64()).sum();
    assert_eq!(total, 1_105_584_000);
    let first = &rows[0];
    assert_eq!(first["timestamp"], "2026-11-15 12:30:07.512875000");
    assert_eq!(
        first["resource_attributes"]["maple_ingest_key_type"],
        "private"
    );
    assert_eq!(first["frames"].as_array().map(Vec::len), Some(16));

    // The same export as gzipped protobuf, on the path the spec moves to.
    let request = profiles::decode_json(PROFILES_SDK_EXPORT).expect("the export decodes");
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&request.encode_to_vec()).unwrap();
    let response = client
        .post(format!("{base}/v1/profiles"))
        .bearer_auth(key)
        .header(CONTENT_TYPE, "application/x-protobuf")
        .header(CONTENT_ENCODING, "gzip")
        .body(encoder.finish().unwrap())
        .send()
        .await
        .expect("the gateway answers");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.bytes().await.unwrap().len(), 0);
    assert_eq!(
        imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await,
        rows
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_profiles_export_in_another_development_version_is_refused() {
    let queue_dir = unique_main_test_dir("profiles-version");
    let key = "maple_sk_test_profiles_version";
    let store = private_key_store(key, "org_profiles_version", false);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    let send = |version: &'static str| {
        let state = &state;
        async move {
            let mut headers = profiles_headers(key, "application/json");
            headers.insert(profiles::VERSION_HEADER, HeaderValue::from_static(version));
            handle_profiles_inner(state, &headers, Bytes::from_static(PROFILES_SDK_EXPORT))
                .await
                .map(|accepted| accepted.stored_rows)
        }
    };

    let refused = send("2")
        .await
        .expect_err("version 2 is another wire layout");
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    assert!(no_profiles_are_stored(&mut imports).await);

    assert_eq!(
        send("1").await.expect("version 1 is read"),
        PROFILES_SDK_ROWS
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_source_token_sends_profiles_only_when_its_signals_allow_them() {
    let queue_dir = unique_main_test_dir("profiles-source-signals");
    let store = Arc::new(FakeKeyStore::default());
    let token = |allowed: Option<&str>, attributes: &str| {
        source_row(
            "org_profiles_token",
            source_config(allowed, None, attributes),
        )
    };
    let traces_only = "maple_src_profiles_traces_and_logs_only_00000";
    let profiles_only = "maple_src_profiles_profiles_only_00000000000";
    let unscoped = "maple_src_profiles_every_signal_000000000000";
    store.insert_source(traces_only, token(Some(r#"["traces","logs"]"#), "[]"));
    store.insert_source(
        profiles_only,
        token(
            Some(r#"["profiles"]"#),
            r#"[{"key":"service.name","value":"billing","mode":"set"},
                {"key":"service.version","value":"0.0.0","mode":"default"}]"#,
        ),
    );
    store.insert_source(unscoped, token(None, "[]"));
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;

    let denied = send_sdk_profiles(&state, traces_only)
        .await
        .expect_err("a token for other signals is refused");
    assert_eq!(denied.status, StatusCode::FORBIDDEN);
    assert!(no_profiles_are_stored(&mut imports).await);

    assert_eq!(
        send_sdk_profiles(&state, profiles_only)
            .await
            .expect("a profiles token is admitted"),
        PROFILES_SDK_ROWS
    );
    let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
    let attributes = &rows[0]["resource_attributes"];
    assert_eq!(attributes["maple_org_id"], "org_profiles_token");
    assert_eq!(attributes["maple_ingest_key_type"], "source");
    assert_eq!(
        attributes[SOURCE_ID_ATTRIBUTE],
        sources::public_source_id(SOURCE_UUID).expect("a source id")
    );
    // The token's overrides apply before the row's columns are read.
    assert_eq!(rows[0]["service_name"], "billing");
    assert_eq!(rows[0]["service_version"], "1.4.0");

    assert_eq!(
        send_sdk_profiles(&state, unscoped)
            .await
            .expect("an unscoped token sends every signal"),
        PROFILES_SDK_ROWS
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_malformed_profiles_body_is_the_senders_error() {
    let queue_dir = unique_main_test_dir("profiles-malformed");
    let key = "maple_sk_test_profiles_malformed";
    let store = private_key_store(key, "org_profiles_malformed", false);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    // A sample on a link whose trace id is three bytes long.
    let short_id = br#"{"resourceProfiles":[{"scopeProfiles":[{"profiles":[{"samples":[{"stackIndex":1,"linkIndex":1,"values":["1"]}]}]}]}],"dictionary":{"stringTable":["","main"],"functionTable":[{},{"nameStrindex":1}],"locationTable":[{},{"lines":[{"functionIndex":1}]}],"stackTable":[{},{"locationIndices":[1]}],"linkTable":[{},{"traceId":"abcd"}]}}"#;
    let cases: [(
        &'static str,
        Option<&'static str>,
        &'static [u8],
        StatusCode,
    ); 8] = [
        (
            "application/x-protobuf",
            None,
            &[0x0f],
            StatusCode::BAD_REQUEST,
        ),
        (
            "application/x-protobuf",
            None,
            PROFILES_SDK_EXPORT,
            StatusCode::BAD_REQUEST,
        ),
        (
            "application/json",
            None,
            br#"{"resourceProfiles":"#,
            StatusCode::BAD_REQUEST,
        ),
        (
            "application/json",
            None,
            br#"{"dictionary":{"stringTable":"nope"}}"#,
            StatusCode::BAD_REQUEST,
        ),
        ("application/json", None, short_id, StatusCode::BAD_REQUEST),
        (
            "application/json",
            Some("gzip"),
            b"not gzip",
            StatusCode::BAD_REQUEST,
        ),
        (
            "application/json",
            Some("br"),
            b"{}",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
        (
            "text/plain",
            None,
            b"{}",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        ),
    ];
    for (content_type, encoding, body, status) in cases {
        let mut headers = profiles_headers(key, content_type);
        if let Some(encoding) = encoding {
            headers.insert(CONTENT_ENCODING, HeaderValue::from_static(encoding));
        }
        let refused = handle_profiles_inner(&state, &headers, Bytes::from_static(body))
            .await
            .expect_err("a malformed body is refused");
        assert_eq!(refused.status, status, "{content_type} {encoding:?}");
    }
    assert!(no_profiles_are_stored(&mut imports).await);

    // An export with nothing in it is accepted and stores nothing.
    let empty = handle_profiles_inner(
        &state,
        &profiles_headers(key, "application/json"),
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(
        empty.expect("an empty export is not an error"),
        ProfilesAccepted::default()
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

// The `profiles` table is not required on an org's own ClickHouse, so its rows
// go to managed storage whatever warehouse the org's other telemetry is in.
#[tokio::test]
async fn profiles_of_an_org_on_its_own_clickhouse_go_to_managed_storage() {
    let queue_dir = unique_main_test_dir("profiles-own-clickhouse");
    let key = "maple_sk_test_profiles_byo";
    let store = private_key_store(key, "org_profiles_byo", true);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;

    assert_eq!(
        send_sdk_profiles(&state, key)
            .await
            .expect("the export is accepted"),
        PROFILES_SDK_ROWS
    );
    let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
    assert_eq!(
        rows[0]["resource_attributes"]["maple_org_id"],
        "org_profiles_byo"
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

// A gateway that only forwards, or only writes to an org's own ClickHouse, has
// nowhere to put profiles.
#[tokio::test]
async fn a_gateway_without_managed_storage_refuses_profiles() {
    let queue_dir = unique_main_test_dir("profiles-no-managed-storage");
    let key = "maple_sk_test_profiles_forward";
    let state = test_app_state(
        private_key_store(key, "org_profiles_forward", true),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;

    let refused = send_sdk_profiles(&state, key)
        .await
        .expect_err("there is no managed storage to write to");
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Both routes of a gateway on `state`, and the base URL they are served on.
async fn serve_profiles_routes(state: Arc<AppState>) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = with_profiles_routes(Router::new()).with_state(state);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    base
}

// Profiles are a plan feature: checked before the body is read, billed in GB once stored.
#[tokio::test]
async fn profiles_are_gated_and_billed_on_the_profiles_feature() {
    let queue_dir = unique_main_test_dir("profiles-billing");
    let key = "maple_sk_test_profiles_billing";
    let store = private_key_store(key, "org_profiles_billing", false);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    let (state, mut rx) = with_fake_autumn(state).await;

    assert_eq!(
        send_sdk_profiles(&state, key)
            .await
            .expect("an allowed org stores profiles"),
        PROFILES_SDK_ROWS
    );
    assert_eq!(
        imported_profile_rows(&mut imports, PROFILES_SDK_ROWS)
            .await
            .len(),
        PROFILES_SDK_ROWS
    );
    let calls = drain_autumn_calls(&mut rx).await;
    assert!(checks(&calls)
        .iter()
        .any(|call| call.feature_id() == PROFILES_FEATURE_ID));
    let billed = tracked(&calls);
    assert_eq!(billed.len(), 1, "{billed:?}");
    assert_eq!(billed[0].0, PROFILES_FEATURE_ID);
    let expected = billable_gb(PROFILES_SDK_EXPORT.len() as u64);
    assert!((billed[0].1 - expected).abs() < 1e-12, "{billed:?}");

    // An org Autumn denies is refused before anything is decoded or stored.
    let denied_dir = unique_main_test_dir("profiles-billing-denied");
    let store = private_key_store(key, "org_profiles_denied", false);
    let (state, mut imports) = profiles_test_state(store, denied_dir.clone()).await;
    let state = with_autumn_denying(state, "org_profiles_denied").await;
    let refused = send_sdk_profiles(&state, key)
        .await
        .expect_err("a denied org is refused");
    assert_eq!(refused.status, StatusCode::PAYMENT_REQUIRED);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    assert!(no_profiles_are_stored(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
    drop(std::fs::remove_dir_all(&denied_dir));
}

// A refused commit bills nothing, whatever it stored before the refusal: the resend bills the
// whole export, once. Any commit error returns before usage is recorded.
#[tokio::test]
async fn a_refused_profiles_commit_bills_nothing_and_its_resend_bills_once() {
    let key = "maple_sk_test_profiles_refused_billing";
    let refused_dir = unique_main_test_dir("profiles-refused-billing");
    let store = private_key_store(key, "org_profiles_refused_billing", false);
    // The org's queue cannot hold the export, so the commit is refused.
    let (state, mut imports) =
        profiles_test_state_with_org_queue(store, refused_dir.clone(), 100 * 1024).await;
    let (state, mut rx) = with_fake_autumn(state).await;
    let refused = send_sdk_profiles(&state, key)
        .await
        .expect_err("the export is past the org's queue");
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(no_profiles_are_stored(&mut imports).await);
    assert!(tracked(&drain_autumn_calls(&mut rx).await).is_empty());

    // The resend to a gateway with room is stored and billed whole, once.
    let resent_dir = unique_main_test_dir("profiles-resent-billing");
    let store = private_key_store(key, "org_profiles_refused_billing", false);
    let (state, mut imports) = profiles_test_state(store, resent_dir.clone()).await;
    let (state, mut rx) = with_fake_autumn(state).await;
    assert_eq!(
        send_sdk_profiles(&state, key)
            .await
            .expect("the resend is stored"),
        PROFILES_SDK_ROWS
    );
    assert_eq!(
        imported_profile_rows(&mut imports, PROFILES_SDK_ROWS)
            .await
            .len(),
        PROFILES_SDK_ROWS
    );
    let calls = drain_autumn_calls(&mut rx).await;
    let billed = tracked(&calls);
    assert_eq!(billed.len(), 1, "{billed:?}");
    let expected = billable_gb(PROFILES_SDK_EXPORT.len() as u64);
    assert!((billed[0].1 - expected).abs() < 1e-12, "{billed:?}");
    drop(std::fs::remove_dir_all(&refused_dir));
    drop(std::fs::remove_dir_all(&resent_dir));
}

// The billed bytes of a stored export wait in the storage ledger under the org's period.
#[tokio::test]
async fn a_billed_profiles_export_adds_its_bytes_to_the_storage_ledger() {
    let queue_dir = unique_main_test_dir("profiles-storage-ledger");
    let key = "maple_sk_test_profiles_ledger";
    let store = private_key_store(key, "org_profiles_ledger", false);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    let (state, _rx) = with_fake_autumn(state).await;
    send_sdk_profiles(&state, key)
        .await
        .expect("the export is stored");
    assert_eq!(
        imported_profile_rows(&mut imports, PROFILES_SDK_ROWS)
            .await
            .len(),
        PROFILES_SDK_ROWS
    );
    let rows = state.storage_ledger.take();
    assert_ne!(rows, Vec::new());
    assert!(rows
        .iter()
        .all(|row| row.org_id == "org_profiles_ledger" && row.signal == PROFILES_FEATURE_ID));
    assert!(rows.iter().map(|row| row.bytes).sum::<u64>() > 0);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// The spec's development path and the path it moves to both take an export.
#[tokio::test]
async fn both_profiles_routes_take_an_export() {
    let queue_dir = unique_main_test_dir("profiles-routes");
    let key = "maple_sk_test_profiles_routes";
    let store = private_key_store(key, "org_profiles_routes", false);
    let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    let base = serve_profiles_routes(Arc::new(state)).await;
    let client = Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap();
    for route in PROFILES_ROUTES {
        let response = client
            .post(format!("{base}{route}"))
            .bearer_auth(key)
            .header(CONTENT_TYPE, "application/json")
            .body(PROFILES_SDK_EXPORT)
            .send()
            .await
            .expect("the gateway answers");
        assert_eq!(response.status(), StatusCode::OK, "{route}");
        let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
        assert_eq!(rows.len(), PROFILES_SDK_ROWS);
    }
    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A protobuf export of `samples` samples on one short stack, each on a link of
/// its own and so a row of its own: small on the wire, many times that as rows.
fn profiles_export_of_many_rows(samples: i32) -> ExportProfilesServiceRequest {
    let mut request = profiles::decode_json(
        br#"{"resourceProfiles":[{"scopeProfiles":[{"profiles":[{}]}]}],"dictionary":{"stringTable":["","main"],"functionTable":[{},{"nameStrindex":1}],"locationTable":[{},{"lines":[{"functionIndex":1}]}],"stackTable":[{},{"locationIndices":[1]}]}}"#,
    )
    .expect("the export decodes");
    let sample = |link_index| opentelemetry_proto::tonic::profiles::v1development::Sample {
        stack_index: 1,
        link_index,
        values: vec![1],
        ..Default::default()
    };
    request.resource_profiles[0].scope_profiles[0].profiles[0].samples =
        (0..samples).map(sample).collect();
    request
}

// The decoded export and its rows share the one decode heap ceiling, so the
// process-wide memory, sized for one request at every ceiling, always holds them.
#[tokio::test]
async fn a_profiles_export_that_can_never_fit_is_too_large_and_only_contention_is_busy() {
    let queue_dir = unique_main_test_dir("profiles-never-fits");
    let key = "maple_sk_test_profiles_never_fits";
    let store = private_key_store(key, "org_profiles_never_fits", false);
    let (mut state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    // Large enough that its decode outgrows the row-piece room the sizing adds.
    let body = Bytes::from(profiles_export_of_many_rows(80_000).encode_to_vec());
    let estimate = decode_budget::protobuf_cost(OtlpSignal::Profiles, &body, u64::MAX)
        .expect("an unbounded estimate");
    // Under every ceiling: the body, and a decode that takes half the heap.
    assert!(body.len() <= state.config.max_request_body_bytes);
    state.config.max_decoded_body_bytes = state.config.max_request_body_bytes;
    state.config.max_decode_heap_bytes = 2 * estimate;
    // Process-wide memory as the config sizes it, with nothing to spare. The body,
    // the decode and a heap ceiling of rows on top of them would not fit in it.
    state.decode_memory = DecodeMemory::new(largest_decode_request_bytes(
        state.config.max_request_body_bytes,
        state.config.max_decoded_body_bytes,
        state.config.max_decode_heap_bytes,
    ));
    let rows_on_top = body.len() as u64 + estimate + state.config.max_decode_heap_bytes;
    assert!(rows_on_top > state.decode_memory.total_bytes());
    let headers = profiles_headers(key, "application/x-protobuf");

    // An idle gateway, twice: the answer never depends on what a retry finds.
    for _ in 0..2 {
        let refused = handle_profiles_inner(&state, &headers, body.clone())
            .await
            .expect_err("the rows do not fit one request's decode heap");
        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(!refused.kind.retryable);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
    }
    assert!(no_profiles_are_stored(&mut imports).await);

    // The same gateway with its decode memory held by other requests is busy.
    let mut others = state.decode_memory.reservation();
    assert!(others.try_add(state.decode_memory.total_bytes() - 1024));
    let busy = send_sdk_profiles(&state, key)
        .await
        .expect_err("there is no decode memory left");
    assert_eq!(busy.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(busy.error_kind(), "decode_busy");
    assert!(busy.kind.retryable);
    drop(others);
    assert_eq!(
        send_sdk_profiles(&state, key)
            .await
            .expect("an export that fits is accepted once memory is free"),
        PROFILES_SDK_ROWS
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

/// An export of `small` one-frame rows, one row of a stack at the depth cap whose
/// frames are `name_len` characters each, then five more one-frame rows.
fn profiles_export_with_one_large_row(small: usize, name_len: usize) -> Bytes {
    fn sample(stack: usize, link: usize) -> serde_json::Value {
        serde_json::json!({ "stackIndex": stack, "linkIndex": link, "values": ["1"] })
    }
    let mut samples: Vec<serde_json::Value> = (0..small).map(|link| sample(1, link)).collect();
    samples.push(sample(2, 0));
    samples.extend((small..small + 5).map(|link| sample(1, link)));
    let request = serde_json::json!({
        "resourceProfiles": [{ "scopeProfiles": [{ "profiles": [{ "samples": samples }] }] }],
        "dictionary": {
            "stringTable": ["", "main", "x".repeat(name_len)],
            "functionTable": [{}, { "nameStrindex": 1 }, { "nameStrindex": 2 }],
            "locationTable": [
                {},
                { "lines": [{ "functionIndex": 1 }] },
                { "lines": [{ "functionIndex": 2 }] },
            ],
            "stackTable": [
                {},
                { "locationIndices": [1] },
                { "locationIndices": vec![2; profiles::MAX_STACK_DEPTH] },
            ],
        },
    });
    Bytes::from(serde_json::to_vec(&request).expect("the export encodes"))
}

// A profile carries the same resource as the org's traces and logs, so every redact rule
// runs on it, whatever signals it names and ignoring conditions written for spans.
#[tokio::test]
async fn a_profiles_export_is_redacted_by_every_redact_rule() {
    let queue_dir = unique_main_test_dir("profiles-redacted");
    let key = "maple_sk_test_profiles_redacted";
    let org = "org_profiles_redacted";
    let store = private_key_store(key, org, false);
    store.set_ingest_rules(
        org,
        &[
            serde_json::json!({
                "signals": ["logs"],
                "conditions": [],
                "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                    "scopes": ["attributes", "resource"], "method": "mask" }
            }),
            serde_json::json!({
                "signals": ["traces"],
                "conditions": [{ "field": "name", "op": "eq", "value": "GET /never" }],
                "action": { "_tag": "redact", "keys": ["deploy.secret"], "detectors": [],
                    "patterns": [], "scopes": ["resource"], "method": "remove" }
            }),
        ],
    );
    let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
    let state = with_ingest_rules(state, &store);
    let request = serde_json::json!({
        "resourceProfiles": [{
            "resource": { "attributes": [
                { "key": "service.name", "value": { "stringValue": "checkout" } },
                { "key": "owner", "value": { "stringValue": "jane@example.com" } },
                { "key": "deploy.secret", "value": { "stringValue": "s3cr3t" } },
            ] },
            "scopeProfiles": [{ "profiles": [{ "samples": [
                { "stackIndex": 1, "attributeIndices": [1, 2], "values": ["1"] },
            ] }] }],
        }],
        "dictionary": {
            "stringTable": ["", "main", "customer", "contact", "eve@example.com"],
            "functionTable": [{}, { "nameStrindex": 1 }],
            "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
            "stackTable": [{}, { "locationIndices": [1] }],
            "attributeTable": [
                {},
                { "keyStrindex": 2, "value": { "stringValue": "bob@example.com" } },
                // A value held in the string table is scanned like an inline one.
                { "keyStrindex": 3, "value": { "stringValueStrindex": 4 } },
            ],
        },
    });
    let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));

    let headers = profiles_headers(key, "application/json");
    let accepted = handle_profiles_inner(&state, &headers, body)
        .await
        .expect("the export is accepted");
    assert_eq!(accepted.stored_rows, 1);
    let rows = imported_profile_rows(&mut imports, 1).await;
    let resource = &rows[0]["resource_attributes"];
    assert_eq!(resource["service.name"], "checkout");
    assert_eq!(resource["owner"], "[REDACTED:email]");
    assert!(resource.get("deploy.secret").is_none(), "{resource}");
    assert_eq!(rows[0]["sample_attributes"]["customer"], "[REDACTED:email]");
    assert_eq!(rows[0]["sample_attributes"]["contact"], "[REDACTED:email]");
    drop(std::fs::remove_dir_all(&queue_dir));
}

// Many tiny inlined copies are reserved from the process-wide budget in steps, not each
// rounded up to a KiB: 40,000 one-byte copies would otherwise ask for about 39 MiB.
#[tokio::test]
async fn many_tiny_inlined_copies_fit_the_decode_memory_they_use() {
    const ENTRIES: usize = 20_000;
    let queue_dir = unique_main_test_dir("profiles-redact-tiny");
    let key = "maple_sk_test_profiles_redact_tiny";
    let org = "org_profiles_redact_tiny";
    let store = private_key_store(key, org, false);
    store.set_ingest_rules(org, &[mask_emails_rule()]);
    let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
    let mut state = with_ingest_rules(state, &store);
    let mut table = vec![serde_json::json!({})];
    table.extend(
        (0..ENTRIES).map(
            |_| serde_json::json!({ "keyStrindex": 2, "value": { "stringValueStrindex": 3 } }),
        ),
    );
    let request = serde_json::json!({
        "resourceProfiles": [{ "scopeProfiles": [{ "profiles": [{ "samples": [
            { "stackIndex": 1, "attributeIndices": [1], "values": ["1"] },
        ] }] }] }],
        "dictionary": {
            "stringTable": ["", "main", "k", "v"],
            "functionTable": [{}, { "nameStrindex": 1 }],
            "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
            "stackTable": [{}, { "locationIndices": [1] }],
            "attributeTable": table,
        },
    });
    let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));
    let estimate = decode_budget::json_cost(&body, u64::MAX).expect("an unbounded estimate");
    // The export, its decode and 16 MiB to spare: room for the copies, not for a KiB each.
    state.decode_memory = DecodeMemory::new(body.len() as u64 + estimate + 16 * 1024 * 1024);
    let headers = profiles_headers(key, "application/json");

    let accepted = handle_profiles_inner(&state, &headers, body)
        .await
        .expect("an idle gateway holds the copies");
    assert_eq!(accepted.stored_rows, 1);
    assert_eq!(imported_profile_rows(&mut imports, 1).await.len(), 1);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// A source's overrides land on the resource before the org's rules run, as on traces and
// logs, so a rule redacts an override's value too. A key at string-table index 0 reads as
// empty in redaction and in the stored row alike, whatever the sender put there.
#[tokio::test]
async fn profiles_are_redacted_after_the_source_overrides_land() {
    let queue_dir = unique_main_test_dir("profiles-overrides-redacted");
    let org = "org_profiles_overrides_redacted";
    let token = "maple_src_profiles_overrides_redacted_000000";
    let store = Arc::new(FakeKeyStore::default());
    store.insert_source(
        token,
        source_row(
            org,
            source_config(
                None,
                None,
                r#"[{"key":"team.secret","value":"s3cr3t","mode":"set"},
                    {"key":"owner","value":"ops@example.com","mode":"set"},
                    {"key":"region.secret","value":"eu","mode":"default"}]"#,
            ),
        ),
    );
    store.set_ingest_rules(
        org,
        &[
            serde_json::json!({
                "signals": ["traces"], "conditions": [],
                "action": { "_tag": "redact", "keys": ["*.secret", "password"], "detectors": [],
                    "patterns": [], "scopes": ["resource"], "method": "remove" }
            }),
            serde_json::json!({
                "signals": ["logs"], "conditions": [],
                "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                    "scopes": ["resource"], "method": "mask" }
            }),
        ],
    );
    let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
    let state = with_ingest_rules(state, &store);
    let request = serde_json::json!({
        "resourceProfiles": [{
            "resource": { "attributes": [
                { "key": "service.name", "value": { "stringValue": "checkout" } },
                { "keyStrindex": 0, "value": { "stringValue": "hunter2" } },
            ] },
            "scopeProfiles": [{ "profiles": [{ "samples": [
                { "stackIndex": 1, "values": ["1"] },
            ] }] }],
        }],
        "dictionary": {
            "stringTable": ["password", "main"],
            "functionTable": [{}, { "nameStrindex": 1 }],
            "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
            "stackTable": [{}, { "locationIndices": [1] }],
        },
    });
    let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));
    let headers = profiles_headers(token, "application/json");

    let accepted = handle_profiles_inner(&state, &headers, body)
        .await
        .expect("the export is accepted");
    assert_eq!(accepted.stored_rows, 1);
    let rows = imported_profile_rows(&mut imports, 1).await;
    let resource = rows[0]["resource_attributes"]
        .as_object()
        .expect("resource attributes are a map");
    assert_eq!(resource["service.name"], "checkout");
    // A `set` override a remove rule names is gone, a `default` one too.
    assert!(!resource.contains_key("team.secret"), "{resource:?}");
    assert!(!resource.contains_key("region.secret"), "{resource:?}");
    // A `set` override a mask rule matches is masked.
    assert_eq!(resource["owner"], "[REDACTED:email]");
    // Index 0 is the empty key, never the sender's "password".
    assert!(!resource.contains_key("password"), "{resource:?}");
    assert!(
        resource.values().all(|value| value != "hunter2"),
        "{resource:?}"
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

// Inlining one shared string into every entry that names it is the sender's bytes many
// times over, so the copies are charged to the decode heap before they are made.
#[tokio::test]
async fn redacting_a_profiles_export_charges_the_text_it_inlines() {
    const ENTRIES: usize = 10_000;
    let queue_dir = unique_main_test_dir("profiles-redact-inline");
    let key = "maple_sk_test_profiles_redact_inline";
    let org = "org_profiles_redact_inline";
    let store = private_key_store(key, org, false);
    store.set_ingest_rules(org, &[mask_emails_rule()]);
    let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
    let mut state = with_ingest_rules(state, &store);
    state.config.max_decode_heap_bytes = 64 * 1024 * 1024;
    let mut table = vec![serde_json::json!({})];
    table.extend(
        (0..ENTRIES).map(
            |_| serde_json::json!({ "keyStrindex": 2, "value": { "stringValueStrindex": 3 } }),
        ),
    );
    let request = serde_json::json!({
        "resourceProfiles": [{ "scopeProfiles": [{ "profiles": [{ "samples": [
            { "stackIndex": 1, "attributeIndices": [1], "values": ["1"] },
        ] }] }] }],
        "dictionary": {
            "stringTable": ["", "main", "k", "x".repeat(64 * 1024)],
            "functionTable": [{}, { "nameStrindex": 1 }],
            "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
            "stackTable": [{}, { "locationIndices": [1] }],
            "attributeTable": table,
        },
    });
    let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));
    assert!(body.len() <= state.config.max_request_body_bytes);
    let headers = profiles_headers(key, "application/json");

    let refused = handle_profiles_inner(&state, &headers, body)
        .await
        .expect_err("the inlined copies are past the decode heap ceiling");
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(!refused.kind.retryable);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    assert!(no_profiles_are_stored(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// A profiles export is reserved whole before its first frame, as a planned OTLP
// request is: one past the org's queue stores nothing, so a resend never doubles rows.
#[tokio::test]
async fn a_profiles_export_past_the_org_queue_is_refused_before_any_frame() {
    const SMALL_ROWS: usize = 100;
    let queue_dir = unique_main_test_dir("profiles-whole-commit");
    let key = "maple_sk_test_profiles_whole";
    let store = private_key_store(key, "org_profiles_whole", false);
    // The org's queue holds half an export batch: the small rows' frame alone
    // would fit, the export with its large row never does.
    let (mut state, mut imports) =
        profiles_test_state_with_org_queue(store, queue_dir.clone(), 100 * 1024).await;
    state.config.tinybird.batch_max_bytes = 200 * 1024;
    let headers = profiles_headers(key, "application/json");

    let refused = handle_profiles_inner(
        &state,
        &headers,
        profiles_export_with_one_large_row(SMALL_ROWS, 700),
    )
    .await
    .expect_err("the export is past the org's queue");
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(refused.error_kind(), INGEST_ROWS_EXCEED_QUEUE.error_kind);
    assert!(
        refused.message.contains("No data was written"),
        "{}",
        refused.message
    );
    assert!(no_profiles_are_stored(&mut imports).await);

    // Nothing stays reserved: an export that fits is stored whole afterwards.
    let accepted = handle_profiles_inner(
        &state,
        &headers,
        profiles_export_with_one_large_row(SMALL_ROWS, 1),
    )
    .await
    .expect("an export under the org's queue is accepted");
    assert_eq!(accepted.stored_rows, SMALL_ROWS + 6);
    assert_eq!(
        imported_profile_rows(&mut imports, SMALL_ROWS + 6)
            .await
            .len(),
        SMALL_ROWS + 6
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

// Each row repeats a whole stack, so stored bytes are held to
// `INGEST_MAX_ROW_EXPANSION` times the decoded export, like the OTLP signals.
// The SDK's JSON export stores about 8 to 10 times its size.
#[tokio::test]
async fn a_profiles_export_past_the_row_expansion_ceiling_is_refused() {
    let queue_dir = unique_main_test_dir("profiles-row-expansion");
    let key = "maple_sk_test_profiles_expansion";
    let store = private_key_store(key, "org_profiles_expansion", false);
    let (mut state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;

    state.config.max_row_expansion = 4;
    let refused = send_sdk_profiles(&state, key)
        .await
        .expect_err("the rows store more than 4 times the export");
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(refused.error_kind(), INGEST_ROW_EXPANSION.error_kind);
    assert!(!refused.kind.retryable);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    assert!(no_profiles_are_stored(&mut imports).await);

    // Under the ceiling, and with it off, the same export is stored.
    for ceiling in [16, 0] {
        state.config.max_row_expansion = ceiling;
        assert_eq!(
            send_sdk_profiles(&state, key)
                .await
                .expect("the export fits"),
            PROFILES_SDK_ROWS
        );
        assert_eq!(
            imported_profile_rows(&mut imports, PROFILES_SDK_ROWS)
                .await
                .len(),
            PROFILES_SDK_ROWS
        );
    }
    drop(std::fs::remove_dir_all(&queue_dir));
}

// The sender learns what was left out, in the encoding it sent.
#[tokio::test]
async fn an_export_that_lost_rows_answers_with_a_partial_success() {
    let accepted = ProfilesAccepted {
        stored_rows: 8,
        dropped_rows: 3,
        rejected_profiles: 2,
    };
    let body = |content_type: &'static str, accepted| async move {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
        let response = profiles_export_response(&headers, accepted);
        axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
    };

    let json: serde_json::Value =
        serde_json::from_slice(&body("application/json", accepted).await).unwrap();
    assert_eq!(json["partialSuccess"]["rejectedProfiles"], "2");
    assert!(json["partialSuccess"]["errorMessage"]
        .as_str()
        .unwrap()
        .starts_with("3 profile rows"));

    let protobuf =
        ExportProfilesServiceResponse::decode(body("application/x-protobuf", accepted).await)
            .unwrap();
    assert_eq!(protobuf.partial_success.unwrap().rejected_profiles, 2);

    // A full success stays the empty response.
    let full = ProfilesAccepted {
        stored_rows: 8,
        ..Default::default()
    };
    assert_eq!(&body("application/json", full).await[..], b"{}");
    assert!(body("application/x-protobuf", full).await.is_empty());
}

// A row larger than one export batch is left out and the rest of the export stored.
#[tokio::test]
async fn a_profile_row_larger_than_an_export_batch_is_dropped_not_committed() {
    let queue_dir = unique_main_test_dir("profiles-row-ceiling");
    let key = "maple_sk_test_profiles_row_ceiling";
    let store = private_key_store(key, "org_profiles_row_ceiling", false);
    let (mut state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
    state.config.tinybird.batch_max_bytes = 64 * 1024;

    let stored = handle_profiles_inner(
        &state,
        &profiles_headers(key, "application/json"),
        profiles_export_with_one_large_row(3, 700),
    )
    .await
    .expect("the rows that fit are accepted");
    assert_eq!(
        stored,
        ProfilesAccepted {
            stored_rows: 8,
            dropped_rows: 1,
            rejected_profiles: 1,
        }
    );
    let rows = imported_profile_rows(&mut imports, 8).await;
    assert_eq!(rows.len(), 8);
    for row in &rows {
        assert_eq!(row["frames"], serde_json::json!(["main"]));
    }
    assert!(no_profiles_are_stored(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn a_profile_row_never_outgrows_an_export_batch() {
    assert_eq!(
        profile_row_max_bytes(4 * 1024 * 1024),
        profiles::MAX_ROW_BYTES - 1
    );
    assert_eq!(
        profile_row_max_bytes(64 * 1024 * 1024),
        profiles::MAX_ROW_BYTES - 1
    );
    assert_eq!(profile_row_max_bytes(1024), 1023);
}

#[test]
fn profile_rows_are_committed_in_runs_no_longer_than_an_export_batch() {
    let row = |len: usize| vec![b'x'; len];
    let lens = |chunks: Vec<Vec<Vec<u8>>>| -> Vec<Vec<usize>> {
        chunks
            .into_iter()
            .map(|chunk| chunk.iter().map(Vec::len).collect())
            .collect()
    };
    // Each row counts its newline: 4 + 5 fits in 10, a third row does not.
    assert_eq!(
        lens(chunk_rows(
            vec![row(3), row(4), row(3), row(20), row(1)],
            10
        )),
        vec![vec![3, 4], vec![3], vec![20], vec![1]]
    );
    assert_eq!(lens(chunk_rows(Vec::new(), 10)), Vec::<Vec<usize>>::new());
}
