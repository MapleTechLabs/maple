use super::*;
use crate::config::parse_blocked_ingest_keys;
use crate::credentials::{extract_ingest_key, MAX_INGEST_KEY_LEN};
use crate::grpc::resolve_grpc_ingest_key;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::{is_sentinel_token, SENTINEL_TOKEN};

#[test]
fn sentinel_token_matches_only_exact_literal() {
    assert!(is_sentinel_token("MAPLE_TEST"));
    assert!(!is_sentinel_token("maple_test"));
    assert!(!is_sentinel_token(" MAPLE_TEST"));
    assert!(!is_sentinel_token("MAPLE_TEST "));
    assert!(!is_sentinel_token("MAPLE_TEST_KEY"));
    assert!(!is_sentinel_token(""));
    assert!(!is_sentinel_token("maple_pk_123"));
}

#[test]
fn extract_ingest_key_ignores_a_value_longer_than_any_key() {
    let oversized = format!("maple_pk_{}", "a".repeat(MAX_INGEST_KEY_LEN));
    let mut bearer = HeaderMap::new();
    bearer.insert(AUTHORIZATION, format!("Bearer {oversized}").parse().unwrap());
    assert_eq!(extract_ingest_key(&bearer), None);
    let mut named = HeaderMap::new();
    named.insert("x-maple-ingest-key", oversized.parse().unwrap());
    assert_eq!(extract_ingest_key(&named), None);

    let longest = "k".repeat(MAX_INGEST_KEY_LEN);
    let mut accepted = HeaderMap::new();
    accepted.insert("x-maple-ingest-key", longest.parse().unwrap());
    assert_eq!(extract_ingest_key(&accepted), Some(longest));
}

#[test]
fn extract_ingest_key_returns_sentinel_literal_unchanged() {
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, "Bearer MAPLE_TEST".parse().unwrap());
    let token = extract_ingest_key(&headers).expect("token present");
    assert_eq!(token, SENTINEL_TOKEN);
    assert!(is_sentinel_token(&token));
}

#[tokio::test]
async fn blocked_key_is_refused_in_every_header_spelling() {
    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("blocked-key");
    let store = Arc::new(FakeKeyStore::default());
    let (blocked, allowed) = ("maple_sk_test_blocked", "maple_sk_test_allowed");
    for raw_key in [blocked, allowed] {
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_blocked_key".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
    }
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_millis(5),
    )
    .await;
    state.resolver.blocked_keys = Arc::new(parse_blocked_ingest_keys(Some(blocked)));

    let body = || Bytes::from(test_log_request("blocked").encode_to_vec());
    for (name, value) in [
        ("authorization", format!("Bearer {blocked}")),
        ("authorization", format!("bearer {blocked}")),
        ("authorization", format!("BEARER {blocked}")),
        ("authorization", format!("Bearer  {blocked}\t")),
        ("x-maple-ingest-key", format!(" {blocked} ")),
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(name, value.parse().unwrap());
        headers.insert(CONTENT_TYPE, "application/x-protobuf".parse().unwrap());
        let (error, _) = handle_signal_inner(&state, &headers, body(), Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("a blocked key must be refused");
        assert_eq!(error.status, StatusCode::UNAUTHORIZED, "{name}: {value:?}");
        let grpc = resolve_grpc_ingest_key(&state, &headers).await;
        assert!(
            matches!(&grpc, Err(status) if status.code() == tonic::Code::Unauthenticated),
            "gRPC must refuse a blocked key: {name}: {value:?}"
        );
    }

    let (response, ..) =
        handle_signal_inner(&state, &test_headers(allowed), body(), Ingress::Otlp(Signal::Logs))
            .await
            .expect("an unblocked key still ingests");
    assert_eq!(response.status(), StatusCode::OK);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn blocked_keys_parse_like_the_edge_rule() {
    let keys = parse_blocked_ingest_keys(Some(" maple_sk_a, ,maple_pk_b,"));
    assert_eq!(keys.len(), 2);
    assert!(keys.contains("maple_sk_a") && keys.contains("maple_pk_b"));
    assert!(parse_blocked_ingest_keys(None).is_empty());
}
