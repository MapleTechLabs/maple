use super::*;
use crate::admission::KeyAdmission;
use crate::delivery::Received;
use crate::enrichment::ClaimOutcome;
use crate::grpc::{
    accept_grpc_decoded, grpc_export_route, grpc_router, resolve_grpc_ingest_key, GrpcLogsService,
    GrpcMetricsService, GrpcTraceService, EMPTY_GRPC_MESSAGE,
};
use crate::SENTINEL_ORG_ID;

/// `MAPLE_TEST` is a PUBLIC constant, so a sentinel export is
/// attacker-authored: it must look successful and store nothing. The HTTP
/// path discards in `handle_signal_inner`; this pins the gRPC twin, which
/// used to run `process_decoded_payload` unconditionally.
#[tokio::test]
async fn sentinel_grpc_export_writes_nothing() {
    let (forward_tx, mut forward_rx) = tokio::sync::mpsc::unbounded_channel();
    let forward_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let forward_addr = forward_listener.local_addr().unwrap();
    let forward_app = Router::new()
        .route("/v1/logs", post(fake_forward_collector))
        .with_state(forward_tx);
    tokio::spawn(async move {
        axum::serve(forward_listener, forward_app).await.unwrap();
    });

    let queue_dir = unique_main_test_dir("grpc-sentinel");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_sentinel";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_sentinel".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        format!("http://{forward_addr}"),
        Duration::from_millis(5),
    )
    .await;

    let sentinel = resolve_grpc_ingest_key(&state, &bearer_headers("MAPLE_TEST"))
        .await
        .expect("the sentinel token authenticates");
    assert_eq!(sentinel.org_id, SENTINEL_ORG_ID);

    let payload = test_log_request("sentinel over grpc");
    let decoded_bytes = payload.encoded_len();
    accept_grpc_decoded(
        &state,
        Signal::Logs,
        DecodedPayload::Logs(payload),
        &sentinel,
        KeyAdmission::Ingest,
        Received::unbudgeted(decoded_bytes),
        &ClaimOutcome::default(),
        None,
    )
    .await
    .expect("a sentinel export must look successful to the client");

    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "the sentinel org must not write telemetry"
    );

    // The same harness with a real key, so the assertion above cannot pass
    // because nothing was ever wired up.
    let resolved = state
        .resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("resolution should not fail")
        .expect("the test key resolves");
    let real = test_log_request("real key over grpc");
    let real_bytes = real.encoded_len();
    accept_grpc_decoded(
        &state,
        Signal::Logs,
        DecodedPayload::Logs(real),
        &resolved,
        KeyAdmission::Ingest,
        Received::unbudgeted(real_bytes),
        &ClaimOutcome::default(),
        None,
    )
    .await
    .expect("a real export is accepted");
    let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("a real key forwards")
        .expect("forward channel should stay open");
    assert!(forwarded.body_len > 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// `grpc_export_route` decides which requests are admitted, so it has to
/// name exactly the paths tonic serves.
#[test]
fn grpc_export_route_matches_the_paths_tonic_serves() {
    use opentelemetry_proto::tonic::collector::logs::v1::logs_service_server::LogsServiceServer;
    use opentelemetry_proto::tonic::collector::metrics::v1::metrics_service_server::MetricsServiceServer;
    use opentelemetry_proto::tonic::collector::trace::v1::trace_service_server::TraceServiceServer;
    use tonic::server::NamedService;

    let signal_for = |service: &str| {
        grpc_export_route(&format!("/{service}/Export")).map(|(_, signal)| signal.path())
    };
    assert_eq!(
        signal_for(TraceServiceServer::<GrpcTraceService>::NAME),
        Some("traces")
    );
    assert_eq!(
        signal_for(LogsServiceServer::<GrpcLogsService>::NAME),
        Some("logs")
    );
    assert_eq!(
        signal_for(MetricsServiceServer::<GrpcMetricsService>::NAME),
        Some("metrics")
    );
    assert_eq!(signal_for("grpc.health.v1.Health"), None);
}

#[tokio::test]
async fn grpc_admission_refuses_on_the_headers_alone() {
    use tonic::codegen::Service as _;

    let queue_dir = unique_main_test_dir("grpc-admission-refuse");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_denied";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_denied".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let state = with_autumn_denying(
        test_app_state(
            store,
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await,
        "org_grpc_denied",
    )
    .await;
    let mut router = grpc_router(Arc::new(state));

    // Neither body is a gRPC frame: had tonic been handed either, it would
    // have answered with a decode failure instead.
    let denied = router
        .call(grpc_export_request(raw_key, UNDECODABLE_BODY.to_vec()))
        .await
        .unwrap();
    assert_eq!(
        grpc_header_status(&denied),
        Some("8"),
        "a denied org is RESOURCE_EXHAUSTED"
    );

    let unknown = router
        .call(grpc_export_request(
            "maple_sk_test_grpc_unknown",
            UNDECODABLE_BODY.to_vec(),
        ))
        .await
        .unwrap();
    assert_eq!(
        grpc_header_status(&unknown),
        Some("16"),
        "an unknown key is UNAUTHENTICATED"
    );

    // The sentinel token has no org to bill, so it is never gated, and its
    // upload is never kept, so it is never decoded either: undecodable bytes
    // that claim gzip still get one empty OK reply.
    let mut sentinel_request = grpc_export_request("MAPLE_TEST", UNDECODABLE_BODY.to_vec());
    sentinel_request
        .headers_mut()
        .insert("grpc-encoding", HeaderValue::from_static("gzip"));
    let sentinel = router.call(sentinel_request).await.unwrap();
    assert_eq!(grpc_header_status(&sentinel), None);
    let body = axum::body::to_bytes(sentinel.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        body.as_ref(),
        EMPTY_GRPC_MESSAGE,
        "one empty export response"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A gzip-compressed gRPC frame, as the OTel Collector sends by default.
fn gzip_grpc_frame(message: &[u8]) -> Vec<u8> {
    use flate2::write::GzEncoder;
    use std::io::Write as _;

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(message).unwrap();
    let compressed = encoder.finish().unwrap();
    let mut frame = vec![1u8];
    frame.extend_from_slice(&u32::try_from(compressed.len()).unwrap().to_be_bytes());
    frame.extend_from_slice(&compressed);
    frame
}

#[tokio::test]
async fn grpc_export_takes_gzip_within_the_http_body_limits() {
    use tonic::codegen::Service as _;

    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("grpc-gzip-limit");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_gzip";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_gzip".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_millis(5),
    )
    .await;
    let (raw_limit, decoded_limit) = (
        state.config.max_request_body_bytes,
        state.config.max_decoded_body_bytes,
    );
    let mut router = grpc_router(Arc::new(state));
    let message = |len: usize| test_log_request(&"x".repeat(len)).encode_to_vec();
    let gzip_request_as = |raw_key: &str, message: &[u8]| {
        let mut request = grpc_export_request(raw_key, gzip_grpc_frame(message));
        request
            .headers_mut()
            .insert("grpc-encoding", HeaderValue::from_static("gzip"));
        request
    };
    let gzip_request = |message: &[u8]| gzip_request_as(raw_key, message);

    // The sentinel's upload is swapped out before tonic reads it, so even one
    // that would inflate past the decoded ceiling is never inflated.
    let sentinel = router
        .call(gzip_request_as("MAPLE_TEST", &message(decoded_limit)))
        .await
        .unwrap();
    assert_eq!(
        grpc_header_status(&sentinel),
        None,
        "a sentinel export is answered without being inflated"
    );

    // Past tonic's 4 MiB default, inside the decoded ceiling, compressed under the raw one.
    let accepted = router
        .call(gzip_request(&message(5 * 1024 * 1024)))
        .await
        .unwrap();
    assert_eq!(
        grpc_header_status(&accepted),
        None,
        "a gzip export is accepted"
    );

    let inflated = router
        .call(gzip_request(&message(decoded_limit)))
        .await
        .unwrap();
    assert_eq!(
        grpc_header_status(&inflated),
        Some("8"),
        "gzip that inflates past the decoded limit is RESOURCE_EXHAUSTED"
    );

    // A compressed message must say how; one in an encoding we do not take is
    // UNIMPLEMENTED, as tonic answered.
    for (encoding, code) in [(None, "13"), (Some("zstd"), "12")] {
        let mut request = grpc_export_request(raw_key, gzip_grpc_frame(&message(16)));
        if let Some(encoding) = encoding {
            request
                .headers_mut()
                .insert("grpc-encoding", HeaderValue::from_static(encoding));
        }
        let response = router.call(request).await.unwrap();
        assert_eq!(grpc_header_status(&response), Some(code), "{encoding:?}");
    }

    // Each extra frame would be decompressed up to the decoded limit.
    let mut two_frames = gzip_grpc_frame(&message(16));
    two_frames.extend(gzip_grpc_frame(&message(16)));
    let extra_frame = {
        let mut request = grpc_export_request(raw_key, two_frames);
        request
            .headers_mut()
            .insert("grpc-encoding", HeaderValue::from_static("gzip"));
        router.call(request).await.unwrap()
    };
    assert_eq!(
        grpc_header_status(&extra_frame),
        Some("3"),
        "a second message in one export is INVALID_ARGUMENT"
    );

    let oversized = grpc_frame(&message(2 * raw_limit));
    let streamed = router
        .call(grpc_export_request(raw_key, oversized.clone()))
        .await
        .unwrap();
    assert_eq!(
        grpc_header_status(&streamed),
        Some("8"),
        "a body past the raw limit is RESOURCE_EXHAUSTED"
    );
    let declared = {
        let mut request = grpc_export_request(raw_key, oversized.clone());
        request
            .headers_mut()
            .insert(axum::http::header::CONTENT_LENGTH, oversized.len().into());
        router.call(request).await.unwrap()
    };
    assert_eq!(
        grpc_header_status(&declared),
        Some("8"),
        "a declared length past the raw limit is refused before the body is read"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn grpc_export_past_the_memory_budget_is_resource_exhausted() {
    use tonic::codegen::Service as _;

    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("grpc-decode-budget");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_decode_budget";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_decode_budget".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_millis(5),
    )
    .await;
    state.config.max_decode_heap_bytes = 4 * 1024 * 1024;
    let mut router = grpc_router(Arc::new(state));

    let message = many_empty_attributes(50_000).encode_to_vec();
    let plain = router
        .call(grpc_export_request(raw_key, grpc_frame(&message)))
        .await
        .unwrap();
    assert_eq!(grpc_header_status(&plain), Some("8"), "RESOURCE_EXHAUSTED");
    let mut gzip = grpc_export_request(raw_key, gzip_grpc_frame(&message));
    gzip.headers_mut()
        .insert("grpc-encoding", HeaderValue::from_static("gzip"));
    let gzip = router.call(gzip).await.unwrap();
    assert_eq!(grpc_header_status(&gzip), Some("8"), "RESOURCE_EXHAUSTED");
    assert!(forward_rx.try_recv().is_err(), "nothing refused is forwarded");

    let within = router
        .call(grpc_export_request(
            raw_key,
            grpc_frame(&many_empty_attributes(100).encode_to_vec()),
        ))
        .await
        .unwrap();
    assert_eq!(grpc_header_status(&within), None, "a batch within the budget is accepted");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn grpc_admission_holds_the_org_slot_and_decode_memory_before_reading() {
    use tonic::codegen::Service as _;

    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("grpc-org-slot");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_org_slot";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_org_slot".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_millis(5),
    )
    .await;
    state.org_inflight_limiter = OrgInFlightLimiter::new(1);
    let state = Arc::new(state);
    let mut router = grpc_router(Arc::clone(&state));
    let undecodable_gzip = || {
        let mut request = grpc_export_request(raw_key, UNDECODABLE_BODY.to_vec());
        request
            .headers_mut()
            .insert("grpc-encoding", HeaderValue::from_static("gzip"));
        request
    };

    // The org's one slot is taken: refused before its bytes are read, so not a
    // decode error.
    let slot = state
        .org_inflight_limiter
        .try_acquire("org_grpc_org_slot")
        .unwrap();
    let refused = router.call(undecodable_gzip()).await.unwrap();
    assert_eq!(grpc_header_status(&refused), Some("8"), "RESOURCE_EXHAUSTED");
    drop(slot);

    // No decode memory is free: UNAVAILABLE, which exporters retry.
    let mut others = state.decode_memory.reservation();
    assert!(others.try_add(state.decode_memory.total_bytes()));
    let busy = router
        .call(grpc_export_request(
            raw_key,
            grpc_frame(&test_log_request("busy").encode_to_vec()),
        ))
        .await
        .unwrap();
    assert_eq!(grpc_header_status(&busy), Some("14"), "UNAVAILABLE");
    drop(others);

    let accepted = router
        .call(grpc_export_request(
            raw_key,
            grpc_frame(&test_log_request("accepted").encode_to_vec()),
        ))
        .await
        .unwrap();
    assert_eq!(grpc_header_status(&accepted), None);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    assert!(
        state.org_inflight_limiter.try_acquire("org_grpc_org_slot").is_some(),
        "the slot is returned after the reply"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn grpc_export_past_the_deadline_is_unavailable() {
    use tonic::codegen::Service as _;

    let queue_dir = unique_main_test_dir("grpc-deadline");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_deadline";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_deadline".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    state.config.request_timeout = Duration::from_millis(50);
    let mut router = grpc_router(Arc::new(state));

    // A client that sends half a frame and then stalls.
    let frame = grpc_frame(&test_log_request("stalled").encode_to_vec());
    let half = Bytes::copy_from_slice(&frame[..frame.len() / 2]);
    let stalled = futures_util::StreamExt::chain(
        futures_util::stream::once(async move { Ok::<_, std::io::Error>(half) }),
        futures_util::stream::pending(),
    );
    let mut request = grpc_export_request(raw_key, Vec::new());
    *request.body_mut() = axum::body::Body::from_stream(stalled);

    let response = tokio::time::timeout(Duration::from_secs(5), router.call(request))
        .await
        .expect("the gateway answers at its own deadline")
        .unwrap();
    assert_eq!(
        grpc_header_status(&response),
        Some("14"),
        "a stalled export is UNAVAILABLE, which exporters retry"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn grpc_export_is_accepted_through_admission() {
    use tonic::codegen::Service as _;

    let (forward_tx, mut forward_rx) = tokio::sync::mpsc::unbounded_channel();
    let forward_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let forward_addr = forward_listener.local_addr().unwrap();
    let forward_app = Router::new()
        .route("/v1/logs", post(fake_forward_collector))
        .with_state(forward_tx);
    tokio::spawn(async move {
        axum::serve(forward_listener, forward_app).await.unwrap();
    });

    let queue_dir = unique_main_test_dir("grpc-admission-accept");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_admitted";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_admitted".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let (state, mut autumn_rx) = with_fake_autumn(
        test_app_state(
            store,
            queue_dir.clone(),
            format!("http://{forward_addr}"),
            Duration::from_millis(5),
        )
        .await,
    )
    .await;
    let mut router = grpc_router(Arc::new(state));

    let response = router
        .call(grpc_export_request(
            raw_key,
            grpc_frame(&test_log_request("through admission").encode_to_vec()),
        ))
        .await
        .unwrap();
    assert_eq!(grpc_header_status(&response), None, "the export succeeded");
    // Gated in admission, against the signal's own feature.
    let check = autumn_rx.try_recv().expect("admission asks Autumn");
    assert_eq!(
        (check.path.as_str(), check.feature_id()),
        ("balances.check", "logs")
    );
    let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("an admitted export is forwarded")
        .expect("forward channel should stay open");
    assert!(forwarded.body_len > 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn grpc_paused_sources_get_an_empty_ok_without_decoding() {
    use tonic::codegen::Service as _;

    let queue_dir = unique_main_test_dir("grpc-paused");
    let store = Arc::new(FakeKeyStore::default());
    let paused = "maple_src_grpc_paused_key_000000000000000000";
    let mut config = source_config(None, None, "[]");
    config.paused_at_ms = Some(current_time_millis() - 1_000);
    store.insert_source(paused, source_row("org_custom", config));
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    let mut router = grpc_router(Arc::new(state));

    // Undecodable and claiming gzip: decoding it would have failed the call.
    let mut request = grpc_export_request(paused, UNDECODABLE_BODY.to_vec());
    request
        .headers_mut()
        .insert("grpc-encoding", HeaderValue::from_static("gzip"));
    let response = router.call(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(grpc_header_status(&response), None, "the export succeeded");
    let body = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        body.as_ref(),
        EMPTY_GRPC_MESSAGE,
        "one empty export response"
    );
    assert!(store.source_uses.lock().unwrap().is_empty());

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// The router tests above call the services in-process. This one puts a
/// real gRPC client on a real HTTP/2 connection, where a refusal is answered
/// while the client is still sending its message.
#[tokio::test]
async fn grpc_client_sees_refusals_and_keeps_its_connection() {
    use opentelemetry_proto::tonic::collector::logs::v1::logs_service_client::LogsServiceClient;

    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("grpc-wire");
    let store = Arc::new(FakeKeyStore::default());
    for (raw_key, org_id) in [
        ("maple_sk_test_wire_denied", "org_wire_denied"),
        ("maple_sk_test_wire_allowed", "org_wire_allowed"),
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
        "org_wire_denied",
    )
    .await;
    // Room for the 1 MiB exports below; the test config's raw limit is 1 MiB.
    let mut state = state;
    state.config.max_request_body_bytes = 4 * 1024 * 1024;

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(
        tonic::transport::Server::builder()
            .add_routes(grpc_router(Arc::new(state)).into())
            .serve_with_incoming(tonic::transport::server::TcpIncoming::from(listener)),
    );
    let mut client = LogsServiceClient::connect(format!("http://{addr}"))
        .await
        .unwrap();
    let export = |raw_key: &str, message: &str| {
        let mut request = tonic::Request::new(test_log_request(message));
        request.metadata_mut().insert(
            "authorization",
            format!("Bearer {raw_key}").parse().unwrap(),
        );
        request
    };

    // Far larger than the HTTP/2 flow-control window, so every refusal
    // lands mid-upload. Repeated to show the abandoned streams do not cost
    // the connection.
    let large = "x".repeat(1024 * 1024);
    for _ in 0..64 {
        let status = client
            .export(export("maple_sk_test_wire_denied", &large))
            .await
            .expect_err("a denied org must be refused");
        assert_eq!(status.code(), tonic::Code::ResourceExhausted);
    }
    let status = client
        .export(export("maple_sk_test_wire_unknown", &large))
        .await
        .expect_err("an unknown key must be refused");
    assert_eq!(status.code(), tonic::Code::Unauthenticated);

    client
        .export(export("maple_sk_test_wire_allowed", &large))
        .await
        .expect("an allowed export succeeds on the same connection");
    let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("an allowed export is forwarded")
        .expect("forward channel should stay open");
    assert!(forwarded.body_len > large.len());

    // gzip is the OTel Collector's default exporter compression.
    let mut gzip_client = client.send_compressed(tonic::codec::CompressionEncoding::Gzip);
    gzip_client
        .export(export("maple_sk_test_wire_allowed", &large))
        .await
        .expect("a gzip export succeeds");
    tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("a gzip export is forwarded")
        .expect("forward channel should stay open");

    drop(std::fs::remove_dir_all(&queue_dir));
}
