use super::*;
use crate::grpc::admit_grpc_export;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::row_ingest::resolve_replay_key;
use crate::sources::SourceSignal;

#[tokio::test]
async fn otlp_gate_precedes_decode_and_admits_an_allowed_org() {
    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("otlp-gate");
    let store = Arc::new(FakeKeyStore::default());
    for (raw_key, org_id) in [
        ("maple_sk_test_otlp_denied", "org_otlp_denied"),
        ("maple_sk_test_otlp_allowed", "org_otlp_allowed"),
    ] {
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org_id.to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
    }
    let state = with_autumn_denying(
        test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await,
        "org_otlp_denied",
    )
    .await;

    let mut headers = test_headers("maple_sk_test_otlp_denied");
    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    let (error, error_kind) = handle_signal_inner(
        &state,
        &headers,
        Bytes::from_static(UNDECODABLE_BODY),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect_err("a denied org must be refused");
    assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);
    assert_eq!(error_kind, "billing_limit");

    // The same gate lets an allowed org through to the collector, and its
    // own undecodable body is still the decoder's to refuse.
    let (response, item_count, org_id, _) = handle_signal_inner(
        &state,
        &test_headers("maple_sk_test_otlp_allowed"),
        Bytes::from(test_log_request("allowed").encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("an allowed org is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!((item_count, org_id.as_str()), (1, "org_otlp_allowed"));
    tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("an allowed export is forwarded")
        .expect("forward channel should stay open");

    let mut headers = test_headers("maple_sk_test_otlp_allowed");
    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    let (error, error_kind) = handle_signal_inner(
        &state,
        &headers,
        Bytes::from_static(UNDECODABLE_BODY),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect_err("an undecodable body is refused");
    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert_eq!(error_kind, "decode");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn vercel_log_drain_maps_each_delivery_format_onto_otlp_logs() {
    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("vercel-log-drain");
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_vercel",
        KeyRow {
            org_id: "org_vercel".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(5),
    )
    .await;
    let headers = |encoding: Option<&str>| {
        let mut headers = test_headers("maple_sk_test_vercel");
        headers.insert(CONTENT_TYPE, "application/x-ndjson".parse().unwrap());
        if let Some(encoding) = encoding {
            headers.insert(CONTENT_ENCODING, encoding.parse().unwrap());
        }
        headers
    };
    let log = r#"{"id":"1","projectId":"prj_1","deploymentId":"dpl_1","source":"lambda","level":"info","message":"hi","timestamp":1573817187330}"#;
    let ndjson = format!("{log}\n{log}\n");
    let gzipped_array = gzip_bytes(format!("[{log}]")).to_vec();

    // The drain's test delivery is an empty batch.
    for (body, encoding, rows) in [
        (ndjson.into_bytes(), None, 2),
        (gzipped_array, Some("gzip"), 1),
        (b"[]".to_vec(), None, 0),
    ] {
        let (response, item_count, org_id, _) = handle_signal_inner(
            &state,
            &headers(encoding),
            Bytes::from(body),
            Ingress::VercelLogDrain,
        )
        .await
        .expect("a drain delivery is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!((item_count, org_id.as_str()), (rows, "org_vercel"));
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("the delivery is forwarded")
            .expect("forward channel should stay open");
        assert_eq!(forwarded.content_type, "application/x-protobuf");
    }

    let (error, error_kind) = handle_signal_inner(
        &state,
        &headers(None),
        Bytes::from_static(b"{\"projectId\":"),
        Ingress::VercelLogDrain,
    )
    .await
    .expect_err("malformed JSON is refused");
    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert_eq!(error_kind, "enrich");

    let (error, _) = handle_signal_inner(
        &state,
        &HeaderMap::new(),
        Bytes::from_static(b"[]"),
        Ingress::VercelLogDrain,
    )
    .await
    .expect_err("a delivery without the ingest key is refused");
    assert_eq!(error.status, StatusCode::UNAUTHORIZED);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// The error of a result whose success type has no `Debug`.
fn rejected<T, E>(result: Result<T, E>, context: &str) -> E {
    match result {
        Ok(_) => panic!("{context}"),
        Err(error) => error,
    }
}

#[tokio::test]
async fn expired_sources_are_refused_and_paused_ones_dropped_with_success() {
    let queue_dir = unique_main_test_dir("source-401");
    let store = Arc::new(FakeKeyStore::default());
    let paused = "maple_src_paused_key_00000000000000000000000";
    let expired = "maple_src_expired_key_0000000000000000000000";
    let mut paused_config = source_config(None, None, "[]");
    paused_config.id = "1f8e6c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b".to_owned();
    paused_config.paused_at_ms = Some(current_time_millis() - 1_000);
    store.insert_source(paused, source_row("org_custom", paused_config));
    let mut expired_config = source_config(None, None, "[]");
    expired_config.expires_at_ms = Some(current_time_millis() - 1_000);
    store.insert_source(expired, source_row("org_custom", expired_config));
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    let body = Bytes::from(test_log_request("refused").encode_to_vec());

    let (response, decoded_bytes, org_id, items) =
        handle_signal_inner(&state, &test_headers(paused), body.clone(), Ingress::Otlp(Signal::Logs))
            .await
            .expect("a paused key is answered with success");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        (decoded_bytes, org_id.as_str(), items),
        (0, "org_custom", 0)
    );
    assert!(
        resolve_replay_key(&state, &bearer_headers(paused), &[SourceSignal::Events])
            .await
            .expect("the replay paths accept a paused key")
            .is_none(),
        "and drop what it sends"
    );
    assert!(
        store.source_uses.lock().unwrap().is_empty(),
        "dropped data does not count as use"
    );

    let (error, error_kind) =
        handle_signal_inner(&state, &test_headers(expired), body, Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("an expired key is refused");
    assert_eq!(error.status, StatusCode::UNAUTHORIZED);
    assert_eq!(error.message, "Ingest key expired");
    assert_eq!(error_kind, "auth");

    let replay = rejected(
        resolve_replay_key(&state, &bearer_headers(expired), &[SourceSignal::Events]).await,
        "the replay paths check expiry too",
    );
    assert_eq!(replay.status, StatusCode::UNAUTHORIZED);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Waits for the spawned `last_rejected_at` writes to settle, then reads them.
async fn recorded_rejections(store: &FakeKeyStore) -> Vec<(String, String)> {
    tokio::time::sleep(Duration::from_millis(100)).await;
    store.source_rejections.lock().unwrap().clone()
}

#[tokio::test]
async fn source_token_end_to_end_overrides_denies_and_rate_limits() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("source-e2e");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_src_end_to_end_key_00000000000000000000";
    store.insert_source(
        raw_key,
        source_row(
            "org_custom_e2e",
            source_config(
                Some(r#"["logs"]"#),
                Some(2),
                r#"[{"key":"service.name","value":"checkout","mode":"set"}]"#,
            ),
        ),
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    let body = Bytes::from(test_log_request("source").encode_to_vec());

    // Request 1: accepted, with the override in the forwarded payload.
    let (response, _, org_id, _) =
        handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Logs))
            .await
            .expect("an allowed signal is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(org_id, "org_custom_e2e");
    let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("the export is forwarded")
        .expect("forward channel should stay open");
    let forwarded = ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
    let resource = forwarded.resource_logs[0]
        .resource
        .as_ref()
        .expect("resource");
    let values = string_attributes(&resource.attributes);
    assert_eq!(values["service.name"], "checkout");
    assert_eq!(values["maple_org_id"], "org_custom_e2e");
    assert_eq!(values["maple_ingest_key_type"], "source");
    assert_eq!(values["maple_source_id"], SOURCE_PUBLIC_ID);
    assert_eq!(
        recorded_key_uses(&store).await,
        vec![SOURCE_UUID.to_owned()]
    );

    // A signal outside the allow-list is 403 on every transport.
    let (error, error_kind) =
        handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Traces))
            .await
            .expect_err("traces are not allowed");
    assert_eq!(error.status, StatusCode::FORBIDDEN);
    assert_eq!(
        error.message,
        "This ingest key is not allowed to send traces"
    );
    assert_eq!(error_kind, "forbidden");
    // The refusal is stamped on the source, so its health turns Failing.
    assert_eq!(
        recorded_rejections(&store).await,
        vec![(
            SOURCE_UUID.to_owned(),
            "Sent traces, which this source does not allow".to_owned()
        )]
    );
    let error = rejected(
        resolve_replay_key(&state, &bearer_headers(raw_key), &[SourceSignal::Events]).await,
        "product events are not allowed",
    );
    assert_eq!(error.status, StatusCode::FORBIDDEN);
    let status = rejected(
        admit_grpc_export(&state, &bearer_headers(raw_key), Signal::Metrics).await,
        "metrics over gRPC are not allowed",
    );
    assert_eq!(status.code(), tonic::Code::PermissionDenied);

    // Request 2 spends the last token of the 2 rps burst; request 3 is 429.
    handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Logs))
        .await
        .expect("the second request fits the burst");
    let (error, error_kind) =
        handle_signal_inner(&state, &test_headers(raw_key), body, Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("the third request is over the limit");
    assert_eq!(error.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(error_kind, "throttle");
    let response = error.into_response();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|value| value.to_str().ok()),
        Some("1")
    );
    let status = rejected(
        admit_grpc_export(&state, &bearer_headers(raw_key), Signal::Logs).await,
        "gRPC shares the key's bucket",
    );
    assert_eq!(status.code(), tonic::Code::ResourceExhausted);
    // Later refusals inside the minute are not written again.
    assert_eq!(recorded_rejections(&store).await.len(), 1);

    drop(std::fs::remove_dir_all(&queue_dir));
}
