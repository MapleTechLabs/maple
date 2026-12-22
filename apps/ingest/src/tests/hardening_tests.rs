use super::*;
use std::time::Instant;

use maple_ingest::aws::CredentialsProvider as AwsCredentialsProvider;
use maple_ingest::ingest_rules;
use maple_ingest::otel::auth_internal_span;
use maple_ingest::vercel_event_drains::EventDrain;

use crate::admission::{
    read_body_limited, KeyAdmission, OrgAdmission, INGEST_SIGNAL_NOT_ALLOWED,
};
use crate::cloudflare_logpush::{
    handle_cloudflare_logpush_inner, LogpushOutcome, CONNECTOR_SECRET_HEADER,
};
use crate::config::{self, parse_public_key_rate_limit_rps, parse_public_origin};
use crate::credentials::{MAX_CONNECTOR_SECRET_LEN, MAX_INGEST_KEY_LEN};
use crate::delivery::forward_to_collector;
use crate::enrichment::{apply_header_source_claim, upsert_string_attribute, SOURCE_ID_HEADER};
use crate::grpc::{
    admit_grpc_export, grpc_error_kind, grpc_status_for_collector_rejection, run_grpc_server,
    GRPC_HEALTH_SERVING_FRAME,
};
use crate::key_store::parse_postgres_config;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::profile_ingest::handle_profiles_inner;
use crate::resolvers::{
    self, gcp_audience_matches, infer_ingest_key_type, SOURCE_USE_WRITE_INTERVAL,
};
use crate::row_ingest::resolve_replay_key;
use crate::self_telemetry::{
    await_shutdown_task, endpoint_loopback_to_self, remaining_shutdown_budget,
    should_export_self_telemetry, shutdown_blocking_with_timeout, wait_for_shutdown,
    BACKGROUND_TASK_SHUTDOWN_TIMEOUT, FINAL_DB_FLUSH_TIMEOUT, FINAL_FLUSH_RESERVE,
    OTEL_SHUTDOWN_TIMEOUT, POST_SHIP_FLUSH_RESERVE, POST_WAL_FLUSH_RESERVE, WAL_DRAIN_RESERVE,
    WAL_SHIP_SHUTDOWN_TIMEOUT,
};
use crate::sources::SourceSignal;
use crate::{build_http_app, AUTUMN_SHUTDOWN_DEADLINE, SENTINEL_ORG_ID, SENTINEL_TOKEN};

#[tokio::test]
async fn read_body_limited_streams_enforces_cap_and_decode_memory() {
    let admission = OrgAdmission::for_test();
    // `DecodeMemory` rounds each reservation up to 1 KiB units; a multi-chunk
    // body temporarily holds both the chunk reservation and the contiguous copy
    // reservation (2 KiB peak) before releasing the chunk reservation.
    let decode_memory = DecodeMemory::new(2048);
    let stream = futures_util::stream::iter([
        Ok::<Bytes, std::io::Error>(Bytes::from_static(b"hello ")),
        Ok(Bytes::from_static(b"world")),
    ]);
    let (bytes, reservation) =
        read_body_limited(axum::body::Body::from_stream(stream), 32, &decode_memory, &admission)
            .await
            .expect("multi-chunk body within limits must succeed");
    assert_eq!(bytes, Bytes::from_static(b"hello world"));
    assert_eq!(decode_memory.reserved_bytes(), 1024);
    drop(reservation);
    assert_eq!(decode_memory.reserved_bytes(), 0);

    // When only 1 KiB is available, the multi-chunk overlapping copy sheds with 503
    // rather than exceeding DecodeMemory peak headroom.
    let tight_memory = DecodeMemory::new(1024);
    let tight_stream = futures_util::stream::iter([
        Ok::<Bytes, std::io::Error>(Bytes::from_static(b"hello ")),
        Ok(Bytes::from_static(b"world")),
    ]);
    let tight_err =
        read_body_limited(axum::body::Body::from_stream(tight_stream), 32, &tight_memory, &admission)
            .await
            .expect_err("multi-chunk copy exceeding peak decode memory must shed 503");
    assert_eq!(tight_err.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(tight_memory.reserved_bytes(), 0);

    // Exceeding max_bytes rejects with 413 and releases reserved memory.
    let oversized = futures_util::stream::iter([
        Ok::<Bytes, std::io::Error>(Bytes::from(vec![b'a'; 16])),
        Ok(Bytes::from(vec![b'b'; 16])),
    ]);
    let err =
        read_body_limited(axum::body::Body::from_stream(oversized), 20, &decode_memory, &admission)
            .await
            .expect_err("oversized stream must return 413");
    assert_eq!(err.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(decode_memory.reserved_bytes(), 0);

    // Exhausted DecodeMemory sheds with 503.
    let mut hold = decode_memory.reservation();
    assert!(hold.try_add(2048));
    let shed = read_body_limited(
        axum::body::Body::from(Bytes::from_static(b"abc")),
        32,
        &decode_memory,
        &admission,
    )
    .await
    .expect_err("saturated decode memory must shed with 503");
    assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
    drop(hold);
}

#[test]
fn shutdown_reserves_cover_every_downstream_stage() {
    assert_eq!(
        FINAL_FLUSH_RESERVE,
        BACKGROUND_TASK_SHUTDOWN_TIMEOUT + FINAL_DB_FLUSH_TIMEOUT + OTEL_SHUTDOWN_TIMEOUT
    );
    assert_eq!(
        POST_SHIP_FLUSH_RESERVE,
        AUTUMN_SHUTDOWN_DEADLINE + FINAL_FLUSH_RESERVE
    );
    assert_eq!(
        POST_WAL_FLUSH_RESERVE,
        WAL_SHIP_SHUTDOWN_TIMEOUT + POST_SHIP_FLUSH_RESERVE
    );
    assert!(WAL_DRAIN_RESERVE + POST_WAL_FLUSH_RESERVE < Duration::from_secs(90));
}

#[tokio::test]
async fn unauthenticated_request_does_not_poll_or_buffer_body() {
    let queue_dir = unique_main_test_dir("unauth-no-buffer");
    let store = Arc::new(FakeKeyStore::default());
    let state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(5),
    )
    .await;

    let polled = Arc::new(AtomicBool::new(false));
    let polled_in_stream = Arc::clone(&polled);
    let stream = futures_util::stream::once(async move {
        polled_in_stream.store(true, Ordering::SeqCst);
        Ok::<Bytes, std::io::Error>(Bytes::from(vec![b'x'; 2 * 1024 * 1024]))
    });

    let (err, _) = handle_signal_inner(
        &state,
        &HeaderMap::new(),
        axum::body::Body::from_stream(stream),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect_err("missing key must fail before body collection");
    assert_eq!(err.status, StatusCode::UNAUTHORIZED);
    assert!(
        !polled.load(Ordering::SeqCst),
        "unauthenticated request must never read or buffer the request body"
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn cors_headers_present_on_503_timeout_and_concurrency_overload() {
    // 1. Timeout 503 must include Access-Control-Allow-Origin when CORS wraps timeout.
    let slow_app = Router::new()
        .route(
            "/slow",
            post(|| async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                StatusCode::OK
            }),
        )
        .layer(axum::middleware::from_fn_with_state(
            Duration::from_millis(25),
            request_timeout_middleware,
        ))
        .layer(cors_layer());
    let slow_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let slow_addr = slow_listener.local_addr().unwrap();
    let slow_task = tokio::spawn(async move {
        drop(axum::serve(slow_listener, slow_app).await);
    });
    let client = reqwest::Client::new();
    let timeout_resp = client
        .post(format!("http://{slow_addr}/slow"))
        .header("origin", "https://app.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(timeout_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        timeout_resp
            .headers()
            .contains_key("access-control-allow-origin"),
        "503 timeout response must carry CORS headers"
    );
    slow_task.abort();

    // 2. Process-wide concurrency limit 503 includes Retry-After + CORS, while
    //    /health and /ready remain exempt and return 200.
    let queue_dir = unique_main_test_dir("http-concurrency-cap");
    let store = Arc::new(FakeKeyStore::default());
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(5),
    )
    .await;
    state.config.max_concurrent_requests = 0;
    let app = build_http_app(Arc::new(state));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let overloaded = client
        .post(format!("http://{addr}/v1/logs"))
        .header("origin", "https://app.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(overloaded.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(overloaded.headers().contains_key("retry-after"));
    assert!(
        overloaded
            .headers()
            .contains_key("access-control-allow-origin"),
        "503 overload response must carry CORS headers"
    );

    let health = client
        .get(format!("http://{addr}/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    let ready = client
        .get(format!("http://{addr}/ready"))
        .send()
        .await
        .unwrap();
    assert_eq!(ready.status(), StatusCode::OK);

    server_task.abort();
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn grpc_health_checks_gate_on_key_store_ready() {
    let queue_dir = unique_main_test_dir("grpc-health-ready");
    let store = Arc::new(FakeKeyStore::default());
    let state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(5),
    )
    .await;
    state.key_store_ready.store(false, Ordering::Release);
    let state = Arc::new(state);

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let grpc_task = tokio::spawn({
        let state = Arc::clone(&state);
        async move {
            run_grpc_server(state, listener, async move {
                wait_for_shutdown(&mut stop_rx).await;
            })
            .await
        }
    });

    let client = reqwest::Client::builder()
        .http2_prior_knowledge()
        .build()
        .unwrap();

    let probe = |path: &str| {
        let client = client.clone();
        let url = format!("http://{addr}{path}");
        async move {
            let resp = client
                .post(url)
                .header("content-type", "application/grpc")
                .send()
                .await
                .unwrap();
            let status = resp
                .headers()
                .get("grpc-status")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let body = resp.bytes().await.unwrap();
            (status, body)
        }
    };

    // Before key_store_ready: both ALB and standard gRPC health check return UNAVAILABLE (14).
    assert_eq!(probe("/AWS.ALB/healthcheck").await.0.as_deref(), Some("14"));
    assert_eq!(
        probe("/grpc.health.v1.Health/Check").await.0.as_deref(),
        Some("14")
    );

    // Once ready: ALB gets UNIMPLEMENTED (12), standard gRPC health check gets OK (0)
    // with a framed HealthCheckResponse { status: SERVING }.
    state.key_store_ready.store(true, Ordering::Release);
    assert_eq!(probe("/AWS.ALB/healthcheck").await.0.as_deref(), Some("12"));
    let (health_status, health_body) = probe("/grpc.health.v1.Health/Check").await;
    assert_eq!(health_status.as_deref(), Some("0"));
    assert_eq!(health_body.as_ref(), GRPC_HEALTH_SERVING_FRAME);

    drop(stop_tx.send(true));
    let serve_result = tokio::time::timeout(Duration::from_secs(2), grpc_task)
        .await
        .expect("grpc server must exit promptly on shutdown")
        .expect("grpc task should not panic");
    assert!(serve_result.is_ok());
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn cf_gcp_aws_do_not_ack_mark_healthy_or_bill_on_collector_4xx_in_forward_mode() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let refusing_app = Router::new()
        .route("/v1/logs", post(|| async { StatusCode::BAD_REQUEST }))
        .route("/v1/metrics", post(|| async { StatusCode::BAD_REQUEST }));
    let collector_task = tokio::spawn(async move {
        drop(axum::serve(listener, refusing_app).await);
    });
    let refusing_url = format!("http://{addr}");

    let queue_dir = unique_main_test_dir("connectors-4xx-forward");
    let store = Arc::new(FakeKeyStore::default());
    store.insert_connector(
        "cf_4xx_conn",
        "cf-secret",
        ConnectorRow {
            org_id: "org_4xx".to_owned(),
            service_name: "cloudflare/example.com".to_owned(),
            zone_name: "example.com".to_owned(),
            dataset: "http_requests".to_owned(),
            enabled: true,
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    store.insert_gcp_connector(
        "gcp_4xx_conn",
        "gcp-secret",
        GcpConnectorRow {
            org_id: "org_4xx".to_owned(),
            project_id: "acme-proj".to_owned(),
            logs_enabled: true,
            applied_logs_enabled: Some(true),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    let aws_conn_id = "6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e5f";
    store.insert_aws_connection(
        aws_conn_id,
        "aws-secret",
        AwsConnectionRow {
            org_id: "org_4xx".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );

    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        refusing_url,
        Duration::from_secs(5),
    )
    .await;
    let (state, mut autumn_rx) = with_fake_autumn(state).await;
    let state = Arc::new(state);

    // 1. Cloudflare Logpush
    let (cf_resp, _, _, cf_outcome) = handle_cloudflare_logpush_inner(
        &state,
        "cf_4xx_conn",
        Some("cf-secret"),
        &HeaderMap::new(),
        Bytes::from_static(CLOUDFLARE_BATCH),
    )
    .await
    .expect("4xx is relayed, not raised");
    assert_eq!(cf_resp.status(), StatusCode::BAD_REQUEST);
    assert_eq!(cf_outcome, LogpushOutcome::Rejected);
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);

    // 2. GCP Logpush
    let gcp_resp = gcp_push(&state, "gcp_4xx_conn", Some("gcp-secret"), GCP_LOG_ENTRY).await;
    assert_eq!(gcp_resp.status(), StatusCode::BAD_REQUEST);
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);
    let failures = store.connector_failures.lock().unwrap().clone();
    assert!(
        failures
            .iter()
            .any(|(table, err)| *table == "gcp_connectors" && !err.is_empty()),
        "GCP collector 4xx must record a gcp_connectors failure: {failures:?}"
    );

    // 3. AWS Firehose
    let (aws_status, _aws_json) = aws_deliver(
        &state,
        aws_conn_id,
        Some("aws-secret"),
        Bytes::from(firehose_body(&[&cloudwatch_record()])),
        false,
    )
    .await;
    assert_eq!(
        aws_status,
        StatusCode::BAD_REQUEST,
        "Firehose must not return 200 when collector rejects with 4xx in Forward mode"
    );
    let aws_health = store.aws_stream_health.lock().unwrap().clone();
    assert!(
        aws_health
            .iter()
            .any(|(id, err)| id == aws_conn_id && err.is_some()),
        "Firehose collector 4xx must record a failure for {aws_conn_id}: {aws_health:?}"
    );
    assert!(
        aws_health.iter().all(|(_, err)| err.is_some()),
        "Firehose collector 4xx must never record success: {aws_health:?}"
    );

    // None of the three refused deliveries may bill Autumn.
    let calls = drain_autumn_calls(&mut autumn_rx).await;
    assert!(
        tracked(&calls).is_empty(),
        "collector 4xx refusals in Forward mode must not bill org: {calls:?}"
    );

    collector_task.abort();
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn dual_mode_forward_error_does_not_claim_no_data_was_stored() {
    let queue_dir = unique_main_test_dir("dual-mode-msg");
    let store = Arc::new(FakeKeyStore::default());
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(5),
    )
    .await;
    state.config.write_mode = WriteMode::Dual;

    let err = forward_to_collector(
        &state,
        Signal::Logs,
        "application/x-protobuf",
        None,
        b"payload".to_vec(),
        &test_key(),
        true,
    )
    .await
    .expect_err("closed collector port must return 502/504");
    assert!(
        !err.message.contains("No data was stored"),
        "Dual mode error after WAL commit must not claim no data was stored: {}",
        err.message
    );
    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn cloudflare_connector_validates_id_accepts_header_secrets_and_caps_length() {
    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("cf-hardening");
    let store = Arc::new(FakeKeyStore::default());
    store.insert_connector(
        "cf_hdr_conn",
        "hdr-secret-value",
        ConnectorRow {
            org_id: "org_cf_hdr".to_owned(),
            service_name: "cloudflare/example.com".to_owned(),
            zone_name: "example.com".to_owned(),
            dataset: "http_requests".to_owned(),
            enabled: true,
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(5),
    )
    .await;

    // Malformed connector_id rejected before any store query.
    for bad_id in ["../evil", "bad id", "a/b"] {
        let (err, _) = handle_cloudflare_logpush_inner(
            &state,
            bad_id,
            Some("hdr-secret-value"),
            &HeaderMap::new(),
            Bytes::from_static(CLOUDFLARE_BATCH),
        )
        .await
        .expect_err("malformed connector_id must be rejected");
        assert_eq!(err.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 0);

    // Oversized secret rejected before any store query.
    let huge_secret = "s".repeat(MAX_CONNECTOR_SECRET_LEN + 1);
    let (err, _) = handle_cloudflare_logpush_inner(
        &state,
        "cf_hdr_conn",
        Some(&huge_secret),
        &HeaderMap::new(),
        Bytes::from_static(CLOUDFLARE_BATCH),
    )
    .await
    .expect_err("oversized secret must be rejected");
    assert_eq!(err.status, StatusCode::UNAUTHORIZED);
    assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 0);

    // Header secret via x-maple-connector-secret works without query secret.
    let mut hdr_x = HeaderMap::new();
    hdr_x.insert(
        CONNECTOR_SECRET_HEADER,
        HeaderValue::from_static("hdr-secret-value"),
    );
    let (resp, ..) = handle_cloudflare_logpush_inner(
        &state,
        "cf_hdr_conn",
        None,
        &hdr_x,
        Bytes::from_static(CLOUDFLARE_BATCH),
    )
    .await
    .expect("x-maple-connector-secret must authenticate");
    assert_eq!(resp.status(), StatusCode::OK);

    // Header secret via Authorization: Bearer works without query secret.
    let mut hdr_bearer = HeaderMap::new();
    hdr_bearer.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer hdr-secret-value"),
    );
    let (resp, ..) = handle_cloudflare_logpush_inner(
        &state,
        "cf_hdr_conn",
        None,
        &hdr_bearer,
        Bytes::from_static(CLOUDFLARE_BATCH),
    )
    .await
    .expect("Authorization: Bearer must authenticate");
    assert_eq!(resp.status(), StatusCode::OK);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn upsert_string_attribute_removes_all_prior_duplicates() {
    let mut attrs = vec![
        string_attribute("service.name", "spoofed-1"),
        string_attribute("other", "keep"),
        string_attribute("service.name", "spoofed-2"),
    ];
    upsert_string_attribute(&mut attrs, "service.name", "canonical");
    let matching: Vec<&KeyValue> = attrs
        .iter()
        .filter(|attr| attr.key == "service.name")
        .collect();
    assert_eq!(matching.len(), 1);
    assert_eq!(
        matching[0].value.as_ref().and_then(|v| v.value.as_ref()),
        Some(&any_value::Value::StringValue("canonical".to_owned()))
    );
    assert!(attrs.iter().any(|attr| attr.key == "other"));
}

#[test]
fn parse_public_origin_and_gcp_audience_validation() {
    assert_eq!(parse_public_origin(None).unwrap(), None);
    assert_eq!(parse_public_origin(Some("  ".to_owned())).unwrap(), None);
    assert_eq!(
        parse_public_origin(Some("https://ingest.maple.dev:443/".to_owned())).unwrap(),
        Some("https://ingest.maple.dev".to_owned())
    );
    assert_eq!(
        parse_public_origin(Some("https://ingest.maple.dev:8443".to_owned())).unwrap(),
        Some("https://ingest.maple.dev:8443".to_owned())
    );
    assert!(parse_public_origin(Some("https://ingest.maple.dev/v1".to_owned())).is_err());
    assert!(parse_public_origin(Some("https://ingest.maple.dev?x=1".to_owned())).is_err());
    assert!(parse_public_origin(Some("https://user:pass@ingest.maple.dev".to_owned())).is_err());
    assert!(parse_public_origin(Some("ftp://ingest.maple.dev".to_owned())).is_err());

    let origin = Some("https://ingest.maple.dev");
    assert!(gcp_audience_matches(
        "https://ingest.maple.dev/v1/logpush/gcp/conn_1",
        "conn_1",
        origin,
        true,
    ));
    assert!(!gcp_audience_matches(
        "https://evil.example.com/v1/logpush/gcp/conn_1",
        "conn_1",
        origin,
        true,
    ));
    assert!(!gcp_audience_matches(
        "https://ingest.maple.dev:8443/v1/logpush/gcp/conn_1",
        "conn_1",
        origin,
        true,
    ));
    assert!(!gcp_audience_matches(
        "http://ingest.maple.dev/v1/logpush/gcp/conn_1",
        "conn_1",
        None,
        true,
    ));
    assert!(gcp_audience_matches(
        "http://localhost:4318/v1/logpush/gcp/conn_1",
        "conn_1",
        Some("http://localhost:4318"),
        false,
    ));
    assert!(!gcp_audience_matches(
        "https://ingest.maple.dev/v1/logpush/gcp/conn_1?extra=1",
        "conn_1",
        origin,
        true,
    ));
}

#[test]
fn postgres_config_enforces_tls_and_sends_no_startup_options() {
    // Default sslmode=prefer and explicit sslmode=disable rejected when require_tls=true.
    assert!(parse_postgres_config("postgres://u:p@db.example.com:5432/maple", true).is_err());
    assert!(parse_postgres_config(
        "postgres://u:p@db.example.com:5432/maple?sslmode=disable",
        true
    )
    .is_err());
    assert!(parse_postgres_config(
        "postgres://u:p@db.example.com:5432/maple?sslmode=prefer",
        true
    )
    .is_err());

    // The pooled endpoint rejects an `options` startup parameter, so none is added.
    let cfg = parse_postgres_config(
        "postgres://u:p@db.example.com:5432/maple?sslmode=require",
        true,
    )
    .expect("sslmode=require must pass require_tls=true");
    assert_eq!(cfg.get_options(), None);
}

#[tokio::test]
async fn resolvers_singleflight_hash_keys_fail_closed_and_skip_caching_errors() {
    // 1. Cold OrgRoutingResolver DB failure fails closed (Err).
    let store = Arc::new(FakeKeyStore::default());
    store.routing_errors.store(true, Ordering::Relaxed);
    let routing = make_routing_resolver(Arc::clone(&store), Duration::from_secs(60));
    assert!(
        routing.resolve_org_routing("org_cold_err").await.is_err(),
        "cold org routing lookup must fail closed on DB error"
    );

    // 2. IngestKeyResolver keys caches by hash (never plaintext) and singleflights misses.
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_singleflight_secret_000000000000";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_sf".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store
        .ingest_key_lookup_delay_ms
        .store(40, Ordering::Relaxed);
    let resolver = Arc::new(make_resolver(Arc::clone(&store)));
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let resolver = Arc::clone(&resolver);
        tasks.push(tokio::spawn(async move {
            resolver.resolve_ingest_key(raw_key).await
        }));
    }
    for task in tasks {
        let resolved = task.await.unwrap().unwrap().unwrap();
        assert_eq!(resolved.org_id, "org_sf");
    }
    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        1,
        "concurrent cache misses for the same key must collapse via singleflight"
    );
    assert!(
        resolver.cache.get(raw_key).await.is_none(),
        "positive cache must not store plaintext key"
    );
    let expected_hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
    assert!(
        resolver.cache.get(&expected_hash).await.is_some(),
        "positive cache must be keyed by HMAC hash"
    );

    // Unknown key negative cache also keyed by hash, not plaintext.
    let missing_key = "maple_sk_unknown_hash_only_000000000000";
    assert!(resolver.resolve_ingest_key(missing_key).await.unwrap().is_none());
    assert!(resolver.negative_cache.get(missing_key).await.is_none());
    let missing_hash = hash_ingest_key(missing_key, "test-hmac-key").unwrap();
    assert!(resolver.negative_cache.get(&missing_hash).await.is_some());

    // 3. Disabled Cloudflare connector is briefly cached in negative_cache.
    let cf_store = Arc::new(FakeKeyStore::default());
    cf_store.insert_connector(
        "cf_disabled",
        "cf-secret",
        ConnectorRow {
            org_id: "org_cf_dis".to_owned(),
            service_name: "cloudflare/example.com".to_owned(),
            zone_name: "example.com".to_owned(),
            dataset: "http_requests".to_owned(),
            enabled: false,
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    let cf_key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&cf_store);
    let cf_resolver = CloudflareConnectorResolver::new(
        cf_key_store,
        "test-hmac-key".to_owned(),
        make_routing_resolver(Arc::clone(&cf_store), Duration::from_secs(60)),
        Duration::from_mins(1),
    );
    assert!(cf_resolver
        .resolve_connector("cf_disabled", "cf-secret")
        .await
        .unwrap()
        .is_none());
    assert!(cf_resolver
        .resolve_connector("cf_disabled", "cf-secret")
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        cf_store.connector_fetches.load(Ordering::Relaxed),
        1,
        "disabled Cloudflare connector should be briefly negative-cached"
    );

    // 4. SamplingPolicyResolver & AttributeMappingResolver do not cache DB errors.
    let pol_store = Arc::new(FakeKeyStore::default());
    pol_store
        .sampling_policy_errors
        .store(true, Ordering::Relaxed);
    pol_store
        .attribute_mapping_errors
        .store(true, Ordering::Relaxed);
    pol_store.sampling_policies.lock().unwrap().insert(
        "org_pol".to_owned(),
        SamplingPolicyRow {
            trace_sample_ratio: 0.25,
            always_keep_error_spans: true,
            always_keep_slow_spans_ms: Some(500),
        },
    );
    pol_store.attribute_mappings.lock().unwrap().insert(
        "org_pol".to_owned(),
        vec![AttributeMappingRow {
            source_context: "span".to_owned(),
            source_key: "old".to_owned(),
            target_key: "new".to_owned(),
            operation: "copy".to_owned(),
        }],
    );
    let pol_key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&pol_store);
    let sampling_resolver = SamplingPolicyResolver {
        store: Arc::clone(&pol_key_store),
        cache: Cache::builder()
            .time_to_live(Duration::from_secs(30))
            .max_capacity(16)
            .build(),
    };
    let mapping_resolver = AttributeMappingResolver {
        store: pol_key_store,
        cache: Cache::builder()
            .time_to_live(Duration::from_secs(30))
            .max_capacity(16)
            .build(),
    };
    let fallback_pol = sampling_resolver.resolve_policy("org_pol").await;
    assert!((fallback_pol.trace_sample_ratio - 1.0).abs() < f64::EPSILON);
    assert!(mapping_resolver.resolve_mappings("org_pol").await.is_empty());

    // Recover DB: next lookup must fetch real values immediately (error was not cached).
    pol_store
        .sampling_policy_errors
        .store(false, Ordering::Relaxed);
    pol_store
        .attribute_mapping_errors
        .store(false, Ordering::Relaxed);
    let real_pol = sampling_resolver.resolve_policy("org_pol").await;
    assert!((real_pol.trace_sample_ratio - 0.25).abs() < f64::EPSILON);
    assert_eq!(mapping_resolver.resolve_mappings("org_pol").await.len(), 1);

    // 5. OrgInFlightLimiter prunes zero-count entries on drop.
    let limiter = OrgInFlightLimiter::new(4);
    let permit = limiter.try_acquire("org_prune").expect("permit acquired");
    assert_eq!(limiter.counts.len(), 1);
    drop(permit);
    assert!(
        limiter.counts.is_empty(),
        "zero-count entry must be pruned from OrgInFlightLimiter on drop"
    );

    // 6. Synchronous deduplication of record_source_use before tokio::spawn.
    let use_store = Arc::new(FakeKeyStore::default());
    let use_resolver = make_resolver(Arc::clone(&use_store));
    for _ in 0..50 {
        use_resolver.record_source_use("src_burst", SOURCE_USE_WRITE_INTERVAL);
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        use_store.source_uses.lock().unwrap().len(),
        1,
        "burst of synchronous record_source_use calls must deduplicate to one write"
    );
}

#[test]
fn self_telemetry_gating_and_loopback_detection() {
    assert!(endpoint_loopback_to_self("http://[::1]:4318", 4318, None));
    assert!(endpoint_loopback_to_self("http://[::]:4318", 4318, None));
    assert!(endpoint_loopback_to_self(
        "http://[::ffff:127.0.0.1]:4318",
        4318,
        None
    ));
    assert!(endpoint_loopback_to_self(
        "http://127.0.0.2:4318",
        4318,
        None
    ));
    assert!(endpoint_loopback_to_self(
        "http://localhost:4318",
        4318,
        None
    ));
    assert!(endpoint_loopback_to_self(
        "http://0.0.0.0:4318",
        4318,
        None
    ));
    assert!(endpoint_loopback_to_self(
        "http://[::1]:4317",
        4318,
        Some(4317)
    ));
    assert!(!endpoint_loopback_to_self(
        "http://[::1]:4317",
        4318,
        None
    ));
    assert!(!endpoint_loopback_to_self(
        "https://collector.example.com:4318",
        4318,
        Some(4317)
    ));

    // Unset INGEST_FORWARD_OTLP_ENDPOINT disables self-telemetry regardless of URL.
    assert!(!should_export_self_telemetry(
        false,
        "https://collector.example.com",
        4318,
        Some(4317)
    ));
    assert!(!should_export_self_telemetry(
        true,
        "http://[::1]:4317",
        4318,
        Some(4317)
    ));
    assert!(should_export_self_telemetry(
        true,
        "https://collector.example.com",
        4318,
        Some(4317)
    ));
}

#[tokio::test]
async fn shutdown_watch_stops_pruner_and_blocking_shutdown_is_bounded() {
    let store: Arc<dyn KeyStore> = Arc::new(FakeKeyStore::default());
    let cookieless = CookielessVisitors::new(store);
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let handle = cookieless.spawn_pruner(stop_rx);
    drop(stop_tx.send(true));
    tokio::time::timeout(Duration::from_secs(1), handle)
        .await
        .expect("cookieless pruner must exit promptly when shutdown watch fires")
        .expect("pruner task should not panic");

    let started = Instant::now();
    shutdown_blocking_with_timeout(
        "test_stalled_provider",
        Duration::from_millis(30),
        || {
            std::thread::sleep(Duration::from_secs(5));
        },
    )
    .await;
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "blocking shutdown helper must return within timeout budget"
    );

    let stalled = tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(10)).await;
    });
    let task_started = Instant::now();
    await_shutdown_task("test_stalled_task", stalled, Duration::from_millis(30)).await;
    assert!(
        task_started.elapsed() < Duration::from_secs(1),
        "await_shutdown_task must abort stalled tasks within budget"
    );
    assert_eq!(
        remaining_shutdown_budget(
            Instant::now()
                .checked_sub(Duration::from_secs(10))
                .unwrap_or_else(Instant::now),
            Duration::from_secs(1),
        ),
        Duration::ZERO
    );
}

#[test]
fn grpc_status_and_error_kind_mapping_covers_collector_rejections() {
    assert_eq!(
        grpc_status_for_collector_rejection(StatusCode::TOO_MANY_REQUESTS).code(),
        tonic::Code::Unavailable
    );
    assert_eq!(
        grpc_status_for_collector_rejection(StatusCode::UNAUTHORIZED).code(),
        tonic::Code::Unauthenticated
    );
    assert_eq!(
        grpc_status_for_collector_rejection(StatusCode::FORBIDDEN).code(),
        tonic::Code::PermissionDenied
    );
    assert_eq!(
        grpc_status_for_collector_rejection(StatusCode::PAYLOAD_TOO_LARGE).code(),
        tonic::Code::ResourceExhausted
    );
    assert_eq!(
        grpc_status_for_collector_rejection(StatusCode::REQUEST_TIMEOUT).code(),
        tonic::Code::DeadlineExceeded
    );
    assert_eq!(
        grpc_status_for_collector_rejection(StatusCode::BAD_REQUEST).code(),
        tonic::Code::InvalidArgument
    );

    assert_eq!(grpc_error_kind(tonic::Code::Unauthenticated), "auth");
    assert_eq!(grpc_error_kind(tonic::Code::PermissionDenied), "forbidden");
    assert_eq!(grpc_error_kind(tonic::Code::ResourceExhausted), "throttle");
    assert_eq!(grpc_error_kind(tonic::Code::InvalidArgument), "bad_request");
    assert_eq!(
        grpc_error_kind(tonic::Code::Unimplemented),
        "unsupported_media"
    );
    assert_eq!(grpc_error_kind(tonic::Code::DeadlineExceeded), "timeout");
    assert_eq!(grpc_error_kind(tonic::Code::Unavailable), "unavailable");
    assert_eq!(grpc_error_kind(tonic::Code::Internal), "error");
}

#[test]
fn org_in_flight_limiter_prunes_zero_count_entries_on_drop() {
    let limiter = OrgInFlightLimiter::new(2);
    let first = limiter.try_acquire("org_ephemeral").expect("first permit");
    let second = limiter.try_acquire("org_ephemeral").expect("second permit");
    assert!(limiter.try_acquire("org_ephemeral").is_none());
    assert_eq!(limiter.counts.len(), 1);
    drop(first);
    assert_eq!(limiter.counts.len(), 1);
    drop(second);
    assert_eq!(
        limiter.counts.len(),
        0,
        "dropping the final permit must prune the idle org entry"
    );
}

fn make_resolver_with_ttls(
    store: Arc<FakeKeyStore>,
    cache_ttl: Duration,
    stale_grace: Duration,
    refresh_backoff: Duration,
) -> IngestKeyResolver {
    let routing = make_routing_resolver(Arc::clone(&store), Duration::from_mins(1));
    let store: Arc<dyn KeyStore> = store;
    IngestKeyResolver {
        store,
        lookup_hmac_key: "test-hmac-key".to_owned(),
        cache: Cache::builder()
            .time_to_live(cache_ttl)
            .max_capacity(16)
            .build(),
        last_known: ingest_key_last_known_cache(cache_ttl.saturating_add(stale_grace)),
        refresh_backoff: ingest_key_refresh_backoff_cache(refresh_backoff),
        negative_cache: Cache::builder()
            .time_to_live(Duration::from_secs(30))
            .max_capacity(16)
            .build(),
        routing,
        recent_key_uses: recent_key_uses_cache(),
        recent_key_rejections: recent_key_rejections_cache(),
        in_flight_key_uses: Arc::new(DashMap::new()),
        in_flight_key_rejections: Arc::new(DashMap::new()),
        lookup_semaphore: key_lookup_semaphore(),
        refresh_lookup_semaphore: key_refresh_semaphore(),
        source_claims: source_claims_cache(Duration::from_mins(1)),
        blocked_keys: Arc::default(),
    }
}

#[tokio::test]
async fn refresh_uses_dedicated_slots_while_cold_slots_are_flooded() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_legit_refresh_under_flood_000001";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_legit".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let resolver = make_resolver_with_ttls(
        Arc::clone(&store),
        Duration::from_millis(15),
        Duration::from_secs(60),
        Duration::from_secs(5),
    );

    // Warm the legitimate key into `cache` and `last_known`.
    let first = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("initial resolve should succeed")
        .expect("legit key should resolve");
    assert_eq!(first.org_id, "org_legit");
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);

    // Let positive cache TTL expire so the next request must refresh.
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Saturate every cold lookup slot to simulate an unknown-key flood.
    let _held_cold_permits = resolver
        .lookup_semaphore
        .acquire_many(
            u32::try_from(resolvers::MAX_CONCURRENT_COLD_KEY_LOOKUPS).unwrap(),
        )
        .await
        .expect("acquire all cold permits");
    assert_eq!(resolver.lookup_semaphore.available_permits(), 0);

    // Previously-valid key must refresh immediately via the dedicated refresh
    // semaphore rather than blocking on the flooded cold semaphore.
    let refreshed = tokio::time::timeout(
        Duration::from_millis(250),
        resolver.resolve_ingest_key(raw_key),
    )
    .await
    .expect("refresh must not wait behind flooded cold lookup slots")
    .expect("refresh should succeed")
    .expect("legit key should still resolve");
    assert_eq!(refreshed.org_id, "org_legit");
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn org_routing_read_deadline_serves_last_known_and_fails_closed_without_it() {
    let store = Arc::new(FakeKeyStore::default());
    store.routing_hangs.store(true, Ordering::Relaxed);
    let store: Arc<dyn KeyStore> = store;
    let resolver = OrgRoutingResolver {
        store,
        cache: Cache::builder().max_capacity(16).build(),
        last_known: org_routing_last_known_cache(),
        refresh_backoff: org_routing_refresh_backoff_cache(),
        read_timeout: Duration::from_millis(20),
    };
    let known = OrgRouting {
        self_managed: true,
        clickhouse_ready: true,
    };
    resolver
        .last_known
        .insert("org_known".to_owned(), known)
        .await;

    let served = tokio::time::timeout(
        Duration::from_secs(2),
        resolver.resolve_org_routing("org_known"),
    )
    .await
    .expect("a hung routing read must hit its deadline")
    .expect("last-known routing is served after the deadline");
    assert!(served.self_managed && served.clickhouse_ready);

    let error = tokio::time::timeout(
        Duration::from_secs(2),
        resolver.resolve_org_routing("org_unknown"),
    )
    .await
    .expect("a hung routing read must hit its deadline")
    .expect_err("no last-known routing fails closed, never shared routing");
    assert!(error.contains("timed out"), "{error}");
}

#[tokio::test]
async fn stale_routing_failure_after_a_recorded_miss_is_a_rejection() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_recorded_miss_during_routing_0001";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_recorded_miss".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let resolver = make_resolver_with_ttls(
        Arc::clone(&store),
        Duration::from_mins(1),
        Duration::from_mins(1),
        Duration::from_mins(1),
    );
    resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("initial resolve should succeed")
        .expect("key should resolve");
    let key_hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
    let stale = resolver
        .last_known
        .get(&key_hash)
        .await
        .expect("resolve records last-known identity");

    // No routing to fall back on, and the routing read fails.
    resolver.routing.cache.invalidate_all();
    resolver.routing.last_known.invalidate_all();
    store.routing_errors.store(true, Ordering::Relaxed);
    assert!(
        resolver.resolve_stale(&key_hash, stale.clone()).await.is_err(),
        "without a confirmed miss the routing error stays retryable"
    );

    // An authoritative miss recorded while routing was pending.
    resolver.last_known.invalidate(&key_hash).await;
    resolver.negative_cache.insert(key_hash.clone(), ()).await;
    assert!(
        resolver
            .resolve_stale(&key_hash, stale)
            .await
            .expect("a recorded miss is a rejection, not a retryable error")
            .is_none()
    );
}

/// Collects the names of span fields recorded as `true` on this thread.
#[derive(Clone, Default)]
struct TrueFieldCapture(Arc<std::sync::Mutex<Vec<String>>>);

impl TrueFieldCapture {
    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl tracing::field::Visit for TrueFieldCapture {
    fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
        if value {
            self.0.lock().unwrap().push(field.name().to_owned());
        }
    }
    fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for TrueFieldCapture {
    fn on_record(
        &self,
        _: &tracing::Id,
        values: &tracing::span::Record<'_>,
        _: tracing_subscriber::layer::Context<'_, S>,
    ) {
        values.record(&mut self.clone());
    }
}

#[tokio::test]
async fn serving_last_known_identity_or_routing_marks_the_auth_span() {
    use tracing::Instrument;
    let capture = TrueFieldCapture::default();
    let _guard = tracing::subscriber::set_default(
        tracing_subscriber::registry().with(capture.clone()),
    );
    let stale_marks = |capture: &TrueFieldCapture| {
        capture
            .take()
            .iter()
            .filter(|name| *name == "maple.ingest.auth.stale")
            .count()
    };

    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_stale_span_marker_00000000000001";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_stale_span".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let resolver = make_resolver_with_ttls(
        Arc::clone(&store),
        Duration::from_millis(50),
        Duration::from_secs(5),
        Duration::from_secs(1),
    );
    resolver
        .resolve_ingest_key(raw_key)
        .instrument(auth_internal_span())
        .await
        .expect("initial resolve")
        .expect("found");
    assert_eq!(stale_marks(&capture), 0, "a fresh read is not stale");

    tokio::time::sleep(Duration::from_millis(100)).await;
    store.ingest_key_errors.store(true, Ordering::Relaxed);
    resolver
        .resolve_ingest_key(raw_key)
        .instrument(auth_internal_span())
        .await
        .expect("stale identity serves")
        .expect("key present");
    assert!(
        stale_marks(&capture) > 0,
        "stale identity must mark the span"
    );

    let routing = make_routing_resolver(Arc::clone(&store), Duration::from_millis(15));
    routing
        .resolve_org_routing("org_span")
        .await
        .expect("warm routing");
    tokio::time::sleep(Duration::from_millis(30)).await;
    store.routing_errors.store(true, Ordering::Relaxed);
    routing
        .resolve_org_routing("org_span")
        .instrument(auth_internal_span())
        .await
        .expect("last-known routing serves");
    assert_eq!(stale_marks(&capture), 1, "stale routing must mark the span");
}

#[tokio::test]
async fn resolve_ingest_key_serves_bounded_stale_on_store_error_and_backs_off() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_stale_grace_test_00000000000001";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_stale".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let resolver = make_resolver_with_ttls(
        Arc::clone(&store),
        Duration::from_millis(50),
        Duration::from_secs(2),
        Duration::from_secs(1),
    );

    // Warm key. Wide TTL margins keep slow runners inside each phase.
    let warmed = Instant::now();
    let first = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("initial resolve")
        .expect("found");
    assert_eq!(first.org_id, "org_stale");
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);

    // Cold key must still fail closed on store error.
    store.ingest_key_errors.store(true, Ordering::Relaxed);
    assert!(
        resolver
            .resolve_ingest_key("maple_sk_never_seen_cold_00000000000001")
            .await
            .is_err(),
        "cold key with no last_known must fail closed on store error"
    );

    // Wait for positive cache to expire while still inside stale grace.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let fetches_before = store.ingest_key_fetches.load(Ordering::Relaxed);

    // First refresh hits the store, fails transiently, sets backoff, and serves stale.
    let stale = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("warm key must serve bounded stale on transient store error")
        .expect("stale key should be returned");
    assert_eq!(stale.org_id, "org_stale");
    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        fetches_before + 1
    );

    // Subsequent calls inside refresh backoff serve stale without hitting the store.
    for _ in 0..5 {
        let during_backoff = resolver
            .resolve_ingest_key(raw_key)
            .await
            .expect("stale during backoff")
            .expect("key present");
        assert_eq!(during_backoff.org_id, "org_stale");
    }
    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        fetches_before + 1,
        "refresh backoff must prevent hammering the store on every request"
    );

    // A late stale read at ~1.7s: a renewing deadline would now run to ~3.75s.
    tokio::time::sleep(Duration::from_millis(1_700).saturating_sub(warmed.elapsed())).await;
    let late = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("late stale read inside grace")
        .expect("key present");
    assert_eq!(late.org_id, "org_stale");

    // Between the fixed (~2.05s) and renewed deadlines, the fixed one must win.
    tokio::time::sleep(Duration::from_millis(2_400).saturating_sub(warmed.elapsed())).await;
    assert!(
        resolver.resolve_ingest_key(raw_key).await.is_err(),
        "stale reads must not extend the grace deadline"
    );
}

#[tokio::test]
async fn failed_routing_read_backs_off_while_last_known_routing_serves() {
    let store = Arc::new(FakeKeyStore::default());
    let routing = make_routing_resolver(Arc::clone(&store), Duration::from_millis(15));
    routing.resolve_org_routing("org_backoff").await.expect("warm routing");
    assert_eq!(store.routing_fetches.load(Ordering::Relaxed), 1);

    tokio::time::sleep(Duration::from_millis(30)).await;
    store.routing_errors.store(true, Ordering::Relaxed);
    for _ in 0..3 {
        routing
            .resolve_org_routing("org_backoff")
            .await
            .expect("last-known routing serves during the outage");
    }
    assert_eq!(
        store.routing_fetches.load(Ordering::Relaxed),
        2,
        "a failed routing read must back off instead of re-reading per request"
    );
}

#[tokio::test]
async fn key_in_backoff_refreshes_when_stale_routing_cannot_resolve() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_backoff_routing_fallthrough_0001";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_fallthrough".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let resolver = make_resolver_with_ttls(
        Arc::clone(&store),
        Duration::from_millis(15),
        Duration::from_secs(60),
        Duration::from_secs(5),
    );
    resolver.resolve_ingest_key(raw_key).await.expect("warm").expect("found");

    // Key refresh fails once, putting the key in backoff.
    tokio::time::sleep(Duration::from_millis(30)).await;
    store.ingest_key_errors.store(true, Ordering::Relaxed);
    resolver.resolve_ingest_key(raw_key).await.expect("stale").expect("found");

    // Routing is gone and unreadable, but the store answers the joined key read.
    resolver.routing.cache.invalidate("org_fallthrough").await;
    resolver.routing.last_known.invalidate("org_fallthrough").await;
    store.routing_errors.store(true, Ordering::Relaxed);
    store.ingest_key_errors.store(false, Ordering::Relaxed);
    let fetches_before = store.ingest_key_fetches.load(Ordering::Relaxed);
    let resolved = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("the key read must supply routing")
        .expect("found");
    assert_eq!(resolved.org_id, "org_fallthrough");
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), fetches_before + 1);
}

#[tokio::test]
async fn resolve_ingest_key_never_serves_stale_after_authoritative_revocation() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_revoked_key_test_00000000000001";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_revoked".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let resolver = make_resolver_with_ttls(
        Arc::clone(&store),
        Duration::from_millis(15),
        Duration::from_secs(60),
        Duration::from_secs(5),
    );

    let first = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("initial resolve")
        .expect("found");
    assert_eq!(first.org_id, "org_revoked");

    // Revoke key in store and let positive cache expire.
    store.remove_private(raw_key);
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Authoritative NotFound must reject immediately and clear last_known.
    let after_revoke = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("authoritative not-found is Ok(None), not 503");
    assert!(
        after_revoke.is_none(),
        "revoked key must never be served stale after an authoritative miss"
    );

    let key_hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
    assert!(
        resolver.last_known.get(&key_hash).await.is_none(),
        "authoritative miss must invalidate last_known"
    );

    // Even if the store later suffers an outage and negative cache is cleared,
    // the revoked key must not resurrect from last_known.
    resolver.negative_cache.invalidate(&key_hash).await;
    store.ingest_key_errors.store(true, Ordering::Relaxed);
    assert!(
        resolver.resolve_ingest_key(raw_key).await.is_err(),
        "revoked key must fail closed rather than resurrecting stale identity"
    );
}

#[tokio::test]
async fn malformed_ingest_keys_are_rejected_before_taking_a_store_slot() {
    let store = Arc::new(FakeKeyStore::default());
    let resolver = make_resolver(Arc::clone(&store));
    // Any path that tries to take a lookup slot now errors instead of Ok(None).
    resolver.lookup_semaphore.close();
    resolver.refresh_lookup_semaphore.close();

    let malformed = [
        "",
        "not_a_maple_key",
        "maple_pk_",
        "maple_sk_",
        "maple_src_",
        "maple_src_pk_",
        "maple_pk_has space",
        "maple_sk_bad/char",
        "maple_src_bad+char",
        "maple_sk_bad=pad",
        "maple_pk_unicode_\u{00e9}",
    ];
    for key in malformed {
        assert!(
            infer_ingest_key_type(key).is_none(),
            "malformed key {key:?} must be rejected by infer_ingest_key_type"
        );
        let resolved = resolver
            .resolve_ingest_key(key)
            .await
            .expect("malformed key should return Ok(None)");
        assert!(resolved.is_none());
    }

    let oversized = format!("maple_pk_{}", "a".repeat(MAX_INGEST_KEY_LEN));
    assert!(infer_ingest_key_type(&oversized).is_none());
    assert!(resolver
        .resolve_ingest_key(&oversized)
        .await
        .expect("oversized key should return Ok(None)")
        .is_none());

    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        0,
        "malformed keys must never reach the store or take a lookup slot"
    );

    assert!(matches!(
        infer_ingest_key_type("maple_pk_AbCd0123_-xyz"),
        Some(IngestKeyType::Public)
    ));
    assert!(matches!(
        infer_ingest_key_type("maple_sk_AbCd0123_-xyz"),
        Some(IngestKeyType::Private)
    ));
    assert!(matches!(
        infer_ingest_key_type("maple_src_AbCd0123_-xyz"),
        Some(IngestKeyType::Source)
    ));
    assert!(matches!(
        infer_ingest_key_type("maple_src_pk_AbCd0123_-xyz"),
        Some(IngestKeyType::Source)
    ));
}

#[test]
fn secret_bearing_configs_redact_credentials_in_debug() {
    let wal_secret = "wJalrXUtnFEMI/SECRET_WAL_KEY";
    let wal_settings = config::WalStoreSettings {
        store: maple_ingest::wal_store::WalStoreConfig {
            endpoint: "https://s3.us-east-1.amazonaws.com".to_owned(),
            bucket: "maple-wal".to_owned(),
            region: "us-east-1".to_owned(),
            prefix: "wal".to_owned(),
            timeout: Duration::from_secs(10),
            orphan_after: Duration::from_secs(600),
            heartbeat_interval: Duration::from_secs(60),
            ship_grace: Duration::from_secs(5),
        },
        access_key_id: Some("AKIAIOSFODNN7EXAMPLE".to_owned()),
        secret_access_key: Some(wal_secret.to_owned()),
    };
    let wal_debug = format!("{wal_settings:?}");
    assert!(!wal_debug.contains(wal_secret));
    assert!(wal_debug.contains("[REDACTED]"));

    let tb_secret = "p.eyJ0b2tlbiI6InNlY3JldF90aW55YmlyZCJ9";
    let tb_cfg = TinybirdConfig {
        endpoint: "https://api.tinybird.co".to_owned(),
        token: tb_secret.to_owned(),
        queue_dir: PathBuf::from("/tmp/wal"),
        queue_max_bytes: 1024,
        org_queue_max_bytes: 512,
        queue_channel_capacity: 16,
        wal_shards: 2,
        wal_segment_max_bytes: 1024,
        wal_store_heartbeat_interval: Duration::from_secs(60),
        queue_max_age: Duration::from_secs(300),
        batch_max_rows: 100,
        batch_max_bytes: 1024,
        batch_max_wait: Duration::from_millis(100),
        export_max_attempts: 3,
        clickhouse_export_timeout: Duration::from_secs(3),
        clickhouse_breaker: ClickHouseBreakerConfig::default(),
        clickhouse_allow_private_endpoints: false,
        datasources: DatasourceNames::defaults(),
        datasource_session_replays: "session_replays".to_owned(),
        datasource_session_replay_events: "session_replay_events".to_owned(),
        datasource_session_events: "session_events".to_owned(),
        datasource_product_events: "product_events".to_owned(),
        datasource_profiles: "profiles".to_owned(),
    };
    let tb_debug = format!("{tb_cfg:?}");
    assert!(!tb_debug.contains(tb_secret));
    assert!(tb_debug.contains("[REDACTED]"));

    let ch_secret = "ch_super_secret_password_99";
    let ch_target = maple_ingest::telemetry::ClickHouseTarget {
        endpoint: "https://ch.example.com".to_owned(),
        user: "maple".to_owned(),
        password: ch_secret.to_owned(),
        database: "default".to_owned(),
    };
    let ch_debug = format!("{ch_target:?}");
    assert!(!ch_debug.contains(ch_secret));
    assert!(ch_debug.contains("[REDACTED]"));

    let ecs_auth = "ecs_container_auth_token_secret";
    let provider = AwsCredentialsProvider::Container {
        #[expect(
            clippy::useless_conversion,
            reason = "identity in normal builds; under `--features hotpath` this wraps \
                      the client in the instrumented type"
        )]
        client: Client::new().into(),
        url: "http://169.254.170.2/v2/credentials/test".to_owned(),
        authorization: Some(ecs_auth.to_owned()),
        cached: tokio::sync::Mutex::new(None),
    };
    let provider_debug = format!("{provider:?}");
    assert!(!provider_debug.contains(ecs_auth));
    assert!(provider_debug.contains("[REDACTED]"));

    let rule_salt = "org_pii_hash_salt_secret";
    let rows = IngestRuleRows {
        rules: Vec::new(),
        hash_salt: rule_salt.to_owned(),
    };
    let rows_debug = format!("{rows:?}");
    assert!(!rows_debug.contains(rule_salt));
    assert!(rows_debug.contains("[REDACTED]"));

    let (compiled, _invalid) = ingest_rules::CompiledRules::compile(
        Vec::new(),
        rule_salt.to_owned(),
    )
    .expect("empty ruleset compiles");
    let compiled_debug = format!("{compiled:?}");
    assert!(!compiled_debug.contains(rule_salt));
    assert!(compiled_debug.contains("[REDACTED]"));
}

#[test]
fn public_key_rate_limit_config_parses_default_disabled_and_positive_values() {
    assert_eq!(
        parse_public_key_rate_limit_rps(None),
        Ok(Some(DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS))
    );
    assert_eq!(
        parse_public_key_rate_limit_rps(Some("  ".to_owned())),
        Ok(Some(DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS))
    );
    assert_eq!(parse_public_key_rate_limit_rps(Some("0".to_owned())), Ok(None));
    assert_eq!(
        parse_public_key_rate_limit_rps(Some("250".to_owned())),
        Ok(Some(250))
    );
    assert!(parse_public_key_rate_limit_rps(Some("-1".to_owned())).is_err());
    assert!(parse_public_key_rate_limit_rps(Some("many".to_owned())).is_err());
}

#[tokio::test]
async fn public_key_is_refused_on_prometheus_remote_write_and_vercel_drains_without_burning_quota(
) {
    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("pk-server-only-routes");
    let store = Arc::new(FakeKeyStore::default());
    let pk = "maple_pk_test_server_only";
    let sk = "maple_sk_test_server_only";
    let row = KeyRow {
        org_id: "org_pk_server_only".to_owned(),
        self_managed: false,
        clickhouse_ready: false,
    };
    store.insert_public(pk, row.clone());
    store.insert_private(sk, row);
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    // Tight budget: rejected server-only requests must not spend it.
    state.config.public_key_rate_limit_rps = Some(1);

    let server_only_ingresses = [
        ("prometheus remote write", Ingress::PrometheusRemoteWrite),
        ("vercel log drain", Ingress::VercelLogDrain),
        ("vercel ai gateway drain", Ingress::VercelAiGatewayDrain),
        (
            "vercel speed insights drain",
            Ingress::VercelEventDrain(EventDrain::SpeedInsights),
        ),
        (
            "vercel web analytics drain",
            Ingress::VercelEventDrain(EventDrain::WebAnalytics),
        ),
        (
            "vercel audit log drain",
            Ingress::VercelEventDrain(EventDrain::AuditLog),
        ),
    ];
    for (name, ingress) in server_only_ingresses {
        let (error, error_kind) = handle_signal_inner(
            &state,
            &test_headers(pk),
            Bytes::from_static(b"[]"),
            ingress,
        )
        .await
        .expect_err(name);
        assert_eq!(error.status, StatusCode::FORBIDDEN, "{name}");
        assert_eq!(error.kind.code, INGEST_SIGNAL_NOT_ALLOWED.code, "{name}");
        assert_eq!(error_kind, "forbidden", "{name}");
    }

    // A legitimate browser/OTLP request still has its full rate-limit token.
    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(pk),
        Bytes::from(test_log_request("after refused server-only").encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("rejected server-only requests must not consume public key rate limit");
    assert_eq!(response.status(), StatusCode::OK);

    // Private key still works on Vercel drains.
    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(sk),
        Bytes::from_static(b"[]"),
        Ingress::VercelLogDrain,
    )
    .await
    .expect("private key remains accepted on Vercel drain");
    assert_eq!(response.status(), StatusCode::OK);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn public_key_is_admitted_on_profiles() {
    // Server setup snippets carry `maple_pk_` when the viewer cannot read the private key.
    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("pk-profiles");
    let store = Arc::new(FakeKeyStore::default());
    let pk = "maple_pk_test_profiles_admitted";
    store.insert_public(
        pk,
        KeyRow {
            org_id: "org_pk_profiles".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;

    let result =
        handle_profiles_inner(&state, &bearer_headers(pk), Bytes::from_static(b"{}")).await;
    if let Err(error) = &result {
        assert_ne!(error.status, StatusCode::FORBIDDEN, "{}", error.message);
        assert_ne!(error.kind.code, INGEST_SIGNAL_NOT_ALLOWED.code);
    }

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn header_source_claims_ignore_public_keys_while_accepting_private_keys() {
    let mut public_key = test_key();
    public_key.key_type = IngestKeyType::Public;
    assert!(!public_key.accepts_header_source_claims());
    assert!(public_key.accepts_source_claims());

    let private_key = test_key();
    assert!(private_key.accepts_header_source_claims());
    assert!(private_key.accepts_source_claims());

    let mut headers = HeaderMap::new();
    headers.insert(SOURCE_ID_HEADER, "src_vercel".parse().expect("header value"));

    let mut public_decoded = DecodedPayload::Logs(test_log_request("public header claim"));
    apply_header_source_claim(&mut public_decoded, &headers, &public_key);
    assert_eq!(resource_claims(&public_decoded), vec![None]);

    let mut private_decoded =
        DecodedPayload::Logs(test_log_request("private header claim"));
    apply_header_source_claim(&mut private_decoded, &headers, &private_key);
    assert_eq!(
        resource_claims(&private_decoded),
        vec![Some("src_vercel".to_owned())]
    );
}

#[tokio::test]
async fn public_key_rate_limit_caps_public_keys_without_throttling_private_keys() {
    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("pk-rate-limit");
    let store = Arc::new(FakeKeyStore::default());
    let pk = "maple_pk_test_rate_limited";
    let sk = "maple_sk_test_rate_unlimited";
    let row = KeyRow {
        org_id: "org_pk_rate_limit".to_owned(),
        self_managed: false,
        clickhouse_ready: false,
    };
    store.insert_public(pk, row.clone());
    store.insert_private(sk, row);
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    state.config.public_key_rate_limit_rps = Some(2);

    let body = || Bytes::from(test_log_request("rate-limit").encode_to_vec());
    for attempt in 0..2 {
        let (response, ..) = handle_signal_inner(
            &state,
            &test_headers(pk),
            body(),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("within public key rate limit");
        assert_eq!(response.status(), StatusCode::OK, "attempt {attempt}");
    }

    // Third HTTP OTLP request in the same second is 429.
    let (error, error_kind) = handle_signal_inner(
        &state,
        &test_headers(pk),
        body(),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect_err("public key past its RPS cap must be throttled");
    assert_eq!(error.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(error.kind.code, "ingest_key_rate_limited");
    assert_eq!(error.kind.retry_after_seconds, Some(1));
    assert_eq!(error_kind, "throttle");

    // Replay/event endpoints share the same public key bucket.
    let event_error =
        resolve_replay_key(&state, &bearer_headers(pk), &[SourceSignal::Events])
            .await
            .err()
            .expect("events endpoint shares public key rate limit");
    assert_eq!(event_error.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(event_error.kind.code, "ingest_key_rate_limited");

    // gRPC OTLP maps the same refusal to ResourceExhausted.
    let grpc_status = admit_grpc_export(&state, &bearer_headers(pk), Signal::Logs)
        .await
        .err()
        .expect("gRPC shares public key rate limit");
    assert_eq!(grpc_status.code(), tonic::Code::ResourceExhausted);
    // RetryInfo makes OTLP exporters retry the batch instead of dropping it.
    let details = grpc_status.details();
    let needle = b"type.googleapis.com/google.rpc.RetryInfo";
    assert!(
        details.windows(needle.len()).any(|window| window == needle),
        "throttled gRPC export must carry RetryInfo"
    );

    // The MAPLE_TEST sentinel is a public key too, but its acked exports are never throttled.
    for attempt in 0..5 {
        let (resolved, admission) =
            admit_grpc_export(&state, &bearer_headers(SENTINEL_TOKEN), Signal::Logs)
                .await
                .unwrap_or_else(|status| panic!("sentinel attempt {attempt}: {status}"));
        assert_eq!(resolved.org_id, SENTINEL_ORG_ID);
        assert_eq!(admission, KeyAdmission::Ingest);
    }

    // Private key for the same org is never capped by public_key_rate_limit_rps.
    for attempt in 0..5 {
        let (response, ..) = handle_signal_inner(
            &state,
            &test_headers(sk),
            body(),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("private key must not be capped by public key rate limit");
        assert_eq!(response.status(), StatusCode::OK, "private attempt {attempt}");
    }

    // Disabling the cap (`None`) admits public key requests again immediately.
    state.config.public_key_rate_limit_rps = None;
    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(pk),
        body(),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("disabled public key rate limit admits traffic");
    assert_eq!(response.status(), StatusCode::OK);

    drop(std::fs::remove_dir_all(&queue_dir));
}
