use super::*;
use crate::audit_trail_ingest::{
    audit_trail_rate_gate, handle_vercel_audit_trail_inner, AUDIT_TRAIL_MAX_DECODED_BYTES,
    AUDIT_TRAIL_MAX_EVENTS,
};
use crate::enrichment::SOURCE_ID_HEADER;

const VERCEL_AUDIT_DELIVERY: &str = concat!(
    r#"{"id":"evt_1","teamId":"team_1","action":"project.created","timestamp":1700000000000,"actor":{"type":"user","id":"usr_1"}}"#,
    "\n",
    r#"{"id":"evt_2","teamId":"team_1","timestamp":1700000000000}"#,
    "\n",
);

/// The Vercel connection's source in the fixtures, as its uuid and as the
/// public id a drain names in `x-maple-source-id`.
const AUDIT_SOURCE_UUID: &str = "0f8e6c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
const AUDIT_SOURCE_ID: &str = "src_aXunrkWtzvXSkw9Z2smcft";

/// An org with a private key and a Vercel connection whose source is
/// `AUDIT_SOURCE_ID`, on a gateway that stores the audit trail.
async fn audit_trail_test_state(
    raw_key: &str,
    org_id: &str,
    queue_dir: PathBuf,
) -> (AppState, Arc<FakeKeyStore>, TinybirdImports) {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: org_id.to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.insert_source_row(org_id, AUDIT_SOURCE_UUID, "integration");
    let mut state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    let imports = store_audit_trail(&mut state, &queue_dir).await;
    (state, store, imports)
}

/// The headers of the drain Maple creates: the key and the connection's source.
fn vercel_drain_headers(raw_key: &str, source_id: &str) -> HeaderMap {
    let mut headers = bearer_headers(raw_key);
    headers.insert(SOURCE_ID_HEADER, source_id.parse().unwrap());
    headers
}

async fn vercel_audit_delivery(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<usize, ApiError> {
    handle_vercel_audit_trail_inner(
        state,
        headers,
        Bytes::from_static(VERCEL_AUDIT_DELIVERY.as_bytes()),
    )
    .await
}

async fn nothing_reaches_the_audit_trail(imports: &mut TinybirdImports) -> bool {
    tokio::time::timeout(Duration::from_millis(200), imports.recv())
        .await
        .is_err()
}

#[tokio::test]
async fn vercel_audit_drain_stores_each_event_that_names_an_action() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail");
    let (state, _store, mut imports) =
        audit_trail_test_state("maple_sk_test_audit", "org_audit", queue_dir.clone()).await;

    let accepted = vercel_audit_delivery(
        &state,
        &vercel_drain_headers("maple_sk_test_audit", AUDIT_SOURCE_ID),
    )
    .await
    .expect("the drain's delivery should be accepted");

    // The second event names no action: there is nothing to say happened.
    assert_eq!(accepted, 1);
    let (datasource, rows) = tokio::time::timeout(Duration::from_secs(2), imports.recv())
        .await
        .expect("the event should reach Tinybird")
        .expect("the Tinybird channel should stay open");
    assert_eq!(datasource, "audit_trail_events");
    let row: serde_json::Value = serde_json::from_str(rows.trim()).expect("one NDJSON row");
    assert_eq!(
        (
            row["OrgId"].as_str(),
            row["ProviderEventId"].as_str(),
            row["Action"].as_str()
        ),
        (Some("org_audit"), Some("evt_1"), Some("project.created"))
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

// The integration's health reads its own source's last use; the key's default
// source has nothing to say about whether the audit drain delivers.
#[tokio::test]
async fn vercel_audit_drain_records_use_of_the_integrations_source() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail-source-use");
    let (state, store, _imports) =
        audit_trail_test_state("maple_sk_test_use", "org_use", queue_dir.clone()).await;

    vercel_audit_delivery(
        &state,
        &vercel_drain_headers("maple_sk_test_use", AUDIT_SOURCE_ID),
    )
    .await
    .expect("the drain's delivery should be accepted");

    for _ in 0..50 {
        if !store.source_uses.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        *store.source_uses.lock().unwrap(),
        vec![AUDIT_SOURCE_UUID.to_owned()]
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

// The drain Maple creates sends the private key and names the connection's
// source. Any other sender could write the org an audit event it made up.
#[tokio::test]
async fn vercel_audit_drain_refuses_a_sender_that_is_not_the_orgs_drain() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail-senders");
    let (state, store, mut imports) =
        audit_trail_test_state("maple_sk_test_senders", "org_senders", queue_dir.clone()).await;
    // The public key ships in browser bundles.
    let public_hash = hash_ingest_key("maple_pk_test_senders", "test-hmac-key").unwrap();
    store.keys.lock().unwrap().insert(
        (public_hash, "public_key_hash"),
        KeyRow {
            org_id: "org_senders".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    // A log shipper's token: allowed to send logs, and nothing else.
    let token = "maple_src_audit_senders_0000000000000000000000";
    store.insert_source(
        token,
        source_row(
            "org_senders",
            source_config(Some(r#"["logs"]"#), None, "[]"),
        ),
    );
    // Another org's integration source, named by this org's key.
    let foreign = "5b8f2c1e-7a55-4c0e-9a3b-0d2c7e5b9a11";
    store.insert_source_row("org_other", foreign, "integration");
    let foreign_id = sources::public_source_id(foreign).expect("a uuid has a public id");

    for (sender, headers) in [
        (
            "the public key",
            vercel_drain_headers("maple_pk_test_senders", AUDIT_SOURCE_ID),
        ),
        (
            "a source token",
            vercel_drain_headers(token, AUDIT_SOURCE_ID),
        ),
        (
            "the private key naming no source",
            bearer_headers("maple_sk_test_senders"),
        ),
        (
            "the private key naming another org's source",
            vercel_drain_headers("maple_sk_test_senders", &foreign_id),
        ),
    ] {
        let refused = vercel_audit_delivery(&state, &headers)
            .await
            .expect_err(sender);
        assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{sender}");
    }
    assert!(nothing_reaches_the_audit_trail(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn vercel_audit_drain_acks_and_drops_while_the_integration_is_paused() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail-paused");
    let (state, store, mut imports) =
        audit_trail_test_state("maple_sk_test_paused", "org_paused", queue_dir.clone()).await;
    store.pause_source(AUDIT_SOURCE_UUID, current_time_millis() - 1000, None);

    let accepted = vercel_audit_delivery(
        &state,
        &vercel_drain_headers("maple_sk_test_paused", AUDIT_SOURCE_ID),
    )
    .await
    .expect("a paused source's delivery is acked");

    assert_eq!(accepted, 0);
    assert!(nothing_reaches_the_audit_trail(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// A store that cannot be asked has not said the sender is unknown: the drain
// must read as retryable, not as misconfigured.
#[tokio::test]
async fn vercel_audit_drain_asks_for_a_retry_while_its_source_cannot_be_checked() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail-store-down");
    let (state, store, mut imports) =
        audit_trail_test_state("maple_sk_test_down", "org_down", queue_dir.clone()).await;
    let headers = vercel_drain_headers("maple_sk_test_down", AUDIT_SOURCE_ID);
    store.source_errors.store(true, Ordering::Relaxed);

    let refused = vercel_audit_delivery(&state, &headers)
        .await
        .expect_err("an unchecked source must not be stored");
    assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(nothing_reaches_the_audit_trail(&mut imports).await);

    // The store back, the same delivery is taken.
    store.source_errors.store(false, Ordering::Relaxed);
    assert_eq!(vercel_audit_delivery(&state, &headers).await.ok(), Some(1));
    drop(std::fs::remove_dir_all(&queue_dir));
}

// A few hundred bytes of gzip can inflate into a body that parses into
// gigabytes; an audit delivery has no reason to be large.
#[tokio::test]
async fn vercel_audit_drain_refuses_a_delivery_that_inflates_past_its_limit() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail-bomb");
    let (state, _store, mut imports) =
        audit_trail_test_state("maple_sk_test_bomb", "org_bomb", queue_dir.clone()).await;
    let mut headers = vercel_drain_headers("maple_sk_test_bomb", AUDIT_SOURCE_ID);
    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    let body = gzip_bytes("[],".repeat(AUDIT_TRAIL_MAX_DECODED_BYTES / 2));

    let refused = handle_vercel_audit_trail_inner(&state, &headers, body)
        .await
        .expect_err("a delivery past the limit must be refused");

    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(nothing_reaches_the_audit_trail(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// Every event is a stored row whatever its size, so a small body of many
// events is refused on its count.
#[tokio::test]
async fn vercel_audit_drain_refuses_a_delivery_of_more_events_than_any_drain_sends() {
    let queue_dir = unique_main_test_dir("vercel-audit-trail-count");
    let (state, _store, mut imports) =
        audit_trail_test_state("maple_sk_test_count", "org_count", queue_dir.clone()).await;
    let headers = vercel_drain_headers("maple_sk_test_count", AUDIT_SOURCE_ID);
    let body = Bytes::from("{\"action\":\"a\"}\n".repeat(AUDIT_TRAIL_MAX_EVENTS + 1));
    assert!(body.len() < AUDIT_TRAIL_MAX_DECODED_BYTES);

    let refused = handle_vercel_audit_trail_inner(&state, &headers, body)
        .await
        .expect_err("a delivery past the event limit must be refused");

    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(nothing_reaches_the_audit_trail(&mut imports).await);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// Audit rows are not metered, so the rate is what bounds a sender.
#[tokio::test]
async fn an_orgs_audit_deliveries_are_refused_past_their_rate() {
    let queue_dir = unique_main_test_dir("audit-trail-rate");
    let (state, _store, _imports) =
        audit_trail_test_state("maple_sk_test_rate", "org_rate", queue_dir.clone()).await;

    assert!(audit_trail_rate_gate(&state, "org_rate", "gcp", 1)
        .await
        .is_ok());
    let refused = audit_trail_rate_gate(&state, "org_rate", "gcp", 1)
        .await
        .expect_err("a second delivery inside the second is past a rate of one");
    assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
    // Another org, and the same org's other provider, have their own allowance.
    assert!(audit_trail_rate_gate(&state, "org_other", "gcp", 1)
        .await
        .is_ok());
    assert!(audit_trail_rate_gate(&state, "org_rate", "vercel", 1)
        .await
        .is_ok());
    drop(std::fs::remove_dir_all(&queue_dir));
}
