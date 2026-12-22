use super::*;
use crate::product_events::handle_product_events_inner;

#[tokio::test]
async fn product_events_endpoint_meters_each_enqueued_row_as_product_events() {
    let queue_dir = unique_main_test_dir("product-events-meter");
    let state =
        replay_blob_test_state("maple_sk_test_pe_meter", "org_pe_meter", queue_dir.clone())
            .await;
    let (state, mut rx) = with_fake_autumn(state).await;

    // Three valid rows and one the sanitiser drops (reserved `$`-prefixed
    // name). The dropped row is neither stored nor billed.
    let body = concat!(
        r#"{"name":"plan_started"}"#,
        "\n",
        r#"{"name":"$not_allowed"}"#,
        "\n",
        r#"{"name":"checkout_viewed","source":"mobile"}"#,
        "\n",
        r#"{"name":"$screen","source":"mobile","page_path":"Home"}"#,
        "\n",
    );
    let accepted = handle_product_events_inner(
        &state,
        &bearer_headers("maple_sk_test_pe_meter"),
        Bytes::from_static(body.as_bytes()),
    )
    .await
    .expect("product events should be accepted");
    assert_eq!(accepted, 3);

    let calls = drain_autumn_calls(&mut rx).await;
    // Every check on this endpoint is against `product_events`, never
    // `browser_sessions`. The check cannot reject here (`MeterAnyway`): a
    // gate would 402 every org whose Autumn customer has no
    // `product_events` balance yet, which is every org until the plan item
    // is pushed and granted — Autumn answers that with a real
    // `allowed: false`, not an error, so the fail-open does not cover it.
    let checks = checks(&calls);
    assert!(!checks.is_empty(), "expected Autumn checks, saw {calls:?}");
    for check in &checks {
        assert_eq!(check.feature_id(), "product_events", "{check:?}");
    }
    // Usage is billed once, for the enqueued row count, through the tracker.
    assert_eq!(tracked(&calls), vec![("product_events", 3.0)], "{calls:?}");

    let _ = std::fs::remove_dir_all(&queue_dir);
}

#[tokio::test]
async fn product_events_sheds_when_decode_memory_is_exhausted() {
    let queue_dir = unique_main_test_dir("product-events-busy");
    let mut state = replay_blob_test_state(
        "maple_sk_events_decode_busy",
        "org_events_busy",
        queue_dir.clone(),
    )
    .await;
    state.decode_memory = DecodeMemory::new(64 * 1024);
    let mut hold = state.decode_memory.reservation();
    assert!(hold.try_add(state.decode_memory.total_bytes()));

    let err = handle_product_events_inner(
        &state,
        &bearer_headers("maple_sk_events_decode_busy"),
        Bytes::from_static(br#"{"name":"signup","source":"backend"}"#),
    )
    .await
    .expect_err("saturated decode memory must shed /v1/events with 503");
    assert_eq!(err.status, StatusCode::SERVICE_UNAVAILABLE);
    drop(hold);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    drop(std::fs::remove_dir_all(queue_dir));
}
