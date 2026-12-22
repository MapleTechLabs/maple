use super::*;
use crate::admission::KeyAdmission;
use crate::delivery::Received;
use crate::enrichment::ClaimOutcome;
use crate::grpc::{accept_grpc_decoded, grpc_otel_status_for_rejection};
use crate::key_store::ingest_rule_stats_upsert_sql;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::rules_gateway;

fn forwarded_bodies(request: &ExportLogsServiceRequest) -> Vec<String> {
    request
        .resource_logs
        .iter()
        .flat_map(|resource| &resource.scope_logs)
        .flat_map(|scope| &scope.log_records)
        .filter_map(|record| match record.body.as_ref()?.value.as_ref()? {
            any_value::Value::StringValue(text) => Some(text.clone()),
            _ => None,
        })
        .collect()
}

/// A forward-mode state for one private key whose org is `org`, plus its store.
async fn rules_forward_state(
    name: &str,
    raw_key: &str,
    org: &str,
    forward_url: String,
) -> (AppState, Arc<FakeKeyStore>, PathBuf) {
    let queue_dir = unique_main_test_dir(name);
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: org.to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    (state, store, queue_dir)
}

#[tokio::test]
async fn forwarded_logs_carry_redacted_values_only() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_forward";
    let (state, store, queue_dir) =
        rules_forward_state("rules-forward", raw_key, "org_rules_forward", forward_url).await;
    store.set_ingest_rules("org_rules_forward", &[mask_emails_rule()]);
    let state = with_ingest_rules(state, &store);

    let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
    let (response, ..) = handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
        .await
        .expect("accepted");
    assert_eq!(response.status(), StatusCode::OK);
    let forwarded = next_forwarded_logs(&mut forward_rx).await;
    assert_eq!(forwarded_bodies(&forwarded), ["login from [REDACTED:email]"]);

    // The counts reach the stats table on the next flush.
    state.ingest_rule_stats.flush(store.as_ref()).await;
    let rows = store.ingest_rule_stats.lock().unwrap().clone();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!((rows[0].rule_id.as_str(), rows[0].signal), ("rule_0", "logs"));
    assert_eq!((rows[0].counts.matched, rows[0].counts.redacted_values), (1, 1));

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_dropped_debug_log_is_not_forwarded_and_meters_nothing() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_drop";
    let (state, store, queue_dir) =
        rules_forward_state("rules-drop", raw_key, "org_rules_drop", forward_url).await;
    store.set_ingest_rules("org_rules_drop", &[drop_debug_logs_rule()]);
    let state = with_ingest_rules(state, &store);

    let body = log_request_at("noisy debug line", 5).encode_to_vec();
    let (response, item_count, _, metered) =
        handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
            .await
            .expect("a fully dropped batch is still acked");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!((item_count, metered), (0, 0));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "a dropped log must not be forwarded"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_partial_drop_meters_only_what_is_kept() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_partial";
    let (state, store, queue_dir) =
        rules_forward_state("rules-partial", raw_key, "org_rules_partial", forward_url).await;
    store.set_ingest_rules("org_rules_partial", &[drop_debug_logs_rule()]);
    let state = with_ingest_rules(state, &store);

    let mut request = log_request_at("kept info line", 9);
    let mut debug = request.resource_logs[0].scope_logs[0].log_records[0].clone();
    debug.severity_number = 5;
    debug.body = Some(AnyValue {
        value: Some(any_value::Value::StringValue("dropped debug line".to_owned())),
    });
    request.resource_logs[0].scope_logs[0].log_records.push(debug);
    let body = request.encode_to_vec();
    let received = body.len();
    let (_, item_count, _, metered) =
        handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
            .await
            .expect("accepted");
    assert_eq!(item_count, 1);
    assert!(metered > 0 && metered < received, "{metered} of {received}");
    let forwarded = next_forwarded_logs(&mut forward_rx).await;
    assert_eq!(forwarded_bodies(&forwarded), ["kept info line"]);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn disabled_ingest_rules_never_query_the_store() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_off";
    let (state, store, queue_dir) =
        rules_forward_state("rules-off", raw_key, "org_rules_off", forward_url).await;
    store.set_ingest_rules("org_rules_off", &[mask_emails_rule()]);
    // `test_app_state` builds its config with ingest rules turned off.

    let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
    let (_, _, _, metered) =
        handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body.clone()), Ingress::Otlp(Signal::Logs))
            .await
            .expect("accepted");
    assert_eq!(metered, body.len());
    let forwarded = next_forwarded_logs(&mut forward_rx).await;
    assert_eq!(forwarded_bodies(&forwarded), ["login from jane@example.com"]);
    assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_failed_rule_lookup_keeps_serving_the_last_good_rules() {
    let store = Arc::new(FakeKeyStore::default());
    store.set_ingest_rules("org_rules_lkg", &[mask_emails_rule(), drop_debug_logs_rule()]);
    let resolver = IngestRuleResolver::new(
        Arc::<FakeKeyStore>::clone(&store),
        true,
        Duration::from_secs(30),
        16,
    );
    let loaded = |rules: Result<Arc<rules_gateway::OrgRules>, rules_gateway::RulesUnavailable>| {
        rules.expect("rules resolve").compiled.len()
    };
    // Concurrent misses share one fetch.
    let (a, b, c) = tokio::join!(
        resolver.resolve_rules("org_rules_lkg"),
        resolver.resolve_rules("org_rules_lkg"),
        resolver.resolve_rules("org_rules_lkg"),
    );
    assert_eq!((loaded(a), loaded(b), loaded(c)), (2, 2, 2));
    assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 1);

    store.ingest_rule_errors.store(true, Ordering::Relaxed);
    resolver.expire("org_rules_lkg").await;
    assert_eq!(loaded(resolver.resolve_rules("org_rules_lkg").await), 2);
    assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 2);
    // Within the backoff the store is not asked again.
    assert_eq!(loaded(resolver.resolve_rules("org_rules_lkg").await), 2);
    assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 2);

    // An org never loaded has nothing safe to fall back on.
    assert!(resolver.resolve_rules("org_never_loaded").await.is_err());
}

#[tokio::test]
async fn a_rule_lookup_with_nothing_to_fall_back_on_refuses_with_a_retryable_503() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_closed";
    let (state, store, queue_dir) =
        rules_forward_state("rules-closed", raw_key, "org_rules_closed", forward_url).await;
    store.set_ingest_rules("org_rules_closed", &[mask_emails_rule()]);
    store.ingest_rule_errors.store(true, Ordering::Relaxed);
    let state = with_ingest_rules(state, &store);

    let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
    let Err((error, _)) =
        handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs)).await
    else {
        panic!("an unredactable payload must not be accepted");
    };
    assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        error.into_response().headers().get(RETRY_AFTER),
        Some(&HeaderValue::from_static("5"))
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "nothing may be forwarded unredacted"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Sends one email-bearing log as `raw_key` and returns the refusal and the kind its span
/// records; nothing may be forwarded.
async fn refused_unforwarded(
    state: &AppState,
    raw_key: &str,
    forward_rx: &mut tokio::sync::mpsc::UnboundedReceiver<Bytes>,
) -> (ApiError, &'static str) {
    let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
    let Err((error, kind)) =
        handle_signal_inner(state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs)).await
    else {
        panic!("the payload must be refused");
    };
    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "nothing may be forwarded unredacted"
    );
    (error, kind)
}

#[tokio::test]
async fn rules_past_the_org_regex_budget_refuse_that_org_only() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_heavy";
    let (state, store, queue_dir) =
        rules_forward_state("rules-heavy", raw_key, "org_rules_heavy", forward_url).await;
    // Each `\w{17}` compiles to just under 1 MiB; 24 of them pass the org budget.
    let heavy = serde_json::json!({
        "signals": ["logs"],
        "conditions": [],
        "action": { "_tag": "redact", "keys": [], "detectors": [], "patterns": [r"\w{17}"],
            "scopes": ["attributes"], "method": "mask" }
    });
    let mut rules = vec![mask_emails_rule()];
    rules.extend(std::iter::repeat_n(heavy, 24));
    store.set_ingest_rules("org_rules_heavy", &rules);
    let other_key = "maple_sk_rules_light";
    store.insert_private(
        other_key,
        KeyRow {
            org_id: "org_rules_light".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.set_ingest_rules("org_rules_light", &[mask_emails_rule()]);
    let state = with_ingest_rules(state, &store);

    for _ in 0..2 {
        let (error, _) = refused_unforwarded(&state, raw_key, &mut forward_rx).await;
        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    }
    assert_eq!(
        store.ingest_rule_fetches.load(Ordering::Relaxed),
        1,
        "the refusal is cached, not recompiled per request"
    );

    let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
    handle_signal_inner(&state, &test_headers(other_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
        .await
        .expect("another org's rules still apply");
    let forwarded = next_forwarded_logs(&mut forward_rx).await;
    assert_eq!(forwarded_bodies(&forwarded), ["login from [REDACTED:email]"]);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_payload_past_the_rule_scan_budget_is_refused_with_413() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let raw_key = "maple_sk_rules_scan";
    let (mut state, store, queue_dir) =
        rules_forward_state("rules-scan", raw_key, "org_rules_scan", forward_url).await;
    store.set_ingest_rules("org_rules_scan", &[mask_emails_rule()]);
    // The 27-byte body is scanned again after a mask: 54 bytes.
    state.ingest_rule_resolver =
        IngestRuleResolver::new(Arc::<FakeKeyStore>::clone(&store), true, Duration::from_secs(30), 16)
            .with_scan_budget(40);

    let (error, kind) = refused_unforwarded(&state, raw_key, &mut forward_rx).await;
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    // `kind` is what the HTTP server span records.
    assert_eq!(
        otel_status_for_rejection(error.status.as_u16(), kind),
        "Error",
        "the sender's data is lost, so the span must count as an error"
    );

    // Over gRPC the refusal is a code exporters do not retry.
    let resolved = state
        .resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("resolution should not fail")
        .expect("the test key resolves");
    let payload = log_request_at("login from jane@example.com", 9);
    let decoded_bytes = payload.encoded_len();
    let status = accept_grpc_decoded(
        &state,
        Signal::Logs,
        DecodedPayload::Logs(payload),
        &resolved,
        KeyAdmission::Ingest,
        Received::unbudgeted(decoded_bytes),
        &ClaimOutcome::default(),
        None,
    )
    .await
    .expect_err("past the scan budget");
    assert_eq!(status.code(), tonic::Code::Internal);
    assert_eq!(grpc_otel_status_for_rejection(status.code()), "Error");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn rule_stats_count_only_payloads_the_collector_took() {
    let forward_url = spawn_refusing_logs_collector(StatusCode::SERVICE_UNAVAILABLE).await;
    let raw_key = "maple_sk_rules_refused";
    let (state, store, queue_dir) =
        rules_forward_state("rules-refused", raw_key, "org_rules_refused", forward_url).await;
    store.set_ingest_rules("org_rules_refused", &[mask_emails_rule()]);
    let state = with_ingest_rules(state, &store);

    let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
    let accepted =
        handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs)).await;
    assert!(
        accepted.map_or(true, |(response, ..)| !response.status().is_success()),
        "the collector refused the batch"
    );
    state.ingest_rule_stats.flush(store.as_ref()).await;
    assert!(store.ingest_rule_stats.lock().unwrap().is_empty());

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn rule_stats_upsert_numbers_every_row_and_adds_on_conflict() {
    let sql = ingest_rule_stats_upsert_sql(2);
    assert!(sql.contains(
        "($1, $2, to_timestamp($3::bigint / 1000.0), $4, $5::bigint, $6::bigint, $7::bigint, $8::bigint, $9::bigint), \
         ($10, $11, to_timestamp($12::bigint / 1000.0), $13, $14::bigint, $15::bigint, $16::bigint, $17::bigint, $18::bigint)"
    ));
    assert!(sql.contains("dropped_bytes = org_ingest_rule_stats.dropped_bytes + EXCLUDED.dropped_bytes"));
    assert!(sql.contains("parse_failed = org_ingest_rule_stats.parse_failed + EXCLUDED.parse_failed"));
}
