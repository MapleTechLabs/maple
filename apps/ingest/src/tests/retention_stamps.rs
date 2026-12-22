use super::*;
use std::collections::{BTreeMap, BTreeSet};

use maple_ingest::retention::RetentionSignal;
use maple_ingest::telemetry::{EventsStamps, SourceStamps};

use crate::delivery::{events_stamps, named_source_stamps};
use crate::key_store::StaticKeyStore;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::product_events::handle_product_events_inner;
use crate::replay_blob::handle_replay_blob_inner;
use crate::replay_meta::handle_replay_meta_inner;
use crate::session_events::handle_session_events_inner;
use crate::sources::SOURCE_ID_ATTRIBUTE;
use crate::tests::profile_exports::{profiles_test_state, send_sdk_profiles, PROFILES_SDK_ROWS};

const ORG: &str = "org_retention";
const KEY: &str = "maple_sk_test_retention";
/// An integration source of the org that sets no period of its own.
const INHERITING_SOURCE_UUID: &str = "9d4f6a1b-2c3e-4d5f-8a7b-6c5d4e3f2a1b";

/// An org with a private key, a default source and an integration source.
fn org_store() -> Arc<FakeKeyStore> {
    let store = private_key_store(KEY, ORG, false);
    store.insert_source_row(ORG, DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row(ORG, INTEGRATION_SOURCE_UUID, "integration");
    store
}

/// A gateway on `store` that writes every table to a fake Tinybird.
async fn storing_state(
    store: &Arc<FakeKeyStore>,
    name: &str,
) -> (AppState, TinybirdImports, PathBuf) {
    let queue_dir = unique_main_test_dir(name);
    let (state, imports) = profiles_test_state(Arc::clone(store), queue_dir.clone()).await;
    (state, imports, queue_dir)
}

#[test]
fn billed_bytes_split_by_the_items_each_period_keeps() {
    let resource = |source: Option<&str>, logs: usize| ResourceLogs {
        resource: Some(Resource {
            attributes: source
                .map(|id| vec![string_attribute(SOURCE_ID_ATTRIBUTE, id)])
                .unwrap_or_default(),
            ..Resource::default()
        }),
        scope_logs: vec![ScopeLogs {
            log_records: vec![LogRecord::default(); logs],
            ..ScopeLogs::default()
        }],
        ..ResourceLogs::default()
    };
    let decoded = DecodedPayload::Logs(ExportLogsServiceRequest {
        resource_logs: vec![resource(Some("src_long"), 3), resource(None, 1)],
    });
    let named = [("src_long".to_owned(), 90_u16)];
    assert_eq!(
        decoded.stamp_shares(SourceStamps::new(30, &named)),
        vec![(90, 3), (30, 1)]
    );
    // One period for the whole request: no resource is read.
    assert_eq!(decoded.stamp_shares(SourceStamps::uniform(30)), vec![(30, 1)]);
}

/// One `/v0/events` body: its datasource and rows.
type Body = (String, Vec<serde_json::Value>);

/// The bodies the fake Tinybird is sent until they hold `row_count` rows.
async fn exported(imports: &mut TinybirdImports, row_count: usize) -> Vec<Body> {
    let mut bodies: Vec<Body> = Vec::new();
    while bodies.iter().map(|body| body.1.len()).sum::<usize>() < row_count {
        let (datasource, ndjson) =
            tokio::time::timeout(Duration::from_secs(5), imports.recv())
                .await
                .expect("the rows should reach Tinybird")
                .expect("the Tinybird channel should stay open");
        let rows = ndjson
            .lines()
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_str(line).expect("each line is a row"))
            .collect();
        bodies.push((datasource, rows));
    }
    bodies
}

/// The distinct `retention_days` of each datasource's rows.
fn stamps_by_datasource(bodies: &[Body]) -> BTreeMap<String, Vec<Option<u64>>> {
    let mut stamps: BTreeMap<String, BTreeSet<Option<u64>>> = BTreeMap::new();
    for (datasource, rows) in bodies {
        let seen = stamps.entry(datasource.clone()).or_default();
        seen.extend(rows.iter().map(|row| row["retention_days"].as_u64()));
    }
    stamps
        .into_iter()
        .map(|(datasource, seen)| (datasource, seen.into_iter().collect()))
        .collect()
}

fn periods(stamps: &RetentionStamps) -> [u16; 6] {
    RetentionSignal::ALL.map(|signal| stamps.get(signal))
}

async fn resolved(store: &Arc<FakeKeyStore>, raw_key: &str) -> ResolvedIngestKey {
    make_resolver(Arc::clone(store))
        .resolve_ingest_key(raw_key)
        .await
        .expect("the lookup succeeds")
        .expect("the key resolves")
}

#[tokio::test]
async fn a_default_key_keeps_its_default_sources_period_else_its_orgs() {
    let store = org_store();
    store.set_org_retention(ORG, r#"{"traces": 45, "logs": 60, "events": 400}"#);
    store.set_source_retention(DEFAULT_SOURCE_UUID, r#"{"logs": 7}"#);
    // Another source's override is not this key's.
    store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"traces": 3}"#);

    let key = resolved(&store, KEY).await;
    // traces, logs, metrics, sessions, events, profiles
    assert_eq!(periods(&key.retention), [60, 7, 90, 30, 730, 14]);

    // Read with the key and cached with it: a second request asks nothing more.
    let resolver = make_resolver(Arc::clone(&store));
    let first = resolver.resolve_ingest_key(KEY).await.unwrap().unwrap();
    let fetches = store.ingest_key_fetches.load(Ordering::Relaxed);
    let second = resolver.resolve_ingest_key(KEY).await.unwrap().unwrap();
    assert_eq!(periods(&second.retention), periods(&first.retention));
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), fetches);
}

#[tokio::test]
async fn an_org_that_set_nothing_keeps_every_signal_at_its_default() {
    let key = resolved(&org_store(), KEY).await;
    assert_eq!(periods(&key.retention), [30, 30, 90, 30, 365, 14]);
}

#[tokio::test]
async fn a_source_token_keeps_its_own_period_over_its_orgs() {
    let store = org_store();
    let token = "maple_src_test_retention";
    store.insert_source(
        token,
        source_row(ORG, source_config(None, None, "[]")),
    );
    store.set_org_retention(ORG, r#"{"traces": 180, "metrics": 30}"#);
    store.set_source_retention(SOURCE_UUID, r#"{"traces": 14, "profiles": 60}"#);

    let key = resolved(&store, token).await;
    assert_eq!(periods(&key.retention), [14, 30, 30, 30, 365, 60]);
}

#[tokio::test]
async fn a_stored_policy_that_does_not_read_never_fails_the_key() {
    let store = org_store();
    store.set_org_retention(ORG, r#"{"traces": 0, "logs": 9000, "metrics": "30"}"#);
    store.set_source_retention(DEFAULT_SOURCE_UUID, "not json");

    let key = resolved(&store, KEY).await;
    assert_eq!(periods(&key.retention), [30, 30, 90, 30, 365, 14]);
}

#[tokio::test]
async fn the_static_key_store_keeps_every_signal_at_its_default() {
    let store = StaticKeyStore {
        org_id: "org_local".to_owned(),
    };
    let key = store
        .fetch_ingest_key("any", "private_key_hash")
        .await
        .unwrap()
        .expect("every key resolves");
    assert_eq!(periods(&key.retention.stamps()), [30, 30, 90, 30, 365, 14]);
    let token = store
        .fetch_source_by_token_hash("any")
        .await
        .unwrap()
        .expect("every token resolves");
    assert_eq!(periods(&token.retention.stamps()), [30, 30, 90, 30, 365, 14]);
}

#[tokio::test]
async fn a_verified_claim_carries_its_sources_own_period_while_cached() {
    let store = org_store();
    store.insert_source_row(ORG, SOURCE_UUID, "integration");
    store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"logs": 7}"#);
    let resolver = make_resolver(Arc::clone(&store));
    let short = public_id(INTEGRATION_SOURCE_UUID);
    let claims = vec![short.clone(), public_id(SOURCE_UUID)];
    let overrides = RetentionOverrides::default().with(RetentionSignal::Logs, 7);

    for _ in 0..2 {
        let verified = resolver.verify_source_claims(ORG, claims.clone()).await;
        assert_eq!(verified.active, claims);
        // A source that sets nothing is still named: it inherits from the org.
        assert_eq!(
            verified.retention,
            vec![
                (short.clone(), overrides),
                (public_id(SOURCE_UUID), RetentionOverrides::default()),
            ]
        );
    }
    assert_eq!(store.claim_lookups.lock().unwrap().len(), 1);
}

#[test]
fn a_named_source_inherits_from_the_org_signal_by_signal() {
    let key = ResolvedIngestKey {
        org_retention: RetentionOverrides::default()
            .with(RetentionSignal::Traces, 45)
            .with(RetentionSignal::Metrics, 14),
        ..test_key()
    };
    let named = [(
        "src_named".to_owned(),
        RetentionOverrides::default().with(RetentionSignal::Traces, 3),
    )];
    let stamp = |signal| named_source_stamps(&key, &named, signal);
    assert_eq!(stamp(RetentionSignal::Traces), vec![("src_named".to_owned(), 3)]);
    assert_eq!(stamp(RetentionSignal::Metrics), vec![("src_named".to_owned(), 14)]);
    assert_eq!(stamp(RetentionSignal::Logs), vec![("src_named".to_owned(), 30)]);
}

#[test]
fn trace_rows_take_each_named_sources_events_period_else_the_keys() {
    let key = test_key();
    let named = [
        (
            "src_short".to_owned(),
            RetentionOverrides::default().with(RetentionSignal::Events, 30),
        ),
        ("src_plain".to_owned(), RetentionOverrides::default()),
    ];
    // A source that sets nothing keeps the events default, as the key's own rows do.
    assert_eq!(
        events_stamps(&key, &named),
        EventsStamps::new(
            365,
            vec![("src_short".to_owned(), 30), ("src_plain".to_owned(), 365)]
        )
    );
}

#[tokio::test]
async fn a_connector_keeps_its_sources_period_else_its_orgs() {
    let store = Arc::new(FakeKeyStore::default());
    let connector = |org_id: &str| ConnectorRow {
        org_id: org_id.to_owned(),
        service_name: "cloudflare/example.com".to_owned(),
        zone_name: "example.com".to_owned(),
        dataset: "http_requests".to_owned(),
        enabled: true,
        self_managed: false,
        clickhouse_ready: false,
        source: None,
        org_retention: RetentionOverrides::default(),
    };
    store.insert_connector("cf_with_source", "cf-secret", connector(ORG));
    store.insert_connector("cf_without_source", "cf-secret", connector(ORG));
    store.insert_source_row(ORG, INTEGRATION_SOURCE_UUID, "integration");
    store.link_connector_source("cf_with_source", INTEGRATION_SOURCE_UUID);
    store.insert_gcp_connector(
        "gcp_conn",
        "gcp-secret",
        GcpConnectorRow {
            org_id: ORG.to_owned(),
            project_id: "maple-test".to_owned(),
            logs_enabled: true,
            applied_logs_enabled: Some(true),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    store.link_connector_source("gcp_conn", INTEGRATION_SOURCE_UUID);
    store.insert_aws_connection(
        AWS_CONNECTION,
        AWS_STREAM_SECRET,
        AwsConnectionRow {
            org_id: ORG.to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    store.link_connector_source(AWS_CONNECTION, INTEGRATION_SOURCE_UUID);
    store.set_org_retention(ORG, r#"{"logs": 60, "metrics": 30}"#);
    store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"logs": 14, "metrics": 400}"#);
    let queue_dir = unique_main_test_dir("connector-retention");
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;

    let logpush = |connector_id: &'static str| async {
        let resolved = state
            .cloudflare_resolver
            .resolve_connector(connector_id, "cf-secret")
            .await
            .unwrap()
            .expect("the connector resolves");
        resolved.retention.stamps().get(RetentionSignal::Logs)
    };
    assert_eq!(logpush("cf_with_source").await, 14);
    assert_eq!(logpush("cf_without_source").await, 60);

    let gcp = state
        .gcp_resolver
        .resolve_connector("gcp_conn", "gcp-secret")
        .await
        .unwrap()
        .expect("the connector resolves");
    assert_eq!(gcp.key.retention.get(RetentionSignal::Logs), 14);
    let aws = state
        .aws_resolver
        .resolve_connection(AWS_CONNECTION, AWS_STREAM_SECRET)
        .await
        .unwrap()
        .expect("the connection resolves");
    assert_eq!(aws.key.retention.get(RetentionSignal::Metrics), 730);
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn every_gateway_written_table_is_stamped_whatever_the_sender_sent() {
    let store = org_store();
    store.set_org_retention(ORG, r#"{"sessions": 45, "events": 100, "profiles": 3}"#);
    store.set_source_retention(DEFAULT_SOURCE_UUID, r#"{"sessions": 7}"#);
    let (state, mut imports, queue_dir) = storing_state(&store, "stamped-tables").await;
    let headers = bearer_headers(KEY);

    // Each body tries to set the period itself.
    let meta = r#"{"session_id":"sess_1","version":1,"retention_days":800}"#;
    handle_replay_meta_inner(&state, &headers, Bytes::from_static(meta.as_bytes()))
        .await
        .expect("session metadata is accepted");
    let events = concat!(
        r#"{"type":"click","message":"a","retention_days":800,"events_retention_days":800}"#,
        "\n",
        r#"{"type":"custom","message":"signup","retention_days":"800","events_retention_days":"800"}"#,
    );
    handle_session_events_inner(&state, &headers, Bytes::from_static(events.as_bytes()))
        .await
        .expect("session events are accepted");
    let product = r#"{"name":"plan_started","retention_days":800}"#;
    handle_product_events_inner(&state, &headers, Bytes::from_static(product.as_bytes()))
        .await
        .expect("product events are accepted");
    handle_replay_blob_inner(
        &state,
        &replay_blob_headers(KEY, "sess_1", 0),
        gzip_bytes(r#"[{"type":2,"timestamp":1,"retention_days":800}]"#),
    )
    .await
    .expect("a replay chunk is accepted");
    let profiles = send_sdk_profiles(&state, KEY).await.expect("profiles are accepted");
    assert_eq!(profiles, PROFILES_SDK_ROWS);

    let bodies = exported(&mut imports, 5 + PROFILES_SDK_ROWS).await;
    let stamped = |datasource: &str, stamp: u64| (datasource.to_owned(), vec![Some(stamp)]);
    assert_eq!(
        stamps_by_datasource(&bodies),
        BTreeMap::from([
            stamped("product_events", 180),
            stamped("profiles", 3),
            stamped("session_events", 7),
            stamped("session_replay_events", 7),
            stamped("session_replays", 7),
        ])
    );
    // A session event also carries the events period its `product_events` row keeps.
    let session_events = bodies
        .iter()
        .filter(|(datasource, _)| datasource == "session_events")
        .flat_map(|(_, rows)| rows);
    let events_periods: Vec<Option<u64>> = session_events
        .map(|row| row["events_retention_days"].as_u64())
        .collect();
    assert_eq!(events_periods, vec![Some(180), Some(180)]);
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_request_naming_an_integration_source_is_stored_under_that_sources_period() {
    let store = org_store();
    store.insert_source_row(ORG, INHERITING_SOURCE_UUID, "integration");
    store.insert_source_row("org_other", SOURCE_UUID, "integration");
    store.set_org_retention(ORG, r#"{"logs": 90}"#);
    store.set_source_retention(DEFAULT_SOURCE_UUID, r#"{"logs": 14}"#);
    store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"logs": 7}"#);
    // Another org's source, and its policy, are not this org's to name.
    store.set_source_retention(SOURCE_UUID, r#"{"logs": 3}"#);
    let (state, mut imports, queue_dir) = storing_state(&store, "named-source").await;

    let integration = public_id(INTEGRATION_SOURCE_UUID);
    let inheriting = public_id(INHERITING_SOURCE_UUID);
    let default_source = public_id(DEFAULT_SOURCE_UUID);
    let resources = [
        ("a", Some(integration.clone())),
        ("b", None),
        ("c", Some(integration.clone())),
        ("d", Some(public_id(SOURCE_UUID))),
        ("e", Some(inheriting.clone())),
    ];
    let request = ExportLogsServiceRequest {
        resource_logs: resources
            .iter()
            .map(|(message, claim)| {
                let mut resource_logs = test_log_request(message).resource_logs.remove(0);
                // A sender's own attribute of that name decides nothing.
                let mut attributes = vec![string_attribute("retention_days", "800")];
                if let Some(claim) = claim {
                    attributes.push(string_attribute("maple_source_id", claim));
                }
                let resource = resource_logs.resource.as_mut().expect("a resource");
                resource.attributes.extend(attributes);
                resource_logs
            })
            .collect(),
    };
    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(KEY),
        Bytes::from(request.encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("default key traffic is accepted");
    assert_eq!(response.status(), StatusCode::OK);

    // One body per period, each holding the rows of the sources that keep it.
    let mut bodies: Vec<Vec<(u64, String, String)>> = exported(&mut imports, 5)
        .await
        .into_iter()
        .map(|(datasource, rows)| {
            assert_eq!(datasource, "logs");
            let mut rows: Vec<_> = rows
                .iter()
                .map(|row| {
                    let text = |value: &serde_json::Value| {
                        value.as_str().unwrap_or_default().to_owned()
                    };
                    (
                        row["retention_days"].as_u64().expect("a stamp"),
                        text(&row["resource_attributes"]["maple_source_id"]),
                        text(&row["body"]),
                    )
                })
                .collect();
            rows.sort();
            rows
        })
        .collect();
    bodies.sort();
    let row = |stamp: u64, source: &String, body: &str| {
        (stamp, source.clone(), body.to_owned())
    };
    assert_eq!(
        bodies,
        vec![
            vec![row(7, &integration, "a"), row(7, &integration, "c")],
            // The key's own source, which also takes the claim that was not the org's.
            vec![row(14, &default_source, "b"), row(14, &default_source, "d")],
            // A source that sets nothing keeps the org's period, not the default source's.
            vec![row(90, &inheriting, "e")],
        ]
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}
