use super::*;
use maple_ingest::clickhouse_insert_mappings::SCHEMA_VERSION as CLICKHOUSE_SCHEMA_VERSION;

use crate::key_store::GCP_CONNECTORS_TABLE;
use crate::resolvers::GCP_SETUP_REPORTS_PER_WINDOW;

/// One org with three connectors: `gcp_conn_1`, `gcp_conn_off` whose log
/// forwarding is turned off, both set up by an earlier script that put the
/// secret in the push URL, and `GCP_SIGNED_CONNECTOR`, set up with
/// Terraform and never reported on, whose pushes Pub/Sub signs.
async fn gcp_logpush_state(
    name: &str,
    clickhouse_url: &str,
) -> (Arc<AppState>, Arc<FakeKeyStore>, PathBuf) {
    let queue_dir = unique_main_test_dir(name);
    let store = Arc::new(FakeKeyStore::default());
    for (connector_id, secret, logs_enabled, applied_logs_enabled) in [
        ("gcp_conn_1", "gcp-secret", true, Some(true)),
        ("gcp_conn_off", "gcp-secret-off", false, Some(true)),
        (GCP_SIGNED_CONNECTOR, "gcp-secret-signed", true, None),
    ] {
        store.insert_gcp_connector(
            connector_id,
            secret,
            GcpConnectorRow {
                org_id: "org_gcp".to_owned(),
                project_id: "acme-host".to_owned(),
                logs_enabled,
                applied_logs_enabled,
                self_managed: true,
                clickhouse_ready: true,
                source: None,
                org_retention: RetentionOverrides::default(),
            },
        );
    }
    store.insert_clickhouse_target(
        "org_gcp",
        ClickHouseTargetRow {
            ch_url: clickhouse_url.to_owned(),
            ch_user: "ingest".to_owned(),
            ch_password_ciphertext: None,
            ch_password_iv: None,
            ch_password_tag: None,
            ch_database: "maple".to_owned(),
            schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
        },
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_mins(1),
    )
    .await;
    (Arc::new(state), store, queue_dir)
}

const GCP_SIGNED_CONNECTOR: &str = "0a1b2c3d-4e5f-4071-8293-a4b5c6d7e8f9";
const GCP_SIGNED_ACCOUNT: &str =
    "maple-push-0a1b2c3d4e5f4071829@acme-host.iam.gserviceaccount.com";
const GCP_PUSH_TEST_KEY: &[u8] = include_bytes!("../testdata/gcp-push-test-key.pk8");

/// An ID token as Pub/Sub signs it for a push subscription's account.
fn gcp_push_token(email: &str, audience: &str) -> String {
    use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
    let now = current_time_millis() / 1000;
    let encode = |value: serde_json::Value| URL_SAFE_NO_PAD.encode(value.to_string());
    let signed = format!(
        "{}.{}",
        encode(serde_json::json!({ "alg": "RS256", "kid": "key-1", "typ": "JWT" })),
        encode(serde_json::json!({
            "iss": "https://accounts.google.com",
            "aud": audience,
            "iat": now,
            "exp": now + 3600,
            "email": email,
            "email_verified": true,
        })),
    );
    let pair = RsaKeyPair::from_pkcs8(GCP_PUSH_TEST_KEY).unwrap();
    let mut signature = vec![0; pair.public().modulus_len()];
    pair.sign(
        &RSA_PKCS1_SHA256,
        &ring::rand::SystemRandom::new(),
        signed.as_bytes(),
        &mut signature,
    )
    .unwrap();
    format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
}

async fn gcp_signed_push(
    state: &Arc<AppState>,
    connector_id: &str,
    token: &str,
    body: &'static str,
) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
    );
    handle_gcp_logpush(
        State(Arc::clone(state)),
        Path(connector_id.to_owned()),
        Query(LogpushQuery { secret: None }),
        headers,
        axum::body::Body::from(Bytes::from_static(body.as_bytes())),
    )
    .await
}

#[tokio::test]
async fn gcp_logpush_accepts_a_push_signed_as_the_connectors_push_account() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-signed", &ch_url).await;
    let token = gcp_push_token(
        GCP_SIGNED_ACCOUNT,
        &format!("https://ingest.test/v1/logpush/gcp/{GCP_SIGNED_CONNECTOR}"),
    );

    for _ in 0..2 {
        let response =
            gcp_signed_push(&state, GCP_SIGNED_CONNECTOR, &token, GCP_LOG_ENTRY).await;
        assert_eq!(response.status(), StatusCode::OK);
        tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("the entry is stored")
            .expect("fake ClickHouse is running");
    }
    // Nothing reported on it before: the first push proves log forwarding
    // is set up, and only the first records it.
    assert_eq!(
        *store.gcp_setup_reports.lock().unwrap(),
        [(
            GCP_SIGNED_CONNECTOR.to_owned(),
            gcp_logging::SetupReport {
                logs: Some(true),
                metrics: None
            }
        )]
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_refuses_a_token_for_another_account_or_connector() {
    let (state, store, queue_dir) =
        gcp_logpush_state("gcp-logpush-signed-refused", "http://127.0.0.1:1").await;
    let audience = format!("https://ingest.test/v1/logpush/gcp/{GCP_SIGNED_CONNECTOR}");

    for (case, connector_id, token) in [
        (
            "the same name in another project",
            GCP_SIGNED_CONNECTOR,
            gcp_push_token(
                "maple-push-0a1b2c3d4e5f4071829@attacker.iam.gserviceaccount.com",
                &audience,
            ),
        ),
        (
            "a token for another connector's endpoint",
            GCP_SIGNED_CONNECTOR,
            gcp_push_token(
                GCP_SIGNED_ACCOUNT,
                "https://ingest.test/v1/logpush/gcp/gcp_conn_1",
            ),
        ),
        (
            "another connector's endpoint with this token",
            "gcp_conn_1",
            gcp_push_token(GCP_SIGNED_ACCOUNT, &audience),
        ),
        (
            "not a token",
            GCP_SIGNED_CONNECTOR,
            "gcp-secret-signed".to_owned(),
        ),
    ] {
        let response = gcp_signed_push(&state, connector_id, &token, GCP_LOG_ENTRY).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{case}");
    }
    assert!(store.gcp_setup_reports.lock().unwrap().is_empty());

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_rejects_bad_credentials() {
    let (state, _store, queue_dir) =
        gcp_logpush_state("gcp-logpush-auth", "http://127.0.0.1:1").await;

    for (case, connector_id, secret) in [
        ("missing secret", "gcp_conn_1", None),
        ("wrong secret", "gcp_conn_1", Some("wrong-secret")),
        ("unknown connector", "gcp_conn_unknown", Some("gcp-secret")),
        ("malformed id", "not/a connector id", Some("gcp-secret")),
    ] {
        let response = gcp_push(&state, connector_id, secret, GCP_LOG_ENTRY).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{case}");
    }

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_stores_a_log_entry_and_acks_a_poison_payload() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-accept", &ch_url).await;

    let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(accepted.status(), StatusCode::OK);
    let stored = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
        .await
        .expect("the entry should reach the org's ClickHouse")
        .expect("ClickHouse channel should stay open");
    assert!(stored.query.starts_with("INSERT INTO logs"));
    assert!(stored.body.contains("cache miss"), "{}", stored.body);
    assert!(
        stored.body.contains(r#""service_name":"checkout""#),
        "{}",
        stored.body
    );
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 1);
    assert!(store.connector_failures.lock().unwrap().is_empty());

    // The wrapped Pub/Sub envelope can never parse, and Pub/Sub redelivers
    // anything but an ack, so it is acked. Sent twice: the connector's
    // `last_error` write is throttled to one.
    for _ in 0..2 {
        let poison = gcp_push(
            &state,
            "gcp_conn_1",
            Some("gcp-secret"),
            r#"{"message":{"data":"e30=","messageId":"1"},"subscription":"s"}"#,
        )
        .await;
        assert_eq!(poison.status(), StatusCode::OK);
    }
    assert_eq!(
        *store.connector_failures.lock().unwrap(),
        [(
            GCP_CONNECTORS_TABLE,
            gcp_logging::NOT_A_LOG_ENTRY.to_owned()
        )]
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
            .await
            .is_err(),
        "a poison payload must not be stored"
    );

    // The next accepted entry is recorded at once and clears the error,
    // although a success was already written within the interval.
    let again = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(again.status(), StatusCode::OK);
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 2);

    drop(std::fs::remove_dir_all(queue_dir));
}

const GCP_AUDIT_ENTRY: &str = r#"{"logName":"projects/acme-prod/logs/cloudaudit.googleapis.com%2Factivity","insertId":"abc123","timestamp":"2026-10-09T10:00:00Z","resource":{"type":"service_account","labels":{"project_id":"acme-prod"}},"protoPayload":{"serviceName":"iam.googleapis.com","methodName":"google.iam.admin.v1.CreateServiceAccountKey","authenticationInfo":{"principalEmail":"ada@acme.test"}}}"#;

// An Admin Activity entry names a person and what they changed. It goes to
// the audit trail, which only admins read, and never to the org's logs.
#[tokio::test]
async fn gcp_logpush_stores_an_audit_entry_in_the_audit_trail_and_not_as_a_log() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (mut state, store, queue_dir) = gcp_logpush_state("gcp-logpush-audit", &ch_url).await;
    let mut imports = store_audit_trail(
        Arc::get_mut(&mut state).expect("the state is not shared yet"),
        &queue_dir,
    )
    .await;

    let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_AUDIT_ENTRY).await;

    assert_eq!(accepted.status(), StatusCode::OK);
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 1);
    let (datasource, rows) = tokio::time::timeout(Duration::from_secs(2), imports.recv())
        .await
        .expect("the entry should reach Tinybird")
        .expect("the Tinybird channel should stay open");
    assert_eq!(datasource, "audit_trail_events");
    let row: serde_json::Value = serde_json::from_str(rows.trim()).expect("one NDJSON row");
    assert_eq!(
        (
            row["OrgId"].as_str(),
            row["ProviderEventId"].as_str(),
            row["ActorEmail"].as_str()
        ),
        (Some("org_gcp"), Some("abc123"), Some("ada@acme.test"))
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(200), ch_rx.recv())
            .await
            .is_err(),
        "an audit entry must not be written to the org's logs"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

// A gateway that only forwards has no audit trail table, and one where the
// trail is not turned on does not write to it: there the entry stays a log.
#[tokio::test]
async fn gcp_logpush_keeps_an_audit_entry_as_a_log_where_the_gateway_only_forwards() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, _store, queue_dir) = gcp_logpush_state("gcp-logpush-audit-fwd", &ch_url).await;

    let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_AUDIT_ENTRY).await;

    assert_eq!(accepted.status(), StatusCode::OK);
    let stored = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
        .await
        .expect("the entry should reach the org's ClickHouse")
        .expect("ClickHouse channel should stay open");
    assert!(stored.query.starts_with("INSERT INTO logs"));
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_acks_an_entry_past_the_rule_scan_budget() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (mut state, store, queue_dir) = gcp_logpush_state("gcp-logpush-scan", &ch_url).await;
    store.set_ingest_rules("org_gcp", &[mask_emails_rule()]);
    Arc::get_mut(&mut state).expect("the state is not shared yet").ingest_rule_resolver =
        IngestRuleResolver::new(Arc::<FakeKeyStore>::clone(&store), true, Duration::from_secs(30), 16)
            .with_scan_budget(1);

    // Redelivery would be refused the same way, so it is acked, and nothing is stored.
    let refused = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(refused.status(), StatusCode::OK);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
            .await
            .is_err(),
        "an unscanned entry must not be stored"
    );
    assert_eq!(
        *store.connector_failures.lock().unwrap(),
        [(GCP_CONNECTORS_TABLE, gcp_logging::RULES_SCAN_BUDGET.to_owned())]
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_acks_and_drops_while_log_forwarding_is_off() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-off", &ch_url).await;

    // Acked: a non-2xx would have Pub/Sub redeliver the entry for the
    // subscription's whole retention.
    let dropped = gcp_push(
        &state,
        "gcp_conn_off",
        Some("gcp-secret-off"),
        GCP_LOG_ENTRY,
    )
    .await;
    assert_eq!(dropped.status(), StatusCode::OK);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
            .await
            .is_err(),
        "nothing may be stored while log forwarding is off"
    );
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);
    assert!(store.connector_failures.lock().unwrap().is_empty());

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_records_a_setup_report_and_stores_nothing() {
    const LOGS_ON: &str = r#"{"logName":"projects/p/logs/maple-setup","timestamp":"2026-10-09T10:00:00Z","jsonPayload":{"logs":true}}"#;
    const LOGS_OFF: &str = r#"{"logName":"projects/p/logs/maple-setup","timestamp":"2026-10-09T10:00:00Z","jsonPayload":{"logs":false,"metrics":true}}"#;
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-report", &ch_url).await;

    // Through the topic of a connector that forwards logs, and straight
    // from the script of one whose log forwarding is off.
    for (connector_id, secret, body) in [
        ("gcp_conn_1", "gcp-secret", LOGS_ON),
        ("gcp_conn_off", "gcp-secret-off", LOGS_OFF),
    ] {
        let response = gcp_push(&state, connector_id, Some(secret), body).await;
        assert_eq!(response.status(), StatusCode::OK, "{connector_id}");
    }
    // Another connector's secret reports for nobody.
    let forged = gcp_push(&state, "gcp_conn_off", Some("gcp-secret"), LOGS_ON).await;
    assert_eq!(forged.status(), StatusCode::UNAUTHORIZED);

    assert_eq!(
        *store.gcp_setup_reports.lock().unwrap(),
        [
            (
                "gcp_conn_1".to_owned(),
                gcp_logging::SetupReport {
                    logs: Some(true),
                    metrics: None
                }
            ),
            (
                "gcp_conn_off".to_owned(),
                gcp_logging::SetupReport {
                    logs: Some(false),
                    metrics: Some(true)
                }
            ),
        ]
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
            .await
            .is_err(),
        "a setup report must not be stored as a log"
    );
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);
    assert!(store.connector_failures.lock().unwrap().is_empty());

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_refuses_pushes_over_the_org_gcp_in_flight_cap() {
    let (ch_url, _ch_rx) = spawn_fake_clickhouse().await;
    let (state, _store, queue_dir) = gcp_logpush_state("gcp-logpush-cap", &ch_url).await;

    // Every GCP slot of the org taken by pushes still in progress.
    let held: Vec<_> = (0..state.config.gcp_org_max_in_flight)
        .map(|_| state.gcp_inflight_limiter.try_acquire("org_gcp").unwrap())
        .collect();
    let refused = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    // The org's other ingest keeps its own slots.
    assert!(state.org_inflight_limiter.try_acquire("org_gcp").is_some());

    drop(held);
    let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(accepted.status(), StatusCode::OK);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_logpush_refuses_setup_reports_past_the_window_limit() {
    const REPORT: &str = r#"{"logName":"projects/p/logs/maple-setup","timestamp":"2026-10-09T10:00:00Z","jsonPayload":{"logs":true}}"#;
    let (state, store, queue_dir) =
        gcp_logpush_state("gcp-logpush-report-limit", "http://127.0.0.1:1").await;

    for _ in 0..GCP_SETUP_REPORTS_PER_WINDOW {
        let response = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), REPORT).await;
        assert_eq!(response.status(), StatusCode::OK);
    }
    let refused = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), REPORT).await;
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    // The limit is per connector.
    let other = gcp_push(&state, "gcp_conn_off", Some("gcp-secret-off"), REPORT).await;
    assert_eq!(other.status(), StatusCode::OK);

    assert_eq!(
        store.gcp_setup_reports.lock().unwrap().len(),
        GCP_SETUP_REPORTS_PER_WINDOW as usize + 1
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn gcp_connectors_carry_their_integration_source_when_it_exists() {
    let (state, store, queue_dir) =
        gcp_logpush_state("gcp-integration-source", "http://127.0.0.1:1").await;
    store.insert_source_row("org_gcp", INTEGRATION_SOURCE_UUID, "integration");
    store.link_connector_source("gcp_conn_1", INTEGRATION_SOURCE_UUID);
    // A `source_id` naming another org's source joins nothing.
    store.insert_source_row("org_other", DEFAULT_SOURCE_UUID, "integration");
    store.link_connector_source("gcp_conn_off", DEFAULT_SOURCE_UUID);

    let with_source = state
        .gcp_resolver
        .resolve_connector("gcp_conn_1", "gcp-secret")
        .await
        .unwrap()
        .expect("connector resolves");
    assert_eq!(
        with_source.key.source_public_id(),
        Some(public_id(INTEGRATION_SOURCE_UUID).as_str())
    );
    assert!(!with_source.key.accepts_source_claims());
    let without = state
        .gcp_resolver
        .resolve_connector("gcp_conn_off", "gcp-secret-off")
        .await
        .unwrap()
        .expect("connector resolves");
    assert_eq!(without.key.source_public_id(), None);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn gcp_logpush_acks_and_drops_while_the_integration_source_is_paused() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-paused", &ch_url).await;
    store.insert_source_row("org_gcp", INTEGRATION_SOURCE_UUID, "integration");
    store.link_connector_source("gcp_conn_1", INTEGRATION_SOURCE_UUID);
    store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);

    let dropped = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(dropped.status(), StatusCode::OK);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), ch_rx.recv())
            .await
            .is_err(),
        "nothing may be stored while the source is paused"
    );
    assert!(recorded_key_uses(&store).await.is_empty());

    drop(std::fs::remove_dir_all(queue_dir));
}

const GCP_EMAIL_LOG_ENTRY: &str = r#"{
        "logName": "projects/my-project/logs/run.googleapis.com%2Fstdout",
        "insertId": "insert-2",
        "timestamp": "2025-03-07T12:34:56.123456789Z",
        "severity": "WARNING",
        "textPayload": "password reset for jane@example.com",
        "resource": {
            "type": "cloud_run_revision",
            "labels": {
                "project_id": "my-project",
                "service_name": "checkout",
                "revision_name": "checkout-00042-abc",
                "location": "europe-west4"
            }
        }
    }"#;

/// `gcp_logpush_state` with ingest rules on, before it is shared.
async fn gcp_rules_state(
    name: &str,
    clickhouse_url: &str,
    rules: &[serde_json::Value],
) -> (AppState, Arc<FakeKeyStore>, PathBuf) {
    let (state, store, queue_dir) = gcp_logpush_state(name, clickhouse_url).await;
    let Ok(state) = Arc::try_unwrap(state) else {
        panic!("the GCP test state is not shared yet");
    };
    store.set_ingest_rules("org_gcp", rules);
    let state = with_ingest_rules(state, &store);
    (state, store, queue_dir)
}

#[tokio::test]
async fn stored_rows_hold_the_redacted_value_never_the_raw_one() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, _store, queue_dir) =
        gcp_rules_state("rules-gcp-redact", &ch_url, &[mask_emails_rule()]).await;
    let state = Arc::new(state);

    let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_EMAIL_LOG_ENTRY).await;
    assert_eq!(accepted.status(), StatusCode::OK);
    let stored = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
        .await
        .expect("the entry should reach the org's ClickHouse")
        .expect("ClickHouse channel should stay open");
    assert!(stored.query.starts_with("INSERT INTO logs"));
    assert!(stored.body.contains("password reset for [REDACTED:email]"), "{}", stored.body);
    assert!(!stored.body.contains("jane@example.com"), "{}", stored.body);

    drop(std::fs::remove_dir_all(&queue_dir));
}
