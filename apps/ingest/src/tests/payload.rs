use super::*;
use opentelemetry_proto::tonic::metrics::v1::metric;

use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::payload::{count_log_items, invalid_payload, MAX_PAYLOAD_ERROR_DETAIL};

/// Spec-legal encodings the generated types refuse: nanosecond timestamps as
/// JSON numbers, `{}` for a log with no body or an attribute with no value,
/// and `null` for an absent id. Rejecting these 400'd effectively all of one
/// org's logs.
#[test]
fn lenient_log_payload_is_accepted() {
    let decoded = decode_json(
        Signal::Logs,
        r#"{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"api"}}]},"scopeLogs":[{"scope":{"name":"app"},"logRecords":[{"timeUnixNano":1753660000000000000,"observedTimeUnixNano":1753660000000000000,"severityNumber":9,"severityText":"INFO","body":{},"attributes":[{"key":"empty","value":{}},{"key":"kept","value":{"stringValue":"v"}}],"traceId":null}]}]}]}"#,
    )
    .expect("payload accepted");

    let DecodedPayload::Logs(request) = decoded else {
        panic!("expected logs");
    };
    assert_eq!(count_log_items(&request), 1);
    let record = &request.resource_logs[0].scope_logs[0].log_records[0];
    assert_eq!(record.time_unix_nano, 1_753_660_000_000_000_000);
    assert_eq!(record.severity_number, 9);
    assert!(record.body.is_none());
    // The empty attribute survives as a key with no value; the real one is intact.
    assert_eq!(record.attributes.len(), 2);
    assert!(record.attributes[0].value.is_none());
    assert!(record.attributes[1].value.is_some());
}

/// Metrics fail differently and worse: `Metric.data` is a flattened oneof, so
/// the same encoding deserializes to `None` — a 200 with the data points
/// thrown away, billed and never stored.
#[test]
fn numeric_nanos_no_longer_silently_empty_a_metric() {
    let decoded = decode_json(
        Signal::Metrics,
        r#"{"resourceMetrics":[{"resource":{"attributes":[]},"scopeMetrics":[{"metrics":[{"name":"m","gauge":{"dataPoints":[{"timeUnixNano":1753660000000000000,"asDouble":1.5}]}}]}]}]}"#,
    )
    .expect("payload accepted");

    let DecodedPayload::Metrics(request) = decoded else {
        panic!("expected metrics");
    };
    let metric = &request.resource_metrics[0].scope_metrics[0].metrics[0];
    let Some(metric::Data::Gauge(gauge)) = &metric.data else {
        panic!("gauge data dropped");
    };
    assert_eq!(gauge.data_points.len(), 1);
}

/// `asInt` as a JSON number or a decimal string must both decode to a
/// value. It used to be stringified for the derives, which want a number,
/// so every integer gauge and sum point decoded to `None` and stored 0.
#[test]
fn integer_metric_points_keep_their_value() {
    use opentelemetry_proto::tonic::metrics::v1::number_data_point;

    let decoded = decode_json(
        Signal::Metrics,
        r#"{"resourceMetrics":[{"resource":{"attributes":[]},"scopeMetrics":[{"metrics":[{"name":"g","gauge":{"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":42},{"timeUnixNano":"1753660000000000000","asInt":"43"}]}},{"name":"s","sum":{"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":44},{"timeUnixNano":"1753660000000000000","asInt":"-45"}]}}]}]}]}"#,
    )
    .expect("payload accepted");

    let DecodedPayload::Metrics(request) = decoded else {
        panic!("expected metrics");
    };
    let metrics = &request.resource_metrics[0].scope_metrics[0].metrics;
    let Some(metric::Data::Gauge(gauge)) = &metrics[0].data else {
        panic!("gauge data dropped");
    };
    let Some(metric::Data::Sum(sum)) = &metrics[1].data else {
        panic!("sum data dropped");
    };
    let values = |points: &[opentelemetry_proto::tonic::metrics::v1::NumberDataPoint]| {
        points.iter().map(|p| p.value).collect::<Vec<_>>()
    };
    assert_eq!(
        values(&gauge.data_points),
        vec![
            Some(number_data_point::Value::AsInt(42)),
            Some(number_data_point::Value::AsInt(43)),
        ]
    );
    assert_eq!(
        values(&sum.data_points),
        vec![
            Some(number_data_point::Value::AsInt(44)),
            Some(number_data_point::Value::AsInt(-45)),
        ]
    );
}

#[test]
fn spec_compliant_payloads_still_decode() {
    let decoded = decode_json(
        Signal::Traces,
        r#"{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"GET /","kind":2,"startTimeUnixNano":"1753660000000000000","endTimeUnixNano":"1753660000000000001","status":{"code":1}}]}]}]}"#,
    )
    .expect("payload accepted");

    let DecodedPayload::Traces(request) = decoded else {
        panic!("expected traces");
    };
    let span = &request.resource_spans[0].scope_spans[0].spans[0];
    assert_eq!(span.name, "GET /");
    assert_eq!(span.kind, 2);
    assert_eq!(span.end_time_unix_nano, 1_753_660_000_000_000_001);
}

/// A JavaScript sender that cut a string through an emoji keeps the rest of its batch.
#[test]
fn half_an_emoji_does_not_cost_the_batch() {
    let decoded = decode_json(
        Signal::Logs,
        r#"{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"hi \ud83d"}},{"body":{"stringValue":"whole"}}]}]}]}"#,
    )
    .expect("payload accepted");
    assert_eq!(decoded.item_count(), 2);
}

/// An export request with nothing to export is a no-op, not a rejection.
#[test]
fn empty_export_request_is_accepted() {
    let decoded = decode_json(Signal::Logs, r"{}").expect("payload accepted");
    assert_eq!(decoded.item_count(), 0);
}

/// Genuinely malformed input is still refused — and now says why, which is
/// the whole point: the previous message named neither the field nor the
/// offset, so a customer had no way to find the bug in their exporter.
#[test]
fn malformed_payload_is_rejected_with_the_parser_reason() {
    let Err(error) = decode_json(Signal::Logs, r#"{"resourceLogs":"nope"}"#) else {
        panic!("expected rejection");
    };
    assert_eq!(error.status, StatusCode::BAD_REQUEST);
    assert!(
        error
            .message
            .starts_with("Invalid OTLP logs JSON payload: "),
        "unexpected message: {}",
        error.message
    );
    assert!(
        error.message.contains("invalid type"),
        "reason not preserved: {}",
        error.message
    );
}

#[test]
fn rejection_reason_is_bounded() {
    let error = invalid_payload("logs", "JSON", "x".repeat(10_000));
    assert!(error.message.len() < MAX_PAYLOAD_ERROR_DETAIL + 64);
    assert!(error.message.ends_with('…'));
}

#[tokio::test]
async fn otlp_refuses_a_payload_that_decodes_past_the_memory_budget() {
    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("otlp-decode-budget");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_decode_budget";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_decode_budget".to_owned(),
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

    let protobuf = many_empty_attributes(50_000).encode_to_vec();
    assert!(protobuf.len() < 128 * 1024, "fixture stays small on the wire");
    let json = format!("{{\"resourceLogs\":[{}{{}}]}}", "{},".repeat(30_000));
    let mut json_headers = test_headers(raw_key);
    json_headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
    let mut gzip_headers = test_headers(raw_key);
    gzip_headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    for (case, headers, body) in [
        ("protobuf", test_headers(raw_key), Bytes::from(protobuf.clone())),
        ("gzip protobuf", gzip_headers, gzip_bytes(&protobuf)),
        ("json", json_headers, Bytes::from(json)),
    ] {
        let (error, error_kind) = handle_signal_inner(&state, &headers, body, Ingress::Otlp(Signal::Logs))
            .await
            .expect_err(case);
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE, "{case}");
        assert_eq!(error_kind, "payload_too_large", "{case}");
    }
    assert!(forward_rx.try_recv().is_err(), "nothing refused is forwarded");

    // A real batch under the same budget is still accepted.
    let (response, item_count, _, _) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(many_empty_attributes(100).encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("a batch within the budget is accepted");
    assert_eq!((response.status(), item_count), (StatusCode::OK, 1));

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn otlp_sheds_a_body_the_shared_decode_memory_cannot_hold() {
    let (forward_url, _forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("otlp-decode-memory");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_decode_memory";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_decode_memory".to_owned(),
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
    let batch = || Bytes::from(test_log_request("shared memory").encode_to_vec());

    // Other requests hold all but a sliver of the shared memory.
    let memory = state.decode_memory.clone();
    let mut others = memory.reservation();
    assert!(others.try_add(memory.total_bytes()));
    let (error, error_kind) =
        handle_signal_inner(&state, &test_headers(raw_key), batch(), Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("no memory is free");
    assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(error_kind, "decode_busy");
    let response = error.into_response();
    assert_eq!(response.headers()[RETRY_AFTER], "1", "the client retries");

    drop(others);
    let (response, item_count, _, _) =
        handle_signal_inner(&state, &test_headers(raw_key), batch(), Ingress::Otlp(Signal::Logs))
            .await
            .expect("accepted once memory frees up");
    assert_eq!((response.status(), item_count), (StatusCode::OK, 1));
    assert_eq!(memory.reserved_bytes(), 0, "a finished request returns its memory");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn otlp_gzip_is_inflated_only_up_to_the_size_it_declares() {
    let queue_dir = unique_main_test_dir("otlp-gzip-declared");
    let (raw_key, org_id) = ("maple_sk_test_gzip_declared", "org_gzip_declared");
    let state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
    let mut headers = test_headers(raw_key);
    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    let gzip = gzip_bytes(test_log_request("declared").encode_to_vec());

    // A trailer declaring more than the decoded ceiling is refused unread.
    let mut overdeclared = gzip.to_vec();
    let at = overdeclared.len() - 4;
    overdeclared[at..].copy_from_slice(&u32::MAX.to_le_bytes());
    let (error, error_kind) =
        handle_signal_inner(&state, &headers, Bytes::from(overdeclared), Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("over");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(error_kind, "payload_too_large");
    // One declaring less than it inflates to is not kept past what it declared: the
    // body is measured without its bytes, and a trailer that lies is not gzip.
    let mut underdeclared = gzip.to_vec();
    underdeclared[at..].copy_from_slice(&1_u32.to_le_bytes());
    let (error, error_kind) =
        handle_signal_inner(&state, &headers, Bytes::from(underdeclared), Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("under");
    assert_eq!((error.status, error_kind), (StatusCode::BAD_REQUEST, "decode"));
    assert_eq!(state.decode_memory.reserved_bytes(), 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Usage reports a metrics export in data points, whatever they are packed in.
#[test]
fn a_metrics_export_counts_its_data_points() {
    let point = r#"{"timeUnixNano":"1","asDouble":1.5}"#;
    let decoded = decode_json(
        Signal::Metrics,
        &format!(
            r#"{{"resourceMetrics":[{{"scopeMetrics":[{{"metrics":[{{"name":"g","gauge":{{"dataPoints":[{point},{point},{point}]}}}},{{"name":"s","sum":{{"dataPoints":[{point}]}}}}]}}]}}]}}"#
        ),
    )
    .expect("payload accepted");
    assert_eq!(decoded.item_count(), 4);
}

/// Items left out of an accepted export are not billed, nor is the whitespace around them.
#[tokio::test]
async fn an_undecodable_item_is_not_metered() {
    let queue_dir = unique_main_test_dir("partial-metered");
    let raw_key = "maple_sk_test_partial_metered";
    let state = replay_blob_test_state(raw_key, "org_partial_metered", queue_dir.clone()).await;
    let mut headers = test_headers(raw_key);
    headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
    let metered = |signal: Signal, body: String| {
        let (state, headers) = (&state, &headers);
        async move {
            let (response, _, _, bytes) =
                handle_signal_inner(state, headers, Bytes::from(body), Ingress::Otlp(signal))
                    .await
                    .expect("accepted");
            assert_eq!(response.status(), StatusCode::OK);
            bytes
        }
    };

    let text = "x".repeat(2_000);
    let metrics = |items: serde_json::Value| {
        serde_json::json!({"resourceMetrics": [{"scopeMetrics": [{"metrics": items}]}]})
    };
    let gauge = |time: &str| {
        serde_json::json!({
            "name": "m", "description": text,
            "gauge": {"dataPoints": [{"timeUnixNano": time, "asDouble": 1.5}]},
        })
    };
    let logs = |items: serde_json::Value| {
        serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": items}]}]})
    };
    let log = |time: &str| serde_json::json!({"timeUnixNano": time, "body": {"stringValue": text}});
    for (signal, alone, mixed) in [
        // A metric whose data does not decode still decodes, as a metric with none.
        (
            Signal::Metrics,
            metrics(serde_json::json!([gauge("1")])),
            metrics(serde_json::json!([gauge("1"), gauge("soon")])),
        ),
        (
            Signal::Logs,
            logs(serde_json::json!([log("1")])),
            logs(serde_json::json!([log("1"), log("soon")])),
        ),
    ] {
        let accepted = metered(signal, alone.to_string()).await;
        let compact = metered(signal, mixed.to_string()).await;
        assert!(compact.abs_diff(accepted) < 8, "{compact} for {accepted} accepted bytes");
        let pretty = metered(signal, serde_json::to_string_pretty(&mixed).unwrap()).await;
        assert_eq!(pretty, compact, "whitespace is not metered");
    }

    // Escapes in a refused record, long on the wire and short once read, bill nobody.
    let kept = r#"{"timeUnixNano":"1","body":{"stringValue":"ok"}}"#;
    let export = |records: &str| {
        format!(r#"{{"resourceLogs":[{{"scopeLogs":[{{"logRecords":[{records}]}}]}}]}}"#)
    };
    let refused = format!(
        r#"{{"timeUnixNano":"soon","body":{{"stringValue":"{}"}}}}"#,
        r"\u0061".repeat(500)
    );
    let alone = metered(Signal::Logs, export(kept)).await;
    let mixed = metered(Signal::Logs, export(&format!("{kept},{refused}"))).await;
    assert!(mixed.abs_diff(alone) < 8, "{mixed} for {alone} accepted bytes");

    // Nor does what normalizing adds: quotes on numeric times, and defaults a sender left out.
    let refused = |text: usize| {
        format!(r#"{{"timeUnixNano":"soon","body":{{"stringValue":"{}"}}}}"#, "x".repeat(text))
    };
    let numeric = [r#"{"timeUnixNano":1,"body":{"stringValue":"ok"}}"#; 50].join(",");
    let alone = metered(Signal::Logs, export(&numeric)).await;
    for text in [1, 1_000] {
        let mixed = metered(Signal::Logs, export(&format!("{numeric},{}", refused(text)))).await;
        assert!(mixed.abs_diff(alone) < 8, "{mixed} for {alone} accepted bytes");
    }
    let histogram = |time: &str| {
        format!(
            r#"{{"name":"h","exponentialHistogram":{{"aggregationTemporality":2,"dataPoints":[{{"timeUnixNano":{time}}}]}}}}"#
        )
    };
    let metrics = |items: String| {
        format!(r#"{{"resourceMetrics":[{{"scopeMetrics":[{{"metrics":[{items}]}}]}}]}}"#)
    };
    let kept = vec![histogram("1"); 20].join(",");
    let alone = metered(Signal::Metrics, metrics(kept.clone())).await;
    let mixed = metered(Signal::Metrics, metrics(format!("{kept},{}", histogram(r#""soon""#)))).await;
    assert!(mixed.abs_diff(alone) < 8, "{mixed} for {alone} accepted bytes");

    drop(std::fs::remove_dir_all(&queue_dir));
}
