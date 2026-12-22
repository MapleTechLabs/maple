use super::*;
use maple_ingest::decompress::{gunzip_len_bounded, GunzipError};
use maple_ingest::r2::{replay_object_key, ReplayBlobStore};
use maple_ingest::retention::RetentionSignal;
use maple_ingest::telemetry::ExportDestination;

use crate::config::ReplayBlobStoreConfig;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::replay_blob::{
    gunzip_replay_text, handle_replay_blob, handle_replay_blob_inner, hex_prefix,
    replay_gunzip_rejection, replay_key_retention_days, REPLAY_EXHAUSTED,
};
use crate::replay_meta::handle_replay_meta_inner;
use crate::truncate_chars;

#[test]
fn replay_blob_key_matches_the_period_its_row_stores() {
    // An org on its own ClickHouse: the row holds the column default, so the key does too.
    let own_clickhouse = replay_key_retention_days(ExportDestination::ClickHouse, 180);
    assert_eq!(own_clickhouse, RetentionSignal::Sessions.default_stamp());
    assert_eq!(
        replay_object_key(own_clickhouse, "org_a", "sess", 3),
        "r30/v1/org_a/sess/00000003.json.gz"
    );
    // Tinybird rows store the resolved period.
    assert_eq!(replay_key_retention_days(ExportDestination::Tinybird, 180), 180);
}

/// The blob path's length count, unbounded and with its `io::Error`, for the rejection tests.
fn decompressed_len(body: &[u8]) -> Result<u64, std::io::Error> {
    gunzip_len_bounded(body, usize::MAX).map_err(|e| match e {
        GunzipError::Invalid(e) => e,
        GunzipError::TooLarge => std::io::Error::other("unreachable under usize::MAX"),
    })
}

/// Point a state's replay payloads at a fake S3 endpoint. Mirrors what
/// `INGEST_REPLAY_R2_*` does in `Config::from_env`.
fn with_replay_blob_store(mut state: AppState, endpoint: String) -> AppState {
    let config = ReplayBlobStoreConfig {
        endpoint,
        bucket: "replays".to_owned(),
        access_key_id: "test-access-key".to_owned(),
        secret_access_key: "test-secret-key".to_owned(),
        region: "auto".to_owned(),
        timeout: Duration::from_secs(5),
    };
    state.replay_blob_store = Some(ReplayBlobStore::new(
        state.http_client.clone(),
        &config.endpoint,
        config.bucket.clone(),
        config.access_key_id.clone(),
        config.secret_access_key.clone(),
        config.region.clone(),
        config.timeout,
    ));
    state.config.replay_blob_store = Some(config);
    state
}

#[tokio::test]
async fn replay_budget_truncates_session_at_its_ceiling() {
    let budget = ReplaySessionBudget::new(1_000);

    // Under the ceiling: the session keeps accepting chunks.
    assert_eq!(budget.add("org_a", "s1", 400).await, 400);
    assert!(!budget.is_exhausted("org_a", "s1").await);
    assert_eq!(budget.add("org_a", "s1", 400).await, 800);
    assert!(!budget.is_exhausted("org_a", "s1").await);

    // The chunk that crosses is still accepted, so the recording truncates on
    // a chunk boundary rather than mid-payload.
    assert_eq!(budget.add("org_a", "s1", 400).await, 1_200);
    assert!(budget.is_exhausted("org_a", "s1").await);
}

#[tokio::test]
async fn replay_budget_scopes_totals_per_session_and_org() {
    let budget = ReplaySessionBudget::new(1_000);
    budget.add("org_a", "s1", 1_200).await;

    // A different session in the same org is unaffected...
    assert!(!budget.is_exhausted("org_a", "s2").await);
    // ...as is the same session id belonging to a different org, so one
    // tenant cannot exhaust another's budget by guessing session ids.
    assert!(!budget.is_exhausted("org_b", "s1").await);
    assert!(budget.is_exhausted("org_a", "s1").await);
}

#[tokio::test]
async fn replay_budget_disabled_when_limit_is_zero() {
    let budget = ReplaySessionBudget::new(0);
    budget.add("org_a", "s1", u64::MAX / 2).await;
    assert!(!budget.is_exhausted("org_a", "s1").await);
}

/// What a fake R2 recorded for one PUT.
#[derive(Debug)]
struct CapturedPut {
    path: String,
    authorization: String,
    content_type: String,
    content_encoding: String,
    body: Vec<u8>,
}

async fn fake_r2_put(
    State(tx): State<tokio::sync::mpsc::UnboundedSender<CapturedPut>>,
    Path(path): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    drop(tx.send(CapturedPut {
        path,
        authorization: header("authorization"),
        content_type: header("content-type"),
        content_encoding: header("content-encoding"),
        body: body.to_vec(),
    }));
    StatusCode::OK
}

async fn always_500() -> StatusCode {
    StatusCode::INTERNAL_SERVER_ERROR
}

/// Total bytes the pipeline has committed to disk. The WAL is appended
/// before a frame reaches the export channel, so this growing is the
/// observable "a row was enqueued".
fn queue_dir_bytes(dir: &std::path::Path) -> u64 {
    fn walk(dir: &std::path::Path) -> u64 {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return 0;
        };
        entries
            .flatten()
            .map(|entry| match entry.metadata() {
                Ok(meta) if meta.is_dir() => walk(&entry.path()),
                Ok(meta) => meta.len(),
                Err(_) => 0,
            })
            .sum()
    }
    walk(dir)
}

#[tokio::test]
async fn replay_chunk_payload_goes_to_the_blob_store_verbatim() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/{*path}", axum::routing::put(fake_r2_put))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_main_test_dir("replay-blob-put");
    let state = replay_blob_test_state(
        "maple_sk_test_replay_blob",
        "org_replay_blob",
        queue_dir.clone(),
    )
    .await;
    let state = with_replay_blob_store(state, format!("http://{addr}"));

    let events = r#"[{"type":2,"timestamp":1}]"#;
    let gzipped = gzip_bytes(events);
    handle_replay_blob_inner(
        &state,
        &replay_blob_headers("maple_sk_test_replay_blob", "sess_42", 7),
        gzipped.clone(),
    )
    .await
    .expect("blob upload should succeed");

    let captured = rx.recv().await.expect("the blob store should see a PUT");

    // Key scheme: bucket first, then the r{days}/v1/{org}/{session}/{seq}.json.gz
    // the API side reconstructs from the ClickHouse row; no policy stamps 30 days.
    assert_eq!(
        captured.path,
        "replays/r30/v1/org_replay_blob/sess_42/00000007.json.gz"
    );
    // Stored verbatim — not re-gzipped, not the decompressed text. A
    // recompression here would silently double ingest CPU and break the
    // Content-Encoding contract the reader depends on.
    assert_eq!(captured.body, gzipped.to_vec());
    assert_eq!(captured.content_type, "application/json");
    assert_eq!(captured.content_encoding, "gzip");
    assert!(
        captured
            .authorization
            .starts_with("AWS4-HMAC-SHA256 Credential=test-access-key/"),
        "expected a SigV4 authorization header, got {:?}",
        captured.authorization
    );
    assert!(captured.authorization.contains("/auto/s3/aws4_request"));

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_failed_blob_upload_rejects_the_chunk_and_enqueues_no_row() {
    // The orphan-prevention invariant. A row whose payload never landed is
    // an unplayable gap in a session that still lists as recorded; the SDK
    // does not retry, so the only safe failure is to drop the chunk whole.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new().route("/{*path}", axum::routing::put(always_500));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_main_test_dir("replay-blob-fail");
    let state = replay_blob_test_state(
        "maple_sk_test_replay_fail",
        "org_replay_fail",
        queue_dir.clone(),
    )
    .await;
    let state = with_replay_blob_store(state, format!("http://{addr}"));

    let before = queue_dir_bytes(&queue_dir);
    let error = handle_replay_blob_inner(
        &state,
        &replay_blob_headers("maple_sk_test_replay_fail", "sess_fail", 1),
        gzip_bytes(r#"[{"type":2,"timestamp":1}]"#),
    )
    .await
    .expect_err("a blob store 500 must reject the chunk");

    assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        queue_dir_bytes(&queue_dir),
        before,
        "no index row may be committed when the payload was not stored"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn replay_chunks_stay_inline_when_no_blob_store_is_configured() {
    // The self-hosted / BYO-ClickHouse path, and the pre-cutover managed
    // path: unset credentials must behave exactly as before.
    let queue_dir = unique_main_test_dir("replay-blob-inline");
    let state = replay_blob_test_state(
        "maple_sk_test_replay_inline",
        "org_replay_inline",
        queue_dir.clone(),
    )
    .await;
    assert!(state.replay_blob_store.is_none());

    let before = queue_dir_bytes(&queue_dir);
    handle_replay_blob_inner(
        &state,
        &replay_blob_headers("maple_sk_test_replay_inline", "sess_inline", 0),
        gzip_bytes(r#"[{"type":2,"timestamp":1}]"#),
    )
    .await
    .expect("the inline path should accept the chunk");

    assert!(
        queue_dir_bytes(&queue_dir) > before,
        "the inline path must still enqueue a row carrying the payload"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn replay_blob_marks_only_exhausted_sessions() {
    let (raw_key, org_id) = ("maple_sk_test_replay_limit", "org_replay_limit");
    let queue_dir = unique_main_test_dir("replay-blob-limit");
    let mut state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
    state.config.max_decoded_body_bytes = 128;
    state.replay_session_budget = ReplaySessionBudget::new(1);
    let state = Arc::new(state);
    let post = |seq, body: Bytes| {
        handle_replay_blob(
            State(state.clone()),
            replay_blob_headers(raw_key, "sess_limit", seq),
            body.into(),
        )
    };

    let large = post(0, gzip_bytes(&"a".repeat(256))).await;
    assert_eq!(large.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(!large.headers().contains_key(REPLAY_EXHAUSTED));

    // The small chunk fits, crosses the session budget, and ends the recording.
    let small = gzip_bytes(r#"[{"type":2,"timestamp":1}]"#);
    assert_eq!(post(1, small.clone()).await.status(), StatusCode::OK);
    let exhausted = post(2, small).await;
    assert_eq!(exhausted.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(exhausted.headers()[REPLAY_EXHAUSTED], "1");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn replay_blob_gzip_bomb_is_refused_before_upload_and_budget() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/{*path}", axum::routing::put(fake_r2_put))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let (raw_key, org_id) = ("maple_sk_test_replay_bomb", "org_replay_bomb");
    let queue_dir = unique_main_test_dir("replay-blob-bomb");
    let state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
    let mut state = with_replay_blob_store(state, format!("http://{addr}"));
    state.config.max_decoded_body_bytes = 1024 * 1024;

    let bomb = gzip_bytes(&"a".repeat(4 * 1024 * 1024));
    assert!(bomb.len() < 64 * 1024, "fixture should compress well");
    let error =
        handle_replay_blob_inner(&state, &replay_blob_headers(raw_key, "sess_bomb", 0), bomb)
            .await
            .expect_err("a chunk inflating past the decoded limit must be refused");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(rx.try_recv().is_err(), "a refused chunk must not be stored");
    assert_eq!(
        state
            .replay_session_budget
            .add(org_id, "sess_bomb", 0)
            .await,
        0,
        "a refused chunk must not be charged to the session"
    );

    handle_replay_blob_inner(
        &state,
        &replay_blob_headers(raw_key, "sess_bomb", 1),
        gzip_bytes(r#"[{"type":2,"timestamp":1}]"#),
    )
    .await
    .expect("a normal chunk is still accepted");

    // A trailer that understates the stream does not get more inflated than it reserved.
    let mut understated = gzip_bytes(&"a".repeat(64 * 1024)).to_vec();
    let trailer = understated.len() - 4;
    understated[trailer..].copy_from_slice(&8_u32.to_le_bytes());
    let error = handle_replay_blob_inner(
        &state,
        &replay_blob_headers(raw_key, "sess_bomb", 3),
        Bytes::from(understated),
    )
    .await
    .expect_err("a chunk inflating past its declared size must be refused");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);

    // A chunk the shared decode memory cannot hold right now is shed, not inflated.
    let mut others = state.decode_memory.reservation();
    assert!(others.try_add(state.decode_memory.total_bytes()));
    let shed = handle_replay_blob_inner(
        &state,
        &replay_blob_headers(raw_key, "sess_bomb", 2),
        gzip_bytes(r#"[{"type":2,"timestamp":2}]"#),
    )
    .await
    .expect_err("a chunk must be shed while decode memory is full");
    assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
    drop(others);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    assert!(rx.recv().await.is_some(), "the normal chunk is stored");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn replay_routes_refuse_a_denied_org_before_storing_anything() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/{*path}", axum::routing::put(fake_r2_put))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_main_test_dir("replay-denied");
    let store = Arc::new(FakeKeyStore::default());
    let (denied, allowed) = (
        "maple_sk_test_replay_denied",
        "maple_sk_test_replay_allowed",
    );
    for (raw_key, org_id) in [
        (denied, "org_replay_denied"),
        (allowed, "org_replay_allowed"),
    ] {
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org_id.to_owned(),
                self_managed: true,
                clickhouse_ready: true,
            },
        );
    }
    let state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    let state = with_autumn_denying(state, "org_replay_denied").await;
    let state = with_replay_blob_store(state, format!("http://{addr}"));
    let chunk = || gzip_bytes(r#"[{"type":2,"timestamp":1}]"#);

    let before = queue_dir_bytes(&queue_dir);
    let error = handle_replay_blob_inner(
        &state,
        &replay_blob_headers(denied, "sess_denied", 3),
        chunk(),
    )
    .await
    .expect_err("a denied org's replay chunk must be refused");
    assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);

    // A continuation row (no billable session start) is refused too.
    let error = handle_replay_meta_inner(
        &state,
        &bearer_headers(denied),
        Bytes::from_static(br#"{"session_id":"sess_denied","version":2,"billable_start":0}"#),
    )
    .await
    .expect_err("a denied org's session metadata must be refused");
    assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);

    assert!(rx.try_recv().is_err(), "nothing may reach the blob store");
    assert_eq!(
        queue_dir_bytes(&queue_dir),
        before,
        "nothing may be enqueued"
    );

    handle_replay_blob_inner(
        &state,
        &replay_blob_headers(allowed, "sess_ok", 0),
        chunk(),
    )
    .await
    .expect("an allowed org's chunk is accepted");
    assert!(rx.recv().await.is_some(), "the allowed chunk is stored");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn inline_replay_and_otlp_refuse_gzip_bombs() {
    let queue_dir = unique_main_test_dir("inline-bomb");
    let (raw_key, org_id) = ("maple_sk_test_inline_bomb", "org_inline_bomb");
    let mut state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
    state.config.max_decoded_body_bytes = 1024 * 1024;
    let bomb = || gzip_bytes(&"a".repeat(4 * 1024 * 1024));

    let error = handle_replay_blob_inner(
        &state,
        &replay_blob_headers(raw_key, "sess_inline_bomb", 0),
        bomb(),
    )
    .await
    .expect_err("inline replay must refuse a gzip bomb");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);

    let mut headers = test_headers(raw_key);
    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    let (error, error_kind) = handle_signal_inner(&state, &headers, bomb(), Ingress::Otlp(Signal::Logs))
        .await
        .expect_err("OTLP must refuse a gzip bomb");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(error_kind, "payload_too_large");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn replay_text_gunzip_is_bounded_and_keeps_utf8_rejection() {
    let events = r#"[{"type":2,"timestamp":1}]"#;
    assert_eq!(
        gunzip_replay_text(&gzip_bytes(events), events.len()).unwrap(),
        events
    );
    assert!(matches!(
        gunzip_replay_text(&gzip_bytes(events), events.len() - 1),
        Err(GunzipError::TooLarge)
    ));

    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&[0xff, 0xfe]).unwrap();
    let not_utf8 = encoder.finish().unwrap();
    match gunzip_replay_text(&not_utf8, 1024) {
        Err(GunzipError::Invalid(error)) => {
            assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        }
        other => panic!("expected an invalid-data error, got {other:?}"),
    }
}

#[test]
fn decompressed_len_matches_read_to_string_and_rejects_garbage() {
    // `byte_size` is a published API field and the input to the per-session
    // budget, both denominated in decompressed bytes — the streaming counter
    // must not quietly redefine it as compressed bytes.
    for payload in [
        "[]",
        r#"[{"type":2,"timestamp":1}]"#,
        &"x".repeat(256 * 1024),
    ] {
        let gzipped = gzip_bytes(payload);
        assert_eq!(
            decompressed_len(&gzipped).expect("valid gzip should decode"),
            payload.len() as u64,
            "byte count drifted for a {}-byte payload",
            payload.len()
        );
    }

    let error = decompressed_len(b"not gzip at all")
        .expect_err("malformed gzip must still be rejected");
    let rejection = replay_gunzip_rejection(&HeaderMap::new(), b"not gzip at all", &error);
    assert_eq!(rejection.status, StatusCode::BAD_REQUEST);
    assert!(
        rejection
            .message
            .starts_with("failed to gunzip replay chunk: "),
        "message must keep the stable fingerprint prefix, got {:?}",
        rejection.message
    );
    // Never a gzip stream: a caller-side rejection, no telemetry lost.
    assert_eq!(rejection.error_kind(), "malformed_body");
    assert_eq!(
        otel_status_for_rejection(rejection.status.as_u16(), rejection.error_kind()),
        "Ok"
    );

    // The crawler signatures seen in production: a valid zero-MTIME header
    // missing the `8b`, and a body that stops after the magic bytes.
    // Plus a right-magic header with an unknown compression method, and one
    // with a reserved flag bit set: neither is a stream deflate ever wrote.
    for body in [
        &b"\x1f\x08\x00\x00\x00\x00\x00\x00\x03\xec\xbd\x89\x28\x2b\x1c\x39\x00\x00\x00\x00"[..],
        &b"\x1f\x8b\x08"[..],
        &b"\x1f\x8b\x07\x00\x00\x00\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"[..],
        &b"\x1f\x8b\x08\x80\x00\x00\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"[..],
    ] {
        let error = decompressed_len(body).expect_err("crawler body must be rejected");
        let rejection = replay_gunzip_rejection(&HeaderMap::new(), body, &error);
        assert_eq!(rejection.error_kind(), "malformed_body", "{:?}", body);
    }

    // A real stream cut short is a recording chunk we lost: still an `Error`.
    use std::io::Write as _;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&vec![b'x'; 4096]).unwrap();
    let gzipped = encoder.finish().unwrap();
    let truncated = &gzipped[..gzipped.len() / 2];
    let error = decompressed_len(truncated).expect_err("truncated gzip must be rejected");
    let rejection = replay_gunzip_rejection(&HeaderMap::new(), truncated, &error);
    assert_eq!(rejection.error_kind(), "bad_request");
    assert_eq!(
        otel_status_for_rejection(rejection.status.as_u16(), rejection.error_kind()),
        "Error"
    );
}

#[test]
fn replay_gunzip_rejection_keeps_body_bytes_out_of_the_message() {
    // The message is the error fingerprint. Diagnostics (hex prefix,
    // content-type) go on the span so one cause stays one issue.
    let error = decompressed_len(b"[{\"type\":4}]").expect_err("json is not gzip");
    let mut headers = HeaderMap::new();
    headers.insert("content-type", "application/octet-stream".parse().unwrap());
    let rejection = replay_gunzip_rejection(&headers, b"[{\"type\":4}]", &error);
    assert!(!rejection.message.contains("5b7b"), "{}", rejection.message);
    assert!(
        !rejection.message.contains("octet-stream"),
        "{}",
        rejection.message
    );
    assert_eq!(hex_prefix(b"\x1f\x8b\x08\x00", 16), "1f8b0800");
    assert_eq!(hex_prefix(b"[{", 1), "5b");
    assert_eq!(truncate_chars("héllo", 2), "hé");
    assert_eq!(truncate_chars("ab", 5), "ab");
}
