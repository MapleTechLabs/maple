use super::*;
use crate::product_events::handle_product_events_inner;
use crate::replay_blob::handle_replay_blob_inner;
use crate::replay_meta::handle_replay_meta_inner;
use crate::session_events::handle_session_events_inner;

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

/// The row routes share one admission step: each holds the org's in-flight slot while
/// its body streams in, and gives it back when it returns.
#[tokio::test]
async fn row_routes_hold_the_org_slot_while_the_body_is_read() {
    let raw_key = "maple_sk_row_slot";
    let org_id = "org_row_slot";
    let queue_dir = unique_main_test_dir("row-routes-slot");
    let mut state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
    state.org_inflight_limiter = OrgInFlightLimiter::new(1);
    let state = Arc::new(state);

    for route in ["events", "sessionEvents", "meta", "blob"] {
        let body_read = Arc::new(AtomicBool::new(false));
        let (seen, stream_state) = (Arc::clone(&body_read), Arc::clone(&state));
        let body = axum::body::Body::from_stream(futures_util::stream::once(async move {
            let slot = stream_state.org_inflight_limiter.try_acquire(org_id);
            assert!(slot.is_none(), "{route} read its body without the org's slot");
            seen.store(true, Ordering::SeqCst);
            Ok::<_, std::io::Error>(Bytes::from_static(b"not json"))
        }));
        let headers = replay_blob_headers(raw_key, "sess_slot", 0);
        let status = match route {
            "events" => handle_product_events_inner(&state, &headers, body)
                .await
                .err(),
            "sessionEvents" => handle_session_events_inner(&state, &headers, body)
                .await
                .err(),
            "meta" => handle_replay_meta_inner(&state, &headers, body).await.err(),
            _ => handle_replay_blob_inner(&state, &headers, body).await.err(),
        }
        .map(|error| error.status);
        assert_eq!(status, Some(StatusCode::BAD_REQUEST), "{route}");
        assert!(body_read.load(Ordering::SeqCst), "{route} never read its body");
        assert!(
            state.org_inflight_limiter.try_acquire(org_id).is_some(),
            "{route} kept the slot after it returned"
        );
    }
    drop(std::fs::remove_dir_all(queue_dir));
}
