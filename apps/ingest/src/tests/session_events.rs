use super::*;
use crate::session_events::handle_session_events_inner;

#[tokio::test]
async fn custom_session_events_are_metered_as_product_events_but_gated_on_browser_sessions() {
    let queue_dir = unique_main_test_dir("session-events-custom-meter");
    let state =
        replay_blob_test_state("maple_sk_test_se_meter", "org_se_meter", queue_dir.clone())
            .await;
    let (state, mut rx) = with_fake_autumn(state).await;

    // Two `track()` calls, one automatic click, one unknown type (dropped).
    let body = concat!(
        r#"{"type":"custom","message":"signup_completed"}"#,
        "\n",
        r#"{"type":"click","message":"button#buy"}"#,
        "\n",
        r#"{"type":"custom","message":"plan_selected","attributes":{"plan":"pro"}}"#,
        "\n",
        r#"{"type":"not-a-real-type"}"#,
        "\n",
    );
    let accepted = handle_session_events_inner(
        &state,
        &bearer_headers("maple_sk_test_se_meter"),
        Bytes::from_static(body.as_bytes()),
    )
    .await
    .expect("session events should be accepted");
    assert_eq!(
        accepted, 3,
        "custom + click rows are stored, unknown is dropped"
    );

    let calls = drain_autumn_calls(&mut rx).await;

    // The REJECTING gate stays on browser_sessions: an exhausted
    // product-events allowance must not 402 a whole transcript. The
    // product_events check beside it is `MeterAnyway` and cannot reject.
    let gated: Vec<&str> = checks(&calls).iter().map(|c| c.feature_id()).collect();
    assert!(
        gated.contains(&"browser_sessions"),
        "the transcript must be gated on browser_sessions, saw {calls:?}"
    );

    // Only the two custom rows are billed, and as product_events.
    assert_eq!(tracked(&calls), vec![("product_events", 2.0)], "{calls:?}");

    let _ = std::fs::remove_dir_all(&queue_dir);
}

#[tokio::test]
async fn session_events_without_custom_rows_bill_nothing() {
    let queue_dir = unique_main_test_dir("session-events-no-custom");
    let state =
        replay_blob_test_state("maple_sk_test_se_auto", "org_se_auto", queue_dir.clone()).await;
    let (state, mut rx) = with_fake_autumn(state).await;

    let body = concat!(
        r#"{"type":"click","message":"a"}"#,
        "\n",
        r#"{"type":"navigation","message":"/pricing"}"#,
        "\n",
    );
    let accepted = handle_session_events_inner(
        &state,
        &bearer_headers("maple_sk_test_se_auto"),
        Bytes::from_static(body.as_bytes()),
    )
    .await
    .expect("session events should be accepted");
    assert_eq!(accepted, 2);

    let calls = drain_autumn_calls(&mut rx).await;
    // Automatic events ride on the session's browser_sessions unit: the
    // gate fires and nothing is billed.
    assert!(tracked(&calls).is_empty(), "{calls:?}");
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].path, "balances.check");
    assert_eq!(calls[0].feature_id(), "browser_sessions");

    let _ = std::fs::remove_dir_all(&queue_dir);
}

#[tokio::test]
async fn session_event_rows_follow_the_source_signals() {
    let queue_dir = unique_main_test_dir("session-events-source-signals");
    let store = Arc::new(FakeKeyStore::default());
    // Routed to ClickHouse: the forward-mode fixture has no Tinybird pipeline.
    let routed = |allowed: &str| SourceRow {
        key: KeyRow {
            org_id: "org_se_custom".to_owned(),
            self_managed: true,
            clickhouse_ready: true,
        },
        config: Some(source_config(Some(allowed), None, "[]")),
        retention: RetentionRow::default(),
    };
    let sessions_only = "maple_src_session_events_sessions_only_000000";
    let events_only = "maple_src_session_events_events_only_0000000";
    let traces_only = "maple_src_session_events_traces_only_0000000";
    store.insert_source(sessions_only, routed(r#"["sessions"]"#));
    store.insert_source(events_only, routed(r#"["events"]"#));
    store.insert_source(traces_only, routed(r#"["traces"]"#));
    let state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;

    let body = concat!(
        r#"{"type":"custom","message":"signup_completed"}"#,
        "\n",
        r#"{"type":"click","message":"button#buy"}"#,
        "\n",
        r#"{"type":"custom","message":"plan_selected"}"#,
        "\n",
    );
    let send = |key: &'static str| {
        let state = &state;
        async move {
            handle_session_events_inner(
                state,
                &bearer_headers(key),
                Bytes::from_static(body.as_bytes()),
            )
            .await
        }
    };

    assert_eq!(
        send(sessions_only).await.expect("sessions key is admitted"),
        1
    );
    assert_eq!(send(events_only).await.expect("events key is admitted"), 2);
    let denied = send(traces_only)
        .await
        .expect_err("traces-only key is refused");
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    let _ = std::fs::remove_dir_all(&queue_dir);
}
