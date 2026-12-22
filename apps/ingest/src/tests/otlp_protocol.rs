use super::*;
use maple_ingest::metrics;
use maple_ingest::rpc_status;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceResponse;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceResponse;
use opentelemetry_proto::tonic::collector::trace::v1::{
    ExportTraceServiceRequest, ExportTraceServiceResponse,
};

use crate::admission::{self, INGEST_ENCODE_FAILED, INGEST_ROW_EXPANSION};
use crate::build_http_app;
use crate::delivery::{delivery_error_kind, process_error_kind};
use crate::grpc::{self, grpc_otel_status_for_rejection, grpc_router};
use crate::otlp_ingest::{handle_signal, handle_signal_inner, Ingress};
use crate::payload::{decode_busy, invalid_payload};
use crate::profile_ingest::{profiles_loss_kind, profiles_row_expansion};
use crate::replay_blob::REPLAY_EXHAUSTED;

/// The delay of the `RetryInfo` in a gRPC status's details, in seconds.
fn grpc_retry_delay(status: &tonic::Status) -> Option<i64> {
    rpc_status::Status::decode(status.details())
        .ok()?
        .retry_delay_seconds()
}

/// An exporter retries `RESOURCE_EXHAUSTED` only when it carries a `RetryInfo`.
#[tokio::test]
async fn grpc_own_throttles_carry_retry_info() {
    use tonic::codegen::Service as _;

    let queue_dir = unique_main_test_dir("grpc-retry-info");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_grpc_retry_info";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_grpc_retry_info".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    let mut state = test_app_state(
        store,
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_millis(5),
    )
    .await;
    state.org_inflight_limiter = OrgInFlightLimiter::new(1);
    let state = Arc::new(state);
    let mut router = grpc_router(Arc::clone(&state));

    // The org's one in-flight slot is taken.
    let slot = state
        .org_inflight_limiter
        .try_acquire("org_grpc_retry_info")
        .unwrap();
    let frame = grpc_frame(&test_log_request("throttled").encode_to_vec());
    let refused = router
        .call(grpc_export_request(raw_key, frame))
        .await
        .unwrap();
    drop(slot);
    let status = tonic::Status::from_header_map(refused.headers()).unwrap();
    assert_eq!(status.code(), tonic::Code::ResourceExhausted);
    assert_eq!(grpc_retry_delay(&status), Some(1), "the HTTP path's Retry-After");

    // A source over its own requests/second limit.
    let status = grpc::grpc_status_for_key_rejection(&ApiError::tagged(
        StatusCode::TOO_MANY_REQUESTS,
        &admission::INGEST_KEY_RATE_LIMITED,
        "Ingest key rate limit reached",
    ));
    assert_eq!(status.code(), tonic::Code::ResourceExhausted);
    assert_eq!(grpc_retry_delay(&status), Some(1));

    // The org's queue is full, and an export lane is backed up.
    for (refusal, delay) in [
        (PipelineError::Throttled("org queue full"), 1),
        (PipelineError::Backpressure("lane full"), 2),
    ] {
        let status = grpc::grpc_status_for_refusal(api_error_from_pipeline(&refusal));
        assert_eq!(status.code(), tonic::Code::ResourceExhausted);
        assert_eq!(grpc_retry_delay(&status), Some(delay));
    }

    // A throttle with no known delay falls back to the code exporters always retry.
    let no_delay = ApiError::tagged(
        StatusCode::TOO_MANY_REQUESTS,
        &admission::INGEST_INTERNAL_ERROR,
        "throttled",
    );
    assert_eq!(
        grpc::grpc_status_for_throttle(&no_delay).code(),
        tonic::Code::Unavailable
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A batch that cannot be encoded fails the same way when resent, and the part
/// of it already written is stored again: the reply must not invite a retry.
#[test]
fn a_profiles_encode_failure_is_counted_as_encode_not_decode() {
    let encode = ApiError::tagged(
        StatusCode::BAD_REQUEST,
        &INGEST_ENCODE_FAILED,
        "Maple could not encode these profiles for storage.",
    );
    assert_eq!(profiles_loss_kind(&encode), Some("encode"));
    // The other refusals keep the reason they had.
    let undecodable = invalid_payload("profiles", "protobuf", "bad varint");
    assert_eq!(profiles_loss_kind(&undecodable), Some("decode"));
    let expansion = profiles_row_expansion(1024);
    assert_eq!(
        profiles_loss_kind(&expansion),
        Some(INGEST_ROW_EXPANSION.error_kind)
    );
    assert_eq!(profiles_loss_kind(&decode_busy()), None);
}

#[test]
fn a_permanent_encode_failure_is_not_retryable() {
    let encode = || api_error_from_pipeline(&PipelineError::Encode("bad row".into()));
    assert_eq!(encode().status, StatusCode::BAD_REQUEST);
    assert!(encode().into_response().headers().get(RETRY_AFTER).is_none());
    assert_eq!(
        grpc::grpc_status_for_refusal(encode()).code(),
        tonic::Code::Internal
    );
    // Still the gateway's failure on its own span, whatever the reply says.
    assert_eq!(process_error_kind(&encode()), "encode");
    assert_eq!(otel_status_for_rejection(400, "encode"), "Error");
    // Lost data is the gateway's error on every path that can lose it.
    assert_eq!(delivery_error_kind(&encode()), "encode");
    assert_eq!(grpc_otel_status_for_rejection(tonic::Code::Internal), "Error");

    // A queue failure is transient and stays retryable on both transports.
    let queue =
        || api_error_from_pipeline(&PipelineError::QueueUnavailable("wal io".into()));
    assert_eq!(queue().status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(queue().into_response().headers().get(RETRY_AFTER).is_some());
    assert_eq!(
        grpc::grpc_status_for_refusal(queue()).code(),
        tonic::Code::Unavailable
    );
}

/// One OTLP/HTTP export: its status, content type and body.
async fn export(
    state: &Arc<AppState>,
    raw_key: &str,
    content_type: &'static str,
    signal: Signal,
    body: Vec<u8>,
) -> (StatusCode, String, Bytes) {
    let mut headers = test_headers(raw_key);
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    let ingress = Ingress::Otlp(signal);
    let response = handle_signal(Arc::clone(state), headers, body.into(), ingress).await;
    let status = response.status();
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, content_type, body)
}

/// The gateway's HTTP app on a local port: its base URL.
async fn serve_http(state: AppState) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = build_http_app(Arc::new(state));
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    base
}

/// An exporter whose endpoint ends in a slash posts to `/v1/traces/`. A 404 is
/// permanent to it, so every batch would be dropped.
#[tokio::test]
async fn otlp_paths_accept_a_trailing_slash() {
    let queue_dir = unique_main_test_dir("trailing-slash");
    let state = test_app_state(
        Arc::new(FakeKeyStore::default()),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(5),
    )
    .await;
    let base = serve_http(state).await;
    let post = |path: &'static str| {
        let request = Client::new()
            .post(format!("{base}{path}"))
            .header(AUTHORIZATION, "Bearer MAPLE_TEST")
            .header(CONTENT_TYPE, "application/json")
            .body("{}");
        async move { request.send().await.unwrap().status() }
    };

    for path in [
        "/v1/traces/",
        "/v1/logs/",
        "/v1/metrics/",
        "/v1/profiles/",
        "/v1development/profiles/",
    ] {
        assert_eq!(post(path).await, StatusCode::OK, "{path}");
    }
    // The slash only: no prefix is guessed, and no other route gains one.
    for path in ["/v1/traces//", "/otlp/v1/traces", "/v1/sessionEvents/"] {
        assert_eq!(post(path).await, StatusCode::NOT_FOUND, "{path}");
    }

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// OTLP/JSON keys are lowerCamelCase. A payload written with the protobuf field
/// names decoded as an empty request: 200, nothing stored.
#[tokio::test]
async fn snake_case_json_is_refused_by_name() {
    let queue_dir = unique_main_test_dir("snake-case-json");
    let raw_key = "maple_sk_test_snake_case";
    let (state, _imports) = native_test_state(raw_key, "org_snake_case", &queue_dir).await;
    let state = Arc::new(state);
    let json = "application/json";

    for (signal, body) in [
        (Signal::Traces, r#"{"resource_spans":[{"scope_spans":[{"spans":[{}]}]}]}"#),
        (Signal::Logs, r#"{"resource_logs":[{"scope_logs":[{"log_records":[{}]}]}]}"#),
        (Signal::Metrics, r#"{"resource_metrics":[{"scope_metrics":[]}]}"#),
    ] {
        let (status, _, reply) = export(&state, raw_key, json, signal, body.into()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        let reply = String::from_utf8_lossy(&reply).into_owned();
        let (found, expected) = match signal {
            Signal::Traces => ("resource_spans", "resourceSpans"),
            Signal::Logs => ("resource_logs", "resourceLogs"),
            Signal::Metrics => ("resource_metrics", "resourceMetrics"),
        };
        assert!(reply.contains(found) && reply.contains(expected), "{reply}");
    }

    // An empty export, and one with the right root, are still taken.
    for body in [r"{}", r#"{"resourceLogs":[],"resource_logs":[]}"#] {
        let (status, _, _) = export(&state, raw_key, json, Signal::Logs, body.into()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    // Records under the snake_case root are not acknowledged behind an empty right one.
    for right in ["null", "[]"] {
        let record = r#"[{"scope_logs":[{"log_records":[{"body":{"stringValue":"x"}}]}]}]"#;
        let body = format!(r#"{{"resourceLogs":{right},"resource_logs":{record}}}"#);
        let (status, _, reply) =
            export(&state, raw_key, json, Signal::Logs, body.clone().into()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(String::from_utf8_lossy(&reply).contains("resource_logs"), "{body}");
    }

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Two gauge points and three summary points.
fn metrics_with_a_summary() -> ExportMetricsServiceRequest {
    let point = |value: f64| serde_json::json!({"timeUnixNano": "1", "asDouble": value});
    let summary = serde_json::json!({"timeUnixNano": "1", "count": "4", "sum": 2.5});
    serde_json::from_value(serde_json::json!({"resourceMetrics": [{"scopeMetrics": [{
        "metrics": [
            {"name": "queue.depth", "gauge": {"dataPoints": [point(1.0), point(2.0)]}},
            {"name": "latency", "summary": {"dataPoints": [summary, summary, summary]}},
        ],
    }]}]}))
    .unwrap()
}

/// One unary OTLP/gRPC export through the router: the response message's bytes.
async fn grpc_export(state: &Arc<AppState>, service: &str, key: &str, message: &[u8]) -> Bytes {
    use tonic::codegen::Service as _;

    let request = Request::builder()
        .method(Method::POST)
        .uri(format!("/{service}/Export"))
        .header(CONTENT_TYPE, "application/grpc")
        .header(AUTHORIZATION, format!("Bearer {key}"))
        .body(axum::body::Body::from(grpc_frame(message)))
        .unwrap();
    let response = grpc_router(Arc::clone(state)).call(request).await.unwrap();
    assert_eq!(grpc_header_status(&response), None, "the export succeeded");
    let frame = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    frame.slice(5..)
}

/// Summary points are valid data, not a rejection: an export of them is plainly taken.
#[tokio::test]
async fn summary_points_are_not_a_partial_success() {
    let queue_dir = unique_main_test_dir("partial-summary");
    let raw_key = "maple_sk_test_partial_summary";
    let (state, _imports) =
        native_test_state(raw_key, "org_partial_summary", &queue_dir).await;
    let state = Arc::new(state);
    let metrics = metrics_with_a_summary();
    let (json, protobuf) = ("application/json", "application/x-protobuf");

    let (status, _, body) =
        export(&state, raw_key, protobuf, Signal::Metrics, metrics.encode_to_vec()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ExportMetricsServiceResponse::decode(body).unwrap().partial_success, None);

    let as_json = serde_json::to_vec(&metrics).unwrap();
    let (status, _, body) = export(&state, raw_key, json, Signal::Metrics, as_json).await;
    assert_eq!((status, body.as_ref()), (StatusCode::OK, b"{}".as_ref()));

    let reply =
        grpc_export(&state, grpc::GRPC_METRICS_SERVICE, raw_key, &metrics.encode_to_vec()).await;
    assert_eq!(ExportMetricsServiceResponse::decode(reply).unwrap().partial_success, None);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// One item that does not decode costs that item, not the export around it.
#[tokio::test]
async fn malformed_json_items_are_a_partial_success() {
    let queue_dir = unique_main_test_dir("partial-malformed");
    let raw_key = "maple_sk_test_partial_malformed";
    let (state, _imports) =
        native_test_state(raw_key, "org_partial_malformed", &queue_dir).await;
    let state = Arc::new(state);
    let send = |signal: Signal, body: serde_json::Value| {
        let state = Arc::clone(&state);
        async move {
            let body = serde_json::to_vec(&body).unwrap();
            let (status, _, reply) =
                export(&state, raw_key, "application/json", signal, body).await;
            let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
            (status, reply)
        }
    };
    let (good, bad) = (
        serde_json::json!({"timeUnixNano": "1"}),
        serde_json::json!({"timeUnixNano": "soon"}),
    );
    let counted = metrics::data_loss_count("decode_items");

    let logs = |records: serde_json::Value| {
        serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": records}]}]})
    };
    let (status, reply) =
        send(Signal::Logs, logs(serde_json::json!([good, bad, good]))).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["partialSuccess"]["rejectedLogRecords"], "1");
    let message = reply["partialSuccess"]["errorMessage"].as_str().unwrap();
    assert!(message.contains("of the export's"), "{message}");
    assert!(message.contains("could not be decoded"), "{message}");

    let id = serde_json::json!({"traceId": "01".repeat(16), "spanId": "ab".repeat(8)});
    let mut late = id.clone();
    late["startTimeUnixNano"] = "soon".into();
    let spans = serde_json::json!({
        "resourceSpans": [{"scopeSpans": [{"spans": [id, late]}]}],
    });
    let (status, reply) = send(Signal::Traces, spans).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["partialSuccess"]["rejectedSpans"], "1");

    // A metric whose data does not decode loses every point it carried.
    let point = serde_json::json!({"timeUnixNano": "1", "asDouble": 1.0});
    let metrics = |metrics: serde_json::Value| {
        serde_json::json!({"resourceMetrics": [{"scopeMetrics": [{"metrics": metrics}]}]})
    };
    let lost = serde_json::json!({"name": "b", "sum": {"dataPoints": [bad, bad, bad]}});
    let kept = serde_json::json!({"name": "a", "gauge": {"dataPoints": [point, point]}});
    let (status, reply) =
        send(Signal::Metrics, metrics(serde_json::json!([kept, lost]))).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["partialSuccess"]["rejectedDataPoints"], "3");
    // Each of the three is on the org's data-loss count, not only in the reply.
    assert!(metrics::data_loss_count("decode_items") >= counted + 3);

    // Nothing left to take, or a fault outside the items: the export is refused.
    let mut outside = logs(serde_json::json!([good]));
    outside["resourceLogs"][0]["resource"] = serde_json::json!({"attributes": "none"});
    for (signal, body) in [
        (Signal::Logs, logs(serde_json::json!([bad, bad]))),
        (Signal::Logs, outside),
        (Signal::Metrics, metrics(serde_json::json!([lost]))),
    ] {
        let (status, reply) = send(signal, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} -> {reply}");
    }

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// What the org's own sampling or ingest rules drop was not rejected.
/// A forwarding collector never sees the items the gateway left out, so its reply cannot
/// report them: the gateway answers for them itself, and relays the reply otherwise.
#[tokio::test]
async fn items_left_out_before_a_collector_are_reported_by_the_gateway() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("partial-relayed");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_src_partial_relayed_key_000000000000000";
    let source = source_config(Some(r#"["logs"]"#), None, "[]");
    store.insert_source(raw_key, source_row("org_partial_relayed", source));
    let state =
        test_app_state(Arc::clone(&store), queue_dir.clone(), forward_url, Duration::from_secs(30))
            .await;
    let state = Arc::new(state);
    let logs = |records: serde_json::Value| {
        let body =
            serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": records}]}]});
        serde_json::to_vec(&body).unwrap()
    };
    let (good, bad) = (
        serde_json::json!({"timeUnixNano": "1"}),
        serde_json::json!({"timeUnixNano": "soon"}),
    );
    // A JSON export is forwarded as JSON, without the record that did not decode.
    let forwarded_records = |body: Bytes| {
        let request: serde_json::Value = serde_json::from_slice(&body).expect("forwarded JSON");
        let records = &request["resourceLogs"][0]["scopeLogs"][0]["logRecords"];
        records.as_array().map_or(0, Vec::len)
    };

    let body = logs(serde_json::json!([good, bad, good]));
    let (status, _, reply) =
        export(&state, raw_key, "application/json", Signal::Logs, body).await;
    assert_eq!(status, StatusCode::OK);
    let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
    assert_eq!(reply["partialSuccess"]["rejectedLogRecords"], "1", "{reply}");
    let forwarded = forward_rx.recv().await.expect("the rest is forwarded");
    assert_eq!(forwarded_records(forwarded), 2);

    // Nothing left out: the collector's own answer (an empty 200 here) is relayed.
    let body = logs(serde_json::json!([good]));
    let (status, _, reply) =
        export(&state, raw_key, "application/json", Signal::Logs, body).await;
    assert_eq!(status, StatusCode::OK);
    assert!(reply.is_empty(), "{reply:?}");
    assert_eq!(forwarded_records(forward_rx.recv().await.unwrap()), 1);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn chosen_drops_are_not_a_partial_success() {
    let queue_dir = unique_main_test_dir("partial-chosen");
    let (raw_key, org) = ("maple_sk_test_partial_chosen", "org_partial_chosen");
    let store = Arc::new(FakeKeyStore::default());
    let row = KeyRow {
        org_id: org.to_owned(),
        self_managed: false,
        clickhouse_ready: false,
    };
    store.insert_private(raw_key, row);
    let never = SamplingPolicyRow {
        trace_sample_ratio: 0.0,
        always_keep_error_spans: false,
        always_keep_slow_spans_ms: None,
    };
    store.sampling_policies.lock().unwrap().insert(org.to_owned(), never);
    store.set_ingest_rules(org, &[drop_debug_logs_rule()]);
    let (state, mut imports) =
        native_test_state_on(Arc::clone(&store), &queue_dir, 1 << 30).await;
    let state = Arc::new(with_ingest_rules(state, &store));
    let protobuf = "application/x-protobuf";

    let span = |id: &str| serde_json::json!({"traceId": id.repeat(16), "spanId": "ab".repeat(8)});
    let spans: ExportTraceServiceRequest = serde_json::from_value(serde_json::json!({
        "resourceSpans": [{"scopeSpans": [{"spans": [span("01"), span("02"), span("03")]}]}],
    }))
    .unwrap();
    let (status, _, body) =
        export(&state, raw_key, protobuf, Signal::Traces, spans.encode_to_vec()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ExportTraceServiceResponse::decode(body).unwrap().partial_success, None);

    let logs = log_request_at("noisy debug line", 5);
    let (status, _, body) =
        export(&state, raw_key, protobuf, Signal::Logs, logs.encode_to_vec()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ExportLogsServiceResponse::decode(body).unwrap().partial_success, None);

    // They were dropped, not stored: a kept record is all the warehouse is sent.
    let kept = log_request_at("kept info line", 9).encode_to_vec();
    export(&state, raw_key, protobuf, Signal::Logs, kept).await;
    let rows = exported_rows(&mut imports, 1).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].1.to_string().contains("kept info line"), "{rows:?}");
    assert!(nothing_is_exported(&mut imports).await);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// The gateway's own errors on the OTLP paths are a `google.rpc.Status` in the
/// request's encoding; the JSON one keeps the gateway's envelope beside it.
#[tokio::test]
async fn otlp_errors_are_an_rpc_status() {
    use maple_ingest::rpc_status::{Status as RpcStatus, RETRY_INFO_TYPE_URL};

    let queue_dir = unique_main_test_dir("rpc-status");
    let raw_key = "maple_sk_test_rpc_status";
    let (state, _imports) = native_test_state(raw_key, "org_rpc_status", &queue_dir).await;
    let (protobuf, json) = ("application/x-protobuf", "application/json");
    let client = Client::new();
    let post = |base: &str, path: &str, content_type: &'static str, key: &str| {
        let request = client.post(format!("{base}{path}")).bearer_auth(key);
        request.header(CONTENT_TYPE, content_type).body("not an export").send()
    };

    let base = serve_http(state).await;
    for path in ["/v1/traces", "/v1/logs/", "/v1/profiles"] {
        let refused = post(&base, path, protobuf, raw_key).await.unwrap();
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST, "{path}");
        assert_eq!(refused.headers()[CONTENT_TYPE], protobuf, "{path}");
        let status = RpcStatus::decode(refused.bytes().await.unwrap()).unwrap();
        assert_eq!(status.code, 3, "INVALID_ARGUMENT on {path}");
        assert!(status.message.contains("Invalid"), "{}", status.message);
    }
    let unknown = post(&base, "/v1/metrics", protobuf, "maple_sk_nobody").await.unwrap();
    assert_eq!(unknown.status(), StatusCode::UNAUTHORIZED);
    let status = RpcStatus::decode(unknown.bytes().await.unwrap()).unwrap();
    assert_eq!(status.code, 16, "UNAUTHENTICATED");
    // No content type is decoded as protobuf, so it is answered in protobuf.
    let bare = client.post(format!("{base}/v1/logs")).bearer_auth(raw_key);
    let bare = bare.body("not an export").send().await.unwrap();
    assert_eq!(bare.headers()[CONTENT_TYPE], protobuf);
    assert_eq!(RpcStatus::decode(bare.bytes().await.unwrap()).unwrap().code, 3);

    let refused = post(&base, "/v1/logs", json, raw_key).await.unwrap();
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    assert_eq!(refused.headers()[CONTENT_TYPE], json);
    let body: serde_json::Value = refused.json().await.unwrap();
    assert_eq!(body["code"], 3);
    assert_eq!(body["message"], body["error"]["message"]);
    assert_eq!(body["error"]["_tag"], "@maple/ingest/BadRequest");
    assert_eq!(body.get("details"), None);

    // Not OTLP: a remote write keeps the envelope alone, whatever it sends.
    let write = post(&base, "/v1/prometheus/write", protobuf, "maple_sk_nobody");
    let write = write.await.unwrap();
    assert_eq!(write.headers()[CONTENT_TYPE], json);
    let body: serde_json::Value = write.json().await.unwrap();
    assert!(body.get("code").is_none() && body["error"]["_tag"].is_string(), "{body}");

    // A retryable refusal says when to retry, as `RetryInfo`.
    let shed_dir = unique_main_test_dir("rpc-status-shed");
    let (mut state, _imports) = native_test_state(raw_key, "org_rpc_shed", &shed_dir).await;
    state.config.max_concurrent_requests = 0;
    let base = serve_http(state).await;
    let shed = post(&base, "/v1/traces", protobuf, raw_key).await.unwrap();
    assert_eq!(shed.status(), StatusCode::SERVICE_UNAVAILABLE);
    let after: i64 = shed.headers()[RETRY_AFTER].to_str().unwrap().parse().unwrap();
    let status = RpcStatus::decode(shed.bytes().await.unwrap()).unwrap();
    assert_eq!((status.code, status.retry_delay_seconds()), (14, Some(after)));
    let shed = post(&base, "/v1/traces", json, raw_key).await.unwrap();
    let body: serde_json::Value = shed.json().await.unwrap();
    assert_eq!(body["code"], 14);
    assert_eq!(body["details"][0]["@type"], RETRY_INFO_TYPE_URL);
    assert_eq!(body["details"][0]["retryDelay"], format!("{after}s"));
    assert_eq!(body["error"]["retry_after_seconds"], after);

    drop(std::fs::remove_dir_all(&queue_dir));
    drop(std::fs::remove_dir_all(&shed_dir));
}

/// A browser SDK reads only the response headers CORS exposes.
#[tokio::test]
async fn cors_exposes_retry_after() {
    let queue_dir = unique_main_test_dir("cors-retry-after");
    let mut state = test_app_state(
        Arc::new(FakeKeyStore::default()),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(5),
    )
    .await;
    // Every request is shed, with a `Retry-After`.
    state.config.max_concurrent_requests = 0;
    let base = serve_http(state).await;
    let shed = Client::new()
        .post(format!("{base}/v1/logs"))
        .header("origin", "https://app.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(shed.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(shed.headers().contains_key(RETRY_AFTER));
    let exposed = shed.headers()["access-control-expose-headers"]
        .to_str()
        .unwrap()
        .to_ascii_lowercase();
    assert!(exposed.split(',').any(|name| name.trim() == "retry-after"));
    assert!(exposed
        .split(',')
        .any(|name| name.trim() == REPLAY_EXHAUSTED.as_str()));

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A gzip body of several members is one stream (RFC 1952), and some senders
/// compress in chunks. Every member is stored, inside the same decoded ceiling.
#[tokio::test]
async fn multi_member_gzip_is_one_body() {
    let queue_dir = unique_main_test_dir("multi-member-gzip");
    let raw_key = "maple_sk_test_multi_member";
    let (mut state, _imports) =
        native_test_state(raw_key, "org_multi_member", &queue_dir).await;
    let mut headers = test_headers(raw_key);
    headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    // Concatenated protobuf messages merge, so the two members are two records.
    // The last member is the smaller one: its trailer is not the body's size.
    let large = gzip_bytes(test_log_request(&"first ".repeat(200)).encode_to_vec());
    let small = gzip_bytes(test_log_request("second").encode_to_vec());
    let body = [large.as_ref(), small.as_ref()].concat();

    let ingress = Ingress::Otlp(Signal::Logs);
    let (response, item_count, ..) =
        handle_signal_inner(&state, &headers, Bytes::from(body.clone()), ingress)
            .await
            .expect("both members are read");
    assert_eq!((response.status(), item_count), (StatusCode::OK, 2));
    assert_eq!(state.decode_memory.reserved_bytes(), 0);

    // Bytes after the last member are still not a gzip body. (They are read as
    // the size trailer, so zeroes: anything large is refused on that size alone.)
    let mut trailing = body.clone();
    trailing.extend_from_slice(&[0; 4]);
    let (error, kind) =
        handle_signal_inner(&state, &headers, Bytes::from(trailing), ingress)
            .await
            .expect_err("trailing bytes");
    assert_eq!((error.status, kind), (StatusCode::BAD_REQUEST, "decode"));

    // The ceiling is on the whole body, not on one member.
    state.config.max_decoded_body_bytes = 1_000;
    let (error, kind) = handle_signal_inner(&state, &headers, Bytes::from(body), ingress)
        .await
        .expect_err("past the decoded ceiling");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(kind, "payload_too_large");
    assert_eq!(state.decode_memory.reserved_bytes(), 0);

    // The profiles paths read a body of several members too: here, two empty exports.
    let empty = gzip_bytes(b"");
    let members = [empty.as_ref(), empty.as_ref()].concat();
    let base = serve_http(state).await;
    let profiles = Client::new().post(format!("{base}/v1/profiles")).bearer_auth(raw_key);
    let profiles = profiles.header(CONTENT_ENCODING, "gzip").body(members);
    assert_eq!(profiles.send().await.unwrap().status(), StatusCode::OK);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A success is the signal's `Export*ServiceResponse` in the encoding the request
/// used. A JSON exporter parses the body, so an empty one is an error to it.
#[tokio::test]
async fn accepted_exports_answer_with_an_export_response() {
    let queue_dir = unique_main_test_dir("export-response");
    let raw_key = "maple_sk_test_export_response";
    let (state, _imports) =
        native_test_state(raw_key, "org_export_response", &queue_dir).await;
    let state = Arc::new(state);
    let logs = test_log_request("answered");
    let (json, protobuf) = ("application/json", "application/x-protobuf");

    let (status, content_type, body) =
        export(&state, raw_key, protobuf, Signal::Logs, logs.encode_to_vec()).await;
    assert_eq!((status, content_type.as_str()), (StatusCode::OK, protobuf));
    let reply = ExportLogsServiceResponse::decode(body).unwrap();
    assert_eq!(reply.partial_success, None);

    let as_json = serde_json::to_vec(&logs).unwrap();
    let (status, content_type, body) =
        export(&state, raw_key, json, Signal::Logs, as_json).await;
    assert_eq!((status, content_type.as_str()), (StatusCode::OK, json));
    assert_eq!(body.as_ref(), b"{}");

    // Every signal, and a request the gateway answers before storing anything.
    let empty_traces = br#"{"resourceSpans":[]}"#.to_vec();
    let (status, content_type, body) =
        export(&state, raw_key, json, Signal::Traces, empty_traces.clone()).await;
    assert_eq!((status, content_type.as_str()), (StatusCode::OK, json));
    assert_eq!(body.as_ref(), b"{}");
    let (_, content_type, body) =
        export(&state, raw_key, protobuf, Signal::Traces, Vec::new()).await;
    assert_eq!(content_type, protobuf);
    assert!(ExportTraceServiceResponse::decode(body).is_ok());
    let (_, content_type, body) =
        export(&state, raw_key, protobuf, Signal::Metrics, Vec::new()).await;
    assert_eq!(content_type, protobuf);
    assert!(ExportMetricsServiceResponse::decode(body).is_ok());
    let (status, content_type, body) =
        export(&state, "MAPLE_TEST", json, Signal::Traces, empty_traces).await;
    assert_eq!((status, content_type.as_str()), (StatusCode::OK, json));
    assert_eq!(body.as_ref(), b"{}");

    drop(std::fs::remove_dir_all(&queue_dir));
}
