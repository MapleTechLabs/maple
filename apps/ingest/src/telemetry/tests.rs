use super::*;
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;

use crate::clickhouse_insert_mappings;
use crate::wal_store::{ClaimRelease, PutSegmentError, SegmentFence};
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use chrono::Utc;
use opentelemetry_proto::tonic::common::v1::{AnyValue, KeyValue};
use opentelemetry_proto::tonic::logs::v1::LogRecord;
use opentelemetry_proto::tonic::metrics::v1::{number_data_point, NumberDataPoint};
use opentelemetry_proto::tonic::trace::v1::{span, status};
use reqwest::Client;
use serde_json::{json, Map, Value};

use super::breaker::{
    lock_state, validate_and_build_clickhouse_url, Admission, BreakerState, ClickHouseUrlError,
    ExportPermit, CONFIG_FAULT_THRESHOLD,
};
use super::encode::{apply_attribute_mappings, log_attributes, should_keep_trace, RowBuffer};
use super::export::{
    backoff_duration, build_clickhouse_insert_sql, collect_source_links, release_org_queue_bytes,
    tinybird_attempt_budget, tinybird_attempt_budget_for_signal, BatchProgress, ExportPass,
    MAX_EXPORT_BATCH_LINKS, TINYBIRD_THROTTLE_MAX_ATTEMPTS,
};
use super::wal::{
    decode_segment_frames, destination_from_tag, destination_tag, encode_wal_frame, file_len,
    list_segments, read_cursor, read_wal_frame, replay_lane, run_segment_shipper, segment_path,
    ship_retry_delay, ship_sealed_segment, signal_from_tag, signal_tag, sync_data_wal,
    write_cursor, Delivery, SegmentEvent, ShipOutcome, WaitingCaller, WalLane, WalReadError,
    SEGMENT_SHIP_ATTEMPTS, SEGMENT_SHIP_RETRY_DELAY, SEGMENT_SHIP_RETRY_MAX,
};

/// Fake sinks expect gzip NDJSON; anything else fails the test.
fn gunzip_text(body: &[u8]) -> String {
    let bytes = crate::decompress::gunzip_bounded(body, usize::MAX).expect("gzip NDJSON");
    String::from_utf8(bytes).expect("UTF-8 NDJSON")
}
/// Rows encoded as a request's are: estimated, then written into buffers of
/// that size. Every encoder test so checks its rows fit their estimate.
fn within_estimate(
    rows: &RowEstimate,
    encoded: Result<(Vec<EncodedFrame>, AcceptStats), PipelineError>,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let (frames, stats) = encoded?;
    let written: usize = frames.iter().map(|frame| frame.payload.len()).sum();
    assert!(
        written as u64 <= rows.row_bytes(),
        "{written} bytes of rows against an estimate of {}",
        rows.row_bytes()
    );
    // Sampled spans are planned out; a metric point with no JSON number is planned, then dropped.
    assert_eq!(rows.rows as usize, stats.rows + stats.non_finite, "the estimate counts the rows");
    Ok((frames, stats))
}

/// The whole request as one piece, checked against its estimate.
fn encode_whole(
    datasources: &DatasourceNames,
    org_id: &str,
    source: RowSource<'_>,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let plan = source.plan(org_id, u64::MAX);
    assert_eq!(
        plan.pieces.len(),
        1,
        "an unbounded piece holds the whole request"
    );
    let encoded = source.encode(datasources, org_id, &plan, &plan.pieces[0]);
    within_estimate(&plan.total, encoded)
}

/// Rows past what was reserved for them are refused, not written.
#[test]
fn a_row_past_its_reservation_is_refused() {
    let mut buffer = RowBuffer::with_capacity(16);
    buffer
        .push(&json!({"a": 1}))
        .expect("within the reservation");
    let (written, capacity) = (buffer.payload.clone(), buffer.payload.capacity());
    let error = buffer
        .push(&json!({"long": "x".repeat(64)}))
        .expect_err("past the reservation");
    assert!(matches!(error, PipelineError::Encode(ref detail) if detail == ROWS_OVER_ESTIMATE));
    assert_eq!(buffer.payload.capacity(), capacity, "the buffer never grew");
    assert_eq!(
        buffer.payload, written,
        "the refused row left nothing behind"
    );
    assert_eq!(buffer.rows, 1);
}

/// Pieces cover every item of a request once, in order, and each stays near its
/// byte budget unless one row is larger.
#[test]
fn a_request_is_planned_in_pieces_that_cover_it_once() {
    let mut logs = populated_log_request();
    let records = &mut logs.resource_logs[0].scope_logs[0].log_records;
    *records = vec![records[0].clone(); 1_000];
    logs.resource_logs.push(logs.resource_logs[0].clone());
    let source = RowSource::Logs(&logs);
    let whole = source.plan("org", u64::MAX);
    let plan = source.plan("org", 4 * 1024);
    assert_eq!(plan.total, whole.total, "splitting changes no estimate");
    assert!(plan.pieces.len() > 10);
    let mut next = 0;
    for piece in &plan.pieces {
        assert_eq!(piece.start, next, "pieces are contiguous");
        assert!(piece.end > piece.start);
        assert!(piece.estimate.row_bytes() <= 4 * 1024 || piece.estimate.rows == 1);
        next = piece.end;
    }
    assert_eq!(next, 2_000, "every record is in a piece");
    assert_eq!(plan.routing_key, whole.routing_key);
}

fn encode_traces(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportTraceServiceRequest,
    policy: &SamplingPolicy,
    mappings: &[AttributeMappingRule],
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let source = RowSource::Traces {
        request,
        policy,
        mappings,
    };
    encode_whole(datasources, org_id, source)
}

fn encode_logs(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportLogsServiceRequest,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    encode_whole(datasources, org_id, RowSource::Logs(request))
}

fn encode_metrics(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportMetricsServiceRequest,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    encode_whole(datasources, org_id, RowSource::Metrics(request))
}

use opentelemetry_proto::tonic::common::v1::{ArrayValue, InstrumentationScope, KeyValueList};
use opentelemetry_proto::tonic::metrics::v1::{
    exponential_histogram_data_point, metric, AggregationTemporality, ExponentialHistogram,
    ExponentialHistogramDataPoint, Gauge, Histogram, HistogramDataPoint, Metric, Sum,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span, Status};
use std::collections::HashMap;

fn sampled_context(trace: u128, span: u64) -> SpanContext {
    SpanContext::new(
        opentelemetry::trace::TraceId::from(trace),
        opentelemetry::trace::SpanId::from(span),
        opentelemetry::trace::TraceFlags::SAMPLED,
        false,
        opentelemetry::trace::TraceState::default(),
    )
}

fn queued_frame_with_source(source_span: Option<SpanContext>) -> QueuedFrame {
    QueuedFrame {
        shard: 0,
        segment: 0,
        start: 0,
        end: 0,
        org_id: "org_test".to_owned(),
        queued_bytes: 0,
        signal: TelemetrySignal::Traces,
        destination: ExportDestination::Tinybird,
        datasource: "spans".to_owned(),
        row_count: 0,
        payload: FramePayload::inline_untracked(Bytes::new()),
        source_span,
        enqueued_at: Instant::now(),
        retention_days: None,
    }
}

#[test]
fn collect_source_links_dedupes_by_trace_id() {
    // One request commits several frames (one per shard), so a batch holds
    // many frames sharing a trace. The batch should link to it once.
    let mut frames: Vec<QueuedFrame> = (1..=5)
        .map(|i| queued_frame_with_source(Some(sampled_context(1, i))))
        .collect();
    frames.push(queued_frame_with_source(Some(sampled_context(2, 99))));
    // Replayed-from-WAL frames carry no context and must not be linked.
    frames.push(queued_frame_with_source(None));

    let (links, total) = collect_source_links(&frames);
    assert_eq!(links.len(), 2);
    assert_eq!(total, 2);
}

#[test]
fn collect_source_links_caps_but_reports_the_true_total() {
    let overflow = MAX_EXPORT_BATCH_LINKS + 10;
    let frames: Vec<QueuedFrame> = (1..=overflow)
        .map(|i| queued_frame_with_source(Some(sampled_context(i as u128, 1))))
        .collect();

    let (links, total) = collect_source_links(&frames);
    // Truncated to the SDK's max_links_per_span, but the span still reports
    // how many sources there really were.
    assert_eq!(links.len(), MAX_EXPORT_BATCH_LINKS);
    assert_eq!(total, overflow);
}

#[derive(Debug)]
struct FakeTinybirdImport {
    datasource: String,
    authorization: String,
    content_encoding: String,
    body: String,
}

#[derive(Debug)]
struct FakeClickHouseImport {
    query: String,
    database: String,
    user: String,
    key: String,
    content_type: String,
    content_encoding: String,
    body: String,
}

#[derive(Clone)]
struct StaticClickHouseTargetProvider {
    target: ClickHouseTarget,
}

#[async_trait::async_trait]
impl ClickHouseTargetProvider for StaticClickHouseTargetProvider {
    async fn resolve_clickhouse_target(
        &self,
        _org_id: &str,
    ) -> Result<Option<ClickHouseTarget>, String> {
        Ok(Some(self.target.clone()))
    }
}

fn test_cfg() -> TinybirdConfig {
    TinybirdConfig {
        endpoint: "http://tinybird.test".to_owned(),
        token: "token".to_owned(),
        queue_dir: std::env::temp_dir(),
        queue_max_bytes: 1024 * 1024,
        org_queue_max_bytes: 1024 * 1024,
        queue_channel_capacity: 10,
        wal_shards: 2,
        wal_segment_max_bytes: WAL_SEGMENT_MAX_BYTES,
        wal_store_heartbeat_interval: crate::wal_store::DEFAULT_HEARTBEAT_INTERVAL,
        batch_max_rows: 100,
        batch_max_bytes: 1024 * 1024,
        queue_max_age: Duration::ZERO,
        batch_max_wait: Duration::from_millis(10),
        export_max_attempts: 20,
        clickhouse_export_timeout: Duration::from_secs(5),
        clickhouse_breaker: ClickHouseBreakerConfig::default(),
        clickhouse_allow_private_endpoints: true,
        datasources: DatasourceNames::defaults(),
        datasource_session_replays: "session_replays".to_owned(),
        datasource_session_replay_events: "session_replay_events".to_owned(),
        datasource_session_events: "session_events".to_owned(),
        datasource_product_events: "product_events".to_owned(),
        datasource_profiles: "profiles".to_owned(),
    }
}

#[test]
fn a_zero_channel_capacity_is_refused_instead_of_panicking_at_boot() {
    let mut cfg = test_cfg();
    cfg.queue_channel_capacity = 0;
    let error = cfg
        .validate()
        .expect_err("a lane channel needs at least one slot");
    assert!(error.contains("INGEST_QUEUE_CHANNEL_CAPACITY"));
}

#[tokio::test]
async fn pipeline_can_start_for_clickhouse_only_without_tinybird_credentials() {
    let queue_dir = unique_test_dir("clickhouse-only-pipeline");
    let mut cfg = test_cfg();
    cfg.endpoint = String::new();
    cfg.token = String::new();
    cfg.queue_dir = queue_dir.clone();

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: "http://127.0.0.1:1".to_owned(),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });

    TelemetryPipeline::new_with_clickhouse_validation(
        cfg,
        Client::new(),
        Some(provider),
        false,
    )
    .await
    .expect("ClickHouse-only pipeline should not require Tinybird credentials");

    drop(std::fs::remove_dir_all(queue_dir));
}

fn unique_test_dir(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "maple-ingest-{name}-{}-{}",
        std::process::id(),
        current_time_nanos_for_test()
    ))
}

fn current_time_nanos_for_test() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

async fn fake_tinybird_import(
    State(tx): State<mpsc::UnboundedSender<FakeTinybirdImport>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let decoded = gunzip_text(&body);

    drop(
        tx.send(FakeTinybirdImport {
            datasource: query.get("name").cloned().unwrap_or_default(),
            authorization: headers
                .get(AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            content_encoding: headers
                .get(CONTENT_ENCODING)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            body: decoded,
        }),
    );

    StatusCode::OK
}

async fn fake_clickhouse_import(
    State(tx): State<mpsc::UnboundedSender<FakeClickHouseImport>>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let decoded = gunzip_text(&body);

    drop(
        tx.send(FakeClickHouseImport {
            query: query.get("query").cloned().unwrap_or_default(),
            database: query.get("database").cloned().unwrap_or_default(),
            user: headers
                .get("x-clickhouse-user")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            key: headers
                .get("x-clickhouse-key")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            content_type: headers
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            content_encoding: headers
                .get(CONTENT_ENCODING)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned(),
            body: decoded,
        }),
    );

    StatusCode::OK
}

async fn wait_for_export_drain(
    queue_dir: PathBuf,
    shard: usize,
    destination: ExportDestination,
) {
    let dest = destination.as_str();
    let dir = queue_dir.join(format!("shard-{shard:03}-{dest}"));
    let cursor_path = dir.join("lane.cursor");
    tokio::time::timeout(Duration::from_secs(2), async move {
        loop {
            // The lane has drained once its cursor has moved off the origin:
            // either forward inside the first segment, or onto a later one
            // whose predecessors have been unlinked.
            if read_cursor(&cursor_path) != SegmentCursor::default() {
                return;
            }
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("export worker should advance the lane cursor after Tinybird success");
}

fn string_kv(key: &str, value: &str) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_owned())),
        }),
    }
}

fn bool_kv(key: &str, value: bool) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::BoolValue(value)),
        }),
    }
}

fn frame_row(frame: &EncodedFrame) -> Value {
    let payload = std::str::from_utf8(&frame.payload).unwrap();
    serde_json::from_str(payload.trim()).unwrap()
}

fn frame_rows_by_datasource(frames: Vec<EncodedFrame>) -> BTreeMap<String, Value> {
    frames
        .into_iter()
        .map(|frame| (frame.datasource.clone(), frame_row(&frame)))
        .collect()
}

#[test]
fn hex_empty_for_zero_ids() {
    assert_eq!(bytes_hex(&[]), "");
    assert_eq!(bytes_hex(&[0; 8]), "");
    assert_eq!(bytes_hex(&[0xab, 0xcd]), "abcd");
}

#[test]
fn bytes_attributes_decode_as_text_when_valid_utf8() {
    let bytes = |value: &[u8]| AnyValue {
        value: Some(any_value::Value::BytesValue(value.to_vec())),
    };
    // docs_langchain_ls: LangSmith sends `gen_ai.prompt` as UTF-8 JSON bytes.
    assert_eq!(
        any_value_string(&bytes(br#"{"messages":[{"content":"Hi"}]}"#)),
        r#"{"messages":[{"content":"Hi"}]}"#
    );
    assert_eq!(any_value_string(&bytes(&[0xff, 0xfe, 0x01])), "fffe01");
    // Valid UTF-8 that is really binary stays hex (all zero stays "").
    assert_eq!(any_value_string(&bytes(&[0x01, 0x02, 0x7f])), "01027f");
    assert_eq!(any_value_string(&bytes(&[0; 4])), "");
    assert_eq!(any_value_string(&bytes(b"a\tb\r\nc")), "a\tb\r\nc");
    // A leading BOM is kept, as the local-mode port keeps it.
    assert_eq!(any_value_string(&bytes(b"\xef\xbb\xbfa")), "\u{feff}a");
}

#[test]
fn structured_attributes_stay_json_when_nested() {
    let any = |value: any_value::Value| AnyValue { value: Some(value) };
    let text = |value: &str| any(any_value::Value::StringValue(value.to_owned()));
    let array =
        |values: Vec<AnyValue>| any(any_value::Value::ArrayValue(ArrayValue { values }));
    let map = |pairs: Vec<(&str, AnyValue)>| {
        any(any_value::Value::KvlistValue(KeyValueList {
            values: pairs
                .into_iter()
                .map(|(key, value)| KeyValue {
                    key: key.to_owned(),
                    key_strindex: 0,
                    value: Some(value),
                })
                .collect(),
        }))
    };
    // Flat arrays and maps are unchanged: scalars as strings.
    assert_eq!(
        any_value_string(&array(vec![
            text("stop"),
            any(any_value::Value::IntValue(1))
        ])),
        r#"["stop","1"]"#
    );
    assert_eq!(
        any_value_string(&map(vec![("n", any(any_value::Value::BoolValue(true)))])),
        r#"{"n":"true"}"#
    );
    // Structured messages decode as the JSON a reader expects, not as an
    // array of escaped JSON strings.
    let messages = array(vec![map(vec![
        ("role", text("user")),
        (
            "parts",
            array(vec![map(vec![
                ("type", text("text")),
                ("content", text("hi")),
            ])]),
        ),
    ])]);
    assert_eq!(
        any_value_string(&messages),
        r#"[{"parts":[{"content":"hi","type":"text"}],"role":"user"}]"#
    );
}

#[test]
fn timestamp_has_nano_precision() {
    assert_eq!(
        format_timestamp_nano(1_700_000_000_123_456_789),
        "2023-11-14 22:13:20.123456789"
    );
}

#[test]
fn timestamp_outside_datetime64_range_maps_to_epoch() {
    let epoch = "1970-01-01 00:00:00.000000000";
    assert_eq!(format_timestamp_nano(0), epoch);
    assert_eq!(format_timestamp_nano(u64::MAX), epoch);
    assert_eq!(format_timestamp_nano(9_223_372_036_854_775_808), epoch);
    assert_eq!(
        format_timestamp_nano(9_223_372_036_854_775_807),
        "2262-04-11 23:47:16.854775807"
    );
}

#[test]
fn sampling_keeps_errors_even_when_ratio_low() {
    let policy = SamplingPolicy {
        trace_sample_ratio: 0.000_001,
        always_keep_error_spans: true,
        always_keep_slow_spans_ms: None,
    };
    let span = Span {
        trace_id: vec![1; 16],
        span_id: vec![2; 8],
        status: Some(Status {
            code: status::StatusCode::Error as i32,
            message: String::new(),
        }),
        ..Default::default()
    };
    assert!(should_keep_trace("org_1", "trace", &span, &policy));
}

/// One resource and scope holding `spans`, for the sampling tests.
fn spans_request(spans: Vec<Span>) -> ExportTraceServiceRequest {
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                attributes: vec![string_kv("service.name", "checkout")],
                ..Default::default()
            }),
            scope_spans: vec![ScopeSpans {
                spans,
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
}

/// A span of a trace the ratio keeps, so the test never depends on one hash.
fn ratio_kept_span(org_id: &str, policy: &SamplingPolicy) -> Span {
    (1_u8..=255)
        .map(|byte| Span {
            trace_id: vec![byte; 16],
            span_id: vec![9; 8],
            name: "sampled".to_owned(),
            ..Default::default()
        })
        .find(|span| should_keep_trace(org_id, &bytes_hex(&span.trace_id), span, policy))
        .expect("a ratio of one half keeps some trace")
}

fn span_rows(frames: &[EncodedFrame]) -> BTreeMap<String, Value> {
    let payload = std::str::from_utf8(&frames[0].payload).unwrap();
    payload
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .map(|row| (row["span_name"].as_str().unwrap().to_owned(), row))
        .collect()
}

#[test]
fn only_ratio_sampled_spans_carry_the_sampling_weight() {
    let policy = SamplingPolicy {
        trace_sample_ratio: 0.5,
        always_keep_error_spans: true,
        always_keep_slow_spans_ms: Some(100),
    };
    let error = Span {
        trace_id: vec![0xe1; 16],
        span_id: vec![1; 8],
        name: "error".to_owned(),
        status: Some(Status {
            code: status::StatusCode::Error as i32,
            message: String::new(),
        }),
        ..Default::default()
    };
    let slow = Span {
        trace_id: vec![0xe2; 16],
        span_id: vec![2; 8],
        name: "slow".to_owned(),
        start_time_unix_nano: 1_700_000_000_000_000_000,
        end_time_unix_nano: 1_700_000_000_500_000_000,
        ..Default::default()
    };
    let request = spans_request(vec![error, slow, ratio_kept_span("org_1", &policy)]);

    let (frames, _) =
        encode_traces(&test_cfg().datasources, "org_1", &request, &policy, &[]).unwrap();
    let rows = span_rows(&frames);

    // An error or slow span was kept with certainty: it stands for itself alone.
    assert_eq!(rows["error"]["span_attributes"].get("SampleRate"), None);
    assert_eq!(rows["slow"]["span_attributes"].get("SampleRate"), None);
    assert_eq!(rows["sampled"]["span_attributes"]["SampleRate"], "2");
}

#[test]
fn the_ratio_multiplies_into_the_weight_a_span_already_carries() {
    let policy = SamplingPolicy {
        trace_sample_ratio: 0.5,
        always_keep_error_spans: false,
        always_keep_slow_spans_ms: None,
    };
    // An ingest rule that kept one span in four has already written its weight.
    let rule_sampled = Span {
        name: "rule".to_owned(),
        attributes: vec![string_kv("SampleRate", "4")],
        ..ratio_kept_span("org_1", &policy)
    };
    let head_sampled = Span {
        name: "head".to_owned(),
        trace_state: "ot=th:c".to_owned(),
        ..ratio_kept_span("org_1", &policy)
    };
    let request = spans_request(vec![rule_sampled, head_sampled]);

    let (frames, _) =
        encode_traces(&test_cfg().datasources, "org_1", &request, &policy, &[]).unwrap();
    let rows = span_rows(&frames);

    assert_eq!(rows["rule"]["span_attributes"]["SampleRate"], "8");
    // `th:c` rejects three in four, so the span stood for four before the ratio halved it.
    assert_eq!(rows["head"]["span_attributes"]["SampleRate"], "8");
}

#[test]
fn a_carried_weight_is_read_as_the_warehouse_reads_it() {
    let scaled = |sample_rate: Option<&str>, trace_state: &str| {
        scaled_sample_rate(sample_rate, trace_state, 1.0)
    };
    assert_eq!(scaled(None, ""), "1");
    assert_eq!(scaled(Some("10"), "th:8"), "10");
    // Below one, empty or not a number: the attribute is no weight.
    assert_eq!(scaled(Some("0.5"), "th:8"), "2");
    assert_eq!(scaled(Some(""), ""), "1");
    assert_eq!(scaled(Some("many"), ""), "1");
    // The one reading that is not the warehouse's: an infinite weight is not carried on.
    assert_eq!(scaled(Some("inf"), "th:8"), "2");
    assert_eq!(scaled(Some("1e999"), ""), "1");
    // An exact half of a millionth rounds up, as the rule engine's TypeScript twin rounds it.
    assert_eq!(scaled_sample_rate(Some("1.00390625"), "", 2.0), "2.007813");
    // The threshold is a fraction of 2^64, its digits padded on the right.
    assert_eq!(scaled(None, "vendor=x,ot=th:8"), "2");
    assert_eq!(scaled(None, "ot=th:e"), "8");
    assert_eq!(scaled(None, "ot=th:ffffffffffffffffff"), "10000");
    assert_eq!(scaled(None, "th:;th:8"), "2");
    assert_eq!(scaled(None, "ot=th:"), "1");
    assert_eq!(scaled_sample_rate(Some("1.5"), "", 100.0 / 90.0), "1.666667");
}

#[test]
fn wal_round_trips_frame() {
    let frame = EncodedFrame {
        routing_key: 1,
        org_id: "org_1".to_owned(),
        signal: TelemetrySignal::Traces,
        destination: ExportDestination::ClickHouse,
        datasource: "traces".to_owned(),
        row_count: 1,
        payload: Bytes::from_static(br#"{"a":1}"#),
        retention_days: None,
    };
    let encoded = encode_wal_frame(&frame).unwrap();
    let path = std::env::temp_dir().join(format!("maple-wal-test-{}.wal", std::process::id()));
    std::fs::write(&path, encoded).unwrap();
    let mut file = File::open(&path).unwrap();
    let decoded = read_wal_frame(&mut file, 0).unwrap().unwrap();
    assert_eq!(decoded.signal, TelemetrySignal::Traces);
    assert_eq!(decoded.destination, ExportDestination::ClickHouse);
    assert_eq!(decoded.org_id, "org_1");
    assert_eq!(decoded.datasource, "traces");
    assert_eq!(decoded.payload, br#"{"a":1}"#);
    assert!(decoded.end > 0);
    drop(std::fs::remove_file(path));
}

#[test]
fn a_frame_header_claiming_more_payload_than_exists_is_corrupt() {
    let mut encoded = encode_wal_frame(&wal_test_frame(64)).expect("encode");
    let intact = encoded.clone();
    // Bytes 11..15 of a v3 header are the payload length.
    encoded[11..15].copy_from_slice(&u32::MAX.to_le_bytes());

    let mut reader = std::io::Cursor::new(encoded.as_slice());
    assert!(
        read_wal_frame(&mut reader, 0).is_err(),
        "a length the segment cannot back is a corrupt frame"
    );
    // The same reader over a good frame followed by the bad one keeps the good one.
    let mut segment = intact;
    segment.extend_from_slice(&encoded);
    assert_eq!(decode_segment_frames(&segment).len(), 1);
}

#[test]
fn trace_encoder_matches_tinybird_row_shape() {
    let request = ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                attributes: vec![
                    string_kv("service.name", "checkout"),
                    string_kv("maple_org_id", "org_1"),
                ],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_spans: vec![ScopeSpans {
                scope: Some(InstrumentationScope {
                    name: "maple-sdk".to_owned(),
                    version: "1.2.3".to_owned(),
                    attributes: vec![string_kv("scope.attr", "scope-value")],
                    dropped_attributes_count: 0,
                }),
                spans: vec![Span {
                    trace_id: vec![0x11; 16],
                    span_id: vec![0x22; 8],
                    parent_span_id: vec![0x33; 8],
                    name: "POST /checkout".to_owned(),
                    kind: span::SpanKind::Server as i32,
                    start_time_unix_nano: 1_700_000_000_000_000_000,
                    end_time_unix_nano: 1_700_000_000_250_000_000,
                    attributes: vec![string_kv("http.route", "/checkout")],
                    status: Some(Status {
                        code: status::StatusCode::Ok as i32,
                        message: "ok".to_owned(),
                    }),
                    ..Default::default()
                }],
                schema_url: "https://scope.schema".to_owned(),
            }],
            schema_url: "https://resource.schema".to_owned(),
        }],
    };

    let (frames, stats) = encode_traces(
        &test_cfg().datasources,
        "org_1",
        &request,
        &SamplingPolicy::default(),
        &[],
    )
    .unwrap();
    assert_eq!(stats.rows, 1);
    assert_eq!(stats.dropped, 0);
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].datasource, "traces");

    let row = frame_row(&frames[0]);
    assert_eq!(row["start_time"], "2023-11-14 22:13:20.000000000");
    assert_eq!(row["trace_id"], "11111111111111111111111111111111");
    assert_eq!(row["span_id"], "2222222222222222");
    assert_eq!(row["parent_span_id"], "3333333333333333");
    assert_eq!(row["span_name"], "POST /checkout");
    assert_eq!(row["span_kind"], "Server");
    assert_eq!(row["service_name"], "checkout");
    assert_eq!(row["duration"], 250_000_000);
    assert_eq!(row["status_code"], "Ok");
    assert_eq!(row["resource_attributes"]["maple_org_id"], "org_1");
    assert_eq!(row["span_attributes"]["http.route"], "/checkout");
    assert!(row["span_attributes"].get("SampleRate").is_none());
}

#[test]
fn trace_encoder_applies_resource_to_span_mapping() {
    let request = ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                attributes: vec![
                    string_kv("service.name", "checkout"),
                    string_kv("deployment.environment", "prod"),
                ],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_spans: vec![ScopeSpans {
                scope: None,
                spans: vec![Span {
                    trace_id: vec![0x11; 16],
                    span_id: vec![0x22; 8],
                    name: "POST /checkout".to_owned(),
                    kind: span::SpanKind::Server as i32,
                    start_time_unix_nano: 1_700_000_000_000_000_000,
                    end_time_unix_nano: 1_700_000_000_250_000_000,
                    attributes: vec![string_kv("http.route", "/checkout")],
                    ..Default::default()
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };

    let rules = vec![AttributeMappingRule {
        source_context: MappingSourceContext::Resource,
        source_key: "deployment.environment".to_owned(),
        target_key: "deployment.environment.name".to_owned(),
        operation: MappingOperation::Move,
    }];

    let (frames, _) = encode_traces(
        &test_cfg().datasources,
        "org_1",
        &request,
        &SamplingPolicy::default(),
        &rules,
    )
    .unwrap();

    let row = frame_row(&frames[0]);
    assert_eq!(
        row["span_attributes"]["deployment.environment.name"],
        "prod"
    );
    assert_eq!(row["resource_attributes"]["deployment.environment"], "prod");
}

#[test]
fn apply_attribute_mappings_rewrites_span_attributes() {
    let rule =
        |source_context, source_key: &str, target_key: &str, operation| AttributeMappingRule {
            source_context,
            source_key: source_key.to_owned(),
            target_key: target_key.to_owned(),
            operation,
        };

    // span -> span copy keeps the source key.
    let mut span_attrs = Map::new();
    span_attrs.insert("http.status_code".to_owned(), json!("200"));
    apply_attribute_mappings(
        &[rule(
            MappingSourceContext::Span,
            "http.status_code",
            "http.response.status_code",
            MappingOperation::Copy,
        )],
        &Map::new(),
        &mut span_attrs,
    );
    assert_eq!(span_attrs["http.response.status_code"], json!("200"));
    assert_eq!(span_attrs["http.status_code"], json!("200"));

    // span -> span move deletes the source key.
    let mut span_attrs = Map::new();
    span_attrs.insert("old.key".to_owned(), json!("v"));
    apply_attribute_mappings(
        &[rule(
            MappingSourceContext::Span,
            "old.key",
            "new.key",
            MappingOperation::Move,
        )],
        &Map::new(),
        &mut span_attrs,
    );
    assert_eq!(span_attrs["new.key"], json!("v"));
    assert!(span_attrs.get("old.key").is_none());

    // resource -> span promotes a resource attribute onto the span.
    let mut resource_attrs = Map::new();
    resource_attrs.insert("deployment.env".to_owned(), json!("prod"));
    let mut span_attrs = Map::new();
    apply_attribute_mappings(
        &[rule(
            MappingSourceContext::Resource,
            "deployment.env",
            "deployment.environment",
            MappingOperation::Move,
        )],
        &resource_attrs,
        &mut span_attrs,
    );
    assert_eq!(span_attrs["deployment.environment"], json!("prod"));
    // resource source is never deleted, even for a Move rule.
    assert_eq!(resource_attrs["deployment.env"], json!("prod"));

    // an existing target key is never overwritten.
    let mut span_attrs = Map::new();
    span_attrs.insert("src".to_owned(), json!("from-src"));
    span_attrs.insert("dst".to_owned(), json!("customer-set"));
    apply_attribute_mappings(
        &[rule(
            MappingSourceContext::Span,
            "src",
            "dst",
            MappingOperation::Move,
        )],
        &Map::new(),
        &mut span_attrs,
    );
    assert_eq!(span_attrs["dst"], json!("customer-set"));
    assert_eq!(span_attrs["src"], json!("from-src"));

    // a missing source key is a no-op.
    let mut span_attrs = Map::new();
    apply_attribute_mappings(
        &[rule(
            MappingSourceContext::Span,
            "absent",
            "dst",
            MappingOperation::Copy,
        )],
        &Map::new(),
        &mut span_attrs,
    );
    assert!(span_attrs.is_empty());
}

#[test]
fn log_encoder_matches_tinybird_row_shape() {
    let log = LogRecord {
        time_unix_nano: 1_700_000_001_123_456_789,
        observed_time_unix_nano: 1_700_000_001_123_456_789,
        severity_number: 17,
        severity_text: String::new(),
        body: Some(AnyValue {
            value: Some(any_value::Value::StringValue("payment failed".to_owned())),
        }),
        attributes: vec![bool_kv("retryable", true)],
        trace_id: vec![0xaa; 16],
        span_id: vec![0xbb; 8],
        flags: 1,
        ..Default::default()
    };
    let request = ExportLogsServiceRequest {
        resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
            resource: Some(Resource {
                attributes: vec![string_kv("service.name", "worker")],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "logger".to_owned(),
                    version: "4.5.6".to_owned(),
                    attributes: Vec::new(),
                    dropped_attributes_count: 0,
                }),
                log_records: vec![log],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };

    let (frames, stats) = encode_logs(&test_cfg().datasources, "org_1", &request).unwrap();
    assert_eq!(stats.rows, 1);
    assert_eq!(frames[0].datasource, "logs");

    let row = frame_row(&frames[0]);
    assert_eq!(row["timestamp"], "2023-11-14 22:13:21.123456789");
    assert_eq!(row["severity_text"], "ERROR");
    assert_eq!(row["severity_number"], 17);
    assert_eq!(row["service_name"], "worker");
    assert_eq!(row["body"], "payment failed");
    assert_eq!(row["log_attributes"]["retryable"], "true");
    assert_eq!(row["trace_id"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert_eq!(row["span_id"], "bbbbbbbbbbbbbbbb");
    assert!(row["log_attributes"].get("event.name").is_none());
}

/// One resource and scope holding `records`.
fn log_records_request(records: Vec<LogRecord>) -> ExportLogsServiceRequest {
    ExportLogsServiceRequest {
        resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
            resource: Some(Resource {
                attributes: vec![string_kv("service.name", "checkout")],
                ..Default::default()
            }),
            scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                log_records: records,
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
}

fn log_rows(frames: &[EncodedFrame]) -> Vec<Value> {
    let payload = std::str::from_utf8(&frames[0].payload).unwrap();
    payload
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn a_log_with_no_time_of_its_own_is_stored_at_the_time_it_was_received() {
    let before = Utc::now().naive_utc();
    let request = log_records_request(vec![LogRecord::default()]);
    let (frames, _) = encode_logs(&test_cfg().datasources, "org_1", &request).unwrap();

    let timestamp = log_rows(&frames)[0]["timestamp"].as_str().unwrap().to_owned();
    let stored = chrono::NaiveDateTime::parse_from_str(&timestamp, "%Y-%m-%d %H:%M:%S%.f").unwrap();
    // Epoch would be past every retention period: the record would be deleted unseen.
    assert!(stored >= before, "{timestamp} is before the request arrived");
    assert!(stored <= Utc::now().naive_utc(), "{timestamp} is in the future");
}

/// The `service_name` each signal stores for a resource carrying `attributes`.
fn stored_service_names(attributes: Vec<KeyValue>) -> [Value; 3] {
    let resource = Some(Resource {
        attributes,
        ..Default::default()
    });
    let datasources = test_cfg().datasources;

    let mut traces = spans_request(vec![Span::default()]);
    traces.resource_spans[0].resource.clone_from(&resource);
    let policy = SamplingPolicy::default();
    let (span_frames, _) = encode_traces(&datasources, "org_1", &traces, &policy, &[]).unwrap();

    let mut logs = log_records_request(vec![LogRecord::default()]);
    logs.resource_logs[0].resource.clone_from(&resource);
    let (log_frames, _) = encode_logs(&datasources, "org_1", &logs).unwrap();

    let mut metrics = one_of_each_metric_request();
    metrics.resource_metrics[0].resource = resource;
    let (metric_frames, _) = encode_metrics(&datasources, "org_1", &metrics).unwrap();
    // Every metric shape must agree, so any disagreement shows as a list.
    let mut metric_names: Vec<Value> = metric_frames
        .iter()
        .map(|frame| frame_row(frame)["service_name"].clone())
        .collect();
    metric_names.dedup();

    [
        frame_row(&span_frames[0])["service_name"].clone(),
        frame_row(&log_frames[0])["service_name"].clone(),
        Value::Array(metric_names),
    ]
}

#[test]
fn a_resource_that_names_no_service_is_stored_as_an_unknown_service() {
    let stored = |attributes| stored_service_names(attributes);
    let all = |name: &str| [json!(name), json!(name), json!([name])];

    assert_eq!(stored(Vec::new()), all("unknown_service"));
    assert_eq!(stored(vec![string_kv("service.name", "")]), all("unknown_service"));
    let executable = || string_kv("process.executable.name", "java");
    assert_eq!(stored(vec![executable()]), all("unknown_service:java"));
    let named = vec![executable(), string_kv("service.name", "checkout")];
    assert_eq!(stored(named), all("checkout"));
}

#[test]
fn a_log_with_only_severity_text_gets_the_number_the_text_names() {
    let cases = [
        (0, "TRACE", 1),
        (0, "debug", 5),
        (0, "Info", 9),
        (0, "INFORMATION", 9),
        (0, "warn", 13),
        (0, "WARNING", 13),
        (0, "error", 17),
        (0, "ERR", 17),
        (0, "FATAL", 21),
        (0, "Critical", 21),
        (0, "emergency", 21),
        // Nothing to go on, or a level the text does not name.
        (0, "", 0),
        (0, "verbose", 0),
        // A number the sender set is never replaced, whatever the text says.
        (9, "error", 9),
        (24, "info", 24),
    ];
    let records = cases.iter().map(|(number, text, _)| LogRecord {
        time_unix_nano: 1_700_000_000_000_000_000,
        severity_number: *number,
        severity_text: (*text).to_owned(),
        ..Default::default()
    });
    let request = log_records_request(records.collect());
    let (frames, _) = encode_logs(&test_cfg().datasources, "org_1", &request).unwrap();

    let rows = log_rows(&frames);
    assert_eq!(rows.len(), cases.len());
    for (row, (_, text, expected)) in rows.iter().zip(cases) {
        assert_eq!(row["severity_number"], expected, "severity text {text:?}");
        // The text is stored as it was sent.
        assert_eq!(row["severity_text"], text);
    }
}

#[test]
fn a_log_is_stored_at_its_own_time_then_its_observed_time_then_the_receive_time() {
    let record = |time_unix_nano: u64, observed_time_unix_nano: u64| LogRecord {
        time_unix_nano,
        observed_time_unix_nano,
        ..Default::default()
    };
    let (event, observed) = (1_700_000_000_000_000_000, 1_700_000_100_000_000_000);
    let request = log_records_request(vec![
        record(event, observed),
        record(0, observed),
        record(0, 0),
        // Past what DateTime64 holds: as good as missing.
        record(u64::MAX, observed),
        record(u64::MAX, u64::MAX),
    ]);
    let source = RowSource::Logs(&request);
    let mut plan = source.plan("org_1", u64::MAX);
    plan.received_unix_nano = 1_700_000_200_000_000_000;
    let (frames, _) = source
        .encode(&test_cfg().datasources, "org_1", &plan, &plan.pieces[0])
        .unwrap();

    let rows = log_rows(&frames);
    let stored: Vec<&str> = rows.iter().map(|row| row["timestamp"].as_str().unwrap()).collect();
    let (at_event, at_observed, at_receive) = (
        "2023-11-14 22:13:20.000000000",
        "2023-11-14 22:15:00.000000000",
        "2023-11-14 22:16:40.000000000",
    );
    assert_eq!(stored, [at_event, at_observed, at_receive, at_observed, at_receive]);
}

#[test]
fn a_log_row_carries_when_it_was_observed_and_what_the_sdk_dropped() {
    let record = |time_unix_nano: u64, observed_time_unix_nano: u64| LogRecord {
        time_unix_nano,
        observed_time_unix_nano,
        dropped_attributes_count: 7,
        ..Default::default()
    };
    let (event, observed) = (1_700_000_000_000_000_000, 1_700_000_100_000_000_000);
    let request = log_records_request(vec![
        record(event, observed),
        // No time of its own: stored at the observed time, which is kept as sent.
        record(0, observed),
        // Neither: the gateway is the first to observe it.
        record(0, 0),
        record(event, 0),
        // Past what DateTime64 holds: as good as missing.
        record(event, u64::MAX),
        LogRecord {
            dropped_attributes_count: u32::MAX,
            ..record(event, observed)
        },
    ]);
    let source = RowSource::Logs(&request);
    let mut plan = source.plan("org_1", u64::MAX);
    plan.received_unix_nano = 1_700_000_200_000_000_000;
    let encoded = source.encode(&test_cfg().datasources, "org_1", &plan, &plan.pieces[0]);
    let (frames, _) = within_estimate(&plan.total, encoded).unwrap();

    let rows = log_rows(&frames);
    let times: Vec<(&str, &str)> = rows
        .iter()
        .map(|row| {
            let text = |key: &str| row[key].as_str().unwrap();
            (text("timestamp"), text("observed_timestamp"))
        })
        .collect();
    let (at_event, at_observed, at_receive) = (
        "2023-11-14 22:13:20.000000000",
        "2023-11-14 22:15:00.000000000",
        "2023-11-14 22:16:40.000000000",
    );
    assert_eq!(
        times,
        [
            (at_event, at_observed),
            (at_observed, at_observed),
            (at_receive, at_receive),
            (at_event, at_receive),
            (at_event, at_receive),
            (at_event, at_observed),
        ]
    );
    let dropped: Vec<u64> = rows
        .iter()
        .map(|row| row["dropped_attributes_count"].as_u64().unwrap())
        .collect();
    assert_eq!(dropped, [7, 7, 7, 7, 7, u64::from(u32::MAX)]);
}

#[test]
fn a_span_row_carries_its_flags_and_what_the_sdk_dropped() {
    // Sampled, with a parent known to be remote: bits 0, 8 and 9.
    let truncated = Span {
        trace_id: vec![0xaa; 16],
        span_id: vec![0xbb; 8],
        flags: 0x301,
        dropped_attributes_count: 3,
        dropped_events_count: 2,
        dropped_links_count: 1,
        ..Default::default()
    };
    let largest = Span {
        flags: u32::MAX,
        dropped_attributes_count: u32::MAX,
        dropped_events_count: u32::MAX,
        dropped_links_count: u32::MAX,
        ..truncated.clone()
    };
    let request = spans_request(vec![truncated, largest, Span::default()]);
    let policy = SamplingPolicy::default();
    // `encode_traces` holds the rows to their estimate, ten digits a field included.
    let (frames, _) =
        encode_traces(&test_cfg().datasources, "org_1", &request, &policy, &[]).unwrap();

    let rows = log_rows(&frames);
    let stored: Vec<[u64; 4]> = rows
        .iter()
        .map(|row| {
            let number = |key: &str| row[key].as_u64().unwrap();
            [
                number("flags"),
                number("dropped_attributes_count"),
                number("dropped_events_count"),
                number("dropped_links_count"),
            ]
        })
        .collect();
    let max = u64::from(u32::MAX);
    // A span that dropped nothing says 0: unknown is only a row from before the columns.
    assert_eq!(stored, [[0x301, 3, 2, 1], [max; 4], [0; 4]]);
}

/// Slack elsewhere in an estimate can hide a number it leaves out, so this holds
/// the reservation to growing by exactly the digits the row gains.
#[test]
fn the_estimate_grows_with_the_new_numbers_by_as_much_as_the_rows_do() {
    let cfg = test_cfg();
    let sizes = |source: RowSource<'_>| {
        let plan = source.plan("org_1", u64::MAX);
        let (frames, _) = source
            .encode(&cfg.datasources, "org_1", &plan, &plan.pieces[0])
            .unwrap();
        let written: usize = frames.iter().map(|frame| frame.payload.len()).sum();
        (plan.total.row_bytes(), written as u64)
    };
    let policy = SamplingPolicy::default();
    let span = |count: u32| {
        let request = spans_request(vec![Span {
            flags: count,
            dropped_attributes_count: count,
            dropped_events_count: count,
            dropped_links_count: count,
            ..Default::default()
        }]);
        sizes(RowSource::Traces {
            request: &request,
            policy: &policy,
            mappings: &[],
        })
    };
    let log = |count: u32| {
        let request = log_records_request(vec![LogRecord {
            dropped_attributes_count: count,
            ..Default::default()
        }]);
        sizes(RowSource::Logs(&request))
    };
    for (kind, (reserved, written), (reserved_max, written_max)) in [
        ("span", span(0), span(u32::MAX)),
        ("log", log(0), log(u32::MAX)),
    ] {
        assert!(written_max > written, "a {kind} row writes its numbers");
        assert_eq!(reserved_max - reserved, written_max - written, "{kind}");
    }
}

/// A row as the build before migration 0085 wrote it: none of the keys this one adds.
const LOG_ROW_BEFORE_0085: &str = r#"{"body":"payment failed","flags":1,"log_attributes":{"event.name":"checkout.failed"},"resource_attributes":{"service.name":"worker"},"resource_schema_url":"","retention_days":30,"scope_attributes":{},"scope_name":"","scope_schema_url":"","scope_version":"","service_name":"worker","severity_number":17,"severity_text":"ERROR","span_id":"","timestamp":"2023-11-14 22:13:21.123456789","trace_id":""}"#;

#[test]
fn a_wal_frame_the_previous_build_wrote_replays_as_it_was_written() {
    let row: Value = serde_json::from_str(LOG_ROW_BEFORE_0085).unwrap();
    for key in ["observed_timestamp", "dropped_attributes_count"] {
        assert!(row.get(key).is_none(), "the old row holds no {key}");
    }
    let frame = EncodedFrame {
        routing_key: 1,
        org_id: "org_1".to_owned(),
        signal: TelemetrySignal::Logs,
        destination: ExportDestination::ClickHouse,
        datasource: "logs".to_owned(),
        row_count: 1,
        payload: Bytes::from_static(LOG_ROW_BEFORE_0085.as_bytes()),
        retention_days: Some(30),
    };
    // The frame layout is the one both builds write: version 3, rows as opaque bytes.
    let encoded = encode_wal_frame(&frame).unwrap();
    assert_eq!(encoded[4], 3);
    let path = unique_test_dir("wal-before-0085").with_extension("wal");
    std::fs::write(&path, encoded).unwrap();
    let mut file = File::open(&path).unwrap();
    let decoded = read_wal_frame(&mut file, 0).unwrap().unwrap();
    drop(std::fs::remove_file(path));
    // Replay hands the rows on untouched: nothing re-encodes them or expects the new keys.
    assert_eq!(decoded.payload, LOG_ROW_BEFORE_0085.as_bytes());
    assert_eq!(decoded.datasource, "logs");
    assert_eq!(decoded.destination, ExportDestination::ClickHouse);
}

#[test]
fn the_self_managed_insert_names_no_column_a_cluster_below_migration_85_lacks() {
    // Naming one fails every batch on such a cluster; a key the insert does not read is skipped.
    let unwritten = [
        ("traces", "Flags", "flags"),
        ("traces", "DroppedAttributesCount", "dropped_attributes_count"),
        ("traces", "DroppedEventsCount", "dropped_events_count"),
        ("traces", "DroppedLinksCount", "dropped_links_count"),
        ("logs", "ObservedTimestamp", "observed_timestamp"),
        ("logs", "DroppedAttributesCount", "dropped_attributes_count"),
        ("logs", "EventName", "event_name"),
    ];
    for (datasource, column, key) in unwritten {
        let mapping = clickhouse_insert_mappings::mapping_for(datasource).expect("a mapping");
        assert!(!mapping.columns.contains(&column), "{datasource}.{column}");
        assert!(!mapping.selects.contains(&key), "{datasource} reads {key}");
        let declared = mapping
            .input_schema
            .split(", ")
            .any(|field| field.split(' ').next() == Some(key));
        assert!(!declared, "{datasource} declares {key}");
    }
    // Logs already read `flags`, into `TraceFlags`: the new span column is a different one.
    let logs = clickhouse_insert_mappings::mapping_for("logs").expect("logs mapping");
    assert!(logs.columns.contains(&"TraceFlags"));
}

#[test]
fn log_event_name_lands_in_attributes_unless_the_emitter_set_one() {
    let encode = |log: LogRecord| {
        let request = ExportLogsServiceRequest {
            resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![string_kv("service.name", "worker")],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                    scope: None,
                    log_records: vec![log],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };
        let (frames, _) = encode_logs(&test_cfg().datasources, "org_1", &request).unwrap();
        frame_row(&frames[0])
    };

    let row = encode(LogRecord {
        event_name: "gen_ai.evaluation.result".to_owned(),
        attributes: vec![string_kv("gen_ai.evaluation.name", "Relevance")],
        ..Default::default()
    });
    assert_eq!(row["log_attributes"]["event.name"], "gen_ai.evaluation.result");
    assert_eq!(row["log_attributes"]["gen_ai.evaluation.name"], "Relevance");

    let row = encode(LogRecord {
        event_name: "from.field".to_owned(),
        attributes: vec![string_kv("event.name", "from.attribute")],
        ..Default::default()
    });
    assert_eq!(row["log_attributes"]["event.name"], "from.attribute");
}

#[test]
fn lifting_the_event_name_makes_it_an_attribute_rules_can_read() {
    let mut record = LogRecord {
        event_name: "gen_ai.evaluation.result".to_owned(),
        ..Default::default()
    };
    lift_log_event_name(&mut record);
    lift_log_event_name(&mut record);
    let names: Vec<_> = record
        .attributes
        .iter()
        .filter(|attribute| attribute.key == "event.name")
        .collect();
    assert_eq!(names.len(), 1);
    // A `remove` rule deleting the attribute leaves no name for the row to restore.
    record.attributes.clear();
    assert!(!log_attributes(&record).contains_key("event.name"));
}

#[tokio::test]
async fn pipeline_e2e_exports_gzip_ndjson_to_fake_tinybird() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-tinybird");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    let request = ExportLogsServiceRequest {
        resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
            resource: Some(Resource {
                attributes: vec![string_kv("service.name", "fake-e2e")],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "e2e-logger".to_owned(),
                    version: "1.0.0".to_owned(),
                    attributes: Vec::new(),
                    dropped_attributes_count: 0,
                }),
                log_records: vec![LogRecord {
                    time_unix_nano: 1_700_000_002_000_000_000,
                    observed_time_unix_nano: 1_700_000_002_000_000_000,
                    severity_number: 9,
                    severity_text: "INFO".to_owned(),
                    body: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(
                            "hello fake tinybird".to_owned(),
                        )),
                    }),
                    attributes: vec![string_kv("component", "pipeline-e2e")],
                    trace_id: vec![0xcc; 16],
                    span_id: vec![0xdd; 8],
                    ..Default::default()
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };

    let stats = pipeline.accept_logs("org_e2e", &request).await.unwrap();
    assert_eq!(stats.rows, 1);

    let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("fake Tinybird should receive an import")
        .expect("fake Tinybird channel should stay open");

    assert_eq!(import.datasource, "logs");
    assert_eq!(import.authorization, "Bearer token");
    assert_eq!(import.content_encoding, "gzip");

    let row: Value = serde_json::from_str(import.body.trim()).unwrap();
    assert_eq!(row["timestamp"], "2023-11-14 22:13:22.000000000");
    assert_eq!(row["service_name"], "fake-e2e");
    assert_eq!(row["scope_name"], "e2e-logger");
    assert_eq!(row["body"], "hello fake tinybird");
    assert_eq!(row["log_attributes"]["component"], "pipeline-e2e");
    assert_eq!(row["trace_id"], "cccccccccccccccccccccccccccccccc");
    assert_eq!(row["span_id"], "dddddddddddddddd");

    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
    drop(std::fs::remove_dir_all(queue_dir));
}

// Audit rows are built by the gateway, not derived from OTLP: they have to
// reach the warehouse under their own datasource, never as a log.
#[tokio::test]
async fn audit_trail_rows_reach_tinybird_under_their_own_datasource() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-tinybird-audit-trail");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    let event: serde_json::Map<String, Value> = serde_json::from_str(
        r#"{"id":"evt_1","teamId":"team_1","action":"project.created","timestamp":1700000000000}"#,
    )
    .unwrap();
    let row = crate::audit_trail::vercel_event(&event, 1_700_000_060_000)
        .expect("an event with an action")
        .to_row("org_e2e", 1_700_000_060_000);
    let stats = pipeline
        .accept_rows_to(
            "org_e2e",
            crate::audit_trail::DATASOURCE.to_owned(),
            vec![row],
            TelemetrySignal::AuditTrail,
            ExportDestination::Tinybird,
            None,
        )
        .await
        .unwrap();
    assert_eq!(stats.rows, 1);

    let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("fake Tinybird should receive an import")
        .expect("fake Tinybird channel should stay open");
    assert_eq!(import.datasource, "audit_trail_events");
    let stored: Value = serde_json::from_str(import.body.trim()).unwrap();
    assert_eq!(stored["OrgId"], "org_e2e");
    assert_eq!(stored["Provider"], "vercel");
    assert_eq!(stored["Action"], "project.created");

    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "an end-to-end scenario test; the setup is the test"
)]
async fn pipeline_exports_ready_org_to_clickhouse_without_tinybird_calls() {
    let (ch_tx, mut ch_rx) = mpsc::unbounded_channel();
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(fake_clickhouse_import))
        .with_state(ch_tx);
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let (tb_tx, mut tb_rx) = mpsc::unbounded_channel();
    let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tb_addr = tb_listener.local_addr().unwrap();
    let tb_app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tb_tx);
    tokio::spawn(async move {
        axum::serve(tb_listener, tb_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-clickhouse");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{tb_addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.export_max_attempts = 1;

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        Some(provider),
    )
    .await
    .unwrap();

    pipeline
        .accept_traces_to(
            "org_ready",
            &populated_trace_request(),
            &SamplingPolicy::default(),
            &[],
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    pipeline
        .accept_logs_to(
            "org_ready",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    pipeline
        .accept_metrics_to(
            "org_ready",
            &one_of_each_metric_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();

    let mut imports = Vec::new();
    for _ in 0..6 {
        let import = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("fake ClickHouse should receive an import")
            .expect("fake ClickHouse channel should stay open");
        imports.push(import);
    }

    let datasources: std::collections::BTreeSet<_> = imports
        .iter()
        .filter_map(|import| {
            clickhouse_insert_mappings::DATASOURCES
                .iter()
                .find(|mapping| {
                    import
                        .query
                        .starts_with(&format!("INSERT INTO {}", mapping.table))
                })
                .map(|mapping| mapping.datasource)
        })
        .collect();
    assert_eq!(
        datasources,
        std::collections::BTreeSet::from([
            "logs",
            "metrics_exponential_histogram",
            "metrics_gauge",
            "metrics_histogram",
            "metrics_sum",
            "traces",
        ])
    );
    for import in &imports {
        assert_eq!(import.database, "maple");
        assert_eq!(import.user, "ingest");
        assert_eq!(import.key, "");
        assert_eq!(import.content_type, "application/x-ndjson");
        assert_eq!(import.content_encoding, "gzip");
        assert!(import.query.contains(" FROM input('"));
        assert!(import.query.ends_with(" FORMAT JSONEachRow"));
        assert!(import.query.contains("'org_ready'"));
        assert!(!import.body.trim().is_empty());
        assert!(!import.query.contains(import.body.trim()));
    }

    sleep(Duration::from_millis(50)).await;
    assert!(
        tb_rx.try_recv().is_err(),
        "ready org should not export native frames to Tinybird"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn clickhouse_export_drops_passworded_non_https_endpoint_without_sending() {
    let (ch_tx, mut ch_rx) = mpsc::unbounded_channel();
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(fake_clickhouse_import))
        .with_state(ch_tx);
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let (tb_tx, mut tb_rx) = mpsc::unbounded_channel();
    let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tb_addr = tb_listener.local_addr().unwrap();
    let tb_app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tb_tx);
    tokio::spawn(async move {
        axum::serve(tb_listener, tb_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-clickhouse-insecure");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{tb_addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.export_max_attempts = 1;

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: "secret".to_owned(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        Some(provider),
    )
    .await
    .unwrap();

    pipeline
        .accept_logs_to(
            "org_ready",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();

    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
    assert!(
        ch_rx.try_recv().is_err(),
        "passworded http ClickHouse target should be dropped before sending"
    );
    assert!(
        tb_rx.try_recv().is_err(),
        "ClickHouse-routed frames should not fall back to Tinybird"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// A target that answers every export with a redirect to somewhere else —
/// the shape a tenant uses to bounce an export at an address the API's
/// save-time URL validation would have rejected outright.
/// The Location is relative so it resolves back onto this same test server,
/// where a second route records the hop. In production it is an absolute URL
/// at an address like `169.254.169.254` — unreachable from a test, and the
/// point is the following, not the destination.
async fn redirecting_clickhouse_handler(_body: Bytes) -> impl axum::response::IntoResponse {
    (
        StatusCode::TEMPORARY_REDIRECT,
        [(axum::http::header::LOCATION, "/latest/")],
    )
}

#[tokio::test]
async fn clickhouse_export_refuses_to_follow_a_redirect() {
    // The BYO-ClickHouse endpoint is org-configured and validated when it is
    // saved, not when it is used, so a target that passes validation and then
    // 307s the export was an SSRF primitive: the shared client carried
    // reqwest's default redirect policy and followed it. The export client
    // now refuses redirects, so the batch is dropped at the first hop.
    let (redirected_tx, mut redirected_rx) = mpsc::unbounded_channel();
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(redirecting_clickhouse_handler))
        // Where the redirect points, so a followed hop is observable rather
        // than inferred from the absence of one.
        .route("/latest/", post(fake_clickhouse_import))
        .with_state(redirected_tx);
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-clickhouse-redirect");
    let mut cfg = test_cfg();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.export_max_attempts = 1;

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            // Empty, so the https-when-passworded rule does not short-circuit
            // the send and the redirect is what actually stops it.
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        Some(provider),
    )
    .await
    .unwrap();

    pipeline
        .accept_logs_to(
            "org_ready",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();

    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
    assert!(
        redirected_rx.try_recv().is_err(),
        "export must not follow a redirect from a tenant-configured target"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn clickhouse_export_drops_a_batch_for_a_private_endpoint_address() {
    // Production refuses non-public endpoint addresses at export time, not
    // only at save time; this target counts any request that slips through.
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(counting_failing_clickhouse_handler))
        .with_state(Arc::clone(&count));
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-clickhouse-private-address");
    let mut cfg = test_cfg();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.export_max_attempts = 3;
    cfg.clickhouse_allow_private_endpoints = false;

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse(cfg, Client::new(), Some(provider))
        .await
        .unwrap();
    pipeline
        .accept_logs_to(
            "org_ready",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();

    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
    assert_eq!(count.load(Ordering::SeqCst), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Holds the request open ~forever so the ClickHouse lane worker stays
/// blocked in-flight, mimicking a slow/stalled BYO-ClickHouse target.
async fn slow_clickhouse_handler(_body: Bytes) -> StatusCode {
    sleep(Duration::from_secs(30)).await;
    StatusCode::OK
}

/// Always-503 (retryable) ClickHouse target that counts how many requests
/// actually reached it, so a test can assert the breaker sheds.
async fn counting_failing_clickhouse_handler(
    State(count): State<Arc<std::sync::atomic::AtomicUsize>>,
    _body: Bytes,
) -> StatusCode {
    count.fetch_add(1, Ordering::SeqCst);
    StatusCode::SERVICE_UNAVAILABLE
}

#[tokio::test]
async fn slow_clickhouse_lane_does_not_block_cosharded_tinybird_org() {
    // Regression for the 2026-06-24 incident: a stalled BYO-ClickHouse export
    // head-of-line-blocked co-sharded Tinybird orgs because both destinations
    // shared one shard channel + worker. With per-destination lanes a slow
    // ClickHouse target can only back-pressure its own lane, so a Tinybird org
    // on the same shard drains independently.
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new().route("/", post(slow_clickhouse_handler));
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let (tb_tx, mut tb_rx) = mpsc::unbounded_channel();
    let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tb_addr = tb_listener.local_addr().unwrap();
    let tb_app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tb_tx);
    tokio::spawn(async move {
        axum::serve(tb_listener, tb_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("hol-blocking");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{tb_addr}");
    cfg.queue_dir = queue_dir.clone();
    // One shard forces both orgs to co-shard; only the per-destination lane
    // split keeps them isolated.
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse(
        cfg,
        Client::builder()
            .timeout(Duration::from_mins(2))
            .build()
            .unwrap(),
        Some(provider),
    )
    .await
    .unwrap();

    // Wedge the ClickHouse lane first, then wait long enough that its worker
    // is parked in the in-flight POST to the slow target before the Tinybird
    // frame is enqueued. This is what makes the test reproduce the original
    // bug: on the pre-lanes single-channel design the Tinybird frame would
    // queue behind the blocked worker and never drain within the window.
    pipeline
        .accept_logs_to(
            "org_byo_ch",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    sleep(Duration::from_millis(250)).await;
    // ...now enqueue a co-sharded managed (Tinybird) org.
    pipeline
        .accept_logs_to(
            "org_managed",
            &populated_log_request(),
            ExportDestination::Tinybird,
        )
        .await
        .unwrap();

    // The Tinybird org must drain promptly despite the ClickHouse lane being
    // stuck on the slow target — pre-fix this timed out.
    let import = tokio::time::timeout(Duration::from_secs(5), tb_rx.recv())
        .await
        .expect("co-sharded Tinybird org should drain while the ClickHouse lane is stalled")
        .expect("fake Tinybird channel should stay open");
    assert_eq!(import.datasource, "logs");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn clickhouse_breaker_sheds_after_threshold_failures() {
    // A persistently failing target must not burn the full retry budget on
    // every batch: after `failure_threshold` failures the breaker stops calling
    // it, the batch sheds after one deferral window, and later batches shed at once.
    let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(counting_failing_clickhouse_handler))
        .with_state(Arc::clone(&request_count));
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("ch-breaker-sheds");
    let mut cfg = test_cfg();
    cfg.endpoint = String::new();
    cfg.token = String::new();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.queue_max_age = Duration::from_millis(300);
    // Generous retry budget so the breaker — not the budget — is what stops
    // the hammering.
    cfg.export_max_attempts = 20;
    cfg.clickhouse_breaker = ClickHouseBreakerConfig {
        failure_threshold: 2,
        cooldown: Duration::from_secs(30),
    };

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse_validation(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        Some(provider),
        false,
    )
    .await
    .unwrap();

    pipeline
        .accept_logs_to(
            "org_flap",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;

    // The first batch tripped the breaker after exactly `failure_threshold`
    // attempts instead of running all 20.
    assert_eq!(
        request_count.load(Ordering::SeqCst),
        2,
        "breaker should bail the batch after the failure threshold, not the full retry budget"
    );

    // A second batch for the same org sheds at the breaker without a request.
    pipeline
        .accept_logs_to(
            "org_flap",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    sleep(Duration::from_millis(200)).await;
    assert_eq!(
        request_count.load(Ordering::SeqCst),
        2,
        "breaker-open batches must shed without hitting the target"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// ClickHouse target that answers 503 until `healthy` flips, then 200,
/// counting each kind of answer.
#[derive(Clone, Default)]
struct RecoveringClickHouse {
    healthy: Arc<std::sync::atomic::AtomicBool>,
    failed: Arc<std::sync::atomic::AtomicUsize>,
    delivered: Arc<std::sync::atomic::AtomicUsize>,
}

async fn recovering_clickhouse_handler(
    State(target): State<RecoveringClickHouse>,
    _body: Bytes,
) -> StatusCode {
    if target.healthy.load(Ordering::SeqCst) {
        target.delivered.fetch_add(1, Ordering::SeqCst);
        StatusCode::OK
    } else {
        target.failed.fetch_add(1, Ordering::SeqCst);
        StatusCode::SERVICE_UNAVAILABLE
    }
}

#[tokio::test]
async fn clickhouse_breaker_open_holds_wal_cursor_until_target_recovers() {
    // Regression for the 2026-10-13 BYO-ClickHouse 503 window: an open breaker
    // dropped batches and advanced the cursor past them. It must hold them.
    let target = RecoveringClickHouse::default();
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(recovering_clickhouse_handler))
        .with_state(target.clone());
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("ch-breaker-holds");
    let mut cfg = test_cfg();
    cfg.endpoint = String::new();
    cfg.token = String::new();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.clickhouse_breaker = ClickHouseBreakerConfig {
        failure_threshold: 2,
        cooldown: Duration::from_millis(400),
    };
    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse_validation(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        Some(provider),
        false,
    )
    .await
    .unwrap();

    pipeline
        .accept_logs_to(
            "org_flap",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while target.failed.load(Ordering::SeqCst) < 2 {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the target should fail enough to trip the breaker");
    sleep(Duration::from_millis(100)).await;

    let cursor_path = queue_dir.join("shard-000-clickhouse").join("lane.cursor");
    assert_eq!(
        read_cursor(&cursor_path),
        SegmentCursor::default(),
        "an open breaker must not advance the WAL cursor"
    );
    assert_eq!(target.delivered.load(Ordering::SeqCst), 0);

    target.healthy.store(true, Ordering::SeqCst);
    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
    assert_eq!(
        target.delivered.load(Ordering::SeqCst),
        1,
        "the held batch should be exported once the breaker closes"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Fails every insert for `org_broken` and accepts everything else, counting
/// the accepted ones. The org is read from the INSERT's query string.
async fn one_org_broken_clickhouse_handler(
    State(delivered): State<Arc<std::sync::atomic::AtomicUsize>>,
    uri: axum::http::Uri,
    _body: Bytes,
) -> StatusCode {
    if uri.query().unwrap_or_default().contains("org_broken") {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        delivered.fetch_add(1, Ordering::SeqCst);
        StatusCode::OK
    }
}

#[tokio::test]
async fn clickhouse_breaker_deferral_does_not_age_out_cosharded_orgs() {
    // One lane exports every org's ClickHouse groups in turn, so a broken org's
    // deferral must stay short enough that a healthy org behind it is not shed.
    let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(one_org_broken_clickhouse_handler))
        .with_state(Arc::clone(&delivered));
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let queue_dir = unique_test_dir("ch-breaker-cosharded");
    let mut cfg = test_cfg();
    cfg.endpoint = String::new();
    cfg.token = String::new();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    // Deferral window is a quarter of this (1s); one breaker cooldown is far longer.
    cfg.queue_max_age = Duration::from_secs(4);
    cfg.clickhouse_breaker = ClickHouseBreakerConfig {
        failure_threshold: 2,
        cooldown: Duration::from_secs(30),
    };
    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_clickhouse_validation(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        Some(provider),
        false,
    )
    .await
    .unwrap();

    // Separate batches, so the healthy frame is age-checked after the broken wait.
    for org in ["org_broken", "org_healthy"] {
        pipeline
            .accept_logs_to(org, &populated_log_request(), ExportDestination::ClickHouse)
            .await
            .unwrap();
        sleep(Duration::from_millis(50)).await;
    }
    // Two failures (one 500ms backoff) plus the 1s window, far short of the 4s age.
    tokio::time::timeout(Duration::from_millis(2500), async {
        while delivered.load(Ordering::SeqCst) == 0 {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("a healthy org must wait at most one deferral window behind a broken one");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn telemetry_signal_as_str_is_canonical_lowercase() {
    // Metric/log dimensions must match the lowercase `signal.path()` /
    // `maple.signal` vocabulary so `ingest_backpressure_shed_total` correlates
    // with other per-signal metrics (Debug derive would give PascalCase).
    assert_eq!(TelemetrySignal::Traces.as_str(), "traces");
    assert_eq!(TelemetrySignal::Logs.as_str(), "logs");
    assert_eq!(TelemetrySignal::Metrics.as_str(), "metrics");
    assert_eq!(TelemetrySignal::SessionReplays.as_str(), "session_replays");
    assert_eq!(TelemetrySignal::SessionEvents.as_str(), "session_events");
    assert_eq!(TelemetrySignal::ProductEvents.as_str(), "product_events");
    assert_eq!(TelemetrySignal::AuditTrail.as_str(), "audit_trail");
    assert_eq!(TelemetrySignal::Profiles.as_str(), "profiles");
}

#[test]
fn signal_tag_round_trips_all_variants() {
    // WAL on-disk format: every signal must survive tag encode/decode so
    // committed frames replay to the right signal after a restart.
    for signal in [
        TelemetrySignal::Traces,
        TelemetrySignal::Logs,
        TelemetrySignal::Metrics,
        TelemetrySignal::SessionReplays,
        TelemetrySignal::SessionEvents,
        TelemetrySignal::ProductEvents,
        TelemetrySignal::AuditTrail,
        TelemetrySignal::Profiles,
    ] {
        assert_eq!(signal_from_tag(signal_tag(signal)), Some(signal));
    }
}

#[test]
fn destination_tag_round_trips_all_variants() {
    // WAL on-disk format. A frame written by one binary is replayed by the
    // next, so every destination must survive the tag encode/decode or the
    // whole lane fails to replay.
    for destination in ExportDestination::ALL {
        assert_eq!(
            destination_from_tag(destination_tag(destination)),
            Some(destination)
        );
    }
}

#[test]
fn lane_ordinals_are_stable_across_destination_changes() {
    // `lane_index` is `shard * LANES_PER_SHARD + lane_ordinal`, and WAL files
    // are named by destination, not by lane index — which is what made
    // dropping the Tinybird mirror lane safe on disk. These two ordinals are
    // load-bearing: renumbering them moves live frames between lanes on a
    // rolling deploy. Tag 3 is burned; see `destination_tag`.
    assert_eq!(lane_index(0, ExportDestination::Tinybird), 0);
    assert_eq!(lane_index(0, ExportDestination::ClickHouse), 1);
    assert_eq!(lane_index(1, ExportDestination::Tinybird), LANES_PER_SHARD);
    assert_eq!(destination_from_tag(3), None, "tag 3 must stay retired");
}

#[test]
fn tinybird_target_resolves_per_destination() {
    let cfg = test_cfg();

    let (endpoint, token, attempts) = cfg
        .tinybird_target(ExportDestination::Tinybird)
        .expect("primary target");
    assert_eq!(endpoint, "http://tinybird.test");
    assert_eq!(token, "token");
    assert_eq!(attempts, cfg.export_max_attempts);

    assert!(cfg.tinybird_target(ExportDestination::ClickHouse).is_none());
}

#[test]
fn a_throttled_batch_gets_a_short_retry_budget_so_its_lane_keeps_moving() {
    assert_eq!(
        tinybird_attempt_budget(20, true),
        TINYBIRD_THROTTLE_MAX_ATTEMPTS
    );
    // Never more than the operator allowed.
    assert_eq!(tinybird_attempt_budget(3, true), 3);
    // An outage keeps the whole budget: every datasource is waiting on it anyway.
    assert_eq!(tinybird_attempt_budget(20, false), 20);
}

/// Answers 429 to the first import and 200 to every later one.
async fn throttling_tinybird_import(
    State(count): State<Arc<std::sync::atomic::AtomicUsize>>,
    _body: Bytes,
) -> StatusCode {
    if count.fetch_add(1, Ordering::SeqCst) == 0 {
        StatusCode::TOO_MANY_REQUESTS
    } else {
        StatusCode::OK
    }
}

#[tokio::test]
async fn a_throttled_tinybird_batch_is_retried_instead_of_dropped() {
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(throttling_tinybird_import))
        .with_state(Arc::clone(&count));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("tinybird-throttled");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let pipeline = TelemetryPipeline::new(cfg, Client::new()).await.unwrap();
    pipeline
        .accept_logs("org_throttled", &populated_log_request())
        .await
        .unwrap();

    // A dropped batch advances the cursor too, so the request count is what tells them apart.
    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
    assert_eq!(
        count.load(Ordering::SeqCst),
        2,
        "the 429 is answered with a second attempt, which delivers the batch"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// A fake Tinybird that reports every import it receives.
async fn spawn_fake_tinybird() -> (String, mpsc::UnboundedReceiver<FakeTinybirdImport>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), rx)
}

#[tokio::test]
async fn drain_wal_reports_zero_once_the_export_workers_catch_up() {
    let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

    let queue_dir = unique_test_dir("drain-clean");
    let mut cfg = test_cfg();
    cfg.endpoint = primary_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    pipeline
        .accept_logs("org_drain", &populated_log_request())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), primary_rx.recv())
        .await
        .expect("the export worker should deliver the batch")
        .unwrap();

    let remaining = pipeline.drain_wal(Duration::from_secs(5)).await;
    assert_eq!(remaining, 0, "a delivered batch must leave no backlog");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_failed_cursor_write_still_releases_the_org_queue_bytes() {
    let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

    let queue_dir = unique_test_dir("cursor-write-fails");
    let mut cfg = test_cfg();
    cfg.endpoint = primary_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();
    // A directory where the cursor file belongs fails every cursor write.
    std::fs::create_dir(lane_dir(&queue_dir).join("lane.cursor")).unwrap();

    pipeline
        .accept_logs("org_cursor", &populated_log_request())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), primary_rx.recv())
        .await
        .expect("the export worker should deliver the batch")
        .unwrap();

    let queued = || {
        pipeline
            .inner
            .org_queue_bytes
            .get("org_cursor")
            .map_or(0, |entry| entry.value().load(Ordering::Relaxed))
    };
    for _ in 0..100 {
        if queued() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        queued(),
        0,
        "the batch left memory, so it no longer counts against the org"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// A request stored in several pieces of 4 KiB, and its plan.
fn many_piece_logs() -> (ExportLogsServiceRequest, RowPlan) {
    let mut logs = populated_log_request();
    let records = &mut logs.resource_logs[0].scope_logs[0].log_records;
    *records = vec![records[0].clone(); 400];
    let plan = RowSource::Logs(&logs).plan("org_planned", 4 * 1024);
    assert!(plan.pieces.len() > 5, "several pieces");
    (logs, plan)
}

fn org_queued(pipeline: &TelemetryPipeline, org_id: &str) -> u64 {
    pipeline
        .inner
        .org_queue_bytes
        .get(org_id)
        .map_or(0, |entry| entry.value().load(Ordering::Relaxed))
}

/// A one-piece metrics request writes one frame per datasource; dropped after the
/// first of them, it is counted as a partial write though no whole piece was.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_dropped_inside_its_first_piece_is_counted() {
    let (primary_url, _primary_rx) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("planned-cancel");
    let metrics = one_of_each_metric_request();
    let plan = RowSource::Metrics(&metrics).plan("org_cancel", crate::row_budget::ROW_PIECE_BYTES);
    assert_eq!(plan.pieces.len(), 1, "one piece");
    let mut cfg = test_cfg();
    cfg.endpoint = primary_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.queue_channel_capacity = 1_000;
    let pipeline = TelemetryPipeline::new(cfg, Client::new()).await.unwrap();
    let source = RowSource::Metrics(&metrics);

    let before = metrics::partial_write_count("cancelled");
    let mut accept = Box::pin(pipeline.accept_planned(
        "org_cancel",
        source,
        ExportDestination::Tinybird,
        &plan,
    ));
    let mut poll_once = async || {
        std::future::poll_fn(|cx| {
            std::task::Poll::Ready(std::future::Future::poll(accept.as_mut(), cx).is_ready())
        })
        .await
    };
    // Frames are appended one after another, so once a second has reached disk
    // the first is written; drop the request there, before its last frame.
    let mut seen = 0;
    let mut landed = 0;
    while landed < 2 {
        assert!(!poll_once().await, "dropped before its last frame");
        let backlog = pipeline.wal_backlog_bytes();
        if backlog > seen {
            landed += 1;
        }
        seen = backlog;
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    drop(poll_once);
    assert_eq!(
        metrics::partial_write_count("cancelled"),
        before,
        "not counted while the request runs"
    );
    drop(accept);
    assert_eq!(metrics::partial_write_count("cancelled"), before + 1);

    drop(std::fs::remove_dir_all(queue_dir));
}

/// The whole plan's queue bytes are taken before its first piece: a request that
/// does not fit is refused with nothing written, then stored once when it does.
#[tokio::test]
async fn a_planned_request_reserves_its_whole_queue_room_before_writing() {
    let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("planned-reservation");
    let (logs, plan) = many_piece_logs();
    let rows = plan.total.row_bytes();
    let mut cfg = test_cfg();
    cfg.endpoint = primary_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.queue_channel_capacity = 1_000;
    cfg.queue_max_bytes = 64 * 1024 * 1024;
    cfg.org_queue_max_bytes = 2 * rows;
    let pipeline = TelemetryPipeline::new(cfg, Client::new()).await.unwrap();
    let source = RowSource::Logs(&logs);
    let accept =
        || pipeline.accept_planned("org_planned", source, ExportDestination::Tinybird, &plan);

    // Room for every piece but the last: per piece, all but one would be written.
    let held = rows + 1;
    pipeline
        .reserve_org_queue_bytes("org_planned", held)
        .unwrap();
    let failure = accept()
        .await
        .expect_err("the org queue cannot take it whole");
    assert!(matches!(failure.error, PipelineError::Throttled(_)));
    assert_eq!(failure.pieces_written, 0);
    assert_eq!(failure.frames_written, 0);
    assert_eq!(pipeline.wal_backlog_bytes(), 0, "nothing written");
    assert_eq!(
        org_queued(&pipeline, "org_planned"),
        held,
        "nothing left reserved"
    );

    // Once the queue drains the same request is stored, once.
    release_org_queue_bytes(&pipeline.inner.org_queue_bytes, "org_planned", held);
    let stats = accept().await.expect("fits now");
    assert_eq!(stats.rows as u64, plan.total.rows);
    let mut exported = 0;
    while exported < plan.total.rows {
        let import = tokio::time::timeout(Duration::from_secs(5), primary_rx.recv())
            .await
            .expect("the pieces are exported")
            .unwrap();
        exported += import.body.lines().count() as u64;
    }
    assert_eq!(exported, plan.total.rows);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), primary_rx.recv())
            .await
            .is_err(),
        "no row exported twice"
    );
    for _ in 0..100 {
        if org_queued(&pipeline, "org_planned") == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        org_queued(&pipeline, "org_planned"),
        0,
        "the unused remainder is returned"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Rows that no queue limit could hold are refused outright, and a full channel or
/// WAL lane refuses before the first piece.
#[tokio::test]
async fn a_planned_request_that_cannot_be_queued_writes_nothing() {
    let queue_dir = unique_test_dir("planned-refusals");
    let (logs, plan) = many_piece_logs();
    let rows = plan.total.row_bytes();
    let source = RowSource::Logs(&logs);
    let start = |name: &str, mut cfg: TinybirdConfig| {
        cfg.queue_dir = cfg.queue_dir.join(name.replace(' ', "-"));
        async move { TelemetryPipeline::new(cfg, Client::new()).await.unwrap() }
    };
    let mut cfg = test_cfg();
    // Nothing listens, so committed frames stay queued.
    cfg.endpoint = "http://127.0.0.1:1".to_owned();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.queue_channel_capacity = 1_000;
    cfg.queue_max_bytes = 64 * 1024 * 1024;
    cfg.org_queue_max_bytes = 2 * rows;

    for (name, never_fits) in [
        (
            "org queue",
            TinybirdConfig {
                org_queue_max_bytes: rows - 1,
                ..cfg.clone()
            },
        ),
        (
            "WAL lane",
            TinybirdConfig {
                queue_max_bytes: 2 * rows,
                ..cfg.clone()
            },
        ),
        (
            "channel",
            TinybirdConfig {
                queue_channel_capacity: plan.pieces.len() - 1,
                ..cfg.clone()
            },
        ),
    ] {
        let pipeline = start(name, never_fits).await;
        let failure = pipeline
            .accept_planned("org_planned", source, ExportDestination::Tinybird, &plan)
            .await
            .expect_err(name);
        assert!(
            matches!(failure.error, PipelineError::TooLarge(_)),
            "{name}: {failure}"
        );
        assert!(!failure.error.is_server_fault(), "{name}");
        assert_eq!(failure.pieces_written, 0, "{name}");
        assert_eq!(failure.frames_written, 0, "{name}");
        assert_eq!(pipeline.wal_backlog_bytes(), 0, "{name}: nothing written");
        assert_eq!(org_queued(&pipeline, "org_planned"), 0, "{name}");
    }

    // A channel with room for all but one frame of it refuses it whole.
    let pipeline = start(
        "short channel",
        TinybirdConfig {
            queue_channel_capacity: plan.pieces.len() + 1,
            ..cfg.clone()
        },
    )
    .await;
    let lane = lane_index(0, ExportDestination::Tinybird);
    let held: Vec<_> = (0..2)
        .map(|_| {
            pipeline.inner.lane_senders[lane]
                .clone()
                .try_reserve_owned()
                .unwrap()
        })
        .collect();
    let failure = pipeline
        .accept_planned("org_planned", source, ExportDestination::Tinybird, &plan)
        .await
        .expect_err("the channel is short one slot");
    assert!(matches!(failure.error, PipelineError::Backpressure(_)));
    assert_eq!(pipeline.wal_backlog_bytes(), 0, "channel: nothing written");
    assert_eq!(
        org_queued(&pipeline, "org_planned"),
        0,
        "channel: bytes returned"
    );
    drop(held);
    drop(pipeline);

    // A WAL lane other requests have reserved most of refuses it whole too.
    let pipeline = start(
        "reserved lane",
        TinybirdConfig {
            queue_max_bytes: 4 * rows,
            ..cfg.clone()
        },
    )
    .await;
    let wal_lane = pipeline.inner.wal.lane(lane).unwrap();
    assert!(wal_lane.try_reserve(wal_lane.max_bytes - rows));
    let failure = pipeline
        .accept_planned("org_planned", source, ExportDestination::Tinybird, &plan)
        .await
        .expect_err("the lane is reserved");
    assert!(matches!(failure.error, PipelineError::QueueUnavailable(_)));
    assert_eq!(pipeline.wal_backlog_bytes(), 0, "WAL lane: nothing written");
    assert_eq!(
        org_queued(&pipeline, "org_planned"),
        0,
        "WAL lane: bytes returned"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn frames_older_than_the_max_queue_age_are_shed_and_still_drain_the_wal() {
    // The byte and slot caps do not bound how long a frame waits: a lane
    // holds 100k frames and the WAL 20 GiB, so a stalled target absorbs
    // minutes of traffic while the accept path queues behind it. Past
    // `queue_max_age` the frame has outlived the dashboards and alerts it was
    // collected for, so it is shed — and shedding has to release the WAL too,
    // or the backlog it is meant to cut survives it.
    let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

    let queue_dir = unique_test_dir("queue-age-shed");
    let mut cfg = test_cfg();
    cfg.endpoint = primary_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    // Any frame that survives a channel hop is already older than this.
    cfg.queue_max_age = Duration::from_nanos(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    pipeline
        .accept_logs("org_stale", &populated_log_request())
        .await
        .unwrap();

    assert!(
        tokio::time::timeout(Duration::from_millis(200), primary_rx.recv())
            .await
            .is_err(),
        "a frame past the max queue age must not be exported"
    );
    assert_eq!(
        pipeline.drain_wal(Duration::from_secs(5)).await,
        0,
        "a shed frame must still advance the lane cursor, or it keeps the \
         backlog it was shed to cut"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn an_audit_event_past_the_max_queue_age_is_still_exported() {
    let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

    let queue_dir = unique_test_dir("queue-age-audit-trail");
    let mut cfg = test_cfg();
    cfg.endpoint = primary_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    // Any frame that survives a channel hop is already older than this.
    cfg.queue_max_age = Duration::from_nanos(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    let event: serde_json::Map<String, Value> = serde_json::from_str(
        r#"{"id":"evt_1","teamId":"team_1","action":"project.created","timestamp":1700000000000}"#,
    )
    .unwrap();
    let row = crate::audit_trail::vercel_event(&event, 1_700_000_060_000)
        .expect("an event with an action")
        .to_row("org_late", 1_700_000_060_000);
    pipeline
        .accept_rows_to(
            "org_late",
            crate::audit_trail::DATASOURCE.to_owned(),
            vec![row],
            TelemetrySignal::AuditTrail,
            ExportDestination::Tinybird,
            None,
        )
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(2), primary_rx.recv())
        .await
        .expect("an audit event past the max queue age must still be exported")
        .expect("fake Tinybird channel should stay open");
    assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn drain_wal_reports_the_backlog_when_the_destination_is_unreachable() {
    let queue_dir = unique_test_dir("drain-stuck");
    let mut cfg = test_cfg();
    // Nothing listens here, so the committed frame can never export.
    cfg.endpoint = "http://127.0.0.1:1".to_owned();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_millis(100))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    pipeline
        .accept_logs("org_stuck", &populated_log_request())
        .await
        .unwrap();

    assert!(
        pipeline.wal_backlog_bytes() > 0,
        "a committed, unexported frame must count as backlog"
    );
    let remaining = pipeline.drain_wal(Duration::from_millis(300)).await;
    assert!(
        remaining > 0,
        "the drain deadline must hand back the bytes it could not export"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn breaker_default_failure_threshold_is_two() {
    // Lowered from 4 → 2 so a stalled BYO-ClickHouse target enters fast-shed
    // sooner, keeping the single-threaded lane worker draining instead of
    // holding batches through the retry budget (which backs the bounded
    // channel up into accept-path backpressure 503s).
    assert_eq!(ClickHouseBreakerConfig::default().failure_threshold, 2);
}

fn breaker(failure_threshold: u32, cooldown: Duration) -> ClickHouseBreakerRegistry {
    ClickHouseBreakerRegistry::new(ClickHouseBreakerConfig {
        failure_threshold,
        cooldown,
    })
}

#[derive(Debug, Eq, PartialEq)]
enum Seen {
    Attempt,
    Probe,
    Defer,
    Shed,
}

fn seen(admission: &Admission<'_>) -> Seen {
    match admission {
        Admission::Attempt(permit) if permit.probe.is_some() => Seen::Probe,
        Admission::Attempt(_) => Seen::Attempt,
        Admission::Defer => Seen::Defer,
        Admission::Shed => Seen::Shed,
    }
}

/// Admission kind for `org`, settling nothing: a dropped probe permit is released.
fn check(registry: &ClickHouseBreakerRegistry, now: Instant, window_spent: bool) -> Seen {
    seen(&registry.admit("org", "otel_logs", now, window_spent))
}

fn permit(registry: &ClickHouseBreakerRegistry, now: Instant) -> ExportPermit<'_> {
    match registry.admit("org", "otel_logs", now, false) {
        Admission::Attempt(permit) => permit,
        other => panic!("expected an attempt, got {:?}", seen(&other)),
    }
}

fn state(registry: &ClickHouseBreakerRegistry) -> BreakerState {
    registry
        .states
        .get("org")
        .map_or(BreakerState::Closed { failures: 0 }, |entry| {
            *lock_state(&entry)
        })
}

#[test]
fn clickhouse_breaker_trips_defers_sheds_and_recovers() {
    let cooldown = Duration::from_secs(30);
    let registry = breaker(3, cooldown);
    let t0 = Instant::now();

    // Unknown org: attempted, and no state is allocated.
    permit(&registry, t0).succeed();
    assert!(registry.states.is_empty());

    // Below threshold stays closed; the threshold-th failure opens it.
    permit(&registry, t0).fail(t0);
    permit(&registry, t0).fail(t0);
    assert_eq!(check(&registry, t0, false), Seen::Attempt);
    permit(&registry, t0).fail(t0);

    // Open: a batch defers until its own window runs out, then sheds, and
    // every later batch in this outage sheds at once.
    assert_eq!(check(&registry, t0, false), Seen::Defer);
    assert_eq!(
        check(&registry, t0 + Duration::from_secs(29), true),
        Seen::Shed
    );
    assert_eq!(
        check(&registry, t0 + Duration::from_secs(29), false),
        Seen::Shed
    );

    // After the cooldown one probe is admitted; its failure re-opens.
    let half_open = t0 + cooldown + Duration::from_secs(1);
    permit(&registry, half_open).fail(half_open);
    assert_eq!(
        check(&registry, half_open + Duration::from_secs(1), false),
        Seen::Shed
    );

    // A successful probe closes it, and the failure count starts over.
    let recovered = half_open + cooldown + Duration::from_secs(1);
    let probe = permit(&registry, recovered);
    assert!(probe.probe.is_some());
    probe.succeed();
    assert_eq!(state(&registry), BreakerState::Closed { failures: 0 });
    permit(&registry, recovered).fail(recovered);
    permit(&registry, recovered).fail(recovered);
    assert_eq!(check(&registry, recovered, false), Seen::Attempt);
}

#[test]
fn clickhouse_breaker_half_open_admits_one_probe_at_a_time() {
    // Every lane worker consults this registry, so an ungated half-open let
    // all of them hit the recovering target the instant cooldown elapsed.
    let cooldown = Duration::from_secs(30);
    let registry = breaker(1, cooldown);
    let t0 = Instant::now();
    permit(&registry, t0).fail(t0);

    let half_open = t0 + cooldown + Duration::from_secs(1);
    let probe = permit(&registry, half_open);
    for _ in 0..10 {
        assert_eq!(check(&registry, half_open, false), Seen::Defer);
    }
    probe.succeed();
    assert_eq!(check(&registry, half_open, false), Seen::Attempt);
}

#[test]
fn clickhouse_breaker_shed_cannot_mark_a_breaker_another_worker_closed() {
    // A worker whose window ran out after a probe closed the breaker must attempt,
    // not shed, and must not mark the closed breaker, or the next outage would
    // get no deferral window.
    let cooldown = Duration::from_secs(30);
    let registry = breaker(1, cooldown);
    let t0 = Instant::now();
    permit(&registry, t0).fail(t0);

    let half_open = t0 + cooldown + Duration::from_secs(1);
    let probe = permit(&registry, half_open);
    probe.succeed();
    // The losing worker's window ran out while the probe was in flight.
    assert_eq!(check(&registry, half_open, true), Seen::Attempt);
    assert_eq!(state(&registry), BreakerState::Closed { failures: 0 });

    // The next outage still gets its deferral window.
    let later = half_open + Duration::from_secs(1);
    permit(&registry, later).fail(later);
    assert_eq!(check(&registry, later, false), Seen::Defer);
}

#[test]
fn clickhouse_breaker_dropped_probe_releases_the_slot_without_a_verdict() {
    // Config-class drops (bad URL, insecure or blocked endpoint, redirect, 4xx)
    // return without settling the permit. That must free the probe slot at
    // once, and neither close the breaker nor restart its cooldown.
    let cooldown = Duration::from_secs(30);
    let registry = breaker(1, cooldown);
    let t0 = Instant::now();
    permit(&registry, t0).fail(t0);
    assert_eq!(check(&registry, t0, true), Seen::Shed);

    let half_open = t0 + cooldown + Duration::from_secs(1);
    drop(permit(&registry, half_open));
    assert_eq!(
        state(&registry),
        BreakerState::Open {
            opened_at: t0,
            deferral_spent: true
        }
    );
    // Not a cooldown later: the very next batch probes.
    assert_eq!(check(&registry, half_open, false), Seen::Probe);
}

#[test]
fn clickhouse_breaker_late_failure_does_not_free_a_running_probe() {
    let cooldown = Duration::from_secs(30);
    let registry = breaker(1, cooldown);
    let t0 = Instant::now();
    // Admitted while closed, still in flight when another attempt opens the breaker.
    let straggler = permit(&registry, t0);
    permit(&registry, t0).fail(t0);

    let half_open = t0 + cooldown + Duration::from_secs(1);
    let probe = permit(&registry, half_open);
    straggler.fail(half_open);
    assert_eq!(check(&registry, half_open, false), Seen::Defer);

    // Only the probe's own failure settles it.
    probe.fail(half_open);
    assert_eq!(
        state(&registry),
        BreakerState::Open {
            opened_at: half_open,
            deferral_spent: false
        }
    );
}

#[test]
fn clickhouse_breaker_readmits_a_probe_that_never_reported() {
    // A probe that hangs past one cooldown must not wedge the breaker open; the
    // next caller probes, and the hung probe's late outcome no longer counts.
    let cooldown = Duration::from_secs(30);
    let registry = breaker(1, cooldown);
    let t0 = Instant::now();
    permit(&registry, t0).fail(t0);

    let half_open = t0 + cooldown + Duration::from_secs(1);
    let hung = permit(&registry, half_open);
    assert_eq!(check(&registry, half_open, false), Seen::Defer);

    let abandoned = half_open + cooldown + Duration::from_secs(1);
    let fresh = permit(&registry, abandoned);
    hung.fail(abandoned);
    assert_eq!(check(&registry, abandoned, false), Seen::Defer);
    fresh.succeed();
    assert_eq!(state(&registry), BreakerState::Closed { failures: 0 });
}

#[test]
fn clickhouse_breaker_disabled_when_threshold_zero() {
    let registry = breaker(0, Duration::from_secs(30));
    let t0 = Instant::now();
    for _ in 0..10 {
        permit(&registry, t0).fail(t0);
    }
    assert_eq!(check(&registry, t0, true), Seen::Attempt);
    assert!(registry.states.is_empty());
}

#[tokio::test]
async fn migrate_legacy_shard_relocates_frames_into_lanes() {
    // Two pre-segment shapes have to survive a rollout: `shard-NNN.wal`
    // (before per-destination lanes, mixing both destinations in one file)
    // and `shard-NNN-<dest>.wal` (one file per lane). Each surviving frame
    // is relocated into its lane's segments and the legacy file removed —
    // without dropping anything.
    let queue_dir = unique_test_dir("legacy-migration");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = test_cfg();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;

    let tb_frame = EncodedFrame {
        routing_key: 0,
        org_id: "org_a".to_owned(),
        signal: TelemetrySignal::Traces,
        destination: ExportDestination::Tinybird,
        datasource: "traces".to_owned(),
        row_count: 1,
        payload: Bytes::from_static(br#"{"a":1}"#),
        retention_days: None,
    };
    let ch_frame = EncodedFrame {
        routing_key: 0,
        org_id: "org_b".to_owned(),
        signal: TelemetrySignal::Logs,
        destination: ExportDestination::ClickHouse,
        datasource: "logs".to_owned(),
        row_count: 1,
        payload: Bytes::from_static(br#"{"b":2}"#),
        retention_days: None,
    };
    let mut legacy = Vec::new();
    legacy.extend(encode_wal_frame(&tb_frame).unwrap());
    legacy.extend(encode_wal_frame(&ch_frame).unwrap());
    std::fs::write(queue_dir.join("shard-000.wal"), &legacy).unwrap();
    // The Phase 1 shape: a per-lane file, already destination-scoped.
    std::fs::write(
        queue_dir.join("shard-000-tinybird.wal"),
        encode_wal_frame(&EncodedFrame {
            routing_key: 0,
            org_id: "org_c".to_owned(),
            signal: TelemetrySignal::Traces,
            destination: ExportDestination::Tinybird,
            datasource: "traces".to_owned(),
            row_count: 1,
            payload: Bytes::from_static(br#"{"c":3}"#),
            retention_days: None,
        })
        .unwrap(),
    )
    .unwrap();

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    wal.migrate_legacy_files(&cfg).await;
    wal.seal_all();

    assert!(
        !queue_dir.join("shard-000.wal").exists(),
        "legacy shard file should be removed after a successful migration"
    );

    let tb_frames = wal
        .replay(lane_index(0, ExportDestination::Tinybird))
        .await
        .unwrap();
    let ch_frames = wal
        .replay(lane_index(0, ExportDestination::ClickHouse))
        .await
        .unwrap();
    assert!(
        !queue_dir.join("shard-000-tinybird.wal").exists(),
        "the per-lane legacy file should be removed too"
    );
    assert_eq!(tb_frames.len(), 2);
    assert_eq!(tb_frames[0].org_id, "org_a");
    assert_eq!(tb_frames[0].destination, ExportDestination::Tinybird);
    assert_eq!(
        &tb_frames[0].payload.as_inline().unwrap()[..],
        br#"{"a":1}"#
    );
    assert_eq!(tb_frames[1].org_id, "org_c");
    assert_eq!(
        &tb_frames[1].payload.as_inline().unwrap()[..],
        br#"{"c":3}"#
    );
    assert_eq!(ch_frames.len(), 1);
    assert_eq!(ch_frames[0].org_id, "org_b");
    assert_eq!(ch_frames[0].destination, ExportDestination::ClickHouse);
    assert_eq!(ch_frames[0].datasource, "logs");
    assert_eq!(
        &ch_frames[0].payload.as_inline().unwrap()[..],
        br#"{"b":2}"#
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
#[expect(
    clippy::cognitive_complexity,
    clippy::too_many_lines,
    reason = "one assertion block per metric datasource; the point of the test is that they \
              sit side by side"
)]
fn metric_encoder_matches_all_tinybird_datasource_shapes() {
    let base_point = NumberDataPoint {
        attributes: vec![string_kv("route", "/checkout")],
        start_time_unix_nano: 1_700_000_000_000_000_000,
        time_unix_nano: 1_700_000_010_000_000_000,
        flags: 0,
        value: Some(number_data_point::Value::AsInt(42)),
        ..Default::default()
    };
    let request = ExportMetricsServiceRequest {
        resource_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ResourceMetrics {
            resource: Some(Resource {
                attributes: vec![string_kv("service.name", "api")],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ScopeMetrics {
                scope: Some(InstrumentationScope {
                    name: "meter".to_owned(),
                    version: "7.8.9".to_owned(),
                    attributes: Vec::new(),
                    dropped_attributes_count: 0,
                }),
                metrics: vec![
                    Metric {
                        name: "requests_total".to_owned(),
                        description: "requests".to_owned(),
                        unit: "1".to_owned(),
                        data: Some(metric::Data::Sum(Sum {
                            data_points: vec![base_point.clone()],
                            aggregation_temporality: AggregationTemporality::Delta as i32,
                            is_monotonic: true,
                        })),
                        metadata: Vec::new(),
                    },
                    Metric {
                        name: "cpu_ratio".to_owned(),
                        description: "cpu".to_owned(),
                        unit: "1".to_owned(),
                        data: Some(metric::Data::Gauge(Gauge {
                            data_points: vec![NumberDataPoint {
                                value: Some(number_data_point::Value::AsDouble(0.75)),
                                ..base_point.clone()
                            }],
                        })),
                        metadata: Vec::new(),
                    },
                    Metric {
                        name: "request_duration_ms".to_owned(),
                        description: "latency".to_owned(),
                        unit: "ms".to_owned(),
                        data: Some(metric::Data::Histogram(Histogram {
                            data_points: vec![HistogramDataPoint {
                                attributes: vec![string_kv("route", "/checkout")],
                                start_time_unix_nano: base_point.start_time_unix_nano,
                                time_unix_nano: base_point.time_unix_nano,
                                count: 3,
                                sum: Some(123.0),
                                bucket_counts: vec![1, 2],
                                explicit_bounds: vec![100.0],
                                min: Some(10.0),
                                max: Some(90.0),
                                ..Default::default()
                            }],
                            aggregation_temporality: AggregationTemporality::Delta as i32,
                        })),
                        metadata: Vec::new(),
                    },
                    Metric {
                        name: "payload_bytes".to_owned(),
                        description: "payload".to_owned(),
                        unit: "By".to_owned(),
                        data: Some(metric::Data::ExponentialHistogram(ExponentialHistogram {
                            data_points: vec![ExponentialHistogramDataPoint {
                                attributes: vec![string_kv("route", "/checkout")],
                                start_time_unix_nano: base_point.start_time_unix_nano,
                                time_unix_nano: base_point.time_unix_nano,
                                count: 5,
                                sum: Some(500.0),
                                scale: 2,
                                zero_count: 1,
                                positive: Some(exponential_histogram_data_point::Buckets {
                                    offset: -1,
                                    bucket_counts: vec![2, 3],
                                }),
                                negative: Some(exponential_histogram_data_point::Buckets {
                                    offset: 0,
                                    bucket_counts: vec![1],
                                }),
                                min: Some(1.0),
                                max: Some(250.0),
                                ..Default::default()
                            }],
                            aggregation_temporality: AggregationTemporality::Cumulative as i32,
                        })),
                        metadata: Vec::new(),
                    },
                ],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };

    let (frames, stats) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    assert_eq!(stats.rows, 4);
    let rows = frame_rows_by_datasource(frames);
    assert_eq!(
        rows.keys().cloned().collect::<Vec<_>>(),
        vec![
            "metrics_exponential_histogram",
            "metrics_gauge",
            "metrics_histogram",
            "metrics_sum",
        ]
    );

    let sum = &rows["metrics_sum"];
    assert_eq!(sum["metric_name"], "requests_total");
    assert_eq!(sum["value"], 42.0);
    assert_eq!(sum["aggregation_temporality"], 1);
    assert_eq!(sum["is_monotonic"], true);
    assert_eq!(sum["metric_attributes"]["route"], "/checkout");

    let gauge = &rows["metrics_gauge"];
    assert_eq!(gauge["metric_name"], "cpu_ratio");
    assert_eq!(gauge["value"], 0.75);

    let histogram = &rows["metrics_histogram"];
    assert_eq!(histogram["metric_name"], "request_duration_ms");
    assert_eq!(histogram["count"], 3);
    assert_eq!(histogram["sum"], 123.0);
    assert_eq!(histogram["bucket_counts"], json!([1, 2]));
    assert_eq!(histogram["explicit_bounds"], json!([100.0]));
    assert_eq!(histogram["min"], 10.0);
    assert_eq!(histogram["max"], 90.0);

    let exp = &rows["metrics_exponential_histogram"];
    assert_eq!(exp["metric_name"], "payload_bytes");
    assert_eq!(exp["count"], 5);
    assert_eq!(exp["sum"], 500.0);
    assert_eq!(exp["scale"], 2);
    assert_eq!(exp["zero_count"], 1);
    assert_eq!(exp["positive_offset"], -1);
    assert_eq!(exp["positive_bucket_counts"], json!([2, 3]));
    assert_eq!(exp["negative_offset"], 0);
    assert_eq!(exp["negative_bucket_counts"], json!([1]));
    assert_eq!(exp["aggregation_temporality"], 2);
}

// Schema-parity contract.
//
// The lists below are the JSON top-level keys each ingest datasource must
// populate. They MUST stay in lockstep with the `jsonPath` declarations in
// packages/domain/src/tinybird/datasources.ts — a TS-side test
// (`datasources.contract.test.ts`) pins the same lists from the other
// direction, so changing either side without updating both will fail CI.
//
// Keys come from the *roots* of jsonPath strings, deduplicated:
//   "$.foo"            -> "foo"
//   "$.foo[:]"         -> "foo"
//   "$.foo.bar"        -> "foo"     (only the top level)
// ResourceAttributes uses `$.resource_attributes.maple_org_id` for OrgId,
// which is already covered by the `resource_attributes` map.
//
// `retention_days` is the gateway's stamp (`$.retention_days` -> RetentionDays),
// on every raw table a retention policy reaches; `events_retention_days` its events
// period on traces, for the `product_events` rows views derive from a span.
mod schema_contract {
    pub(super) const LOGS: &[&str] = &[
        "retention_days",
        "observed_timestamp",
        "dropped_attributes_count",
        "timestamp",
        "trace_id",
        "span_id",
        "flags",
        "severity_text",
        "severity_number",
        "service_name",
        "body",
        "resource_schema_url",
        "resource_attributes",
        "scope_schema_url",
        "scope_name",
        "scope_version",
        "scope_attributes",
        "log_attributes",
    ];

    pub(super) const TRACES: &[&str] = &[
        "retention_days",
        "events_retention_days",
        "flags",
        "dropped_attributes_count",
        "dropped_events_count",
        "dropped_links_count",
        "start_time",
        "trace_id",
        "span_id",
        "parent_span_id",
        "trace_state",
        "span_name",
        "span_kind",
        "service_name",
        "resource_schema_url",
        "resource_attributes",
        "scope_schema_url",
        "scope_name",
        "scope_version",
        "scope_attributes",
        "duration",
        "status_code",
        "status_message",
        "span_attributes",
        "events_timestamp",
        "events_name",
        "events_attributes",
        "links_trace_id",
        "links_span_id",
        "links_trace_state",
        "links_attributes",
    ];

    const METRIC_COMMON: &[&str] = &[
        "retention_days",
        "resource_attributes",
        "resource_schema_url",
        "scope_name",
        "scope_version",
        "scope_attributes",
        "scope_schema_url",
        "service_name",
        "metric_name",
        "metric_description",
        "metric_unit",
        "metric_attributes",
        "start_timestamp",
        "timestamp",
        "flags",
        "exemplars_trace_id",
        "exemplars_span_id",
        "exemplars_timestamp",
        "exemplars_value",
        "exemplars_filtered_attributes",
    ];

    fn with(extra: &[&'static str]) -> Vec<&'static str> {
        let mut v: Vec<&'static str> = METRIC_COMMON.to_vec();
        v.extend(extra.iter().copied());
        v
    }

    pub(super) fn metrics_sum() -> Vec<&'static str> {
        with(&["value", "aggregation_temporality", "is_monotonic"])
    }
    pub(super) fn metrics_gauge() -> Vec<&'static str> {
        with(&["value"])
    }
    pub(super) fn metrics_histogram() -> Vec<&'static str> {
        with(&[
            "count",
            "sum",
            "bucket_counts",
            "explicit_bounds",
            "min",
            "max",
            "aggregation_temporality",
        ])
    }
    pub(super) fn metrics_exponential_histogram() -> Vec<&'static str> {
        with(&[
            "count",
            "sum",
            "scale",
            "zero_count",
            "positive_offset",
            "positive_bucket_counts",
            "negative_offset",
            "negative_bucket_counts",
            "min",
            "max",
            "aggregation_temporality",
        ])
    }
}

fn assert_row_keys_match(row: &Value, expected: &[&str], datasource: &str) {
    use std::collections::BTreeSet;
    let obj = row
        .as_object()
        .unwrap_or_else(|| panic!("{datasource} row must be a JSON object"));
    let actual: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
    let expected: BTreeSet<&str> = expected.iter().copied().collect();
    let missing: Vec<&&str> = expected.difference(&actual).collect();
    let extra: Vec<&&str> = actual.difference(&expected).collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "datasource '{datasource}' JSON key mismatch.\n  missing (declared in datasources.ts but not emitted): {missing:?}\n  extra (emitted but not declared in datasources.ts): {extra:?}\n  If you intentionally changed the schema, update packages/domain/src/tinybird/datasources.ts AND the schema_contract module here AND packages/domain/src/tinybird/datasources.contract.test.ts."
    );
}

fn populated_log() -> LogRecord {
    LogRecord {
        time_unix_nano: 1_700_000_001_123_456_789,
        observed_time_unix_nano: 1_700_000_001_123_456_789,
        severity_number: 17,
        severity_text: "ERROR".to_owned(),
        body: Some(AnyValue {
            value: Some(any_value::Value::StringValue("payment failed".into())),
        }),
        attributes: vec![string_kv("component", "billing")],
        trace_id: vec![0xaa; 16],
        span_id: vec![0xbb; 8],
        flags: 1,
        ..Default::default()
    }
}

fn populated_log_request() -> ExportLogsServiceRequest {
    ExportLogsServiceRequest {
        resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
            resource: Some(Resource {
                attributes: vec![
                    string_kv("service.name", "billing"),
                    string_kv("maple_org_id", "org_contract"),
                ],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "billing-logger".to_owned(),
                    version: "2.0.1".to_owned(),
                    attributes: vec![string_kv("scope.key", "scope-value")],
                    dropped_attributes_count: 0,
                }),
                log_records: vec![populated_log()],
                schema_url: "https://scope.schema/logs".to_owned(),
            }],
            schema_url: "https://resource.schema/logs".to_owned(),
        }],
    }
}

fn populated_trace_request() -> ExportTraceServiceRequest {
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                attributes: vec![
                    string_kv("service.name", "checkout"),
                    string_kv("maple_org_id", "org_contract"),
                ],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_spans: vec![ScopeSpans {
                scope: Some(InstrumentationScope {
                    name: "checkout-tracer".to_owned(),
                    version: "3.4.5".to_owned(),
                    attributes: vec![string_kv("scope.key", "scope-value")],
                    dropped_attributes_count: 0,
                }),
                spans: vec![Span {
                    trace_id: vec![0x11; 16],
                    span_id: vec![0x22; 8],
                    parent_span_id: vec![0x33; 8],
                    trace_state: "vendor=foo".to_owned(),
                    name: "POST /checkout".to_owned(),
                    kind: span::SpanKind::Server as i32,
                    start_time_unix_nano: 1_700_000_000_000_000_000,
                    end_time_unix_nano: 1_700_000_000_250_000_000,
                    attributes: vec![string_kv("http.route", "/checkout")],
                    status: Some(Status {
                        code: status::StatusCode::Ok as i32,
                        message: "ok".to_owned(),
                    }),
                    ..Default::default()
                }],
                schema_url: "https://scope.schema/traces".to_owned(),
            }],
            schema_url: "https://resource.schema/traces".to_owned(),
        }],
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "a fixture that is one literal per metric shape"
)]
fn one_of_each_metric_request() -> ExportMetricsServiceRequest {
    let base = NumberDataPoint {
        attributes: vec![string_kv("route", "/checkout")],
        start_time_unix_nano: 1_700_000_000_000_000_000,
        time_unix_nano: 1_700_000_010_000_000_000,
        flags: 0,
        value: Some(number_data_point::Value::AsInt(42)),
        ..Default::default()
    };
    ExportMetricsServiceRequest {
        resource_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ResourceMetrics {
            resource: Some(Resource {
                attributes: vec![
                    string_kv("service.name", "api"),
                    string_kv("maple_org_id", "org_contract"),
                ],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ScopeMetrics {
                scope: Some(InstrumentationScope {
                    name: "meter".to_owned(),
                    version: "7.8.9".to_owned(),
                    attributes: Vec::new(),
                    dropped_attributes_count: 0,
                }),
                metrics: vec![
                    Metric {
                        name: "requests_total".to_owned(),
                        description: "requests".to_owned(),
                        unit: "1".to_owned(),
                        data: Some(metric::Data::Sum(Sum {
                            data_points: vec![base.clone()],
                            aggregation_temporality: AggregationTemporality::Delta as i32,
                            is_monotonic: true,
                        })),
                        metadata: Vec::new(),
                    },
                    Metric {
                        name: "cpu_ratio".to_owned(),
                        description: "cpu".to_owned(),
                        unit: "1".to_owned(),
                        data: Some(metric::Data::Gauge(Gauge {
                            data_points: vec![NumberDataPoint {
                                value: Some(number_data_point::Value::AsDouble(0.75)),
                                ..base.clone()
                            }],
                        })),
                        metadata: Vec::new(),
                    },
                    Metric {
                        name: "request_duration_ms".to_owned(),
                        description: "latency".to_owned(),
                        unit: "ms".to_owned(),
                        data: Some(metric::Data::Histogram(Histogram {
                            data_points: vec![HistogramDataPoint {
                                attributes: vec![string_kv("route", "/checkout")],
                                start_time_unix_nano: base.start_time_unix_nano,
                                time_unix_nano: base.time_unix_nano,
                                count: 3,
                                sum: Some(123.0),
                                bucket_counts: vec![1, 2],
                                explicit_bounds: vec![100.0],
                                min: Some(10.0),
                                max: Some(90.0),
                                ..Default::default()
                            }],
                            aggregation_temporality: AggregationTemporality::Delta as i32,
                        })),
                        metadata: Vec::new(),
                    },
                    Metric {
                        name: "payload_bytes".to_owned(),
                        description: "payload".to_owned(),
                        unit: "By".to_owned(),
                        data: Some(metric::Data::ExponentialHistogram(ExponentialHistogram {
                            data_points: vec![ExponentialHistogramDataPoint {
                                attributes: vec![string_kv("route", "/checkout")],
                                start_time_unix_nano: base.start_time_unix_nano,
                                time_unix_nano: base.time_unix_nano,
                                count: 5,
                                sum: Some(500.0),
                                scale: 2,
                                zero_count: 1,
                                positive: Some(exponential_histogram_data_point::Buckets {
                                    offset: -1,
                                    bucket_counts: vec![2, 3],
                                }),
                                negative: Some(exponential_histogram_data_point::Buckets {
                                    offset: 0,
                                    bucket_counts: vec![1],
                                }),
                                min: Some(1.0),
                                max: Some(250.0),
                                ..Default::default()
                            }],
                            aggregation_temporality: AggregationTemporality::Cumulative as i32,
                        })),
                        metadata: Vec::new(),
                    },
                ],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    }
}

#[test]
fn logs_emit_exactly_the_jsonpaths_declared_in_datasources_ts() {
    let (frames, _) = encode_logs(
        &test_cfg().datasources,
        "org_contract",
        &populated_log_request(),
    )
    .unwrap();
    let row = frame_row(&frames[0]);
    assert_row_keys_match(&row, schema_contract::LOGS, "logs");
    // Spot-check the resource_attributes carry the org id, since OrgId's
    // jsonPath in TS is `$.resource_attributes.maple_org_id`.
    assert_eq!(row["resource_attributes"]["maple_org_id"], "org_contract");
}

#[test]
fn traces_emit_exactly_the_jsonpaths_declared_in_datasources_ts() {
    let (frames, _) = encode_traces(
        &test_cfg().datasources,
        "org_contract",
        &populated_trace_request(),
        &SamplingPolicy::default(),
        &[],
    )
    .unwrap();
    let row = frame_row(&frames[0]);
    assert_row_keys_match(&row, schema_contract::TRACES, "traces");
    assert_eq!(row["resource_attributes"]["maple_org_id"], "org_contract");
}

#[test]
fn metrics_emit_exactly_the_jsonpaths_declared_in_datasources_ts() {
    let (frames, _) = encode_metrics(
        &test_cfg().datasources,
        "org_contract",
        &one_of_each_metric_request(),
    )
    .unwrap();
    let rows = frame_rows_by_datasource(frames);
    assert_row_keys_match(
        &rows["metrics_sum"],
        &schema_contract::metrics_sum(),
        "metrics_sum",
    );
    assert_row_keys_match(
        &rows["metrics_gauge"],
        &schema_contract::metrics_gauge(),
        "metrics_gauge",
    );
    assert_row_keys_match(
        &rows["metrics_histogram"],
        &schema_contract::metrics_histogram(),
        "metrics_histogram",
    );
    assert_row_keys_match(
        &rows["metrics_exponential_histogram"],
        &schema_contract::metrics_exponential_histogram(),
        "metrics_exponential_histogram",
    );
}

#[test]
fn timestamps_match_clickhouse_datetime64_nine_format() {
    // ClickHouse `DateTime64(9)` accepts `YYYY-MM-DD HH:MM:SS.fffffffff`
    // (nanosecond precision). Every timestamp-bearing column must match.
    let pattern = |s: &str| {
        s.len() == 29
            && &s[4..5] == "-"
            && &s[7..8] == "-"
            && &s[10..11] == " "
            && &s[13..14] == ":"
            && &s[16..17] == ":"
            && &s[19..20] == "."
            && s[..4].chars().all(|c| c.is_ascii_digit())
            && s[5..7].chars().all(|c| c.is_ascii_digit())
            && s[8..10].chars().all(|c| c.is_ascii_digit())
            && s[11..13].chars().all(|c| c.is_ascii_digit())
            && s[14..16].chars().all(|c| c.is_ascii_digit())
            && s[17..19].chars().all(|c| c.is_ascii_digit())
            && s[20..].chars().all(|c| c.is_ascii_digit())
    };

    let (log_frames, _) = encode_logs(
        &test_cfg().datasources,
        "org_contract",
        &populated_log_request(),
    )
    .unwrap();
    let log_row = frame_row(&log_frames[0]);
    let ts = log_row["timestamp"].as_str().unwrap();
    assert!(pattern(ts), "logs.timestamp not DateTime64(9): {ts:?}");

    let (trace_frames, _) = encode_traces(
        &test_cfg().datasources,
        "org_contract",
        &populated_trace_request(),
        &SamplingPolicy::default(),
        &[],
    )
    .unwrap();
    let trace_row = frame_row(&trace_frames[0]);
    let ts = trace_row["start_time"].as_str().unwrap();
    assert!(pattern(ts), "traces.start_time not DateTime64(9): {ts:?}");

    let (metric_frames, _) = encode_metrics(
        &test_cfg().datasources,
        "org_contract",
        &one_of_each_metric_request(),
    )
    .unwrap();
    for frame in &metric_frames {
        let row = frame_row(frame);
        let start_ts = row["start_timestamp"].as_str().unwrap();
        let ts = row["timestamp"].as_str().unwrap();
        assert!(
            pattern(start_ts),
            "{}.start_timestamp not DateTime64(9): {start_ts:?}",
            frame.datasource
        );
        assert!(
            pattern(ts),
            "{}.timestamp not DateTime64(9): {ts:?}",
            frame.datasource
        );
    }
}

#[test]
fn custom_datasource_names_propagate_to_frames() {
    // Operators can rebind each datasource via `INGEST_TINYBIRD_DATASOURCE_*`
    // env vars. The frames emitted by the encoders must carry the
    // configured name (which becomes the `name` query parameter on the
    // Tinybird import call), not the hardcoded default.
    let names = DatasourceNames {
        traces: "tenant_traces_v2".into(),
        logs: "tenant_logs_v2".into(),
        metrics_sum: "tenant_sum_v2".into(),
        metrics_gauge: "tenant_gauge_v2".into(),
        metrics_histogram: "tenant_hist_v2".into(),
        metrics_exponential_histogram: "tenant_exp_v2".into(),
    };

    let (log_frames, _) =
        encode_logs(&names, "org_contract", &populated_log_request()).unwrap();
    assert_eq!(log_frames[0].datasource, "tenant_logs_v2");

    let (trace_frames, _) = encode_traces(
        &names,
        "org_contract",
        &populated_trace_request(),
        &SamplingPolicy::default(),
        &[],
    )
    .unwrap();
    assert_eq!(trace_frames[0].datasource, "tenant_traces_v2");

    let (metric_frames, _) =
        encode_metrics(&names, "org_contract", &one_of_each_metric_request()).unwrap();
    let emitted: std::collections::BTreeSet<_> = metric_frames
        .iter()
        .map(|f| f.datasource.as_str())
        .collect();
    assert!(emitted.contains("tenant_sum_v2"));
    assert!(emitted.contains("tenant_gauge_v2"));
    assert!(emitted.contains("tenant_hist_v2"));
    assert!(emitted.contains("tenant_exp_v2"));
}

#[test]
fn clickhouse_insert_mappings_cover_otlp_and_session_datasources() {
    for datasource in [
        "traces",
        "logs",
        "metrics_sum",
        "metrics_gauge",
        "metrics_histogram",
        "metrics_exponential_histogram",
        "session_replays",
        "session_replay_events",
        "session_events",
        "product_events",
    ] {
        let mapping = clickhouse_insert_mappings::mapping_for(datasource)
            .unwrap_or_else(|| panic!("missing ClickHouse mapping for {datasource}"));
        assert_eq!(mapping.datasource, datasource);
        assert!(
            mapping.columns.contains(&"OrgId"),
            "{datasource} mapping must pin OrgId"
        );
        assert!(
            mapping
                .selects
                .contains(&clickhouse_insert_mappings::ORG_PLACEHOLDER),
            "{datasource} mapping must replace OrgId with authenticated org"
        );
        assert!(
            !mapping.input_schema.contains("OrgId"),
            "{datasource} input schema should read snake_case JSON, not PascalCase OrgId"
        );
    }
}

#[test]
fn clickhouse_insert_sql_uses_input_table_function() {
    let mapping = clickhouse_insert_mappings::mapping_for("logs").expect("logs mapping");
    let sql = build_clickhouse_insert_sql(mapping, "org_'one");
    assert!(sql.starts_with("INSERT INTO logs (OrgId, Timestamp"));
    // `input()` rejects reading one raw column twice, so the repeat is a cast.
    assert!(sql.contains("SELECT 'org_\\'one', timestamp, CAST(timestamp AS DateTime)"));
    assert!(sql.contains("FROM input('timestamp DateTime64(9)"));
    assert!(sql.ends_with("FORMAT JSONEachRow"));
    assert!(!sql.contains("payment failed"));
}

#[test]
fn logs_severity_text_falls_back_to_mapped_number() {
    // Tinybird's `SeverityText` column expects a non-empty string when the
    // SDK left only a numeric severity; the encoder maps the OTLP severity
    // number to the canonical text label.
    let mut request = populated_log_request();
    request.resource_logs[0].scope_logs[0].log_records[0]
        .severity_text
        .clear();
    request.resource_logs[0].scope_logs[0].log_records[0].severity_number = 9; // INFO
    let (frames, _) = encode_logs(&test_cfg().datasources, "org_contract", &request).unwrap();
    let row = frame_row(&frames[0]);
    assert_eq!(row["severity_text"], "INFO");
}

#[test]
fn logs_use_observed_time_when_time_unix_nano_is_zero() {
    // Per OTLP spec the receiver should fall back to observed_time when the
    // emitter didn't set time_unix_nano. The encoder honors this so that
    // the `Timestamp` column is never the epoch.
    let mut request = populated_log_request();
    request.resource_logs[0].scope_logs[0].log_records[0].time_unix_nano = 0;
    request.resource_logs[0].scope_logs[0].log_records[0].observed_time_unix_nano =
        1_700_000_100_000_000_000;
    let (frames, _) = encode_logs(&test_cfg().datasources, "org_contract", &request).unwrap();
    let row = frame_row(&frames[0]);
    assert_eq!(row["timestamp"], "2023-11-14 22:15:00.000000000");
}

/// One summary metric, `rpc.duration` in seconds, holding `points`.
fn summary_request(
    points: Vec<opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint>,
) -> ExportMetricsServiceRequest {
    use opentelemetry_proto::tonic::metrics::v1::{ResourceMetrics, ScopeMetrics, Summary};
    ExportMetricsServiceRequest {
        resource_metrics: vec![ResourceMetrics {
            resource: Some(Resource {
                attributes: vec![string_kv("service.name", "api")],
                ..Default::default()
            }),
            scope_metrics: vec![ScopeMetrics {
                metrics: vec![Metric {
                    name: "rpc.duration".to_owned(),
                    description: "Time a call took".to_owned(),
                    unit: "s".to_owned(),
                    data: Some(metric::Data::Summary(Summary {
                        data_points: points,
                    })),
                    metadata: Vec::new(),
                }],
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
}

fn summary_point(count: u64, sum: f64, quantiles: &[(f64, f64)]) -> opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint {
    use opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile;
    opentelemetry_proto::tonic::metrics::v1::SummaryDataPoint {
        attributes: vec![string_kv("rpc.method", "Get")],
        start_time_unix_nano: 1_700_000_000_000_000_000,
        time_unix_nano: 1_700_000_060_000_000_000,
        count,
        sum,
        quantile_values: quantiles
            .iter()
            .map(|&(quantile, value)| ValueAtQuantile { quantile, value })
            .collect(),
        flags: 0,
    }
}

fn rows_of(frames: &[EncodedFrame], datasource: &str) -> Vec<Value> {
    let Some(frame) = frames.iter().find(|frame| frame.datasource == datasource) else {
        return Vec::new();
    };
    let payload = std::str::from_utf8(&frame.payload).unwrap();
    payload
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn a_summary_point_is_stored_as_a_count_a_sum_and_a_gauge_per_quantile() {
    let point = summary_point(7, 3.5, &[(0.5, 0.25), (0.99, 1.75), (1.0, 2.0)]);
    let request = summary_request(vec![point]);
    let (frames, stats) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    assert_eq!((stats.rows, stats.dropped), (5, 0));

    let sums = rows_of(&frames, "metrics_sum");
    let named: Vec<_> = sums.iter().map(|row| row["metric_name"].clone()).collect();
    assert_eq!(named, ["rpc.duration_count", "rpc.duration_sum"]);
    let (count, sum) = (&sums[0], &sums[1]);
    assert_eq!((&count["value"], &count["is_monotonic"]), (&json!(7.0), &json!(true)));
    // Observations may be negative, so their sum can fall.
    assert_eq!((&sum["value"], &sum["is_monotonic"]), (&json!(3.5), &json!(false)));
    assert_eq!((&count["metric_unit"], &sum["metric_unit"]), (&json!("1"), &json!("s")));
    for row in &sums {
        // Cumulative since the point's start time.
        assert_eq!(row["aggregation_temporality"], 2);
        assert_eq!(row["start_timestamp"], "2023-11-14 22:13:20.000000000");
        assert_eq!(row["timestamp"], "2023-11-14 22:14:20.000000000");
        assert_eq!(row["metric_attributes"], json!({"rpc.method": "Get"}));
        assert_eq!(row["service_name"], "api");
    }

    let gauges = rows_of(&frames, "metrics_gauge");
    let quantiles: Vec<_> = gauges
        .iter()
        .map(|row| (row["metric_attributes"]["quantile"].clone(), row["value"].clone()))
        .collect();
    let expected = [("0.5", 0.25), ("0.99", 1.75), ("1", 2.0)].map(|(q, v)| (json!(q), json!(v)));
    assert_eq!(quantiles, expected);
    for row in &gauges {
        assert_eq!(row["metric_name"], "rpc.duration");
        assert_eq!(row["metric_unit"], "s");
        assert_eq!(row["metric_attributes"]["rpc.method"], "Get");
        assert_eq!(row["timestamp"], "2023-11-14 22:14:20.000000000");
    }
}

#[test]
fn a_summary_is_stored_whole_however_its_rows_fall_into_pieces() {
    let points = (0..6_u32).map(|index| {
        let quantiles: Vec<(f64, f64)> = (0..index).map(|q| (f64::from(q) / 8.0, 1.0)).collect();
        summary_point(u64::from(index), f64::from(index), &quantiles)
    });
    let request = summary_request(points.collect());
    let source = RowSource::Metrics(&request);
    let whole = encode_frames("org_1", source, u64::MAX).unwrap();
    let count = |frames: &[(String, Bytes)], datasource: &str| -> usize {
        let of = frames.iter().filter(|(name, _)| name == datasource);
        of.map(|(_, payload)| std::str::from_utf8(payload).unwrap().lines().count())
            .sum()
    };
    // Two sums a point, and 0 + 1 + 2 + 3 + 4 + 5 quantile gauges.
    assert_eq!((count(&whole, "metrics_sum"), count(&whole, "metrics_gauge")), (12, 15));

    // One row a piece: a point's rows are split across pieces and none is lost or repeated.
    let split = encode_frames("org_1", source, 1).unwrap();
    assert_eq!(split.len(), 27);
    let joined = |frames: &[(String, Bytes)], datasource: &str| -> Vec<u8> {
        let of = frames.iter().filter(|(name, _)| name == datasource);
        of.flat_map(|(_, payload)| payload.to_vec()).collect()
    };
    for datasource in ["metrics_sum", "metrics_gauge"] {
        assert_eq!(joined(&split, datasource), joined(&whole, datasource), "{datasource}");
    }
}

#[test]
fn a_number_json_cannot_carry_is_dropped_not_stored_as_zero() {
    // What a Prometheus client reports for a quantile before its first observation.
    let request = summary_request(vec![summary_point(0, 0.0, &[(0.5, f64::NAN), (0.9, 0.25)])]);
    let (frames, stats) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    let gauges = rows_of(&frames, "metrics_gauge");
    assert_eq!(gauges.len(), 1);
    assert_eq!(gauges[0]["value"], 0.25);
    assert_eq!(rows_of(&frames, "metrics_sum").len(), 2);
    assert_eq!((stats.rows, stats.dropped, stats.non_finite), (3, 0, 1));

    let request = summary_request(vec![summary_point(1, f64::INFINITY, &[])]);
    let (frames, stats) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    assert_eq!(rows_of(&frames, "metrics_sum").len(), 1);
    assert_eq!((stats.rows, stats.dropped, stats.non_finite), (1, 0, 1));
}

#[test]
fn a_summary_points_own_quantile_attribute_is_kept_beside_the_generated_one() {
    let labelled = |region: &str| {
        let mut point = summary_point(1, 1.0, &[(0.5, 0.25)]);
        point.attributes.push(string_kv("quantile", region));
        point
    };
    let request = summary_request(vec![labelled("east"), labelled("west")]);
    let (frames, _) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    let attributes = |datasource: &str| -> Vec<Value> {
        let rows = rows_of(&frames, datasource);
        rows.iter().map(|row| row["metric_attributes"].clone()).collect()
    };
    // Two points that differ only by their own `quantile` stay two series.
    let expected = ["east", "west"]
        .map(|region| json!({"rpc.method": "Get", "quantile": "0.5", "exported_quantile": region}));
    assert_eq!(attributes("metrics_gauge"), expected);
    // The count and the sum get no generated quantile, so theirs stays as sent.
    let sent = ["east", "east", "west", "west"].map(|region| json!({"rpc.method": "Get", "quantile": region}));
    assert_eq!(attributes("metrics_sum"), sent);

    // A point whose own key is the one `quantile` moves to: it moves up too, so the two differ.
    let mut prefixed = summary_point(1, 1.0, &[(0.5, 0.25)]);
    prefixed.attributes.push(string_kv("exported_quantile", "east"));
    let request = summary_request(vec![labelled("east"), prefixed]);
    let (frames, _) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    let gauges = rows_of(&frames, "metrics_gauge");
    let expected = ["exported_quantile", "exported_exported_quantile"]
        .map(|key| json!({"rpc.method": "Get", "quantile": "0.5", key: "east"}));
    assert_eq!(gauges.iter().map(|row| row["metric_attributes"].clone()).collect::<Vec<_>>(), expected);

    // Both keys on one point: each moves up one prefix, and every row still fits its reserve.
    let quantiles: Vec<(f64, f64)> = (0..200_u32).map(|q| (f64::from(q) / 200.0, 1.0)).collect();
    let mut crowded = summary_point(1, 1.0, &quantiles);
    crowded.attributes = vec![string_kv("quantile", "east"), string_kv("exported_quantile", "kept")];
    let request = summary_request(vec![crowded]);
    let (frames, _) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
    let gauges = rows_of(&frames, "metrics_gauge");
    assert_eq!(gauges.len(), 200);
    for row in &gauges {
        let attributes = &row["metric_attributes"];
        assert_eq!(attributes["exported_quantile"], "east");
        assert_eq!(attributes["exported_exported_quantile"], "kept");
    }
}

#[tokio::test]
async fn pipeline_e2e_exports_traces_to_fake_tinybird() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-tinybird-traces");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    let request = populated_trace_request();
    let stats = pipeline
        .accept_traces("org_contract", &request, &SamplingPolicy::default(), &[])
        .await
        .unwrap();
    assert_eq!(stats.rows, 1);

    let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("fake Tinybird should receive a traces import")
        .expect("fake Tinybird channel should stay open");

    assert_eq!(import.datasource, "traces");
    assert_eq!(import.authorization, "Bearer token");
    assert_eq!(import.content_encoding, "gzip");

    let row: Value = serde_json::from_str(import.body.trim()).unwrap();
    assert_row_keys_match(&row, schema_contract::TRACES, "traces");
    assert_eq!(row["span_kind"], "Server");
    assert_eq!(row["status_code"], "Ok");

    wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn pipeline_e2e_exports_metrics_to_fake_tinybird() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("fake-tinybird-metrics");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    let stats = pipeline
        .accept_metrics("org_contract", &one_of_each_metric_request())
        .await
        .unwrap();
    assert_eq!(stats.rows, 4);

    // Collect 4 imports — one per metric datasource.
    let mut by_datasource: BTreeMap<String, FakeTinybirdImport> = BTreeMap::new();
    for _ in 0..4 {
        let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("fake Tinybird should receive each metric datasource import")
            .expect("fake Tinybird channel should stay open");
        by_datasource.insert(import.datasource.clone(), import);
    }

    for (datasource, expected_keys) in [
        ("metrics_sum", schema_contract::metrics_sum()),
        ("metrics_gauge", schema_contract::metrics_gauge()),
        ("metrics_histogram", schema_contract::metrics_histogram()),
        (
            "metrics_exponential_histogram",
            schema_contract::metrics_exponential_histogram(),
        ),
    ] {
        let import = by_datasource
            .remove(datasource)
            .unwrap_or_else(|| panic!("missing import for {datasource}"));
        assert_eq!(import.authorization, "Bearer token");
        assert_eq!(import.content_encoding, "gzip");
        let row: Value = serde_json::from_str(import.body.trim()).unwrap();
        assert_row_keys_match(&row, &expected_keys, datasource);
    }

    drop(std::fs::remove_dir_all(queue_dir));
}

/// A lane whose segments seal every ~2 frames, so segment rotation,
/// deletion and replay are all reachable from a handful of appends.
fn segmented_cfg(queue_dir: PathBuf, lane_bytes: u64, segment_bytes: u64) -> TinybirdConfig {
    let mut cfg = test_cfg();
    cfg.queue_dir = queue_dir;
    cfg.wal_shards = 1;
    cfg.queue_max_bytes = lane_bytes * LANES_PER_SHARD as u64;
    cfg.wal_segment_max_bytes = segment_bytes;
    cfg
}

fn wal_test_frame(payload_bytes: usize) -> EncodedFrame {
    EncodedFrame {
        routing_key: 0,
        org_id: "org_contract".to_owned(),
        signal: TelemetrySignal::Traces,
        destination: ExportDestination::Tinybird,
        datasource: "traces".to_owned(),
        row_count: 1,
        payload: vec![0u8; payload_bytes].into(),
        retention_days: None,
    }
}

fn lane_dir(queue_dir: &Path) -> PathBuf {
    queue_dir.join("shard-000-tinybird")
}

/// A lane whose sync takes `delay`, records the file length each sync
/// started from (all of it is covered), and fails while `fail` is set.
struct SlowSync {
    syncs: AtomicU64,
    durable_len: AtomicU64,
    fail: std::sync::atomic::AtomicBool,
}

fn slow_sync_lane(name: &str, delay: Duration) -> (WalLane, Arc<SlowSync>, PathBuf) {
    let queue_dir = unique_test_dir(name);
    let probe = Arc::new(SlowSync {
        syncs: AtomicU64::new(0),
        durable_len: AtomicU64::new(0),
        fail: std::sync::atomic::AtomicBool::new(false),
    });
    let sync: WalSync = {
        let probe = Arc::clone(&probe);
        Arc::new(move |file: &File| {
            let covered = file.metadata()?.len();
            std::thread::sleep(delay);
            probe.syncs.fetch_add(1, Ordering::SeqCst);
            if probe.fail.load(Ordering::SeqCst) {
                return Err(std::io::Error::other("injected fsync failure"));
            }
            probe.durable_len.fetch_max(covered, Ordering::SeqCst);
            Ok(())
        })
    };
    let lane = WalLane::open(
        0,
        ExportDestination::Tinybird,
        &queue_dir,
        u64::MAX,
        u64::MAX,
        sync,
    )
    .expect("open lane");
    (lane, probe, queue_dir)
}

fn encoded_test_frame(payload_bytes: usize) -> Vec<u8> {
    encode_wal_frame(&wal_test_frame(payload_bytes)).expect("encode")
}

#[test]
fn concurrent_appends_share_syncs_and_return_only_once_covered() {
    const WRITERS: usize = 32;
    let (lane, probe, queue_dir) =
        slow_sync_lane("wal-group-commit", Duration::from_millis(20));
    let delivered = Arc::new(Mutex::new(Vec::new()));
    std::thread::scope(|scope| {
        (0..WRITERS).for_each(|_| {
            scope.spawn(|| {
                let (sender, landed) = std::sync::mpsc::channel();
                let delivered = Arc::clone(&delivered);
                let deliver: Delivery = Box::new(move |_, start, end| {
                    delivered.lock().expect("delivered").push(start);
                    sender.send(end).ok();
                });
                lane.append_blocking(&encoded_test_frame(256), &[], true, deliver)
                    .expect("append");
                // Delivered before the append returned, and only after a
                // sync that started with this frame's bytes in the file.
                let end = landed.try_recv().expect("delivered before return");
                assert!(probe.durable_len.load(Ordering::SeqCst) >= end);
            });
        });
    });

    let syncs = probe.syncs.load(Ordering::SeqCst);
    assert!(
        syncs < WRITERS as u64,
        "{WRITERS} concurrent appends took {syncs} syncs"
    );
    let delivered = delivered.lock().expect("delivered").clone();
    let mut in_segment_order = delivered.clone();
    in_segment_order.sort_unstable();
    assert_eq!(
        delivered, in_segment_order,
        "frames reach the lane in file order"
    );
    assert_eq!(delivered.len(), WRITERS);
    assert_eq!(lane.backlog_bytes(), file_len(&segment_path(&lane.dir, 0)));
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn a_frame_whose_caller_gave_up_is_not_delivered() {
    let (lane, _probe, queue_dir) = slow_sync_lane("wal-caller-gone", Duration::ZERO);
    let lane = Arc::new(lane);
    let ran = Arc::new(AtomicU64::new(0));
    let counting = || -> Delivery {
        let ran = Arc::clone(&ran);
        Box::new(move |_, _, _| {
            ran.fetch_add(1, Ordering::SeqCst);
        })
    };

    let (gone, still_waiting) = WaitingCaller::new();
    drop(gone);
    let err = lane
        .append_blocking_if_waiting(
            &encoded_test_frame(64),
            &[],
            true,
            Some(&still_waiting),
            counting(),
        )
        .err()
        .expect("already-cancelled caller aborts before writing to disk");
    assert!(err.contains("cancelled"));
    assert_eq!(ran.load(Ordering::SeqCst), 0, "never reaches export");
    assert_eq!(
        file_len(&segment_path(&lane.dir, 0)),
        0,
        "cancelled caller writes nothing to disk"
    );

    let (waiting, still_waiting) = WaitingCaller::new();
    lane.append_blocking_if_waiting(
        &encoded_test_frame(64),
        &[],
        true,
        Some(&still_waiting),
        counting(),
    )
    .expect("append");
    drop(waiting);
    assert_eq!(
        ran.load(Ordering::SeqCst),
        1,
        "a waiting caller's frame is delivered"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn a_frame_whose_caller_gave_up_is_not_backlog() {
    let (lane, _probe, queue_dir) = slow_sync_lane("wal-caller-gone-backlog", Duration::ZERO);
    let lane = Arc::new(lane);
    let nothing = || -> Delivery { Box::new(|_, _, _| {}) };

    let (gone, still_waiting) = WaitingCaller::new();
    drop(gone);
    assert!(lane
        .append_blocking_if_waiting(
            &encoded_test_frame(64),
            &[],
            true,
            Some(&still_waiting),
            nothing(),
        )
        .is_err());
    assert_eq!(
        lane.backlog_bytes(),
        0,
        "an aborted append is never written and adds no backlog"
    );
    assert_eq!(lane.live_bytes.load(Ordering::Relaxed), 0);

    let delivered = encoded_test_frame(64);
    let (waiting, still_waiting) = WaitingCaller::new();
    lane.append_blocking_if_waiting(
        &delivered,
        &[],
        true,
        Some(&still_waiting),
        nothing(),
    )
    .expect("append");
    drop(waiting);
    assert_eq!(
        lane.backlog_bytes(),
        delivered.len() as u64,
        "a delivered frame is backlog until it exports"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn cancelled_caller_after_write_still_delivers_synced_frame() {
    let (lane, _probe, queue_dir) =
        slow_sync_lane("wal-caller-mid-fsync", Duration::from_millis(80));
    let lane = Arc::new(lane);
    let delivered = Arc::new(AtomicU64::new(0));
    let (waiting, still_waiting) = WaitingCaller::new();
    let frame = encoded_test_frame(64);

    std::thread::scope(|scope| {
        let lane_ref = Arc::clone(&lane);
        let delivered_ref = Arc::clone(&delivered);
        let still_waiting_ref = Arc::clone(&still_waiting);
        scope.spawn(move || {
            lane_ref
                .append_blocking_if_waiting(
                    &frame,
                    &[],
                    true,
                    Some(&still_waiting_ref),
                    Box::new(move |_, _, _| {
                        delivered_ref.fetch_add(1, Ordering::SeqCst);
                    }),
                )
                .expect("frame written before cancellation finishes syncing");
        });
        // Wait until the frame is written and fsync is in flight, then drop caller.
        while file_len(&segment_path(&lane.dir, 0)) == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        drop(waiting);
    });

    assert_eq!(
        delivered.load(Ordering::SeqCst),
        1,
        "once written and fsynced, the frame must still be delivered to stay consistent with disk"
    );
    assert_eq!(lane.backlog_bytes(), file_len(&segment_path(&lane.dir, 0)));
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn failed_sync_truncates_unsynced_bytes_and_failed_truncate_never_ships() {
    let (lane, probe, queue_dir) = slow_sync_lane("wal-sync-fail-hygiene", Duration::ZERO);
    let noop = || -> Delivery { Box::new(|_, _, _| {}) };
    let frame = encoded_test_frame(64);
    let frame_len = frame.len() as u64;

    lane.append_blocking(&frame, &[], true, noop())
        .expect("first frame syncs");
    assert_eq!(lane.live_bytes.load(Ordering::Relaxed), frame_len);

    // Next sync fails and truncate succeeds: unsynced bytes are cut off and live_bytes restored.
    probe.fail.store(true, Ordering::SeqCst);
    assert!(lane.append_blocking(&frame, &[], true, noop()).is_err());
    assert_eq!(file_len(&segment_path(&lane.dir, 0)), frame_len);
    assert_eq!(lane.live_bytes.load(Ordering::Relaxed), frame_len);
    assert_eq!(lane.backlog_bytes(), frame_len);

    // Seal segment 0 so segment 1 starts clean, then fail both sync and truncate.
    probe.fail.store(false, Ordering::SeqCst);
    lane.seal_if_dirty().expect("seal seg 0");
    probe.fail.store(true, Ordering::SeqCst);
    lane.fail_truncate.store(true, Ordering::SeqCst);
    assert!(lane.append_blocking(&frame, &[], true, noop()).is_err());
    assert_eq!(
        lane.read_segment(1),
        None,
        "an unsynced-only torn segment must never be read for S3 shipping"
    );
    assert_eq!(
        lane.active_seq.load(Ordering::Acquire),
        2,
        "the torn segment is retired so later writes go to a fresh segment"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn seal_if_dirty_drains_in_flight_sync_before_sealing() {
    let (lane, probe, queue_dir) =
        slow_sync_lane("wal-seal-drains-sync", Duration::from_millis(80));
    let lane = Arc::new(lane);
    let frame = encoded_test_frame(64);
    let frame_len = frame.len() as u64;

    std::thread::scope(|scope| {
        let writer_lane = Arc::clone(&lane);
        let writer_frame = frame.clone();
        scope.spawn(move || {
            writer_lane
                .append_blocking(&writer_frame, &[], true, Box::new(|_, _, _| {}))
                .expect("append");
        });
        while file_len(&segment_path(&lane.dir, 0)) == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        // Trigger seal while the first append's sync is still in flight.
        lane.seal_if_dirty().expect("seal_if_dirty");
        assert!(
            probe.syncs.load(Ordering::SeqCst) >= 1,
            "seal_if_dirty must wait for the in-flight sync before sealing"
        );
        assert_eq!(lane.active_seq.load(Ordering::Acquire), 1);
        assert_eq!(file_len(&segment_path(&lane.dir, 0)), frame_len);
    });
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn write_cursor_writes_atomically_via_temp_file() {
    let queue_dir = unique_test_dir("wal-atomic-cursor");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let path = queue_dir.join("lane.cursor");
    let cursor = SegmentCursor {
        seq: 42,
        offset: 1234,
    };
    write_cursor(&path, cursor).expect("write cursor");
    assert_eq!(read_cursor(&path), cursor);
    assert!(
        !path.with_extension("cursor.tmp").exists(),
        "temp cursor file is renamed into place"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn read_wal_frame_handles_short_reads_and_interrupted() {
    struct TrickleReader {
        data: Vec<u8>,
        pos: usize,
        interrupted_once: bool,
    }

    impl Read for TrickleReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if !self.interrupted_once {
                self.interrupted_once = true;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "eintr",
                ));
            }
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let take = buf.len().min(1);
            buf[..take].copy_from_slice(&self.data[self.pos..self.pos + take]);
            self.pos += take;
            Ok(take)
        }
    }

    let frame = wal_test_frame(48);
    let encoded = encode_wal_frame(&frame).expect("encode");
    let mut reader = TrickleReader {
        data: encoded.clone(),
        pos: 0,
        interrupted_once: false,
    };
    let decoded = read_wal_frame(&mut reader, 0)
        .expect("decode")
        .expect("frame");
    assert_eq!(decoded.end, encoded.len() as u64);
    assert_eq!(decoded.payload, frame.payload);
    assert!(read_wal_frame(&mut reader, decoded.end).expect("eof").is_none());
}

#[test]
fn read_wal_frame_distinguishes_io_errors_from_corruption() {
    struct FailingReader;

    impl Read for FailingReader {
        fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
            Err(std::io::Error::other("simulated disk EIO"))
        }
    }

    assert!(matches!(
        read_wal_frame(&mut FailingReader, 0),
        Err(WalReadError::Io(_))
    ));

    let mut bad_magic = std::io::Cursor::new(b"NOPE\x03\x01".as_slice());
    assert!(matches!(
        read_wal_frame(&mut bad_magic, 0),
        Err(WalReadError::Corrupt(_))
    ));
}

#[test]
fn append_relocated_batch_uses_single_fsync_per_segment() {
    let (lane, probe, queue_dir) = slow_sync_lane("wal-relocated-batch", Duration::ZERO);
    let frames: Vec<Vec<u8>> = (0..4).map(|_| encoded_test_frame(64)).collect();
    let committed = lane
        .append_relocated_batch_blocking(&frames)
        .expect("batch append");
    assert_eq!(committed, 4);
    assert_eq!(
        probe.syncs.load(Ordering::SeqCst),
        1,
        "all frames in one segment share a single fsync"
    );
    let expected_bytes: u64 = frames.iter().map(|f| f.len() as u64).sum();
    assert_eq!(lane.backlog_bytes(), expected_bytes);
    assert_eq!(lane.live_bytes.load(Ordering::Relaxed), expected_bytes);
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn a_failed_sync_refuses_its_batch_and_the_lane_recovers() {
    let (lane, probe, queue_dir) = slow_sync_lane("wal-group-commit-fail", Duration::ZERO);
    probe.fail.store(true, Ordering::SeqCst);
    let ran = Arc::new(AtomicU64::new(0));
    let counting = || -> Delivery {
        let ran = Arc::clone(&ran);
        Box::new(move |_, _, _| {
            ran.fetch_add(1, Ordering::SeqCst);
        })
    };
    lane.append_blocking(&encoded_test_frame(64), &[], true, counting())
        .err()
        .expect("an unsynced frame is not acknowledged");
    assert_eq!(
        ran.load(Ordering::SeqCst),
        0,
        "a refused frame is never delivered"
    );
    assert_eq!(lane.backlog_bytes(), 0, "nor counted as backlog");

    probe.fail.store(false, Ordering::SeqCst);
    lane.append_blocking(&encoded_test_frame(64), &[], true, counting())
        .expect("the next sync succeeds");
    assert_eq!(ran.load(Ordering::SeqCst), 1);
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn a_torn_write_does_not_cost_the_frames_acknowledged_after_it() {
    let (lane, _probe, queue_dir) = slow_sync_lane("wal-torn-write", Duration::ZERO);
    let noop = || -> Delivery { Box::new(|_, _, _| {}) };
    lane.append_blocking(&encoded_test_frame(64), &[], true, noop())
        .expect("first frame");
    // The disk fills part way through the second frame.
    lane.torn_write_after.store(10, Ordering::SeqCst);
    lane.append_blocking(&encoded_test_frame(64), &[], true, noop())
        .err()
        .expect("a torn frame is not acknowledged");
    lane.append_blocking(&encoded_test_frame(64), &[], true, noop())
        .expect("the disk has room again");
    drop(lane);

    // The next boot replays everything that was acknowledged.
    let reopened = WalLane::open(
        0,
        ExportDestination::Tinybird,
        &queue_dir,
        u64::MAX,
        u64::MAX,
        sync_data_wal(),
    )
    .expect("reopen lane");
    let replayed = replay_lane(0, &reopened).expect("replay");
    assert_eq!(replayed.len(), 2, "both acknowledged frames come back");
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn a_torn_write_that_cannot_be_discarded_still_reclaims_to_an_exact_count() {
    let (lane, _probe, queue_dir) = slow_sync_lane("wal-torn-untruncated", Duration::ZERO);
    let ends = Arc::new(Mutex::new(Vec::new()));
    let recording = || -> Delivery {
        let ends = Arc::clone(&ends);
        Box::new(move |seq, _, end| ends.lock().unwrap().push((seq, end)))
    };
    let frame = encoded_test_frame(64);
    lane.append_blocking(&frame, &[], true, recording())
        .expect("first frame");
    lane.torn_write_after.store(10, Ordering::SeqCst);
    lane.fail_truncate.store(true, Ordering::SeqCst);
    lane.append_blocking(&frame, &[], true, recording())
        .err()
        .expect("a torn frame is not acknowledged");
    // The segment holding the stray bytes is retired; this frame opens the next one.
    lane.append_blocking(&frame, &[], true, recording())
        .expect("next frame");
    let ends = ends.lock().unwrap().clone();
    assert_eq!(ends.len(), 2);
    assert_ne!(
        ends[0].0, ends[1].0,
        "the frame after the torn one is in a new segment"
    );

    let (seq, end) = ends[1];
    lane.mark_exported_blocking(SegmentCursor { seq, offset: end }, 2 * frame.len() as u64)
        .expect("reclaim");
    let on_disk: u64 = list_segments(&lane.dir)
        .unwrap()
        .iter()
        .map(|seq| file_len(&segment_path(&lane.dir, *seq)))
        .sum();
    assert_eq!(
        lane.live_bytes.load(Ordering::Relaxed),
        on_disk,
        "the lane counts exactly the bytes still on disk"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn a_full_lane_frees_a_torn_segment_the_exporter_already_finished() {
    let queue_dir = unique_test_dir("wal-torn-full-lane");
    let frame = encoded_test_frame(64);
    let frame_len = frame.len() as u64;
    // Room for two frames, and segments that seal only when forced.
    let lane = WalLane::open(
        0,
        ExportDestination::Tinybird,
        &queue_dir,
        u64::MAX,
        2 * frame_len,
        sync_data_wal(),
    )
    .expect("open lane");
    let noop = || -> Delivery { Box::new(|_, _, _| {}) };
    lane.append_blocking(&frame, &[], true, noop())
        .expect("first frame");
    lane.torn_write_after.store(10, Ordering::SeqCst);
    lane.fail_truncate.store(true, Ordering::SeqCst);
    lane.append_blocking(&frame, &[], true, noop())
        .err()
        .expect("a torn frame is not acknowledged");
    lane.fail_truncate.store(false, Ordering::SeqCst);
    // The first frame exports while its segment is still the active one.
    lane.mark_exported_blocking(
        SegmentCursor {
            seq: 0,
            offset: frame_len,
        },
        frame_len,
    )
    .expect("export the first frame");

    // The stray bytes leave no room; the refusal reclaims the finished segment.
    lane.append_blocking(&frame, &[], true, noop())
        .err()
        .expect("no room until the torn segment goes");
    lane.append_blocking(&frame, &[], true, noop())
        .expect("the retry fits once the torn segment is reclaimed");
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn wal_reclaims_segments_once_the_cursor_passes_them() {
    // The lane cap counts bytes on disk, so a lane only keeps accepting
    // writes if exported segments are actually deleted. Before segments this
    // needed either a moment where the cursor sat exactly at EOF, or a tail
    // rewrite under the append lock; now it is an unlink.
    let queue_dir = unique_test_dir("wal-reclaims-segments");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 800, 240);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let frame = wal_test_frame(200);

    // ~240 bytes encoded, so every frame fills a segment and seals it.
    let (seg_a, start_a, end_a) = wal.append(0, &frame).await.expect("append a");
    let (seg_b, _, end_b) = wal.append(0, &frame).await.expect("append b");
    let (seg_c, _, _) = wal.append(0, &frame).await.expect("append c");
    assert_eq!(start_a, 0);
    assert_eq!(
        (seg_a, seg_b, seg_c),
        (0, 1, 2),
        "each frame seals a segment"
    );

    wal.append(0, &frame)
        .await
        .expect_err("a fourth frame exceeds the lane budget");

    // Retire the first two segments. The third is still the active one, so
    // its bytes stay.
    wal.mark_exported(
        0,
        SegmentCursor {
            seq: seg_b,
            offset: end_b,
        },
        end_a + end_b,
    )
    .await
    .expect("mark_exported");

    let dir = lane_dir(&queue_dir);
    assert_eq!(
        list_segments(&dir).unwrap(),
        vec![seg_c, seg_c + 1],
        "exported segments are unlinked; the active one and its successor remain"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("lane.cursor"))
            .unwrap()
            .trim(),
        format!("{seg_c} 0"),
        "a fully drained sealed segment leaves the cursor at the next segment's origin"
    );
    assert_eq!(wal.backlog_bytes(), end_a, "one frame is still unexported");

    // The reclaim freed budget, so the lane accepts writes again.
    wal.append(0, &frame)
        .await
        .expect("append after reclaim should succeed");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn wal_partial_drain_keeps_the_unexported_tail() {
    // A cursor landing mid-segment must persist the offset and nothing else:
    // deleting or rewriting the file here would drop frames that were never
    // exported.
    let queue_dir = unique_test_dir("wal-partial-drain");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 4096, WAL_SEGMENT_MAX_BYTES);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let frame = wal_test_frame(100);

    let (seg_a, _, end_a) = wal.append(0, &frame).await.unwrap();
    let (seg_b, _, end_b) = wal.append(0, &frame).await.unwrap();
    assert_eq!(seg_a, seg_b, "both frames fit one segment");
    assert!(end_b > end_a);

    wal.mark_exported(
        0,
        SegmentCursor {
            seq: seg_a,
            offset: end_a,
        },
        end_a,
    )
    .await
    .unwrap();

    let dir = lane_dir(&queue_dir);
    assert_eq!(
        file_len(&segment_path(&dir, seg_a)),
        end_b,
        "the segment keeps its unexported bytes"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("lane.cursor"))
            .unwrap()
            .trim(),
        format!("{seg_a} {end_a}")
    );
    assert_eq!(wal.backlog_bytes(), end_b - end_a);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
#[expect(
    clippy::await_holding_lock,
    reason = "holding the export lock across the append IS the assertion: the two sides must \
              not share a mutex"
)]
async fn wal_appends_do_not_wait_on_an_export() {
    // The regression this layout exists for: reclaiming space used to run
    // under the append mutex, so a commit could sit behind a multi-megabyte
    // copy — a flat 3ms p50 with a p95 swinging between 145ms and 998ms.
    // Holding the export side must not stall a commit.
    let queue_dir = unique_test_dir("wal-append-during-export");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let frame = wal_test_frame(200);
    wal.append(0, &frame).await.expect("seed append");

    let held = Arc::clone(&wal.lanes[0]);
    let guard = held.export.lock().expect("export lock");
    let appended = tokio::time::timeout(Duration::from_secs(2), wal.append(0, &frame)).await;
    drop(guard);

    appended
        .expect("an append must not block on the export lock")
        .expect("append while the export side is held");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn wal_replays_exactly_the_unexported_frames_after_a_restart() {
    // What survives a task replacement: everything the export cursor has not
    // passed, across segment boundaries, and nothing it has.
    let queue_dir = unique_test_dir("wal-replay-across-segments");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);

    let frame = wal_test_frame(200);
    let (mid_seq, mid_end) = {
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        wal.append(0, &frame).await.expect("append a");
        let (seq, _, end) = wal.append(0, &frame).await.expect("append b");
        wal.append(0, &frame).await.expect("append c");
        wal.append(0, &frame).await.expect("append d");
        (seq, end)
    };

    // Frames a and b are exported; c and d are not.
    {
        let wal = ShardedWal::open(&cfg).expect("reopen WAL");
        wal.mark_exported(
            0,
            SegmentCursor {
                seq: mid_seq,
                offset: mid_end,
            },
            mid_end,
        )
        .await
        .expect("mark_exported");
    }

    let wal = ShardedWal::open(&cfg).expect("reopen WAL after export");
    let replayed = wal.replay(0).await.expect("replay");
    assert_eq!(replayed.len(), 2, "only the unexported frames come back");
    assert!(
        replayed.iter().all(|frame| frame.segment > mid_seq),
        "replayed frames sit past the cursor's segment"
    );
    assert_eq!(
        wal.backlog_bytes(),
        replayed.iter().map(|f| f.end - f.start).sum::<u64>(),
        "the recovered backlog is what a shutdown drain would wait for"
    );

    // Retiring them drains the lane for real.
    let last = replayed.last().unwrap();
    wal.mark_exported(
        0,
        SegmentCursor {
            seq: last.segment,
            offset: last.end,
        },
        wal.backlog_bytes(),
    )
    .await
    .expect("final drain");
    assert_eq!(wal.backlog_bytes(), 0);
    assert!(
        wal.replay(0).await.expect("replay after drain").is_empty(),
        "a drained lane replays nothing"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn wal_recovers_when_the_cursor_file_is_lost() {
    // Losing the cursor must replay the lane, not skip it: a duplicate
    // export is at-least-once, which every destination already tolerates,
    // and a skipped frame is silent loss.
    let queue_dir = unique_test_dir("wal-lost-cursor");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);

    let frame = wal_test_frame(200);
    {
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let (seq, _, end) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");
        wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
            .await
            .expect("mark_exported");
    }
    std::fs::remove_file(lane_dir(&queue_dir).join("lane.cursor")).expect("drop cursor");

    let wal = ShardedWal::open(&cfg).expect("reopen WAL");
    assert_eq!(
        wal.replay(0).await.expect("replay").len(),
        1,
        "the surviving segment replays from its start"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// An in-memory S3 good enough for the WAL segment protocol: PUT (with the
/// conditional `If-None-Match: *` that claiming depends on), GET, DELETE, and
/// a `list-type=2` listing.
///
/// The point of testing against this rather than mocking the store is that the
/// protocol *is* the feature — a claim that does not actually exclude, or a
/// listing whose order is not the write order, is the whole bug class here.
mod fake_s3 {
    use super::*;
    use axum::body::Bytes as AxumBytes;
    use axum::extract::{Path as AxumPath, Query, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::get;
    use chrono::DateTime;
    use std::collections::BTreeMap;
    use std::sync::Mutex as StdMutex;

    /// Objects carry their write time: claim expiry is a real branch in the
    /// protocol, and a fake that stamped everything old would make every
    /// claim look abandoned. And an ETag, fresh per write, for `If-Match`.
    type Objects = BTreeMap<String, (Vec<u8>, DateTime<Utc>, String)>;

    #[derive(Clone, Default)]
    pub(super) struct FakeS3 {
        objects: Arc<StdMutex<Objects>>,
        /// Every object request, as `"<METHOD> <key>"`, in arrival order.
        requests: Arc<StdMutex<Vec<String>>>,
        /// PUTs to keys under this prefix answer 500.
        failing_puts: Arc<StdMutex<Option<String>>>,
        /// PUTs to keys under this prefix answer 403, storing nothing.
        rejected_puts: Arc<StdMutex<Option<String>>>,
        /// PUTs to keys under this prefix never answer.
        stalled_puts: Arc<StdMutex<Option<String>>>,
        /// PUTs to keys under this prefix answer after the delay.
        slow_puts: Arc<StdMutex<Option<(String, Duration)>>>,
        /// GETs to keys under this prefix answer 200 with a 0-byte body even
        /// when the stored object is non-empty (simulates an anomalous empty read).
        empty_gets: Arc<StdMutex<Option<String>>>,
        /// Number of upcoming DELETE requests to fail with 500.
        fail_next_deletes: Arc<AtomicU64>,
        writes: Arc<AtomicU64>,
    }

    impl FakeS3 {
        pub(super) fn requests(&self) -> Vec<String> {
            self.requests.lock().unwrap().clone()
        }

        pub(super) fn fail_puts_under(&self, prefix: &str) {
            *self.failing_puts.lock().unwrap() = Some(prefix.to_owned());
        }

        pub(super) fn heal_puts(&self) {
            *self.failing_puts.lock().unwrap() = None;
            *self.rejected_puts.lock().unwrap() = None;
        }

        pub(super) fn reject_puts_under(&self, prefix: &str) {
            *self.rejected_puts.lock().unwrap() = Some(prefix.to_owned());
        }

        pub(super) fn stall_puts_under(&self, prefix: &str) {
            *self.stalled_puts.lock().unwrap() = Some(prefix.to_owned());
        }

        pub(super) fn slow_puts_under(&self, prefix: &str, delay: Duration) {
            *self.slow_puts.lock().unwrap() = Some((prefix.to_owned(), delay));
        }

        pub(super) fn empty_gets_under(&self, prefix: &str) {
            *self.empty_gets.lock().unwrap() = Some(prefix.to_owned());
        }

        pub(super) fn fail_next_deletes(&self, count: u64) {
            self.fail_next_deletes.store(count, Ordering::SeqCst);
        }

        fn next_etag(&self) -> String {
            format!("etag-{}", self.writes.fetch_add(1, Ordering::Relaxed))
        }

        /// Backdate an object without rewriting it, so its ETag still matches.
        pub(super) fn age(&self, key: &str, age: chrono::Duration) {
            if let Some(object) = self.objects.lock().unwrap().get_mut(key) {
                object.1 = Utc::now() - age;
            }
        }

        pub(super) fn keys(&self) -> Vec<String> {
            self.objects.lock().unwrap().keys().cloned().collect()
        }

        pub(super) fn get(&self, key: &str) -> Option<Vec<u8>> {
            self.objects
                .lock()
                .unwrap()
                .get(key)
                .map(|(body, _, _)| body.clone())
        }

        /// Write an object as it would look after `age` — how a test stages
        /// a dead task's leftovers.
        pub(super) fn put_aged(&self, key: &str, body: Vec<u8>, age: chrono::Duration) {
            let etag = self.next_etag();
            self.objects
                .lock()
                .unwrap()
                .insert(key.to_owned(), (body, Utc::now() - age, etag));
        }
    }

    async fn handle(
        AxumPath(key): AxumPath<String>,
        State(state): State<FakeS3>,
        headers: HeaderMap,
        method: axum::http::Method,
        body: AxumBytes,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        state
            .requests
            .lock()
            .unwrap()
            .push(format!("{method} {key}"));
        let none = HeaderMap::new();
        if method == axum::http::Method::PUT {
            let stalled = state.stalled_puts.lock().unwrap().clone();
            if stalled.is_some_and(|prefix| key.starts_with(&prefix)) {
                std::future::pending::<()>().await;
            }
            let slow = state.slow_puts.lock().unwrap().clone();
            if let Some((_, delay)) = slow.filter(|(prefix, _)| key.starts_with(prefix)) {
                sleep(delay).await;
            }
        }
        let mut objects = state.objects.lock().unwrap();
        match method {
            axum::http::Method::PUT => {
                let failing = state.failing_puts.lock().unwrap().clone();
                if failing.is_some_and(|prefix| key.starts_with(&prefix)) {
                    return (StatusCode::INTERNAL_SERVER_ERROR, none, Vec::new());
                }
                let rejected = state.rejected_puts.lock().unwrap().clone();
                if rejected.is_some_and(|prefix| key.starts_with(&prefix)) {
                    return (StatusCode::FORBIDDEN, none, Vec::new());
                }
                // Real S3 refuses a PUT without Content-Length (411
                // MissingContentLength); accepting one hid the heartbeat bug.
                if !headers.contains_key("content-length") {
                    return (StatusCode::LENGTH_REQUIRED, none, Vec::new());
                }
                if headers.contains_key("if-none-match") && objects.contains_key(&key) {
                    return (StatusCode::PRECONDITION_FAILED, none, Vec::new());
                }
                // As S3: 404 when the key is gone, 412 when it was rewritten.
                if let Some(expected) = headers.get("if-match") {
                    let Some((_, _, etag)) = objects.get(&key) else {
                        return (StatusCode::NOT_FOUND, none, Vec::new());
                    };
                    if expected.to_str().ok() != Some(format!("\"{etag}\"").as_str()) {
                        return (StatusCode::PRECONDITION_FAILED, none, Vec::new());
                    }
                }
                let etag = state.next_etag();
                let mut response = HeaderMap::new();
                response.insert("etag", format!("\"{etag}\"").parse().unwrap());
                objects.insert(key, (body.to_vec(), Utc::now(), etag));
                (StatusCode::OK, response, Vec::new())
            }
            axum::http::Method::DELETE => {
                if state
                    .fail_next_deletes
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                    .is_ok()
                {
                    return (StatusCode::INTERNAL_SERVER_ERROR, none, Vec::new());
                }
                if let Some(expected) = headers.get("if-match") {
                    let Some((_, _, etag)) = objects.get(&key) else {
                        return (StatusCode::NOT_FOUND, none, Vec::new());
                    };
                    if expected.to_str().ok() != Some(format!("\"{etag}\"").as_str()) {
                        return (StatusCode::PRECONDITION_FAILED, none, Vec::new());
                    }
                }
                objects.remove(&key);
                (StatusCode::NO_CONTENT, none, Vec::new())
            }
            _ => match objects.get(&key) {
                Some((body, _, _)) => {
                    let empty = state.empty_gets.lock().unwrap().clone();
                    let payload = if empty.is_some_and(|prefix| key.starts_with(&prefix)) {
                        Vec::new()
                    } else {
                        body.clone()
                    };
                    (StatusCode::OK, none, payload)
                }
                None => (StatusCode::NOT_FOUND, none, Vec::new()),
            },
        }
    }

    async fn list(
        State(state): State<FakeS3>,
        Query(params): Query<BTreeMap<String, String>>,
    ) -> (StatusCode, String) {
        let prefix = params.get("prefix").cloned().unwrap_or_default();
        let objects = state.objects.lock().unwrap();
        let contents = objects
            .iter()
            .filter(|(key, _)| key.starts_with(&prefix))
            .fold(String::new(), |mut out, (key, (body, written, etag))| {
                use std::fmt::Write as _;
                let _unused: Result<(), std::fmt::Error> = write!(
                    out,
                    "<Contents><Key>{key}</Key><LastModified>{}</LastModified>\
                     <ETag>&quot;{etag}&quot;</ETag><Size>{}</Size></Contents>",
                    written.to_rfc3339(),
                    body.len()
                );
                out
            });
        (
            StatusCode::OK,
            format!(
                "<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>false</IsTruncated>\
                 {contents}</ListBucketResult>"
            ),
        )
    }

    /// Serve one bucket and return its endpoint.
    pub(super) async fn spawn(bucket: &str) -> (String, FakeS3) {
        let state = FakeS3::default();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(&format!("/{bucket}"), get(list))
            .route(
                &format!("/{bucket}/{{*key}}"),
                get(handle).put(handle).delete(handle),
            )
            .with_state(state.clone());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), state)
    }
}

/// A store that ships a segment as soon as it seals.
fn test_wal_store(endpoint: &str) -> Arc<WalSegmentStore> {
    test_wal_store_with_grace(endpoint, Duration::ZERO)
}

fn test_wal_store_with_grace(endpoint: &str, ship_grace: Duration) -> Arc<WalSegmentStore> {
    Arc::new(WalSegmentStore::new(
        Client::new(),
        &crate::wal_store::WalStoreConfig {
            endpoint: endpoint.to_owned(),
            bucket: "maple-wal-test".to_owned(),
            region: "us-east-1".to_owned(),
            prefix: "wal".to_owned(),
            timeout: Duration::from_secs(5),
            orphan_after: Duration::from_secs(600),
            heartbeat_interval: Duration::from_secs(60),
            ship_grace,
        },
        Arc::new(crate::aws::CredentialsProvider::from_static(
            "test-key".to_owned(),
            "test-secret".to_owned(),
        )),
    ))
}

/// A store whose owner fences itself after `orphan_after / 2` without a heartbeat.
fn test_wal_store_orphaned_after(
    endpoint: &str,
    orphan_after: Duration,
) -> Arc<WalSegmentStore> {
    Arc::new(WalSegmentStore::new(
        Client::new(),
        &crate::wal_store::WalStoreConfig {
            endpoint: endpoint.to_owned(),
            bucket: "maple-wal-test".to_owned(),
            region: "us-east-1".to_owned(),
            prefix: "wal".to_owned(),
            timeout: Duration::from_secs(5),
            orphan_after,
            heartbeat_interval: Duration::from_secs(60),
            ship_grace: Duration::ZERO,
        },
        Arc::new(crate::aws::CredentialsProvider::from_static(
            "test-key".to_owned(),
            "test-secret".to_owned(),
        )),
    ))
}

/// Poll until `predicate` holds, so a test never races the shipper task.
async fn wait_for(label: &str, mut predicate: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !predicate() {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {label}"));
}

#[tokio::test]
async fn sealed_segments_are_shipped_and_dropped_again_once_exported() {
    // The durability contract in one pass: a segment that seals while it still
    // owes frames reaches the bucket, and the object goes away as soon as those
    // frames export — which is why the bucket holds the backlog rather than the
    // traffic.
    let queue_dir = unique_test_dir("wal-ship-and-retire");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    wal.attach_object_store(&store);
    let store_owner = wal.store.get().unwrap().owner().to_owned();
    let frame = wal_test_frame(200);

    // Two frames, so the first segment seals with the second still unexported.
    let (seg_a, _, end_a) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");

    let shipped_key =
        format!("wal/v1/segments/{store_owner}/shard-000-tinybird/{seg_a:012}.seg");
    wait_for("the sealed segment to ship", || {
        bucket.get(&shipped_key).is_some()
    })
    .await;
    assert_eq!(
        bucket.get(&shipped_key).unwrap().len() as u64,
        end_a,
        "the object is the segment, byte for byte"
    );

    wal.mark_exported(
        0,
        SegmentCursor {
            seq: seg_a,
            offset: end_a,
        },
        end_a,
    )
    .await
    .expect("mark_exported");
    wait_for("the exported segment's object to be dropped", || {
        bucket.get(&shipped_key).is_none()
    })
    .await;

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_segment_exported_inside_the_ship_grace_never_reaches_the_bucket() {
    // The healthy pipeline: export finishes moments after the seal, so the
    // segment costs the object store neither an upload nor a delete.
    let queue_dir = unique_test_dir("wal-ship-grace-exported");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let grace = Duration::from_millis(300);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let (events, receiver) = mpsc::channel(8);
    tokio::spawn(run_segment_shipper(
        wal.lanes.clone(),
        test_wal_store_with_grace(&endpoint, grace),
        receiver,
        watch::channel(false).1,
    ));
    // A sealed segment the lane still holds, so an upload would have bytes to send.
    let frame = wal_test_frame(200);
    let (sealed, _, _) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");

    // Queued together, so the grace cannot run out between them on a slow disk.
    for event in [
        SegmentEvent::Sealed {
            lane: 0,
            seq: sealed,
        },
        SegmentEvent::Exported {
            lane: 0,
            seq: sealed,
        },
    ] {
        events.send(event).await.unwrap();
    }

    sleep(grace * 3).await;
    assert_eq!(
        bucket.requests(),
        Vec::<String>::new(),
        "a segment that exported inside the grace is not uploaded or deleted"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_segment_still_owed_after_the_ship_grace_is_uploaded() {
    // The release valve: exports are behind, so the sealed segment ships once
    // the grace is spent, and its object goes away when the frames export.
    let queue_dir = unique_test_dir("wal-ship-grace-owed");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let grace = Duration::from_millis(300);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store_with_grace(&endpoint, grace);
    store.heartbeat().await.expect("heartbeat");
    let owner = store.owner().to_owned();
    wal.attach_object_store(&store);
    let frame = wal_test_frame(200);
    let (seg_a, _, end_a) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");
    let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");
    wait_for("the owed segment to ship", || bucket.get(&key).is_some()).await;

    wal.mark_exported(
        0,
        SegmentCursor {
            seq: seg_a,
            offset: end_a,
        },
        end_a,
    )
    .await
    .expect("mark_exported");
    wait_for("the exported segment's object to be dropped", || {
        bucket.get(&key).is_none()
    })
    .await;

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Stream requests through a pipeline whose warehouse takes 20ms an import,
/// each request sealing a segment while the one before is still exporting,
/// then drain. Returns the segments sealed and the object-store requests
/// made for them.
async fn segment_requests_of_a_healthy_stream(ship_grace: Duration) -> (u64, Vec<String>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tinybird = format!("http://{}", listener.local_addr().unwrap());
    let warehouse = Router::new().route(
        "/v0/events",
        post(|| async {
            sleep(Duration::from_millis(20)).await;
            StatusCode::OK
        }),
    );
    tokio::spawn(async move {
        axum::serve(listener, warehouse).await.unwrap();
    });
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let queue_dir = unique_test_dir("wal-ship-healthy");
    let mut cfg = test_cfg();
    cfg.endpoint = tinybird;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.wal_segment_max_bytes = 256;
    // Room for the whole stream, so a slow runner queues instead of refusing.
    cfg.queue_channel_capacity = 1024;
    cfg.queue_max_bytes = 64 * 1024 * 1024;
    cfg.org_queue_max_bytes = 64 * 1024 * 1024;
    let pipeline = TelemetryPipeline::new_with_object_store(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
        None,
        true,
        Some(test_wal_store_with_grace(&endpoint, ship_grace)),
    )
    .await
    .unwrap();
    let lane = &pipeline.inner.wal.lanes[lane_index(0, ExportDestination::Tinybird)];
    let first = lane.active_seq.load(Ordering::Acquire);

    for _ in 0..40 {
        pipeline
            .accept_logs("org_ship", &populated_log_request())
            .await
            .unwrap();
    }
    assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
    let sealed = lane.active_seq.load(Ordering::Acquire) - first;
    // Long enough for any segment still waiting out the grace to come due.
    sleep(ship_grace + Duration::from_millis(300)).await;
    let requests = bucket
        .requests()
        .into_iter()
        .filter(|request| request.contains("/segments/"))
        .collect();
    drop(std::fs::remove_dir_all(queue_dir));
    (sealed, requests)
}

#[tokio::test]
async fn a_healthy_pipeline_exports_its_segments_without_touching_the_bucket() {
    // The object store is a release valve. With the warehouse keeping up,
    // every segment exports inside the grace and none is uploaded or deleted.
    // A grace far above the 20ms export, so a slow CI disk does not spend it.
    let (sealed, requests) =
        segment_requests_of_a_healthy_stream(Duration::from_millis(1500)).await;
    assert!(sealed >= 20, "the stream sealed segments: {sealed}");
    assert_eq!(requests, Vec::<String>::new());
}

#[tokio::test]
async fn a_segment_the_shutdown_flush_uploads_is_deleted_when_it_exports_inside_the_grace() {
    // The flush uploads outside the shipper, which still holds the segment in
    // its grace. Skipping the delete on export left the object for the next
    // boot to replay as duplicate rows.
    let queue_dir = unique_test_dir("wal-ship-grace-flush");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store_with_grace(&endpoint, Duration::from_secs(30));
    let owner = store.owner().to_owned();
    wal.attach_object_store(&store);

    let frame = wal_test_frame(200);
    let (seq, _, end) = wal.append(0, &frame).await.expect("append");
    assert_eq!(wal.flush_to_object_store().await, end, "the tail ships");
    let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
    assert!(bucket.get(&key).is_some());

    wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
        .await
        .expect("mark_exported");
    wait_for("the flushed segment's object to be dropped", || {
        bucket.get(&key).is_none()
    })
    .await;

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_segment_that_exports_during_its_shutdown_upload_is_deleted_after_it() {
    // The export's delete can run while the flush PUT is in flight, and the
    // object lands after it. The flush re-checks once its PUT completes.
    let queue_dir = unique_test_dir("wal-flush-export-race");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    bucket.slow_puts_under("wal/v1/segments/", Duration::from_millis(300));
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    // No shipper, so only the flush can remove the object.
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    let owner = store.owner().to_owned();

    let frame = wal_test_frame(200);
    let (seq, _, end) = wal.append(0, &frame).await.expect("append");
    let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
    let export_mid_put = async {
        wait_for("the flush PUT to start", || {
            bucket.requests().contains(&format!("PUT {key}"))
        })
        .await;
        wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
            .await
            .expect("mark_exported");
    };
    let (shipped, ()) = tokio::join!(wal.flush_segments_to(&store), export_mid_put);
    assert_eq!(shipped, end, "the tail was uploaded");
    assert_eq!(
        bucket.get(&key),
        None,
        "and deleted once it was seen exported"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_failed_segment_upload_is_tried_again() {
    // One transport blip used to leave the segment local-only for good, and
    // the segments that reach an upload now are the ones that need the copy.
    let queue_dir = unique_test_dir("wal-ship-retry");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    bucket.fail_puts_under("wal/v1/segments/");

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    let owner = store.owner().to_owned();
    wal.attach_object_store(&store);
    let frame = wal_test_frame(200);
    let (seg_a, _, _) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");
    let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");

    wait_for("the first upload to fail", || {
        bucket.requests().contains(&format!("PUT {key}"))
    })
    .await;
    bucket.fail_puts_under("nothing/");
    wait_for("the retry to ship the segment", || {
        bucket.get(&key).is_some()
    })
    .await;

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_dropped_sealed_event_is_shipped_with_the_next_one() {
    // `notify` drops events on a full channel rather than block an append. A
    // lost `Sealed` must not leave its segment local-only for good.
    let queue_dir = unique_test_dir("wal-ship-gap");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    let owner = store.owner().to_owned();
    let (events, receiver) = mpsc::channel(8);
    tokio::spawn(run_segment_shipper(
        wal.lanes.clone(),
        store,
        receiver,
        watch::channel(false).1,
    ));

    let frame = wal_test_frame(200);
    let (first, _, _) = wal.append(0, &frame).await.expect("append a");
    let (second, _, _) = wal.append(0, &frame).await.expect("append b");
    wal.append(0, &frame).await.expect("append c");
    assert_eq!(second, first + 1, "each append sealed the one before");

    // Only the later segment's event arrives.
    events
        .send(SegmentEvent::Sealed {
            lane: 0,
            seq: second,
        })
        .await
        .unwrap();
    for seq in [first, second] {
        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
        wait_for("every sealed segment to ship", || {
            bucket.get(&key).is_some()
        })
        .await;
    }

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn retire_stops_the_heartbeat_for_good() {
    // A heartbeat landing after retire recreated `owners/<id>`, so the owner
    // looked alive and its shipped tail waited out the staleness window.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store(&endpoint);
    let owner_key = format!("wal/v1/owners/{}", store.owner());
    let heartbeat = tokio::spawn(run_owner_heartbeat(
        Arc::clone(&store),
        Duration::from_millis(5),
    ));
    wait_for("the first heartbeat", || bucket.get(&owner_key).is_some()).await;

    store.retire().await.expect("retire");
    tokio::time::timeout(Duration::from_secs(3), heartbeat)
        .await
        .expect("the heartbeat task ends once the owner retires")
        .unwrap();
    assert_eq!(bucket.get(&owner_key), None);
    assert!(!store.heartbeat().await.expect("heartbeat"));
    assert_eq!(bucket.get(&owner_key), None);
}

#[tokio::test]
async fn a_claim_under_recovery_is_renewed_so_it_is_not_taken_over() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let recovering = test_wal_store(&endpoint);
    let booting = test_wal_store(&endpoint);
    let now = Utc::now();
    // Two claims, each held 25 minutes already; only one is still recovering.
    let mut claims = Vec::new();
    for owner in ["renewed", "idle"] {
        claims.push(
            recovering
                .claim(owner, now)
                .await
                .unwrap()
                .expect("claimed"),
        );
        bucket.age(
            &format!("wal/v1/claims/{owner}"),
            chrono::Duration::minutes(25),
        );
    }
    recovering
        .while_claimed_every(
            &claims[0],
            Duration::from_millis(10),
            sleep(Duration::from_millis(100)),
        )
        .await;
    assert!(!claims[0].is_lost(), "renewing our own claim keeps it");

    // Ten minutes on, the idle claim is past its lease; the renewed one is not.
    let later = Utc::now() + chrono::Duration::minutes(10);
    assert!(booting.claim("renewed", later).await.unwrap().is_none());
    assert!(booting.claim("idle", later).await.unwrap().is_some());
}

#[tokio::test]
async fn a_claim_fences_a_live_owner_whose_heartbeats_stopped_landing() {
    // A live owner whose heartbeat PUTs failed for the orphan window used to
    // never learn it was claimed, and kept exporting what the claimer recovered.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store(&endpoint);
    assert!(owner.heartbeat().await.expect("heartbeat"));
    owner
        .put_segment("shard-000-tinybird", 7, b"frames".to_vec())
        .await
        .expect("upload");
    let owner_key = format!("wal/v1/owners/{}", owner.owner());
    bucket.age(&owner_key, chrono::Duration::hours(1));

    let peer = test_wal_store(&endpoint);
    assert!(peer
        .claim(owner.owner(), Utc::now())
        .await
        .unwrap()
        .is_some());

    assert!(
        !owner.heartbeat().await.expect("heartbeat"),
        "the next heartbeat finds the claim"
    );
    assert!(owner.is_claimed());
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 7),
        SegmentFence::Claimed
    );
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 8),
        SegmentFence::Live,
        "a segment never uploaded is still the owner's to export"
    );
    assert!(owner
        .put_segment("shard-000-tinybird", 9, b"frames".to_vec())
        .await
        .is_err());
    owner
        .delete_segment("shard-000-tinybird", 7)
        .await
        .expect("delete");
    assert!(
        bucket
            .get(&format!(
                "wal/v1/segments/{}/shard-000-tinybird/000000000007.seg",
                owner.owner()
            ))
            .is_some(),
        "the claimer's segment is not deleted under it"
    );
}

#[tokio::test]
async fn a_claim_backs_off_an_owner_whose_heartbeat_is_fresh() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store(&endpoint);
    assert!(owner.heartbeat().await.expect("heartbeat"));

    let peer = test_wal_store(&endpoint);
    assert!(peer
        .claim(owner.owner(), Utc::now())
        .await
        .unwrap()
        .is_none());
    assert!(
        bucket
            .get(&format!("wal/v1/claims/{}", owner.owner()))
            .is_none(),
        "the claim is given back"
    );
    assert!(owner.heartbeat().await.expect("heartbeat"));
    assert!(!owner.is_claimed());
}

#[tokio::test]
async fn a_heartbeat_whose_answer_was_lost_is_not_mistaken_for_a_claim() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store(&endpoint);
    assert!(owner.heartbeat().await.expect("heartbeat"));
    // Our own write landed but its ETag never reached us.
    let owner_key = format!("wal/v1/owners/{}", owner.owner());
    bucket.put_aged(
        &owner_key,
        format!("heartbeat {} lost-answer", owner.owner()).into_bytes(),
        chrono::Duration::zero(),
    );
    assert!(owner.heartbeat().await.expect("heartbeat"));
    assert!(!owner.is_claimed());
}

#[tokio::test]
async fn a_key_released_after_a_lost_first_heartbeat_covers_no_upload() {
    // A first heartbeat that landed unanswered leaves no ETag, so the next one is
    // If-None-Match and recreates the key once a claimer released it.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store(&endpoint);
    let owner_key = format!("wal/v1/owners/{}", owner.owner());
    bucket.fail_puts_under("wal/v1/owners/");
    assert!(owner.heartbeat().await.is_err());
    bucket.put_aged(
        &owner_key,
        format!("heartbeat {} lost-answer", owner.owner()).into_bytes(),
        chrono::Duration::hours(1),
    );
    assert!(matches!(
        owner
            .put_segment("shard-000-tinybird", 7, b"frames".to_vec())
            .await,
        Err(PutSegmentError::Fenced)
    ));
    bucket.heal_puts();

    let peer = test_wal_store(&endpoint);
    let claim = peer
        .claim(owner.owner(), Utc::now())
        .await
        .unwrap()
        .expect("claim");
    assert_eq!(
        peer.release_owner(&claim).await.unwrap(),
        ClaimRelease::Released
    );
    assert!(
        bucket.keys().iter().all(|key| !key.contains("/segments/")),
        "the claimer had nothing to recover: {:?}",
        bucket.keys()
    );

    assert!(owner.heartbeat().await.expect("heartbeat"));
    owner
        .put_segment("shard-000-tinybird", 7, b"frames".to_vec())
        .await
        .expect("upload once a heartbeat confirmed");
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 7),
        SegmentFence::Live
    );
}

#[tokio::test]
async fn an_owner_holds_uploaded_segments_once_its_heartbeat_lapses() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(owner.heartbeat().await.expect("heartbeat"));
    owner
        .put_segment("shard-000-tinybird", 3, b"frames".to_vec())
        .await
        .expect("upload");

    bucket.fail_puts_under("wal/v1/owners/");
    assert!(owner.heartbeat().await.is_err());
    sleep(Duration::from_millis(250)).await;
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 3),
        SegmentFence::Hold,
        "past half the orphan window, uploaded frames wait"
    );
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 4),
        SegmentFence::Live
    );

    bucket.heal_puts();
    assert!(owner.heartbeat().await.expect("heartbeat"));
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 3),
        SegmentFence::Live
    );
}

#[tokio::test]
async fn a_segment_sealed_while_fenced_is_uploaded_once_a_heartbeat_lands() {
    // A fenced refusal sends nothing, so it must not spend the shipper's three attempts.
    let queue_dir = unique_test_dir("wal-ship-fenced");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(store.heartbeat().await.expect("heartbeat"));
    bucket.fail_puts_under("wal/v1/owners/");
    assert!(store.heartbeat().await.is_err());
    sleep(Duration::from_millis(250)).await;
    assert_eq!(store.upload_fence(), SegmentFence::Hold);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let (events, receiver) = mpsc::channel(8);
    tokio::spawn(run_segment_shipper(
        wal.lanes.clone(),
        Arc::clone(&store),
        receiver,
        watch::channel(false).1,
    ));
    let frame = wal_test_frame(200);
    let (sealed, _, _) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");
    events
        .send(SegmentEvent::Sealed {
            lane: 0,
            seq: sealed,
        })
        .await
        .unwrap();

    // Longer than three one-second retries, which used to leave it local-only.
    sleep(SEGMENT_SHIP_RETRY_DELAY * (SEGMENT_SHIP_ATTEMPTS + 1)).await;
    let key = format!(
        "wal/v1/segments/{}/shard-000-tinybird/{sealed:012}.seg",
        store.owner()
    );
    assert_eq!(bucket.get(&key), None, "nothing ships while fenced");

    bucket.heal_puts();
    // One heartbeat keeps the owner live for 200ms, less than the shipper's recheck.
    let heartbeats = tokio::spawn(run_owner_heartbeat(
        Arc::clone(&store),
        Duration::from_millis(50),
    ));
    wait_for("the fenced segment to ship", || bucket.get(&key).is_some()).await;
    heartbeats.abort();

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn only_a_confirmed_upload_is_left_to_a_claimer() {
    // A failed PUT may have stored nothing, so a claimer may never see it;
    // ceding it lost the frames. A duplicate is the lesser failure.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store(&endpoint);
    assert!(owner.heartbeat().await.expect("heartbeat"));
    owner
        .put_segment("shard-000-tinybird", 3, b"frames".to_vec())
        .await
        .expect("upload");
    bucket.reject_puts_under("wal/v1/segments/");
    assert!(owner
        .put_segment("shard-000-tinybird", 4, b"frames".to_vec())
        .await
        .is_err());
    bucket.heal_puts();
    bucket.fail_puts_under("wal/v1/segments/");
    assert!(owner
        .put_segment("shard-000-tinybird", 5, b"frames".to_vec())
        .await
        .is_err());
    bucket.heal_puts();

    bucket.age(
        &format!("wal/v1/owners/{}", owner.owner()),
        chrono::Duration::hours(1),
    );
    let peer = test_wal_store(&endpoint);
    assert!(peer
        .claim(owner.owner(), Utc::now())
        .await
        .unwrap()
        .is_some());
    assert!(!owner.heartbeat().await.expect("heartbeat"));
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 4),
        SegmentFence::Live,
        "the owner still exports what the store refused"
    );
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 5),
        SegmentFence::Live,
        "a 5xx may have stored nothing, so the owner still exports it"
    );
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 3),
        SegmentFence::Claimed,
        "a confirmed upload is the claimer's"
    );
}

#[tokio::test]
async fn a_conditional_delete_leaves_a_newer_version() {
    // A claimer giving its claim back must not delete a successor's marker.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let s3 = crate::aws::S3Client::new(
        Client::new(),
        &endpoint,
        "maple-wal-test".to_owned(),
        "us-east-1".to_owned(),
        Arc::new(crate::aws::CredentialsProvider::from_static(
            "test-key".to_owned(),
            "test-secret".to_owned(),
        )),
        Duration::from_secs(5),
    );
    let key = "wal/v1/claims/someone";
    let ours = s3
        .put_with(key, b"a".to_vec(), crate::aws::PutCondition::Absent)
        .await
        .expect("claim")
        .expect("etag");
    bucket.put_aged(key, b"b".to_vec(), chrono::Duration::zero());
    let refused = s3
        .delete_if_match(key, &ours)
        .await
        .expect_err("stale ETag");
    assert_eq!(refused.status(), Some(412));
    assert_eq!(bucket.get(key).as_deref(), Some(&b"b"[..]));
    assert!(s3
        .delete_if_match("wal/v1/claims/gone", &ours)
        .await
        .is_ok());
}

#[tokio::test]
async fn an_owner_stops_uploading_once_its_heartbeat_lapses() {
    // A late upload could land after a claimer's last listing and be skipped by both.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let owner = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(owner.heartbeat().await.expect("heartbeat"));
    bucket.fail_puts_under("wal/v1/owners/");
    assert!(owner.heartbeat().await.is_err());
    sleep(Duration::from_millis(250)).await;

    assert!(owner
        .put_segment("shard-000-tinybird", 6, b"frames".to_vec())
        .await
        .is_err());
    assert!(
        !bucket
            .requests()
            .iter()
            .any(|request| request.starts_with("PUT ") && request.contains("/segments/")),
        "no segment PUT is sent while fenced"
    );
    assert_eq!(
        owner.segment_fence("shard-000-tinybird", 6),
        SegmentFence::Live,
        "the segment stays local, so its frames still export"
    );

    bucket.heal_puts();
    assert!(owner.heartbeat().await.expect("heartbeat"));
    owner
        .put_segment("shard-000-tinybird", 6, b"frames".to_vec())
        .await
        .expect("upload once live again");
}

/// One lane's export worker over `wal`, posting to `endpoint`.
fn fencing_export_worker(cfg: TinybirdConfig, wal: Arc<ShardedWal>) -> ExportWorker {
    let (_, receiver) = mpsc::channel(1);
    ExportWorker {
        lane: lane_index(0, ExportDestination::Tinybird),
        shard: 0,
        destination: ExportDestination::Tinybird,
        clickhouse_breakers: Arc::new(ClickHouseBreakerRegistry::new(cfg.clickhouse_breaker)),
        cfg: Arc::new(cfg),
        wal,
        org_queue_bytes: Arc::new(DashMap::new()),
        clickhouse_targets: None,
        http: Client::new().into(),
        clickhouse_http: Client::new().into(),
        receiver,
        shutdown: watch::channel(false).1,
        fail_gzip: false,
    }
}

/// A WAL whose sealed segment was uploaded, and the frames it replays.
async fn uploaded_wal(
    name: &str,
    tinybird: &str,
    store: &Arc<WalSegmentStore>,
) -> (PathBuf, TinybirdConfig, Arc<ShardedWal>, Vec<QueuedFrame>) {
    let queue_dir = unique_test_dir(name);
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird.to_owned();
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    drop(wal.store.set(Arc::clone(store)));
    let mut frame = wal_test_frame(0);
    frame.payload = Bytes::from_static(b"{\"x\":1}\n");
    let (seq, _, _) = wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    let bytes = wal.lanes[0].read_segment(seq).expect("segment");
    // Opening the WAL can outlast a short test fence; uploads need a fresh heartbeat.
    assert!(store.heartbeat().await.expect("heartbeat"));
    store
        .put_segment("shard-000-tinybird", seq, bytes)
        .await
        .expect("upload");
    let frames = wal.replay(0).await.expect("replay");
    assert_eq!(frames.len(), 1);
    (queue_dir, cfg, wal, frames)
}

#[tokio::test]
async fn the_shutdown_flush_ships_the_tail_once_a_heartbeat_lifts_the_fence() {
    // The heartbeat only lapsed: refusing the flush left the tail local-only.
    let queue_dir = unique_test_dir("wal-flush-fenced");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    wal.attach_object_store(&store);
    assert!(store.heartbeat().await.expect("heartbeat"));
    let (seq, _, end) = wal.append(0, &wal_test_frame(200)).await.expect("append");
    bucket.fail_puts_under("wal/v1/owners/");
    assert!(store.heartbeat().await.is_err());
    sleep(Duration::from_millis(250)).await;
    assert_eq!(store.upload_fence(), SegmentFence::Hold);

    bucket.heal_puts();
    assert_eq!(wal.flush_to_object_store().await, end, "the tail ships");
    let key = format!(
        "wal/v1/segments/{}/shard-000-tinybird/{seq:012}.seg",
        store.owner()
    );
    assert!(bucket.get(&key).is_some());

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn an_acknowledged_frame_does_not_hold_a_resumed_pass() {
    // Only frames still to send can race a claimer; an acked one held local-only work.
    let (tinybird, mut imports) = spawn_fake_tinybird().await;
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(store.heartbeat().await.expect("heartbeat"));
    let queue_dir = unique_test_dir("wal-fence-acked");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    drop(wal.store.set(Arc::clone(&store)));
    let mut frame = wal_test_frame(0);
    frame.payload = Bytes::from_static(b"{\"x\":1}\n");
    let (uploaded, _, _) = wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    let (local, _, _) = wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    assert_ne!(uploaded, local);
    let bytes = wal.lanes[0].read_segment(uploaded).expect("segment");
    assert!(store.heartbeat().await.expect("heartbeat"));
    store
        .put_segment("shard-000-tinybird", uploaded, bytes)
        .await
        .expect("upload");
    let frames = wal.replay(0).await.expect("replay");
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].segment, uploaded);

    bucket.fail_puts_under("wal/v1/owners/");
    assert!(store.heartbeat().await.is_err());
    sleep(Duration::from_millis(250)).await;
    assert_eq!(
        store.segment_fence("shard-000-tinybird", uploaded),
        SegmentFence::Hold
    );
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let pass = tokio::time::timeout(
        Duration::from_secs(5),
        worker.export_and_mark(&frames, &mut vec![true, false].into()),
    )
    .await
    .expect("the acked frame does not hold the batch")
    .expect("export");
    assert_eq!(pass, ExportPass::Done);
    assert!(imports.try_recv().is_ok(), "the local-only frame is sent");
    assert_eq!(wal.backlog_bytes(), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_held_batch_still_sheds_frames_past_the_max_queue_age() {
    // Otherwise a long object store outage stops the lane draining until its WAL fills.
    let (tinybird, mut imports) = spawn_fake_tinybird().await;
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(store.heartbeat().await.expect("heartbeat"));
    let (queue_dir, mut cfg, wal, frames) =
        uploaded_wal("wal-fence-shed", &tinybird, &store).await;
    cfg.queue_max_age = Duration::from_millis(100);

    bucket.fail_puts_under("wal/v1/owners/");
    assert!(store.heartbeat().await.is_err());
    sleep(Duration::from_millis(250)).await;
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let pass = tokio::time::timeout(
        Duration::from_secs(5),
        worker.export_and_mark(&frames, &mut vec![false].into()),
    )
    .await
    .expect("a stale held batch is not waited on")
    .expect("export");
    assert_eq!(pass, ExportPass::Done);
    assert!(
        imports.try_recv().is_err(),
        "the stale frame is shed, not sent"
    );
    assert_eq!(wal.backlog_bytes(), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_resumed_pass_adds_to_the_batch_shed_totals() {
    // A frame shed before the fence must stay in the batch's totals.
    let (tinybird, _imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("wal-shed-totals");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird;
    cfg.queue_max_age = Duration::from_millis(100);
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let mut frame = wal_test_frame(0);
    frame.payload = Bytes::from_static(b"{\"x\":1}\n");
    wal.append(0, &frame).await.expect("append");
    wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    let frames = wal.replay(0).await.expect("replay");
    assert_eq!(frames.len(), 2);
    let rows = frames[0].row_count;
    sleep(Duration::from_millis(150)).await;

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress {
        acked: vec![true, false],
        sent_parts: Mutex::default(),
        shed_frames: 1,
        shed_rows: rows,
    };
    let pass = worker
        .export_and_mark(&frames, &mut progress)
        .await
        .expect("export");
    assert_eq!(pass, ExportPass::Done);
    assert_eq!(progress.shed_frames, 2);
    assert_eq!(progress.shed_rows, rows + frames[1].row_count);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn an_export_of_uploaded_frames_waits_for_the_heartbeat_to_land() {
    let (tinybird, mut imports) = spawn_fake_tinybird().await;
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(store.heartbeat().await.expect("heartbeat"));
    let (queue_dir, cfg, wal, frames) = uploaded_wal("wal-fence-hold", &tinybird, &store).await;

    bucket.fail_puts_under("wal/v1/owners/");
    let heartbeats = tokio::spawn(run_owner_heartbeat(
        Arc::clone(&store),
        Duration::from_millis(50),
    ));
    sleep(Duration::from_millis(250)).await;
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let export = tokio::spawn(async move {
        let mut acked = BatchProgress::from(vec![false; frames.len()]);
        worker.export_and_mark(&frames, &mut acked).await
    });
    sleep(Duration::from_millis(300)).await;
    assert!(imports.try_recv().is_err(), "nothing is sent while fenced");
    assert!(wal.backlog_bytes() > 0);

    bucket.heal_puts();
    let pass = tokio::time::timeout(Duration::from_secs(5), export)
        .await
        .expect("the export resumes")
        .unwrap()
        .expect("export");
    assert_eq!(pass, ExportPass::Done);
    assert!(
        imports.try_recv().is_ok(),
        "exported once the owner is live"
    );
    assert_eq!(wal.backlog_bytes(), 0);
    heartbeats.abort();

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_fenced_export_resumes_without_resending_acknowledged_posts() {
    // Logs post fine, traces are throttled until the fence stops the pass.
    let throttle_traces = Arc::new(AtomicBool::new(true));
    let (tx, mut imports) = mpsc::unbounded_channel::<String>();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tinybird = format!("http://{}", listener.local_addr().unwrap());
    let throttle = Arc::clone(&throttle_traces);
    let app = Router::new().route(
        "/v0/events",
        post(move |Query(query): Query<HashMap<String, String>>| {
            let name = query.get("name").cloned().unwrap_or_default();
            let throttled = name == "traces" && throttle.load(Ordering::SeqCst);
            if !throttled {
                drop(tx.send(name));
            }
            async move {
                if throttled {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::OK
                }
            }
        }),
    );
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
    assert!(store.heartbeat().await.expect("heartbeat"));
    let queue_dir = unique_test_dir("wal-fence-resume");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    drop(wal.store.set(Arc::clone(&store)));
    let mut seq = 0;
    for datasource in ["logs", "traces"] {
        let mut frame = wal_test_frame(0);
        frame.datasource = datasource.to_owned();
        frame.payload = Bytes::from_static(b"{\"x\":1}\n");
        seq = wal.append(0, &frame).await.expect("append").0;
    }
    wal.seal_all();
    let bytes = wal.lanes[0].read_segment(seq).expect("segment");
    // Opening the WAL can outlast a short test fence; uploads need a fresh heartbeat.
    assert!(store.heartbeat().await.expect("heartbeat"));
    store
        .put_segment("shard-000-tinybird", seq, bytes)
        .await
        .expect("upload");
    let frames = wal.replay(0).await.expect("replay");
    assert_eq!(frames.len(), 2);

    bucket.fail_puts_under("wal/v1/owners/");
    let heartbeats = tokio::spawn(run_owner_heartbeat(
        Arc::clone(&store),
        Duration::from_millis(50),
    ));
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut acked = BatchProgress::from(vec![false; frames.len()]);
    let pass = tokio::time::timeout(
        Duration::from_secs(5),
        worker.export_and_mark(&frames, &mut acked),
    )
    .await
    .expect("the fence stops the pass")
    .expect("export");
    assert_eq!(pass, ExportPass::Fenced);
    assert_eq!(imports.try_recv().ok().as_deref(), Some("logs"));

    throttle_traces.store(false, Ordering::SeqCst);
    bucket.heal_puts();
    let pass = tokio::time::timeout(
        Duration::from_secs(5),
        worker.export_and_mark(&frames, &mut acked),
    )
    .await
    .expect("the export resumes")
    .expect("export");
    assert_eq!(pass, ExportPass::Done);
    assert_eq!(imports.try_recv().ok().as_deref(), Some("traces"));
    assert!(
        imports.try_recv().is_err(),
        "logs are not sent a second time"
    );
    assert_eq!(wal.backlog_bytes(), 0);
    heartbeats.abort();

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_claimed_owner_leaves_its_uploaded_frames_to_the_claimer() {
    let (tinybird, mut imports) = spawn_fake_tinybird().await;
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store(&endpoint);
    assert!(store.heartbeat().await.expect("heartbeat"));
    let (queue_dir, cfg, wal, frames) =
        uploaded_wal("wal-fence-ceded", &tinybird, &store).await;

    bucket.age(
        &format!("wal/v1/owners/{}", store.owner()),
        chrono::Duration::hours(1),
    );
    let peer = test_wal_store(&endpoint);
    assert!(peer
        .claim(store.owner(), Utc::now())
        .await
        .unwrap()
        .is_some());
    assert!(!store.heartbeat().await.expect("heartbeat"));

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    assert_eq!(
        worker
            .export_and_mark(&frames, &mut vec![false].into())
            .await
            .expect("export"),
        ExportPass::Done
    );
    sleep(Duration::from_millis(100)).await;
    assert!(
        imports.try_recv().is_err(),
        "the claimer exports them, not us"
    );
    assert_eq!(wal.backlog_bytes(), 0, "the cursor still moves past them");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_stale_recovery_cannot_renew_or_clean_up_after_a_takeover() {
    // A recovery outlives its lease and another task takes the owner over.
    // The stale one must not overwrite the new claim on renewal, must stop,
    // and must not delete the owner's markers out from under the new holder.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let dead = "task-that-died";
    let segment = format!("wal/v1/segments/{dead}/shard-000-tinybird/000000000001.seg");
    let owner_key = format!("wal/v1/owners/{dead}");
    let claim_key = format!("wal/v1/claims/{dead}");
    bucket.put_aged(&owner_key, Vec::new(), chrono::Duration::hours(1));
    bucket.put_aged(&segment, b"frames".to_vec(), chrono::Duration::hours(1));

    let stale = test_wal_store(&endpoint);
    let successor = test_wal_store(&endpoint);
    let stale_claim = stale
        .claim(dead, Utc::now())
        .await
        .unwrap()
        .expect("claimed");
    bucket.age(&claim_key, chrono::Duration::minutes(31));
    let successor_claim = successor
        .claim(dead, Utc::now())
        .await
        .unwrap()
        .expect("an expired claim is taken over");
    let successor_body = bucket.get(&claim_key).unwrap();

    // The stale recovery's work runs until it is told the claim is gone.
    let stopped = stale
        .while_claimed_every(&stale_claim, Duration::from_millis(10), async {
            tokio::time::timeout(Duration::from_secs(3), async {
                while !stale_claim.is_lost() {
                    sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .is_ok()
        })
        .await;
    assert!(stopped, "the renewal reports the takeover to the recovery");
    assert_eq!(
        bucket.get(&claim_key).as_deref(),
        Some(successor_body.as_slice()),
        "the stale renewal did not overwrite the successor's claim"
    );

    assert_eq!(
        stale.release_owner(&stale_claim).await.unwrap(),
        ClaimRelease::Lost
    );
    assert!(
        bucket.get(&owner_key).is_some(),
        "the owner stays discoverable"
    );
    assert!(bucket.get(&segment).is_some());

    // The holder still holds it: its own segment keeps the markers, and once
    // that is recovered it releases the owner.
    assert_eq!(
        successor.release_owner(&successor_claim).await.unwrap(),
        ClaimRelease::SegmentsRemain
    );
    assert!(bucket.get(&owner_key).is_some());
    successor.release_key(&segment).await.unwrap();
    assert_eq!(
        successor.release_owner(&successor_claim).await.unwrap(),
        ClaimRelease::Released
    );
    assert_eq!(bucket.get(&owner_key), None);
    assert_eq!(bucket.get(&claim_key), None);
}

#[tokio::test]
async fn a_release_after_an_unnoticed_takeover_deletes_nothing() {
    // The takeover happens after the last renewal tick: the release-time
    // renewal is the fence that catches it.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let dead = "task-that-died";
    let owner_key = format!("wal/v1/owners/{dead}");
    let claim_key = format!("wal/v1/claims/{dead}");
    bucket.put_aged(&owner_key, Vec::new(), chrono::Duration::hours(1));
    let stale = test_wal_store(&endpoint);
    let successor = test_wal_store(&endpoint);
    let stale_claim = stale
        .claim(dead, Utc::now())
        .await
        .unwrap()
        .expect("claimed");
    bucket.age(&claim_key, chrono::Duration::minutes(31));
    successor
        .claim(dead, Utc::now())
        .await
        .unwrap()
        .expect("an expired claim is taken over");
    let successor_body = bucket.get(&claim_key).unwrap();
    assert!(
        !stale_claim.is_lost(),
        "nothing has told the stale holder yet"
    );

    assert_eq!(
        stale.release_owner(&stale_claim).await.unwrap(),
        ClaimRelease::Lost
    );
    assert!(stale_claim.is_lost());
    assert!(bucket.get(&owner_key).is_some());
    assert_eq!(bucket.get(&claim_key), Some(successor_body));
}

#[tokio::test]
async fn two_takeovers_of_one_expired_claim_have_one_winner() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let first = test_wal_store(&endpoint);
    let second = test_wal_store(&endpoint);
    let abandoned = test_wal_store(&endpoint);
    abandoned
        .claim("owner", Utc::now())
        .await
        .unwrap()
        .expect("claimed");
    bucket.age("wal/v1/claims/owner", chrono::Duration::hours(1));

    let (a, b) = tokio::join!(
        first.claim("owner", Utc::now()),
        second.claim("owner", Utc::now())
    );
    let winners = [a.unwrap(), b.unwrap()]
        .iter()
        .filter(|claim| claim.is_some())
        .count();
    assert_eq!(winners, 1);
}

#[tokio::test]
async fn retire_writes_its_marker_within_budget_while_a_heartbeat_is_stalled() {
    // A heartbeat stuck in flight near the shutdown deadline must not keep the
    // retired marker from landing: that marker is what lets a successor claim
    // the shipped tail at once.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store(&endpoint);
    let owner_key = format!("wal/v1/owners/{}", store.owner());
    let retired_key = format!("wal/v1/retired/{}", store.owner());
    bucket.stall_puts_under(&owner_key);
    let heartbeat = tokio::spawn(run_owner_heartbeat(
        Arc::clone(&store),
        Duration::from_millis(5),
    ));
    wait_for("the heartbeat to be in flight", || {
        bucket.requests().contains(&format!("PUT {owner_key}"))
    })
    .await;

    tokio::time::timeout(
        Duration::from_secs(1),
        store.retire_within(Duration::from_millis(100)),
    )
    .await
    .expect("retire finishes inside the shutdown budget")
    .expect("retire");
    assert!(bucket.get(&retired_key).is_some());
    assert!(
        !bucket.requests().contains(&format!("DELETE {owner_key}")),
        "the owner key is left alone while a heartbeat could still land on it"
    );
    heartbeat.abort();
    drop(heartbeat.await);
    assert!(
        !store.heartbeat().await.expect("heartbeat"),
        "no heartbeat starts after retire"
    );
}

#[tokio::test]
async fn a_dead_task_s_segments_are_claimed_and_re_committed() {
    // What happens when a task dies without draining: its segments are still in
    // the bucket, and the next task to boot claims them, re-commits the frames
    // to its own lanes, and drops the objects.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let dead_owner = "task-that-died";

    // The dead task's segment: two frames, in the lane's own on-disk format.
    let frame = wal_test_frame(64);
    let mut segment = encode_wal_frame(&frame).unwrap();
    segment.extend(encode_wal_frame(&frame).unwrap());
    let long_dead = chrono::Duration::hours(1);
    bucket.put_aged(
        &format!("wal/v1/segments/{dead_owner}/shard-000-tinybird/000000000003.seg"),
        segment,
        long_dead,
    );
    bucket.put_aged(
        &format!("wal/v1/owners/{dead_owner}"),
        Vec::new(),
        long_dead,
    );

    let queue_dir = unique_test_dir("wal-claim-orphans");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    let survivor = store.owner().to_owned();
    wal.recover_orphans(&cfg, &store).await;

    let replayed = wal.replay(0).await.expect("replay");
    assert_eq!(replayed.len(), 2, "both frames are recoverable locally");
    assert_eq!(replayed[0].payload.as_inline().unwrap(), &frame.payload);

    let keys = bucket.keys();
    assert!(
        keys.iter().all(|key| !key.contains(dead_owner)),
        "the dead owner's segments, heartbeat and claim are all cleaned up: {keys:?}"
    );
    assert!(
        keys.iter()
            .any(|key| key.starts_with(&format!("wal/v1/segments/{survivor}/"))),
        "the recovered frames are re-shipped under the survivor before the source is dropped: \
         {keys:?}"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Stage a dead owner with one two-frame segment per sequence on lane
/// `shard-000-tinybird`, and return the segment keys.
fn stage_dead_owner(bucket: &fake_s3::FakeS3, owner: &str, seqs: &[u64]) -> Vec<String> {
    let frame = wal_test_frame(64);
    let mut segment = encode_wal_frame(&frame).unwrap();
    segment.extend(encode_wal_frame(&frame).unwrap());
    let long_dead = chrono::Duration::hours(1);
    bucket.put_aged(&format!("wal/v1/owners/{owner}"), Vec::new(), long_dead);
    seqs.iter()
        .map(|seq| {
            let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
            bucket.put_aged(&key, segment.clone(), long_dead);
            key
        })
        .collect()
}

#[tokio::test]
async fn recovery_releases_each_segment_before_fetching_the_next() {
    // Fetching a dead owner's whole backlog before replaying any of it held
    // all of it in memory at once. Each segment must be re-committed,
    // re-shipped and deleted before the next one is read.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let keys = stage_dead_owner(&bucket, "task-that-died", &[3, 4, 5]);

    let queue_dir = unique_test_dir("wal-streamed-recovery");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    let reship_prefix = format!("PUT wal/v1/segments/{}/", store.owner());
    wal.recover_orphans(&cfg, &store).await;

    assert_eq!(wal.replay(0).await.expect("replay").len(), 6);
    let requests = bucket.requests();
    let at = |request: &str| {
        requests
            .iter()
            .position(|seen| seen == request)
            .unwrap_or_else(|| panic!("no {request} in {requests:?}"))
    };
    for (index, key) in keys.iter().enumerate() {
        let fetched = at(&format!("GET {key}"));
        let deleted = at(&format!("DELETE {key}"));
        let reshipped = requests[fetched..deleted]
            .iter()
            .filter(|request| request.starts_with(&reship_prefix))
            .count();
        assert_eq!(
            reshipped, 1,
            "{key} is re-shipped before it is deleted: {requests:?}"
        );
        if let Some(next) = keys.get(index + 1) {
            assert!(
                deleted < at(&format!("GET {next}")),
                "{key} is released before {next} is fetched: {requests:?}"
            );
        }
    }
    assert!(
        bucket
            .keys()
            .iter()
            .all(|key| !key.contains("task-that-died")),
        "{:?}",
        bucket.keys()
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_source_that_spans_two_local_segments_re_ships_both() {
    // A segment cap under one frame seals after every append, so the source's
    // two frames land in two local segments and both must ship first.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let keys = stage_dead_owner(&bucket, "task-that-died", &[3]);

    let queue_dir = unique_test_dir("wal-recovery-two-segments");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 16);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    let reship_prefix = format!("PUT wal/v1/segments/{}/", store.owner());
    wal.recover_orphans(&cfg, &store).await;

    assert_eq!(wal.replay(0).await.expect("replay").len(), 2);
    let requests = bucket.requests();
    let deleted = requests
        .iter()
        .position(|request| *request == format!("DELETE {}", keys[0]))
        .unwrap_or_else(|| panic!("the source is released: {requests:?}"));
    let reshipped = requests[..deleted]
        .iter()
        .filter(|request| request.starts_with(&reship_prefix))
        .count();
    assert_eq!(reshipped, 2, "{requests:?}");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn recover_segment_keeps_anomalously_empty_segment_instead_of_deleting_it() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let dead_owner = "task-with-empty-read";
    let owner_key = format!("wal/v1/owners/{dead_owner}");
    let key = format!("wal/v1/segments/{dead_owner}/shard-000-tinybird/000000000003.seg");
    let long_dead = chrono::Duration::hours(1);
    bucket.put_aged(&owner_key, Vec::new(), long_dead);
    bucket.put_aged(&key, b"non-empty-segment-payload".to_vec(), long_dead);
    bucket.empty_gets_under(&key);

    let queue_dir = unique_test_dir("wal-empty-segment-guard");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    wal.recover_orphans(&cfg, &store).await;

    let keys = bucket.keys();
    assert!(
        keys.contains(&key),
        "anomalously empty read of non-empty WAL segment must keep source: {keys:?}"
    );
    assert!(
        keys.contains(&owner_key),
        "owner must remain pinned while an anomalous segment is kept: {keys:?}"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn recover_segment_releases_genuinely_zero_byte_segment() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let dead_owner = "task-with-zero-byte-segment";
    let owner_key = format!("wal/v1/owners/{dead_owner}");
    let key = format!("wal/v1/segments/{dead_owner}/shard-000-tinybird/000000000003.seg");
    let long_dead = chrono::Duration::hours(1);
    bucket.put_aged(&owner_key, Vec::new(), long_dead);
    bucket.put_aged(&key, Vec::new(), long_dead);

    let queue_dir = unique_test_dir("wal-zero-byte-segment-release");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    wal.recover_orphans(&cfg, &store).await;

    let keys = bucket.keys();
    assert!(
        !keys.contains(&key),
        "genuinely 0-byte WAL segment should be released: {keys:?}"
    );
    assert!(
        !keys.contains(&owner_key),
        "dead owner with only a genuinely 0-byte segment should be retired: {keys:?}"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn full_batch_flushes_immediately_without_waiting_for_batch_max_wait() {
    // Regression test: previously `if !batch_full(...)` disabled the recv arm
    // while keeping the select! loop alive until `batch_max_wait` expired.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(fake_tinybird_import))
        .with_state(tx);
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("batch-full-immediate-flush");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_rows = 2;
    cfg.batch_max_wait = Duration::from_secs(2);

    let pipeline = TelemetryPipeline::new(
        cfg,
        Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    )
    .await
    .unwrap();

    let started = Instant::now();
    let request = populated_trace_request();
    pipeline
        .accept_traces("org_fast", &request, &SamplingPolicy::default(), &[])
        .await
        .unwrap();
    pipeline
        .accept_traces("org_fast", &request, &SamplingPolicy::default(), &[])
        .await
        .unwrap();

    let import = tokio::time::timeout(Duration::from_millis(300), rx.recv())
        .await
        .expect("full batch must flush promptly instead of sleeping for 2s batch_max_wait")
        .expect("fake Tinybird channel should stay open");
    assert_eq!(import.datasource, "traces");
    assert!(
        started.elapsed() < Duration::from_millis(300),
        "full batch flush took {:?}",
        started.elapsed()
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn backoff_duration_applies_equal_jitter_within_bounds() {
    let mut seen = std::collections::BTreeSet::new();
    for _ in 0..32 {
        let d = backoff_duration(2);
        // attempt=2 -> base_ms = 250 * 4 = 1000 -> equal jitter in [500ms, 1000ms]
        assert!(d >= Duration::from_millis(500), "got {d:?}");
        assert!(d <= Duration::from_millis(1000), "got {d:?}");
        seen.insert(d);
    }
    assert!(seen.len() > 1, "expected jittered backoff values, got {seen:?}");
}

#[tokio::test]
async fn segments_left_on_disk_by_the_last_boot_are_shipped_at_recovery() {
    // A boot opens a fresh segment above the ones it found, and the shipper
    // only hears about segments sealed after it attaches.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let queue_dir = unique_test_dir("wal-leftover-segments");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let leftover = {
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        wal.append(0, &wal_test_frame(64)).await.expect("append").0
    };

    let wal = ShardedWal::open(&cfg).expect("reopen WAL");
    let store = test_wal_store(&endpoint);
    wal.recover_orphans(&cfg, &store).await;

    let shipped = format!(
        "wal/v1/segments/{}/shard-000-tinybird/{leftover:012}.seg",
        store.owner()
    );
    assert!(bucket.get(&shipped).is_some(), "{:?}", bucket.keys());

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_segment_that_fails_to_re_ship_keeps_its_source() {
    // Deleting the source after a failed re-ship left the frames only on this
    // task's disk, which is exactly what the durability tier rules out.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let keys = stage_dead_owner(&bucket, "task-that-died", &[3, 4]);

    let queue_dir = unique_test_dir("wal-reship-fails");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    bucket.fail_puts_under(&format!("wal/v1/segments/{}/", store.owner()));
    wal.recover_orphans(&cfg, &store).await;

    assert_eq!(
        wal.replay(0).await.expect("replay").len(),
        2,
        "the frames are still committed locally"
    );
    let remaining = bucket.keys();
    assert!(remaining.contains(&keys[0]), "{remaining:?}");
    assert!(remaining.contains(&keys[1]), "{remaining:?}");
    assert!(
        !bucket.requests().contains(&format!("GET {}", keys[1])),
        "recovery of the owner stops at the first failed re-ship"
    );
    assert!(
        remaining.contains(&"wal/v1/owners/task-that-died".to_owned()),
        "the owner stays discoverable for a later retry: {remaining:?}"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn only_one_task_can_claim_an_owner() {
    // Two tasks booting into the same bucket at once must not both replay the
    // same segments. The conditional PUT is what makes that exclusive.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    bucket.put_aged(
        "wal/v1/owners/task-that-died",
        Vec::new(),
        chrono::Duration::hours(1),
    );

    let first = test_wal_store(&endpoint);
    let second = test_wal_store(&endpoint);
    let now = Utc::now();

    assert!(
        first.claim("task-that-died", now).await.unwrap().is_some(),
        "the first claimant wins"
    );
    assert!(
        second.claim("task-that-died", now).await.unwrap().is_none(),
        "the second is told someone else has it"
    );
}

#[tokio::test]
async fn a_heartbeat_lands_and_makes_its_owner_claimable_once_stale() {
    // The heartbeat is an EMPTY PUT, the one request shape the fake used to
    // accept and S3 refused. Without it no owner object exists, so a dead
    // task is never seen as stale and nothing it shipped is ever recovered.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat PUT succeeds");

    let owner_key = format!("wal/v1/owners/{}", store.owner());
    assert!(bucket.get(&owner_key).is_some(), "heartbeat object exists");

    let successor = test_wal_store(&endpoint);
    let later = Utc::now() + chrono::Duration::hours(1);
    assert_eq!(
        successor.stale_owners(later).await.unwrap(),
        vec![store.owner().to_owned()],
        "a heartbeat that stops refreshing is found as a stale owner"
    );
}

#[tokio::test]
async fn a_clean_drain_ships_nothing_but_an_unexported_tail_still_ships() {
    // The shutdown seal leaves the cursor parked at the end of a segment it
    // fully exported; shipping that one only buys duplicates on recovery.
    let queue_dir = unique_test_dir("wal-clean-drain");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    wal.attach_object_store(&test_wal_store(&endpoint));
    let frame = wal_test_frame(200);

    let (seq, _, end) = wal.append(0, &frame).await.expect("append");
    wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
        .await
        .expect("mark_exported");
    assert_eq!(
        wal.flush_to_object_store().await,
        0,
        "a drained lane owes nothing"
    );

    let (_, _, tail) = wal.append(0, &frame).await.expect("append tail");
    assert_eq!(
        wal.flush_to_object_store().await,
        tail,
        "the unexported tail ships"
    );
    sleep(Duration::from_millis(100)).await;
    let segments: Vec<_> = bucket
        .keys()
        .into_iter()
        .filter(|key| key.contains("/segments/"))
        .collect();
    assert_eq!(
        segments.len(),
        1,
        "only the tail is in the bucket: {segments:?}"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn segments_shipped_at_shutdown_are_claimed_by_the_next_boot() {
    // Retiring used to only delete the heartbeat, which left the owner
    // invisible to recovery and its shutdown segments stranded in the bucket.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let frame = wal_test_frame(64);

    let old_dir = unique_test_dir("wal-retired-owner");
    std::fs::create_dir_all(&old_dir).unwrap();
    let old_cfg = segmented_cfg(old_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let old_wal = ShardedWal::open(&old_cfg).expect("open WAL");
    // No shipper attached, so its async upload cannot race the cleanup.
    let old_store = test_wal_store(&endpoint);
    old_store.heartbeat().await.expect("heartbeat");
    old_wal.append(0, &frame).await.expect("append");
    assert!(
        old_wal.flush_segments_to(&old_store).await > 0,
        "the undrained tail ships"
    );
    old_store.retire().await.expect("retire");
    let retired = old_store.owner().to_owned();

    // Booting right away: no staleness window to wait out.
    let new_dir = unique_test_dir("wal-retired-successor");
    std::fs::create_dir_all(&new_dir).unwrap();
    let new_cfg = segmented_cfg(new_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let new_wal = ShardedWal::open(&new_cfg).expect("open WAL");
    new_wal
        .recover_orphans(&new_cfg, &test_wal_store(&endpoint))
        .await;

    let replayed = new_wal.replay(0).await.expect("replay");
    assert_eq!(replayed.len(), 1, "the shipped frame is recovered");
    let keys = bucket.keys();
    assert!(
        keys.iter().all(|key| !key.contains(&retired)),
        "the retired owner's segments and markers are cleaned up: {keys:?}"
    );

    drop(std::fs::remove_dir_all(old_dir));
    drop(std::fs::remove_dir_all(new_dir));
}

#[tokio::test]
async fn an_owner_with_unrecovered_segments_stays_claimable() {
    // Releasing the owner after a partial recovery dropped its last discovery
    // path, so the segments it still held were never retried.
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let frame = wal_test_frame(64);

    let old_dir = unique_test_dir("wal-partial-owner");
    std::fs::create_dir_all(&old_dir).unwrap();
    let old_cfg = segmented_cfg(old_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let old_wal = ShardedWal::open(&old_cfg).expect("open WAL");
    let old_store = test_wal_store(&endpoint);
    old_store.heartbeat().await.expect("heartbeat");
    old_wal.append(0, &frame).await.expect("append");
    assert!(old_wal.flush_segments_to(&old_store).await > 0);
    // A lane this binary cannot place, so recovery has to leave it behind.
    old_store
        .put_segment("shard-000-unknown", 0, b"unplaceable".to_vec())
        .await
        .expect("put unknown-lane segment");
    old_store.retire().await.expect("retire");
    let retired = old_store.owner().to_owned();

    let new_dir = unique_test_dir("wal-partial-successor");
    std::fs::create_dir_all(&new_dir).unwrap();
    let new_cfg = segmented_cfg(new_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    let new_wal = ShardedWal::open(&new_cfg).expect("open WAL");
    new_wal
        .recover_orphans(&new_cfg, &test_wal_store(&endpoint))
        .await;

    assert_eq!(new_wal.replay(0).await.expect("replay").len(), 1);
    let keys = bucket.keys();
    assert!(
        keys.iter()
            .any(|key| key.ends_with(&format!("/retired/{retired}"))),
        "the retired marker survives while a segment is left: {keys:?}"
    );

    drop(std::fs::remove_dir_all(old_dir));
    drop(std::fs::remove_dir_all(new_dir));
}

#[tokio::test]
async fn flush_segments_to_skips_confirmed_and_uploads_newest_first() {
    let queue_dir = unique_test_dir("wal-flush-order");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    assert!(store.heartbeat().await.expect("heartbeat"));
    let owner = store.owner().to_owned();

    let frame = wal_test_frame(200);
    for _ in 0..6 {
        wal.append(0, &frame).await.expect("append");
    }
    // Pre-confirm segment 0 as already uploaded so flush_segments_to skips it.
    let seg0_bytes = wal.lanes[0].read_segment(0).expect("seg 0");
    store
        .put_segment("shard-000-tinybird", 0, seg0_bytes)
        .await
        .expect("pre-upload seg 0");
    assert!(store.is_confirmed_uploaded("shard-000-tinybird", 0));

    // Hold each segment PUT long enough that the first concurrent wave (4 segments:
    // 5,4,3,2) is cleanly admitted before the remaining older segment (1).
    bucket.slow_puts_under("wal/v1/segments/", Duration::from_millis(200));
    let shipped = wal.flush_segments_to(&store).await;
    assert!(shipped > 0);

    let key = |seq: u64| format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
    let requests = bucket.requests();
    let seg0_puts = requests
        .iter()
        .filter(|req| **req == format!("PUT {}", key(0)))
        .count();
    assert_eq!(seg0_puts, 1, "confirmed segment 0 must not be re-uploaded");
    for seq in 1..=5 {
        assert!(bucket.get(&key(seq)).is_some(), "segment {seq} shipped");
    }
    let flush_seg_order: Vec<u64> = requests
        .iter()
        .filter_map(|req| (1..=5).find(|seq| *req == format!("PUT {}", key(*seq))))
        .collect();
    assert_eq!(flush_seg_order.len(), 5);
    assert!(
        flush_seg_order[..4].contains(&5),
        "active tail segment 5 must be admitted in the first concurrent wave: {flush_seg_order:?}"
    );
    assert_eq!(
        flush_seg_order[4], 1,
        "oldest segment 1 must be admitted after the newest-first first wave: {flush_seg_order:?}"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn replay_with_corrupt_tail_drains_cleanly_and_reclaims_segment() {
    let (tinybird, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("wal-replay-corrupt-tail");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird;
    cfg.batch_max_wait = Duration::from_millis(10);

    // Write one valid frame, close WAL, then append corrupt trailing bytes.
    {
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let mut frame = wal_test_frame(0);
        frame.payload = Bytes::from_static(b"{\"x\":1}\n");
        wal.append(0, &frame).await.expect("append");
    }
    let seg0 = segment_path(&lane_dir(&queue_dir), 0);
    OpenOptions::new()
        .append(true)
        .open(&seg0)
        .expect("open seg0")
        .write_all(b"corrupt-tail-data")
        .expect("append corrupt tail");

    let pipeline = TelemetryPipeline::new(cfg, Client::new())
        .await
        .expect("pipeline");
    let imported = tokio::time::timeout(Duration::from_secs(5), imports.recv())
        .await
        .expect("export valid frame")
        .expect("channel open");
    assert_eq!(imported.datasource, "traces");

    assert_eq!(
        pipeline.drain_wal(Duration::from_secs(5)).await,
        0,
        "corrupt tail must not leave permanent WAL backlog"
    );
    assert_eq!(pipeline.wal_backlog_bytes(), 0);
    assert!(
        !seg0.exists(),
        "segment with corrupt tail must be deleted after its valid prefix exports"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn replay_with_all_corrupt_segment_advances_cursor_and_reclaims() {
    let (tinybird, _imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("wal-replay-all-corrupt");
    let dir = lane_dir(&queue_dir);
    std::fs::create_dir_all(&dir).unwrap();
    let seg0 = segment_path(&dir, 0);
    std::fs::write(&seg0, b"not-a-valid-wal-segment").expect("write corrupt seg");

    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird;
    let pipeline = TelemetryPipeline::new(cfg, Client::new())
        .await
        .expect("pipeline");

    assert_eq!(pipeline.wal_backlog_bytes(), 0);
    assert_eq!(
        pipeline.drain_wal(Duration::from_millis(50)).await,
        0,
        "drain_wal must complete immediately when segment has no valid frames"
    );
    assert!(
        !seg0.exists(),
        "all-corrupt segment must be reclaimed during replay"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn recover_orphans_stops_at_local_wal_disk_cap() {
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let keys = stage_dead_owner(&bucket, "task-that-died", &[1, 2, 3, 4, 5]);

    let queue_dir = unique_test_dir("wal-recovery-disk-cap");
    std::fs::create_dir_all(&queue_dir).unwrap();
    // Small cap (~400 bytes) so recovery stops after 1-2 segments instead of filling disk.
    let cfg = segmented_cfg(queue_dir.clone(), 400, WAL_SEGMENT_MAX_BYTES);
    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    wal.recover_orphans(&cfg, &store).await;

    let remaining_source: Vec<_> = keys
        .iter()
        .filter(|key| bucket.get(key).is_some())
        .collect();
    assert!(
        !remaining_source.is_empty(),
        "recovery must stop once local WAL hits queue_max_bytes"
    );
    assert!(
        remaining_source.len() < keys.len(),
        "recovery should recover at least one segment before hitting the cap"
    );
    assert!(
        bucket.get("wal/v1/owners/task-that-died").is_some(),
        "owner stays claimable while unrecovered segments remain"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn shipper_does_not_retry_non_retryable_put_error() {
    let queue_dir = unique_test_dir("wal-ship-no-retry-4xx");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    bucket.reject_puts_under("wal/v1/segments/");

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    let owner = store.owner().to_owned();
    let (events, receiver) = mpsc::channel(8);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_segment_shipper(
        wal.lanes.clone(),
        store,
        receiver,
        shutdown_rx,
    ));

    let frame = wal_test_frame(200);
    let (seg_a, _, _) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");
    events
        .send(SegmentEvent::Sealed {
            lane: 0,
            seq: seg_a,
        })
        .await
        .unwrap();

    let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");
    wait_for("first rejected PUT", || {
        bucket.requests().contains(&format!("PUT {key}"))
    })
    .await;
    sleep(Duration::from_millis(800)).await;
    let put_count = bucket
        .requests()
        .iter()
        .filter(|req| **req == format!("PUT {key}"))
        .count();
    assert_eq!(put_count, 1, "403 is non-retryable and must not be retried");

    drop(shutdown_tx.send(true));
    handle.await.unwrap();
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn shipper_deletes_segment_exported_during_put_and_retries_delete() {
    let queue_dir = unique_test_dir("wal-ship-export-race-delete-retry");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
    let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    bucket.slow_puts_under("wal/v1/segments/", Duration::from_millis(250));
    // Fail the first DELETE with 500 so delete_segment_with_retry retries and succeeds.
    bucket.fail_next_deletes(1);

    let wal = ShardedWal::open(&cfg).expect("open WAL");
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    let owner = store.owner().to_owned();

    let frame = wal_test_frame(200);
    let (seg_a, _, end_a) = wal.append(0, &frame).await.expect("append a");
    wal.append(0, &frame).await.expect("append b");
    let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");

    let export_mid_put = async {
        wait_for("ship PUT in flight", || {
            bucket.requests().contains(&format!("PUT {key}"))
        })
        .await;
        wal.mark_exported(
            0,
            SegmentCursor {
                seq: seg_a,
                offset: end_a,
            },
            end_a,
        )
        .await
        .expect("mark_exported");
    };
    let (outcome, ()) = tokio::join!(
        ship_sealed_segment(&wal.lanes[0], &store, seg_a),
        export_mid_put
    );
    assert_eq!(outcome, ShipOutcome::Done);
    assert_eq!(
        bucket.get(&key),
        None,
        "segment exported mid-PUT must be deleted even after a transient 500 DELETE"
    );
    let deletes = bucket
        .requests()
        .iter()
        .filter(|req| **req == format!("DELETE {key}"))
        .count();
    assert_eq!(deletes, 2, "one failed DELETE followed by one retry");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn ship_retry_delay_applies_bounded_exponential_jitter() {
    for _ in 0..16 {
        let d1 = ship_retry_delay(1);
        assert!(d1 >= Duration::from_millis(250) && d1 <= Duration::from_millis(500));
        let d2 = ship_retry_delay(2);
        assert!(d2 >= Duration::from_millis(500) && d2 <= Duration::from_millis(1000));
        let d_max = ship_retry_delay(10);
        assert!(
            d_max >= Duration::from_millis(2000) && d_max <= SEGMENT_SHIP_RETRY_MAX
        );
    }
}

#[tokio::test]
async fn flush_wal_to_object_store_stops_background_workers_before_retire() {
    let (tinybird, _imports) = spawn_fake_tinybird().await;
    let (endpoint, _bucket) = fake_s3::spawn("maple-wal-test").await;
    let queue_dir = unique_test_dir("wal-shutdown-stops-workers");
    let mut cfg = test_cfg();
    cfg.endpoint = tinybird;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;

    let store = test_wal_store(&endpoint);
    let pipeline = TelemetryPipeline::new_with_object_store(
        cfg,
        Client::new(),
        None,
        true,
        Some(Arc::clone(&store)),
    )
    .await
    .expect("pipeline");

    assert!(!pipeline.inner.worker_handles.lock().await.is_empty());
    assert!(!pipeline.inner.wal.shipper_handles.lock().unwrap().is_empty());

    pipeline.flush_wal_to_object_store().await;

    assert!(*pipeline.inner.wal.shutdown.borrow());
    assert!(pipeline.inner.worker_handles.lock().await.is_empty());
    assert!(pipeline.inner.wal.shipper_handles.lock().unwrap().is_empty());
    assert!(store.is_retired());

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Cross-language contract with the Prometheus scraper (apps/scraper).
///
/// The scraper converts scraped exposition text into OTLP/JSON
/// (`convertFamiliesToOtlp` in lib/prometheus-otlp, with the scraper's
/// `otlpContext`) and POSTs it to this gateway's `/v1/metrics` with the
/// org's public ingest key, so scraped metrics are billed and
/// warehouse-routed like customer traffic. The fixture below is pinned on
/// the TS side in apps/scraper/src/Scraper.test.ts ("gateway contract
/// fixture"). If either side changes shape, both tests must be updated
/// together.
mod scraper_contract {
    use super::*;

    const SCRAPER_FIXTURE: &str =
        include_str!("../../../scraper/src/__fixtures__/otlp-export.json");

    fn rows_by_datasource(frames: Vec<EncodedFrame>) -> BTreeMap<String, Vec<Value>> {
        frames
            .into_iter()
            .map(|frame| {
                let payload = std::str::from_utf8(&frame.payload)
                    .unwrap()
                    .trim()
                    .to_owned();
                let rows = payload
                    .lines()
                    .map(|line| serde_json::from_str(line).unwrap())
                    .collect();
                (frame.datasource, rows)
            })
            .collect()
    }

    /// Integer points sent over OTLP/JSON, as a number or a decimal string,
    /// must reach the row as that value. They used to land as 0.
    #[test]
    fn otlp_json_int_points_encode_their_value() {
        let mut json: Value = serde_json::from_str(
            r#"{"resourceMetrics":[{"resource":{"attributes":[{"key":"maple_org_id","value":{"stringValue":"org_1"}}]},"scopeMetrics":[{"metrics":[{"name":"probe.gauge","gauge":{"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":42},{"timeUnixNano":"1753660000000000001","asInt":"43"}]}},{"name":"probe.sum","sum":{"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":44},{"timeUnixNano":"1753660000000000001","asInt":"45"}]}}]}]}]}"#,
        )
        .unwrap();
        crate::otlp_json::normalize(&mut json, "resourceMetrics");
        let request: ExportMetricsServiceRequest = serde_json::from_value(json).unwrap();

        let (frames, _) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
        let rows = rows_by_datasource(frames);
        let values = |datasource: &str| {
            rows[datasource]
                .iter()
                .map(|row| row["value"].clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(values("metrics_gauge"), vec![json!(42.0), json!(43.0)]);
        assert_eq!(values("metrics_sum"), vec![json!(44.0), json!(45.0)]);
    }

    #[test]
    fn scraper_otlp_json_decodes_with_gateway_serde_and_encodes_to_rows() {
        // The deserialization itself is half the contract: it pins string
        // `timeUnixNano`, numeric histogram `count`/`bucketCounts`,
        // flattened oneofs, and camelCase keys.
        let mut request: ExportMetricsServiceRequest = serde_json::from_str(SCRAPER_FIXTURE)
            .expect("scraper OTLP JSON must deserialize with the gateway's serde types");

        // Org attribution is injected by the request handler
        // (`enrich_metrics_request` in enrichment.rs, binary-side) from the
        // resolved ingest key — mirror that here so the row assertions
        // match what production emits.
        for resource_metric in &mut request.resource_metrics {
            let resource = resource_metric
                .resource
                .get_or_insert_with(Resource::default);
            resource.attributes.push(KeyValue {
                key: "maple_org_id".to_owned(),
                key_strindex: 0,
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue("org_scraper".to_owned())),
                }),
            });
        }

        let (frames, _) =
            encode_metrics(&test_cfg().datasources, "org_scraper", &request).unwrap();
        let rows = rows_by_datasource(frames);

        // Counter + summary `_sum`/`_count` land in metrics_sum.
        let sums = &rows["metrics_sum"];
        assert_eq!(sums.len(), 3, "expected counter + summary sum/count rows");
        let counter = sums
            .iter()
            .find(|row| row["metric_name"] == "http_requests_total")
            .expect("counter row");
        assert_eq!(counter["value"], 100.0);
        assert_eq!(counter["is_monotonic"], true);
        assert_eq!(counter["aggregation_temporality"], 2);
        assert_eq!(counter["service_name"], "node");
        assert_eq!(counter["metric_attributes"]["code"], "200");
        assert_eq!(counter["metric_attributes"]["job"], "node");
        assert_eq!(counter["metric_attributes"]["env"], "prod");
        // scrapeTimeMs 1750000000000 in the fixture context.
        assert_eq!(counter["timestamp"], "2025-06-15 15:06:40.000000000");
        assert_eq!(counter["start_timestamp"], "1970-01-01 00:00:00.000000000");
        // The scraped exemplar keeps its trace link, value and own timestamp.
        assert_eq!(
            counter["exemplars_trace_id"],
            serde_json::json!(["4bf92f3577b34da6a3ce929d0e0e4736"])
        );
        assert_eq!(
            counter["exemplars_span_id"],
            serde_json::json!(["00f067aa0ba902b7"])
        );
        assert_eq!(counter["exemplars_value"], serde_json::json!([1.0]));
        assert_eq!(
            counter["exemplars_timestamp"],
            serde_json::json!(["2025-06-15 15:06:30.500000000"])
        );
        // org attribution comes from the gateway, never the scraper.
        assert_eq!(
            counter["resource_attributes"]["maple_org_id"],
            "org_scraper"
        );
        assert_eq!(
            counter["resource_attributes"]["maple_scrape_target_id"],
            "11111111-1111-4111-8111-111111111111"
        );
        let summary_count = sums
            .iter()
            .find(|row| row["metric_name"] == "rpc_count")
            .expect("summary count row");
        assert_eq!(summary_count["is_monotonic"], true);
        let summary_sum = sums
            .iter()
            .find(|row| row["metric_name"] == "rpc_sum")
            .expect("summary sum row");
        assert_eq!(summary_sum["is_monotonic"], false);

        // Gauge + summary quantile land in metrics_gauge.
        let gauges = &rows["metrics_gauge"];
        assert_eq!(gauges.len(), 2, "expected up + quantile gauge rows");
        let quantile = gauges
            .iter()
            .find(|row| row["metric_name"] == "rpc")
            .expect("quantile gauge row");
        assert_eq!(quantile["metric_attributes"]["quantile"], "0.5");

        // De-cumulated histogram lands in metrics_histogram.
        let histograms = &rows["metrics_histogram"];
        assert_eq!(histograms.len(), 1);
        let histogram = &histograms[0];
        assert_eq!(histogram["metric_name"], "lat");
        assert_eq!(histogram["count"], 10);
        assert_eq!(histogram["sum"], 42.5);
        assert_eq!(histogram["bucket_counts"], serde_json::json!([1, 9]));
        assert_eq!(histogram["explicit_bounds"], serde_json::json!([0.1]));
        assert_eq!(
            histogram["exemplars_trace_id"],
            serde_json::json!(["4bf92f3577b34da6a3ce929d0e0e4736"])
        );
        assert_eq!(histogram["exemplars_value"], serde_json::json!([0.05]));
        assert_eq!(
            histogram["exemplars_filtered_attributes"],
            serde_json::json!([{ "route": "/x" }])
        );
    }
}
/// Rows carry `retention_days`, a frame holds one period and an export batch one.
mod retention_stamps {
    use super::*;
    use opentelemetry_proto::tonic::logs::v1::{ResourceLogs, ScopeLogs};
    use std::collections::BTreeSet;

    const OWN_SOURCE: &str = "src_own";
    const SHORT_SOURCE: &str = "src_short";
    const LONG_SOURCE: &str = "src_long";

    /// A default-key request's periods: its own source keeps 30 days, and the
    /// two integration sources it may name keep 7 and 90.
    fn named() -> Vec<(String, u16)> {
        vec![(SHORT_SOURCE.to_owned(), 7), (LONG_SOURCE.to_owned(), 90)]
    }

    fn log(body: &str) -> LogRecord {
        LogRecord {
            time_unix_nano: 1_700_000_001_000_000_000,
            body: Some(AnyValue {
                value: Some(any_value::Value::StringValue(body.to_owned())),
            }),
            ..Default::default()
        }
    }

    fn resource_logs(source_id: &str, bodies: &[&str]) -> ResourceLogs {
        ResourceLogs {
            resource: Some(Resource {
                attributes: vec![
                    string_kv("service.name", "api"),
                    string_kv(SOURCE_ID_ATTRIBUTE, source_id),
                ],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_logs: vec![ScopeLogs {
                scope: None,
                log_records: bodies.iter().map(|body| log(body)).collect(),
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }
    }

    fn rows(payload: &[u8]) -> Vec<Value> {
        payload
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).expect("each line is a row"))
            .collect()
    }

    /// Every piece of `plan`, encoded as a request's are: (stamp, body) per row,
    /// each frame checked against the stamp it is queued under.
    fn encoded_logs(request: &ExportLogsServiceRequest, plan: &RowPlan) -> Vec<Vec<(u64, String)>> {
        let source = RowSource::Logs(request);
        plan.pieces
            .iter()
            .map(|piece| {
                let encoded = source.encode(&DatasourceNames::defaults(), "org", plan, piece);
                let (frames, _) = within_estimate(&piece.estimate, encoded).expect("encode");
                frames
                    .iter()
                    .flat_map(|frame| {
                        assert_eq!(frame.retention_days, Some(piece.retention_days));
                        rows(&frame.payload)
                    })
                    .map(|row| {
                        let stamp = row["retention_days"].as_u64().expect("a stamp");
                        (stamp, row["body"].as_str().unwrap_or_default().to_owned())
                    })
                    .collect()
            })
            .collect()
    }

    fn stamps_of(frames: &[EncodedFrame]) -> BTreeSet<(String, Option<u16>, Option<u64>)> {
        frames
            .iter()
            .flat_map(|frame| {
                rows(&frame.payload).into_iter().map(|row| {
                    (
                        frame.datasource.clone(),
                        frame.retention_days,
                        row["retention_days"].as_u64(),
                    )
                })
            })
            .collect()
    }

    fn every_datasource(stamp: u16) -> BTreeSet<(String, Option<u16>, Option<u64>)> {
        [
            "traces",
            "logs",
            "metrics_gauge",
            "metrics_sum",
            "metrics_histogram",
            "metrics_exponential_histogram",
        ]
        .into_iter()
        .map(|datasource| (datasource.to_owned(), Some(stamp), Some(u64::from(stamp))))
        .collect()
    }

    fn encode_all(source: RowSource<'_>, plan: &RowPlan) -> Vec<EncodedFrame> {
        plan.pieces
            .iter()
            .flat_map(|piece| {
                let encoded = source.encode(&DatasourceNames::defaults(), "org", plan, piece);
                within_estimate(&piece.estimate, encoded).expect("encode").0
            })
            .collect()
    }

    #[test]
    fn every_otlp_row_is_stamped_with_the_period_resolved_for_its_source() {
        let traces = populated_trace_request();
        let logs = populated_log_request();
        let metrics = one_of_each_metric_request();
        let policy = SamplingPolicy::default();
        let sources = [
            RowSource::Traces {
                request: &traces,
                policy: &policy,
                mappings: &[],
            },
            RowSource::Logs(&logs),
            RowSource::Metrics(&metrics),
        ];
        // The longest and the shortest stamp: the row estimate covers both.
        for stamp in [800_u16, 3] {
            let mut written = BTreeSet::new();
            for source in sources {
                let plan = source.plan_stamped("org", u64::MAX, SourceStamps::uniform(stamp));
                written.extend(stamps_of(&encode_all(source, &plan)));
            }
            assert_eq!(written, every_datasource(stamp));
        }
    }

    #[test]
    fn a_request_with_no_policy_resolved_is_stamped_with_its_signals_default() {
        let traces = populated_trace_request();
        let logs = populated_log_request();
        let metrics = one_of_each_metric_request();
        let policy = SamplingPolicy::default();
        let stamps = |source: RowSource<'_>| -> BTreeSet<Option<u64>> {
            let frames = encode_all(source, &source.plan("org", u64::MAX));
            stamps_of(&frames).into_iter().map(|row| row.2).collect()
        };
        let traces = RowSource::Traces {
            request: &traces,
            policy: &policy,
            mappings: &[],
        };
        assert_eq!(stamps(traces), BTreeSet::from([Some(30)]));
        assert_eq!(stamps(RowSource::Logs(&logs)), BTreeSet::from([Some(30)]));
        assert_eq!(stamps(RowSource::Metrics(&metrics)), BTreeSet::from([Some(90)]));
    }

    #[test]
    fn a_request_naming_several_sources_is_planned_as_a_piece_per_period() {
        let request = ExportLogsServiceRequest {
            resource_logs: vec![
                resource_logs(SHORT_SOURCE, &["a", "b"]),
                resource_logs(OWN_SOURCE, &["c"]),
                // Stores nothing, so it starts no piece of its own.
                resource_logs(LONG_SOURCE, &[]),
                resource_logs(SHORT_SOURCE, &["d"]),
                resource_logs("src_unverified", &["e"]),
                resource_logs(LONG_SOURCE, &["f"]),
            ],
        };
        let named = named();
        let plan = RowSource::Logs(&request).plan_stamped(
            "org",
            u64::MAX,
            SourceStamps::new(30, &named),
        );
        let row = |stamp: u64, body: &str| (stamp, body.to_owned());
        assert_eq!(
            encoded_logs(&request, &plan),
            vec![
                vec![row(7, "a"), row(7, "b")],
                vec![row(30, "c")],
                vec![row(7, "d")],
                // A source the request names but the org does not own keeps its key's period.
                vec![row(30, "e")],
                vec![row(90, "f")],
            ]
        );
    }

    #[test]
    fn pieces_split_by_size_keep_the_period_of_their_resource() {
        let request = ExportLogsServiceRequest {
            resource_logs: vec![
                resource_logs(SHORT_SOURCE, &["a", "b", "c"]),
                resource_logs(LONG_SOURCE, &["d", "e"]),
            ],
        };
        let named = named();
        // A piece of one byte: every row is a piece of its own.
        let plan = RowSource::Logs(&request).plan_stamped("org", 1, SourceStamps::new(30, &named));
        let stamps: Vec<Vec<u64>> = encoded_logs(&request, &plan)
            .into_iter()
            .map(|piece| piece.into_iter().map(|(stamp, _)| stamp).collect())
            .collect();
        assert_eq!(stamps, vec![vec![7], vec![7], vec![7], vec![90], vec![90]]);
    }

    #[test]
    fn a_sender_cannot_set_the_period_its_rows_are_stored_for() {
        let mut logs = populated_log_request();
        let resource = &mut logs.resource_logs[0];
        resource
            .resource
            .get_or_insert_with(Resource::default)
            .attributes
            .push(string_kv("retention_days", "800"));
        let record = &mut resource.scope_logs[0].log_records[0];
        record.attributes.push(string_kv("retention_days", "800"));
        let source = RowSource::Logs(&logs);
        let frames = encode_all(source, &source.plan_stamped("org", u64::MAX, SourceStamps::uniform(7)));
        let row = &rows(&frames[0].payload)[0];
        assert_eq!(row["retention_days"], 7);
        // What the sender sent under that name stays an attribute, nothing more.
        assert_eq!(row["resource_attributes"]["retention_days"], "800");
        assert_eq!(row["log_attributes"]["retention_days"], "800");

        let mut traces = populated_trace_request();
        let span = &mut traces.resource_spans[0].scope_spans[0].spans[0];
        span.attributes.push(string_kv("retention_days", "800"));
        let policy = SamplingPolicy::default();
        let source = RowSource::Traces {
            request: &traces,
            policy: &policy,
            mappings: &[],
        };
        let frames = encode_all(source, &source.plan_stamped("org", u64::MAX, SourceStamps::uniform(7)));
        let row = &rows(&frames[0].payload)[0];
        assert_eq!(row["retention_days"], 7);
        assert_eq!(row["span_attributes"]["retention_days"], "800");
    }

    /// The populated trace request under `source_id`, a sender's own
    /// `events_retention_days` on its resource and span.
    fn trace_resource(source_id: &str) -> ResourceSpans {
        let mut resource_spans = populated_trace_request().resource_spans.remove(0);
        let resource = resource_spans.resource.get_or_insert_with(Resource::default);
        resource.attributes.extend([
            string_kv(SOURCE_ID_ATTRIBUTE, source_id),
            string_kv("events_retention_days", "800"),
        ]);
        resource_spans.scope_spans[0].spans[0]
            .attributes
            .push(string_kv("events_retention_days", "800"));
        resource_spans
    }

    #[test]
    fn trace_rows_carry_their_sources_events_period_whatever_the_sender_sent() {
        let request = ExportTraceServiceRequest {
            resource_spans: vec![trace_resource(SHORT_SOURCE), trace_resource("src_unnamed")],
        };
        let policy = SamplingPolicy::default();
        let source = RowSource::Traces {
            request: &request,
            policy: &policy,
            mappings: &[],
        };
        // The short source keeps events 30 days; any other resource the key's own 365.
        let events = EventsStamps::new(365, vec![(SHORT_SOURCE.to_owned(), 30)]);
        let plan = source
            .plan_stamped("org", u64::MAX, SourceStamps::uniform(7))
            .with_events(events);
        let stamps: Vec<(String, u64, u64)> = encode_all(source, &plan)
            .iter()
            .flat_map(|frame| rows(&frame.payload))
            .map(|row| {
                (
                    row["resource_attributes"][SOURCE_ID_ATTRIBUTE]
                        .as_str()
                        .expect("a source")
                        .to_owned(),
                    row["events_retention_days"].as_u64().expect("an events stamp"),
                    row["retention_days"].as_u64().expect("a stamp"),
                )
            })
            .collect();
        assert_eq!(
            stamps,
            vec![
                (SHORT_SOURCE.to_owned(), 30, 7),
                ("src_unnamed".to_owned(), 365, 7),
            ]
        );
    }

    #[test]
    fn trace_rows_planned_without_events_keep_the_events_default() {
        let request = populated_trace_request();
        let policy = SamplingPolicy::default();
        let source = RowSource::Traces {
            request: &request,
            policy: &policy,
            mappings: &[],
        };
        let frames = encode_all(source, &source.plan("org", u64::MAX));
        let row = &rows(&frames[0].payload)[0];
        assert_eq!(
            row["events_retention_days"],
            RetentionSignal::Events.default_stamp()
        );
    }

    fn frame(signal: TelemetrySignal, datasource: &str, lines: &[&str]) -> EncodedFrame {
        let mut payload = lines.join("\n").into_bytes();
        payload.push(b'\n');
        EncodedFrame {
            routing_key: 0,
            org_id: "org_replay".to_owned(),
            signal,
            destination: ExportDestination::Tinybird,
            datasource: datasource.to_owned(),
            // Not written to the WAL: replay has only the rows to go by.
            retention_days: None,
            row_count: lines.len(),
            payload: payload.into(),
        }
    }

    #[tokio::test]
    async fn a_replayed_frame_reads_its_period_back_from_its_first_row() {
        let queue_dir = unique_test_dir("wal-replay-stamps");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 4 * 1024);
        let unstamped = r#"{"body":"an older build's row"}"#;
        let frames = [
            frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"a","retention_days":7}"#]),
            frame(TelemetrySignal::Traces, "traces", &[r#"{"retention_days":550,"span_name":"a"}"#]),
            // A nested key of that name is not the row's stamp.
            frame(
                TelemetrySignal::Logs,
                "logs",
                &[r#"{"body":"b","resource_attributes":{"retention_days":"800"}}"#],
            ),
            frame(TelemetrySignal::Traces, "traces", &[unstamped]),
            frame(TelemetrySignal::Metrics, "metrics_sum", &[unstamped]),
            frame(TelemetrySignal::SessionReplays, "session_replays", &[unstamped]),
            frame(TelemetrySignal::SessionEvents, "session_events", &[unstamped]),
            frame(TelemetrySignal::ProductEvents, "product_events", &[unstamped]),
            frame(TelemetrySignal::Profiles, "profiles", &[unstamped]),
            frame(TelemetrySignal::AuditTrail, "audit_trail_events", &[unstamped]),
        ];
        {
            let wal = ShardedWal::open(&cfg).expect("open WAL");
            for frame in &frames {
                wal.append(0, frame).await.expect("append");
            }
        }

        let wal = ShardedWal::open(&cfg).expect("reopen WAL");
        let replayed: Vec<(String, Option<u16>)> = wal
            .replay(0)
            .await
            .expect("replay")
            .into_iter()
            .map(|frame| (frame.datasource, frame.retention_days))
            .collect();
        let expected = [
            ("logs", Some(7)),
            ("traces", Some(550)),
            ("logs", Some(30)),
            ("traces", Some(30)),
            ("metrics_sum", Some(90)),
            ("session_replays", Some(30)),
            ("session_events", Some(30)),
            ("product_events", Some(365)),
            ("profiles", Some(14)),
            ("audit_trail_events", None),
        ]
        .map(|(datasource, stamp)| (datasource.to_owned(), stamp));
        assert_eq!(replayed, expected);
        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// A fake Tinybird, and a pipeline on `queue_dir` that exports to it. The
    /// worker waits long enough for a request's frames to share a batch.
    async fn exporting_pipeline(
        queue_dir: PathBuf,
    ) -> (TelemetryPipeline, mpsc::UnboundedReceiver<FakeTinybirdImport>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir;
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(250);
        let client = Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        (TelemetryPipeline::new(cfg, client).await.unwrap(), rx)
    }

    /// The next `/v0/events` bodies holding `row_count` rows between them: each as
    /// (datasource, the distinct stamps of its rows, its row count).
    async fn exported(
        rx: &mut mpsc::UnboundedReceiver<FakeTinybirdImport>,
        row_count: usize,
    ) -> Vec<(String, Vec<Option<u64>>, usize)> {
        let mut bodies = Vec::new();
        let mut seen = 0;
        while seen < row_count {
            let import = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("the fake Tinybird should receive the batch")
                .expect("the fake Tinybird channel should stay open");
            let rows = rows(import.body.as_bytes());
            seen += rows.len();
            let stamps: BTreeSet<Option<u64>> =
                rows.iter().map(|row| row["retention_days"].as_u64()).collect();
            bodies.push((import.datasource, stamps.into_iter().collect(), rows.len()));
        }
        bodies.sort();
        bodies
    }

    #[tokio::test]
    async fn an_export_batch_holds_the_rows_of_one_period() {
        let queue_dir = unique_test_dir("export-one-stamp");
        let (pipeline, mut rx) = exporting_pipeline(queue_dir.clone()).await;
        let request = ExportLogsServiceRequest {
            resource_logs: vec![
                resource_logs(SHORT_SOURCE, &["a", "b"]),
                resource_logs(OWN_SOURCE, &["c"]),
                resource_logs(SHORT_SOURCE, &["d"]),
                resource_logs(LONG_SOURCE, &["e", "f"]),
            ],
        };
        let named = named();
        let source = RowSource::Logs(&request);
        let plan = source.plan_stamped("org", u64::MAX, SourceStamps::new(30, &named));
        let frames: usize = plan.pieces.len();
        assert_eq!(frames, 4, "one frame per run of one period");
        let stats = pipeline
            .accept_planned("org_stamps", source, ExportDestination::Tinybird, &plan)
            .await
            .expect("the request is accepted");
        assert_eq!(stats.rows, 6);

        // Four frames of one datasource reach Tinybird as one body per period.
        let logs = |stamp: u64, rows: usize| ("logs".to_owned(), vec![Some(stamp)], rows);
        assert_eq!(
            exported(&mut rx, 6).await,
            vec![logs(7, 3), logs(30, 1), logs(90, 2)]
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_recovered_backlog_exports_in_batches_of_one_period() {
        let queue_dir = unique_test_dir("replay-one-stamp");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = test_cfg();
        cfg.queue_dir.clone_from(&queue_dir);
        cfg.wal_shards = 1;
        let old = r#"{"body":"an older build's row"}"#;
        {
            let wal = ShardedWal::open(&cfg).expect("open WAL");
            for frame in [
                frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"a","retention_days":7}"#]),
                frame(TelemetrySignal::Logs, "logs", &[old, old]),
                frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"b","retention_days":30}"#]),
                frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"c","retention_days":7}"#]),
                frame(TelemetrySignal::Traces, "traces", &[r#"{"retention_days":7}"#]),
            ] {
                wal.append(0, &frame).await.expect("append");
            }
        }

        // A restart: the pipeline replays the lane and exports what it holds.
        let (_pipeline, mut rx) = exporting_pipeline(queue_dir.clone()).await;
        assert_eq!(
            exported(&mut rx, 6).await,
            vec![
                // Rows without the field are stored for the table's own period,
                // the logs default, so they travel with the 30-day rows.
                ("logs".to_owned(), vec![None, Some(30)], 3),
                ("logs".to_owned(), vec![Some(7)], 2),
                ("traces".to_owned(), vec![Some(7)], 1),
            ]
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// An org's own ClickHouse, recording each insert's settings and rows.
    async fn fake_clickhouse(
        State(tx): State<mpsc::UnboundedSender<(HashMap<String, String>, String)>>,
        Query(query): Query<HashMap<String, String>>,
        body: Bytes,
    ) -> StatusCode {
        drop(tx.send((query, gunzip_text(&body))));
        StatusCode::OK
    }

    #[tokio::test]
    async fn an_orgs_own_clickhouse_is_told_to_skip_the_stamp_it_has_no_column_for() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/", post(fake_clickhouse)).with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let queue_dir = unique_test_dir("clickhouse-skips-stamp");
        let mut cfg = test_cfg();
        cfg.queue_dir.clone_from(&queue_dir);
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.export_max_attempts = 1;
        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let client = Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let pipeline = TelemetryPipeline::new_with_clickhouse(cfg, client, Some(provider))
            .await
            .unwrap();
        pipeline
            .accept_logs_to("org_own", &populated_log_request(), ExportDestination::ClickHouse)
            .await
            .unwrap();

        let (query, body) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("the fake ClickHouse should receive the insert")
            .expect("the fake ClickHouse channel should stay open");
        // The rows carry the stamp, the insert names no column for it, and the
        // setting is what lets ClickHouse read past the key.
        assert_eq!(rows(body.as_bytes())[0]["retention_days"], 30);
        let insert = query["query"].to_lowercase();
        assert!(insert.starts_with("insert into logs "), "{insert}");
        assert!(!insert.contains("retention"), "{insert}");
        assert_eq!(query["input_format_skip_unknown_fields"], "1");
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_resource_is_stamped_by_the_source_the_gateway_set_on_it() {
        let named = named();
        let stamps = SourceStamps::new(30, &named);
        let resource = |attributes: Vec<KeyValue>| Resource {
            attributes,
            dropped_attributes_count: 0,
            entity_refs: Vec::new(),
        };
        let of = |attributes: Vec<KeyValue>| stamps.of(Some(&resource(attributes)));
        assert_eq!(of(vec![string_kv(SOURCE_ID_ATTRIBUTE, LONG_SOURCE)]), 90);
        assert_eq!(of(vec![string_kv(SOURCE_ID_ATTRIBUTE, OWN_SOURCE)]), 30);
        assert_eq!(of(vec![bool_kv(SOURCE_ID_ATTRIBUTE, true)]), 30);
        assert_eq!(of(vec![string_kv("service.name", SHORT_SOURCE)]), 30);
        assert_eq!(stamps.of(None), 30);
        assert!(!stamps.is_uniform());
        // Sources that all keep what the key's own source keeps need no lookup.
        let same = [(SHORT_SOURCE.to_owned(), 30)];
        assert!(SourceStamps::new(30, &same).is_uniform());
    }
}

#[test]
fn export_queue_payload_budget_spills_to_disk_and_never_exceeds_cap() {
    let budget = Arc::new(ExportQueuePayloadBudget::new(256));
    let p1 = FramePayload::from_bytes(Bytes::from(vec![b'a'; 128]), Some(&budget));
    let p2 = FramePayload::from_bytes(Bytes::from(vec![b'b'; 128]), Some(&budget));
    let p3 = FramePayload::from_bytes(Bytes::from(vec![b'c'; 64]), Some(&budget));

    assert_eq!(p1.as_inline().map(Bytes::len), Some(128));
    assert_eq!(p2.as_inline().map(Bytes::len), Some(128));
    assert!(p3.is_on_disk(), "third frame must spill to disk once cap is hit");
    assert_eq!(budget.used_bytes(), 256);

    drop(p1);
    assert_eq!(budget.used_bytes(), 128, "dropping an inline payload releases its bytes");

    let p4 = FramePayload::from_bytes(Bytes::from(vec![b'd'; 64]), Some(&budget));
    assert_eq!(p4.as_inline().map(Bytes::len), Some(64));
    assert_eq!(budget.used_bytes(), 192);

    drop(p2);
    drop(p3);
    drop(p4);
    assert_eq!(budget.used_bytes(), 0);
}

#[tokio::test]
async fn export_worker_transparently_reloads_on_disk_frames_from_wal() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("export-queue-disk-spill");
    let mut cfg = test_cfg();
    cfg.endpoint = tinybird_url;
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(50);
    cfg.queue_channel_capacity = 64;

    // Tiny 256-byte RAM cap forces almost all frames to spill to FramePayload::OnDisk.
    let cap = 256u64;
    let pipeline = TelemetryPipeline::new_with_object_store_and_payload_budget(
        cfg,
        Client::new(),
        None,
        true,
        None,
        cap,
    )
    .await
    .unwrap();

    let expected_rows: Vec<String> = (0..12)
        .map(|i| {
            format!(
                r#"{{"body":"spill-row-{i:02}","retention_days":30,"pad":"{}"}}"#,
                "x".repeat(80)
            )
        })
        .collect();
    for row in &expected_rows {
        pipeline
            .accept_rows_to(
                "org_spill",
                "logs".to_owned(),
                vec![row.as_bytes().to_vec()],
                TelemetrySignal::Logs,
                ExportDestination::Tinybird,
                Some(30),
            )
            .await
            .unwrap();
        assert!(
            pipeline.inner.export_queue_payload_budget.used_bytes() <= cap,
            "inline payload bytes must never exceed the configured cap"
        );
    }

    let mut received_lines = Vec::new();
    while received_lines.len() < expected_rows.len() {
        let import = tokio::time::timeout(Duration::from_secs(5), imports.recv())
            .await
            .expect("fake Tinybird should receive all spilled frames")
            .expect("fake Tinybird channel open");
        assert_eq!(import.datasource, "logs");
        for line in import.body.lines() {
            if !line.is_empty() {
                received_lines.push(line.to_owned());
            }
        }
    }
    assert_eq!(received_lines, expected_rows);
    assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
    for _ in 0..200 {
        if pipeline.inner.export_queue_payload_budget.used_bytes() == 0
            && pipeline.inner.org_queue_bytes.is_empty()
        {
            break;
        }
        sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(pipeline.inner.export_queue_payload_budget.used_bytes(), 0);
    assert!(
        pipeline.inner.org_queue_bytes.is_empty(),
        "zero-count org_queue_bytes entries should be pruned"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn replay_committed_frames_spills_to_disk_and_streams_past_channel_capacity() {
    let queue_dir = unique_test_dir("replay-spill-stream");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut seed_cfg = test_cfg();
    seed_cfg.queue_dir = queue_dir.clone();
    seed_cfg.wal_shards = 1;
    seed_cfg.wal_segment_max_bytes = 512;

    let total_frames = 20usize;
    let expected_rows: Vec<String> = (0..total_frames)
        .map(|i| format!(r#"{{"body":"replayed-{i:02}","pad":"{}"}}"#, "y".repeat(90)))
        .collect();
    {
        let wal = ShardedWal::open(&seed_cfg).expect("open seed WAL");
        let lane = lane_index(0, ExportDestination::Tinybird);
        for row in &expected_rows {
            let encoded = EncodedFrame {
                routing_key: 0,
                org_id: "org_replay".to_owned(),
                signal: TelemetrySignal::Logs,
                destination: ExportDestination::Tinybird,
                datasource: "logs".to_owned(),
                retention_days: Some(30),
                row_count: 1,
                payload: Bytes::from(format!("{row}\n")),
            };
            wal.append(lane, &encoded).await.expect("seed append");
        }
        wal.seal_all();
    }

    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let mut boot_cfg = seed_cfg;
    boot_cfg.endpoint = tinybird_url;
    // Strictly smaller than `total_frames` (20) so boot replay MUST stream
    // the overflow in the background without deadlocking startup.
    boot_cfg.queue_channel_capacity = 4;
    boot_cfg.batch_max_wait = Duration::from_millis(5);

    let cap = 256u64;
    let pipeline = tokio::time::timeout(
        Duration::from_secs(5),
        TelemetryPipeline::new_with_object_store_and_payload_budget(
            boot_cfg,
            Client::new(),
            None,
            true,
            None,
            cap,
        ),
    )
    .await
    .expect("startup replay must not deadlock when backlog exceeds channel capacity")
    .unwrap();

    assert!(
        pipeline.inner.export_queue_payload_budget.used_bytes() <= cap,
        "replayed inline payload bytes must stay strictly under the RAM cap"
    );

    let mut received_lines = Vec::new();
    while received_lines.len() < expected_rows.len() {
        let import = tokio::time::timeout(Duration::from_secs(5), imports.recv())
            .await
            .expect("all replayed frames should export")
            .expect("fake Tinybird channel open");
        for line in import.body.lines() {
            if !line.is_empty() {
                received_lines.push(line.to_owned());
            }
        }
    }
    assert_eq!(received_lines, expected_rows);
    assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
    for _ in 0..200 {
        if pipeline.inner.export_queue_payload_budget.used_bytes() == 0
            && pipeline.inner.org_queue_bytes.is_empty()
        {
            break;
        }
        sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(pipeline.inner.export_queue_payload_budget.used_bytes(), 0);
    assert!(pipeline.inner.org_queue_bytes.is_empty());

    drop(std::fs::remove_dir_all(queue_dir));
}

/// A lane whose first segment is readable and whose second is missing, as a failed read
/// would leave it, with the background replay about to stream both.
async fn background_replay_with_unreadable_segment(
    name: &str,
) -> (BackgroundReplay, mpsc::Receiver<QueuedFrame>, PathBuf, PathBuf) {
    let queue_dir = unique_test_dir(name);
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = test_cfg();
    cfg.queue_dir.clone_from(&queue_dir);
    cfg.wal_shards = 1;
    // Every frame overshoots the threshold, so each lands in a segment of its own.
    cfg.wal_segment_max_bytes = 1;
    let lane = lane_index(0, ExportDestination::Tinybird);
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let first = wal.lanes[lane].active_seq.load(Ordering::Acquire);
    for offset in 0..3 {
        wal.append(lane, &wal_test_frame(offset)).await.expect("append");
    }
    wal.seal_all();
    let unreadable = segment_path(&wal.lanes[lane].dir, first + 1);
    std::fs::rename(&unreadable, unreadable.with_extension("away")).unwrap();

    let (sender, receiver) = mpsc::channel(16);
    let replay = BackgroundReplay {
        lane,
        active_seq: wal.lanes[lane].active_seq.load(Ordering::Acquire),
        cursor: SegmentCursor::default(),
        remaining_frames: Vec::new(),
        remaining_segments: vec![first, first + 1, first + 2],
        sender,
        org_queue_bytes: Arc::new(DashMap::new()),
        payload_budget: Arc::new(ExportQueuePayloadBudget::new(u64::MAX)),
        total_replayed: 0,
        replaying: Arc::new(AtomicBool::new(true)),
        shutdown: wal.subscribe_shutdown(),
        read_failures: Arc::new(AtomicUsize::new(0)),
        wal,
    };
    (replay, receiver, unreadable, queue_dir)
}

async fn wait_for_failed_read(failures: &AtomicUsize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while failures.load(Ordering::Acquire) == 0 {
            sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("the unreadable segment is attempted");
}

#[tokio::test]
async fn background_replay_keeps_the_lane_closed_until_a_failed_segment_reads() {
    let (replay, mut frames, unreadable, queue_dir) =
        background_replay_with_unreadable_segment("replay-read-error").await;
    let replaying = Arc::clone(&replay.replaying);
    let failures = Arc::clone(&replay.read_failures);
    let task = tokio::spawn(replay.run());

    let first = frames.recv().await.expect("the readable segment replays");
    wait_for_failed_read(&failures).await;
    assert!(
        frames.try_recv().is_err(),
        "nothing past the unreadable segment may be queued"
    );
    assert!(
        replaying.load(Ordering::Acquire),
        "the lane must refuse live frames while acknowledged ones are unread"
    );

    std::fs::rename(unreadable.with_extension("away"), &unreadable).unwrap();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("the retry reads the segment")
        .unwrap();
    let rest = [
        frames.try_recv().unwrap().segment,
        frames.try_recv().unwrap().segment,
    ];
    assert_eq!(rest, [first.segment + 1, first.segment + 2]);
    assert!(!replaying.load(Ordering::Acquire), "a finished replay opens the lane");
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn shutdown_during_a_failed_replay_read_leaves_the_lane_closed() {
    let (replay, mut frames, _unreadable, queue_dir) =
        background_replay_with_unreadable_segment("replay-read-error-shutdown").await;
    let replaying = Arc::clone(&replay.replaying);
    let wal = Arc::clone(&replay.wal);
    let failures = Arc::clone(&replay.read_failures);
    let task = tokio::spawn(replay.run());
    frames.recv().await.expect("the readable segment replays");
    wait_for_failed_read(&failures).await;

    wal.signal_shutdown();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("shutdown interrupts the retry")
        .unwrap();
    assert!(replaying.load(Ordering::Acquire));
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn export_and_mark_keeps_a_batch_whole_when_gzip_fails() {
    let (tinybird_url, _imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("export-gzip-error-accounting");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;

    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let mut frame = wal_test_frame(0);
    frame.org_id = "org_gzip_err".to_owned();
    frame.payload = Bytes::from_static(b"{\"x\":1}\n");
    wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    let frames = wal.replay(0).await.expect("replay");
    assert_eq!(frames.len(), 1);
    assert!(wal.backlog_bytes() > 0);

    let mut worker = fencing_export_worker(cfg, Arc::clone(&wal));
    worker.fail_gzip = true;
    add_org_queue_bytes(&worker.org_queue_bytes, "org_gzip_err", frames[0].queued_bytes);
    assert_eq!(
        worker
            .org_queue_bytes
            .get("org_gzip_err")
            .unwrap()
            .load(Ordering::Relaxed),
        frames[0].queued_bytes
    );

    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let backlog = wal.backlog_bytes();
    let pass = worker
        .export_and_mark(&frames, &mut progress)
        .await
        .expect("a held batch is not an error");
    let ExportPass::Retry(error) = pass else {
        panic!("a failed gzip must hold the batch, got {pass:?}");
    };
    assert!(error.contains("gzip"), "unexpected error: {error}");
    assert_eq!(wal.backlog_bytes(), backlog, "a held batch is still backlog");

    worker.fail_gzip = false;
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    assert!(worker.org_queue_bytes.is_empty());
    assert_eq!(wal.backlog_bytes(), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_batch_whose_spilled_payload_fails_to_reload_holds_the_lane_until_it_reads() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("export-ondisk-error-accounting");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;

    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let mut frame = wal_test_frame(0);
    frame.org_id = "org_disk_err".to_owned();
    frame.payload = Bytes::from_static(b"{\"x\":2}\n");
    let (seq, _, _) = wal.append(0, &frame).await.expect("append");
    wal.seal_all();

    let zero_budget = Arc::new(ExportQueuePayloadBudget::new(0));
    let frames = wal
        .replay_segment(0, seq, 0, Some(zero_budget))
        .await
        .expect("replay as on-disk");
    assert_eq!(frames.len(), 1);
    assert!(frames[0].payload.is_on_disk());

    let mut later = wal_test_frame(0);
    later.payload = Bytes::from_static(b"{\"x\":3}\n");
    let (later_seq, _, _) = wal.append(0, &later).await.expect("append");
    wal.seal_all();
    let later = wal.replay_segment(0, later_seq, 0, None).await.expect("replay");

    // A directory in the segment's place opens but does not read, as on a disk error.
    let unreadable = segment_path(&wal.lanes[0].dir, seq);
    std::fs::rename(&unreadable, unreadable.with_extension("away")).unwrap();
    std::fs::create_dir(&unreadable).unwrap();

    cfg.batch_max_rows = 1;
    let mut worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let (sender, receiver) = mpsc::channel(4);
    worker.receiver = receiver;
    let (stop, shutdown) = watch::channel(false);
    worker.shutdown = shutdown;
    let org_queue_bytes = Arc::clone(&worker.org_queue_bytes);
    for frame in frames.into_iter().chain(later) {
        add_org_queue_bytes(&org_queue_bytes, &frame.org_id, frame.queued_bytes);
        sender.send(frame).await.expect("queue");
    }
    let running = tokio::spawn(worker.run());

    assert!(
        tokio::time::timeout(Duration::from_millis(400), imports.recv())
            .await
            .is_err(),
        "the next batch would commit the cursor past the unread one"
    );
    assert!(unreadable.with_extension("away").exists());
    assert!(org_queue_bytes.contains_key("org_disk_err"));

    std::fs::remove_dir(&unreadable).unwrap();
    std::fs::rename(unreadable.with_extension("away"), &unreadable).unwrap();
    for expected in ["{\"x\":2}", "{\"x\":3}"] {
        let import = tokio::time::timeout(Duration::from_secs(5), imports.recv())
            .await
            .expect("the lane resumes")
            .expect("fake Tinybird channel open");
        assert_eq!(import.body.trim(), expected);
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while wal.backlog_bytes() > 0 || !org_queue_bytes.is_empty() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("both batches commit");
    stop.send(true).expect("worker listens");
    running.await.expect("worker stops");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn export_batch_exports_distinct_clickhouse_tenants_concurrently() {
    #[derive(Clone)]
    struct BarrierState {
        fast_done: Arc<tokio::sync::Notify>,
        slow_finished: Arc<AtomicBool>,
        fast_finished: Arc<AtomicBool>,
    }

    async fn barrier_clickhouse_handler(
        State(state): State<BarrierState>,
        uri: axum::http::Uri,
        _body: Bytes,
    ) -> StatusCode {
        let query = uri.query().unwrap_or_default();
        if query.contains("org_a_slow") {
            // Blocks until `org_b_fast` completes. With serial export, `org_a_slow`
            // sorts first in BTreeMap and would time out before `org_b_fast` starts.
            let unblocked = tokio::time::timeout(
                Duration::from_secs(2),
                state.fast_done.notified(),
            )
            .await
            .is_ok();
            if unblocked {
                state.slow_finished.store(true, Ordering::SeqCst);
                StatusCode::OK
            } else {
                StatusCode::GATEWAY_TIMEOUT
            }
        } else {
            state.fast_finished.store(true, Ordering::SeqCst);
            state.fast_done.notify_one();
            StatusCode::OK
        }
    }

    let state = BarrierState {
        fast_done: Arc::new(tokio::sync::Notify::new()),
        slow_finished: Arc::new(AtomicBool::new(false)),
        fast_finished: Arc::new(AtomicBool::new(false)),
    };
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/", post(barrier_clickhouse_handler))
        .with_state(state.clone());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("ch-concurrent-groups");
    let mut cfg = test_cfg();
    cfg.endpoint = String::new();
    cfg.token = String::new();
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    // Each tenant submits one row. Flush when both arrive, even if the second
    // WAL write is slow. Keep the timer beyond the test's drain deadline.
    cfg.batch_max_rows = 2;
    cfg.batch_max_wait = Duration::from_secs(30);
    cfg.export_max_attempts = 1;

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline =
        TelemetryPipeline::new_with_clickhouse_validation(cfg, Client::new(), Some(provider), false)
            .await
            .unwrap();

    pipeline
        .accept_logs_to(
            "org_a_slow",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();
    pipeline
        .accept_logs_to(
            "org_b_fast",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();

    assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
    assert!(
        state.fast_finished.load(Ordering::SeqCst),
        "fast tenant must export concurrently"
    );
    assert!(
        state.slow_finished.load(Ordering::SeqCst),
        "slow tenant must unblock once fast tenant completes concurrently"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[test]
fn clickhouse_breaker_deferral_window_is_strictly_below_cooldown() {
    let registry = breaker(2, Duration::from_secs(30));
    // Production defaults (cooldown=30s, queue_max_age=300s): capped at 10s < 30s.
    let prod_window = registry.deferral_window(Duration::from_secs(300));
    assert_eq!(prod_window, Duration::from_secs(10));
    assert!(prod_window < Duration::from_secs(30));

    // Short cooldown (4s): cooldown / 2 = 2s < 4s.
    let short_registry = breaker(2, Duration::from_secs(4));
    assert_eq!(
        short_registry.deferral_window(Duration::from_secs(300)),
        Duration::from_secs(2)
    );

    // Tight queue_max_age (4s): queue_max_age / 4 = 1s.
    assert_eq!(
        registry.deferral_window(Duration::from_secs(4)),
        Duration::from_secs(1)
    );

    // Zero queue_max_age still honors MAX_BREAKER_DEFERRAL (10s) for long cooldowns,
    // while keeping short cooldowns intact for recovery-hold semantics.
    assert_eq!(registry.deferral_window(Duration::ZERO), Duration::from_secs(10));
    let tiny = breaker(2, Duration::from_millis(400));
    assert_eq!(tiny.deferral_window(Duration::ZERO), Duration::from_millis(400));
}

#[test]
fn clickhouse_breaker_marks_deferral_spent_when_deferred_probe_fails() {
    let cooldown = Duration::from_secs(30);
    let registry = breaker(2, cooldown);
    let t0 = Instant::now();
    permit(&registry, t0).fail(t0);
    permit(&registry, t0).fail(t0);

    // A batch that deferred until cooldown elapsed gets the half-open probe
    // with `window_spent = true` and fails; the re-opened breaker must keep
    // `deferral_spent = true` so subsequent batches shed immediately.
    let t1 = t0 + cooldown;
    let probe = match registry.admit("org", "otel_logs", t1, true) {
        Admission::Attempt(p) => p,
        other => panic!("expected half-open probe, got {:?}", seen(&other)),
    };
    assert!(probe.probe.is_some());
    probe.fail_with_deferral(t1, true);

    assert_eq!(
        state(&registry),
        BreakerState::Open {
            opened_at: t1,
            deferral_spent: true,
        }
    );
    assert_eq!(
        check(&registry, t1 + Duration::from_secs(1), false),
        Seen::Shed,
        "later batches must shed immediately instead of stalling another window"
    );
}

#[test]
fn clickhouse_breaker_sheds_persistent_config_faults_and_recovers_after_cooldown() {
    let cooldown = Duration::from_secs(30);
    let registry = breaker(2, cooldown);
    let t0 = Instant::now();

    // Isolated config faults below threshold do not shed yet.
    for _ in 0..(CONFIG_FAULT_THRESHOLD - 1) {
        permit(&registry, t0).fail_config(t0);
        assert_eq!(check(&registry, t0, false), Seen::Attempt);
    }

    // Reaching CONFIG_FAULT_THRESHOLD enters immediate fast-shed cooldown
    // for the broken table only; healthy tables for the same org keep exporting.
    permit(&registry, t0).fail_config(t0);
    assert_eq!(
        check(&registry, t0 + Duration::from_secs(1), false),
        Seen::Shed
    );
    assert_eq!(
        seen(&registry.admit("org", "otel_traces", t0 + Duration::from_secs(1), false)),
        Seen::Attempt,
        "config fault on one datasource must not silence healthy datasources for the same org"
    );
    assert_eq!(
        check(&registry, t0 + Duration::from_secs(29), false),
        Seen::Shed
    );

    // Once cooldown elapses, exactly one probe is admitted while concurrent callers shed.
    let t1 = t0 + cooldown;
    let probe = permit(&registry, t1);
    assert_eq!(
        check(&registry, t1, false),
        Seen::Shed,
        "concurrent callers must shed while the config-fault probe is in flight"
    );

    // If the config fault persists, one failure immediately re-arms shedding.
    probe.fail_config(t1);
    assert_eq!(
        check(&registry, t1 + Duration::from_secs(1), false),
        Seen::Shed
    );

    // When the tenant fixes their config and a later probe succeeds, state clears.
    let t2 = t1 + cooldown;
    permit(&registry, t2).succeed();
    assert!(registry.config_faults.is_empty());
    assert_eq!(check(&registry, t2, false), Seen::Attempt);
}

#[test]
fn clickhouse_breaker_and_org_queue_bytes_prune_idle_and_zero_entries() {
    let cooldown = Duration::from_secs(30);
    let registry = breaker(3, cooldown);
    let t0 = Instant::now();

    // A single transient failure inserts state; a subsequent success prunes it immediately.
    permit(&registry, t0).fail(t0);
    assert_eq!(registry.states.len(), 1);
    permit(&registry, t0).succeed();
    assert!(
        registry.states.is_empty(),
        "succeed() must prune closed zero-failure breaker state"
    );
    assert!(registry.last_activity.is_empty());

    // Idle partial-failure and config-fault entries are pruned after idle_ttl.
    permit(&registry, t0).fail(t0);
    permit(&registry, t0).fail_config(t0);
    assert_eq!(registry.states.len(), 1);
    assert_eq!(registry.config_faults.len(), 1);
    let after_ttl = t0 + registry.idle_ttl() + Duration::from_secs(1);
    registry.prune_idle(after_ttl);
    assert!(registry.states.is_empty());
    assert!(registry.last_activity.is_empty());
    assert!(registry.config_faults.is_empty());

    // org_queue_bytes prunes entries once their counter reaches 0.
    let counters = Arc::new(DashMap::new());
    add_org_queue_bytes(&counters, "org_ephemeral", 1024);
    assert_eq!(counters.len(), 1);
    release_org_queue_bytes(&counters, "org_ephemeral", 512);
    assert_eq!(counters.len(), 1);
    release_org_queue_bytes(&counters, "org_ephemeral", 512);
    assert!(
        counters.is_empty(),
        "zero-count org_queue_bytes entry must be pruned"
    );
}

#[test]
fn clickhouse_url_validation_enforces_https_no_userinfo_no_query_and_public_hosts() {
    let mk = |endpoint: &str, password: &str| ClickHouseTarget {
        endpoint: endpoint.to_owned(),
        user: "ingest".to_owned(),
        password: password.to_owned(),
        database: "maple".to_owned(),
    };

    // Managed mode (!allow_private_endpoints) blocks private literal hosts and
    // rejects passworded http (matching OrgClickHouseSettingsService), while
    // still permitting already-connected public passwordless http endpoints.
    assert!(
        validate_and_build_clickhouse_url(&mk("http://ch.example.com:8123", ""), "SELECT 1", false)
            .is_ok()
    );
    assert!(matches!(
        validate_and_build_clickhouse_url(
            &mk("http://ch.example.com:8123", "secret"),
            "SELECT 1",
            false
        ),
        Err(ClickHouseUrlError::InsecureEndpoint(_))
    ));
    assert!(matches!(
        validate_and_build_clickhouse_url(&mk("https://127.0.0.1:8443", ""), "SELECT 1", false),
        Err(ClickHouseUrlError::BlockedAddress(_))
    ));

    // Self-hosted mode allows passwordless http, but still requires https when passworded.
    assert!(
        validate_and_build_clickhouse_url(&mk("http://127.0.0.1:8123", ""), "SELECT 1", true)
            .is_ok()
    );
    assert!(matches!(
        validate_and_build_clickhouse_url(&mk("http://127.0.0.1:8123", "secret"), "SELECT 1", true),
        Err(ClickHouseUrlError::InsecureEndpoint(_))
    ));

    // Embedded userinfo credentials are rejected in all modes.
    for allow_private in [false, true] {
        assert_eq!(
            validate_and_build_clickhouse_url(
                &mk("https://user:pass@ch.example.com:8443", ""),
                "SELECT 1",
                allow_private,
            ),
            Err(ClickHouseUrlError::UrlCredentialsForbidden)
        );
        assert_eq!(
            validate_and_build_clickhouse_url(
                &mk("https://user@ch.example.com:8443", ""),
                "SELECT 1",
                allow_private,
            ),
            Err(ClickHouseUrlError::UrlCredentialsForbidden)
        );
        // Unexpected pre-existing query parameters are rejected in all modes.
        assert_eq!(
            validate_and_build_clickhouse_url(
                &mk("https://ch.example.com:8443/?user=default", ""),
                "SELECT 1",
                allow_private,
            ),
            Err(ClickHouseUrlError::UnexpectedQueryParams)
        );
        // Non-http(s) schemes are rejected.
        assert!(matches!(
            validate_and_build_clickhouse_url(
                &mk("ftp://ch.example.com:21", ""),
                "SELECT 1",
                allow_private,
            ),
            Err(ClickHouseUrlError::InvalidUrl(_))
        ));
    }

    // Valid HTTPS URL strips fragments and appends only the expected ClickHouse params.
    let built = validate_and_build_clickhouse_url(
        &mk("https://ch.example.com:8443/#ignored", "secret"),
        "INSERT INTO logs FORMAT JSONEachRow",
        false,
    )
    .expect("valid https endpoint");
    assert!(built.fragment().is_none());
    let params: BTreeMap<String, String> = built.query_pairs().into_owned().collect();
    assert_eq!(params.get("database").map(String::as_str), Some("maple"));
    assert_eq!(params.get("async_insert").map(String::as_str), Some("1"));
    assert_eq!(
        params.get("wait_for_async_insert").map(String::as_str),
        Some("1")
    );
    assert_eq!(
        params
            .get("input_format_skip_unknown_fields")
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(
        params.get("date_time_input_format").map(String::as_str),
        Some("best_effort")
    );
    assert_eq!(
        params.get("query").map(String::as_str),
        Some("INSERT INTO logs FORMAT JSONEachRow")
    );
}

#[test]
fn audit_trail_keeps_full_retry_budget_when_throttled() {
    assert_eq!(
        tinybird_attempt_budget_for_signal(20, true, false),
        TINYBIRD_THROTTLE_MAX_ATTEMPTS
    );
    assert_eq!(
        tinybird_attempt_budget_for_signal(20, true, true),
        20,
        "AuditTrail must not be truncated to the short throttle cap"
    );
    assert_eq!(tinybird_attempt_budget_for_signal(3, true, true), 3);
}

#[tokio::test]
async fn exhausted_audit_trail_and_telemetry_batches_quarantine_to_s3_dlq() {
    async fn always_429_handler(
        State(count): State<Arc<AtomicUsize>>,
        _body: Bytes,
    ) -> StatusCode {
        count.fetch_add(1, Ordering::SeqCst);
        StatusCode::TOO_MANY_REQUESTS
    }

    let tb_attempts = Arc::new(AtomicUsize::new(0));
    let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let tb_addr = tb_listener.local_addr().unwrap();
    let tb_app = Router::new()
        .route("/v0/events", post(always_429_handler))
        .with_state(Arc::clone(&tb_attempts));
    tokio::spawn(async move {
        axum::serve(tb_listener, tb_app).await.unwrap();
    });

    let ch_attempts = Arc::new(AtomicUsize::new(0));
    let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let ch_addr = ch_listener.local_addr().unwrap();
    let ch_app = Router::new()
        .route("/", post(counting_failing_clickhouse_handler))
        .with_state(Arc::clone(&ch_attempts));
    tokio::spawn(async move {
        axum::serve(ch_listener, ch_app).await.unwrap();
    });

    let (s3_endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
    let store = test_wal_store(&s3_endpoint);

    let queue_dir = unique_test_dir("dlq-quarantine");
    let mut cfg = test_cfg();
    cfg.endpoint = format!("http://{tb_addr}");
    cfg.queue_dir = queue_dir.clone();
    cfg.wal_shards = 1;
    cfg.batch_max_wait = Duration::from_millis(1);
    cfg.export_max_attempts = 2;
    cfg.clickhouse_breaker = ClickHouseBreakerConfig {
        failure_threshold: 0,
        cooldown: Duration::from_secs(30),
    };

    let provider = Arc::new(StaticClickHouseTargetProvider {
        target: ClickHouseTarget {
            endpoint: format!("http://{ch_addr}"),
            user: "ingest".to_owned(),
            password: String::new(),
            database: "maple".to_owned(),
        },
    });
    let pipeline = TelemetryPipeline::new_with_object_store(
        cfg,
        Client::new(),
        Some(provider),
        true,
        Some(store),
    )
    .await
    .unwrap();

    let audit_row = r#"{"event_id":"evt-1","action":"role.changed"}"#;
    pipeline
        .accept_rows_to(
            "org_audit",
            "audit_trail_events".to_owned(),
            vec![audit_row.as_bytes().to_vec()],
            TelemetrySignal::AuditTrail,
            ExportDestination::Tinybird,
            None,
        )
        .await
        .unwrap();
    pipeline
        .accept_logs_to(
            "org_ch_outage",
            &populated_log_request(),
            ExportDestination::ClickHouse,
        )
        .await
        .unwrap();

    assert_eq!(pipeline.drain_wal(Duration::from_secs(10)).await, 0);
    assert_eq!(tb_attempts.load(Ordering::SeqCst), 2);
    assert_eq!(ch_attempts.load(Ordering::SeqCst), 2);

    let keys = bucket.keys();
    let audit_dlq = keys
        .iter()
        .find(|key| {
            key.starts_with("wal/v1/dlq/audit_trail/shard-000-tinybird/")
                && key.ends_with(".ndjson")
        })
        .unwrap_or_else(|| panic!("expected Tinybird AuditTrail DLQ object, got: {keys:?}"));
    let audit_bytes = bucket.get(audit_dlq).expect("audit DLQ bytes");
    assert_eq!(
        std::str::from_utf8(&audit_bytes).unwrap().trim(),
        audit_row,
        "AuditTrail DLQ object must hold the exact uncompressed NDJSON payload"
    );

    let ch_dlq = keys
        .iter()
        .find(|key| {
            key.starts_with("wal/v1/dlq/logs/shard-000-clickhouse/")
                && key.ends_with(".ndjson")
        })
        .unwrap_or_else(|| panic!("expected ClickHouse DLQ object, got: {keys:?}"));
    let ch_bytes = bucket.get(ch_dlq).expect("ClickHouse DLQ bytes");
    assert!(
        std::str::from_utf8(&ch_bytes)
            .unwrap()
            .contains("billing-logger"),
        "ClickHouse DLQ object must hold the uncompressed NDJSON rows"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn distinct_groups_in_one_batch_export_concurrently() {
    async fn barrier_handler(
        State(barrier): State<Arc<tokio::sync::Barrier>>,
        _body: Bytes,
    ) -> StatusCode {
        // Only succeeds if all 3 distinct datasource groups are in flight at once.
        if tokio::time::timeout(Duration::from_secs(2), barrier.wait())
            .await
            .is_err()
        {
            return StatusCode::GATEWAY_TIMEOUT;
        }
        StatusCode::ACCEPTED
    }

    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(barrier_handler))
        .with_state(Arc::clone(&barrier));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("concurrent-group-export");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = format!("http://{addr}");

    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    for datasource in ["otel_traces", "otel_logs", "otel_metrics_sum"] {
        let mut frame = wal_test_frame(0);
        frame.datasource = datasource.to_owned();
        frame.payload = Bytes::from_static(b"{\"k\":1}\n");
        wal.append(0, &frame).await.expect("append");
    }
    wal.seal_all();
    let frames = wal.replay(0).await.expect("replay");
    assert_eq!(frames.len(), 3);

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let result = worker
        .export_and_mark(&frames, &mut progress)
        .await
        .expect("3 distinct groups in one batch must run concurrently and pass the barrier");
    assert_eq!(result, ExportPass::Done);
    assert!(progress.acked.iter().all(|done| *done));

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn spill_reload_error_in_one_group_still_delivers_healthy_groups_in_batch() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("spill-reload-preserves-healthy-group");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;

    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let mut broken = wal_test_frame(0);
    broken.org_id = "org_broken".to_owned();
    broken.datasource = "otel_logs".to_owned();
    broken.payload = Bytes::from_static(b"{\"msg\":\"broken\"}\n");
    let (broken_seq, _, _) = wal.append(0, &broken).await.expect("append broken");
    wal.seal_all();

    let mut healthy = wal_test_frame(0);
    healthy.org_id = "org_healthy".to_owned();
    healthy.datasource = "otel_traces".to_owned();
    healthy.payload = Bytes::from_static(b"{\"msg\":\"healthy\"}\n");
    let (healthy_seq, _, _) = wal.append(0, &healthy).await.expect("append healthy");
    wal.seal_all();

    let zero_budget = Arc::new(ExportQueuePayloadBudget::new(0));
    let mut frames = wal
        .replay_segment(0, broken_seq, 0, Some(zero_budget))
        .await
        .expect("replay broken as on-disk");
    let mut healthy_frames = wal
        .replay_segment(0, healthy_seq, 0, None)
        .await
        .expect("replay healthy inline");
    frames.append(&mut healthy_frames);
    assert_eq!(frames.len(), 2);
    assert!(frames[0].payload.is_on_disk());
    assert!(!frames[1].payload.is_on_disk());

    // The first group's spilled segment stops reading while the second group stays readable.
    let broken_path = segment_path(&wal.lanes[0].dir, broken_seq);
    std::fs::remove_file(&broken_path).unwrap();
    std::fs::create_dir(&broken_path).unwrap();

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    for frame in &frames {
        add_org_queue_bytes(&worker.org_queue_bytes, &frame.org_id, frame.queued_bytes);
    }

    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let result = worker.export_and_mark(&frames, &mut progress).await;
    assert!(
        matches!(result, Ok(ExportPass::Retry(_))),
        "the unread group is held, got {result:?}"
    );
    assert!(!progress.acked[0]);
    assert!(
        progress.acked[1],
        "healthy group in the same batch must still be exported and acknowledged"
    );
    let delivered = tokio::time::timeout(Duration::from_secs(2), imports.recv())
        .await
        .expect("healthy group must be delivered to Tinybird")
        .expect("fake Tinybird channel open");
    assert!(delivered.body.contains("healthy"));
    assert!(wal.backlog_bytes() > 0, "the held batch is still backlog");

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_corrupt_spilled_frame_is_counted_lost_and_does_not_block_its_lane() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("spill-reload-corrupt");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let mut frame = wal_test_frame(0);
    frame.payload = Bytes::from_static(b"{\"x\":\"corrupt\"}\n");
    let (seq, _, end) = wal.append(0, &frame).await.expect("append");
    frame.payload = Bytes::from_static(b"{\"x\":\"intact\"}\n");
    wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    let frames = wal
        .replay_segment(0, seq, 0, Some(Arc::new(ExportQueuePayloadBudget::new(0))))
        .await
        .expect("replay as on-disk");
    assert_eq!(frames.len(), 2);

    let path = segment_path(&wal.lanes[0].dir, seq);
    let mut bytes = std::fs::read(&path).unwrap();
    bytes[usize::try_from(end).unwrap() - 4] ^= 0xff;
    std::fs::write(&path, bytes).unwrap();

    let lost = metrics::data_loss_count("wal_corrupt");
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    assert_eq!(imports.recv().await.unwrap().body, "{\"x\":\"intact\"}\n");
    assert_eq!(metrics::data_loss_count("wal_corrupt"), lost + 1);
    assert_eq!(wal.backlog_bytes(), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

/// Two spilled frames of one export group, each in a segment of its own.
async fn two_spilled_segments(wal: &ShardedWal) -> (u64, Vec<QueuedFrame>) {
    let mut frames = Vec::new();
    let mut first = None;
    for body in ["{\"x\":\"first\"}\n", "{\"x\":\"second\"}\n"] {
        let mut frame = wal_test_frame(0);
        frame.payload = Bytes::from_static(body.as_bytes());
        let (seq, _, _) = wal.append(0, &frame).await.expect("append");
        wal.seal_all();
        first.get_or_insert(seq);
        let budget = Some(Arc::new(ExportQueuePayloadBudget::new(0)));
        frames.extend(wal.replay_segment(0, seq, 0, budget).await.expect("replay"));
    }
    assert!(frames.iter().all(|frame| frame.payload.is_on_disk()));
    (first.unwrap(), frames)
}

#[tokio::test]
async fn a_missing_spilled_segment_is_counted_lost_and_does_not_block_its_lane() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("spill-reload-missing");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let (gone, frames) = two_spilled_segments(&wal).await;
    std::fs::remove_file(segment_path(&wal.lanes[0].dir, gone)).unwrap();

    let lost = metrics::data_loss_count("wal_missing");
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    assert_eq!(imports.recv().await.unwrap().body, "{\"x\":\"second\"}\n");
    assert_eq!(metrics::data_loss_count("wal_missing"), lost + 1);
    assert_eq!(wal.backlog_bytes(), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_missing_spilled_segment_is_read_from_its_uploaded_copy() {
    reads_the_uploaded_copy_of("spill-reload-uploaded", |path| {
        std::fs::remove_file(path).unwrap();
    })
    .await;
}

#[tokio::test]
async fn a_corrupt_spilled_segment_is_read_from_its_uploaded_copy() {
    reads_the_uploaded_copy_of("spill-reload-uploaded-corrupt", |path| {
        let mut bytes = std::fs::read(path).unwrap();
        // Inside the payload of the segment's one frame, before its trailing checksum.
        let at = bytes.windows(5).position(|part| part == b"first").unwrap();
        bytes[at] ^= 0xff;
        std::fs::write(path, bytes).unwrap();
    })
    .await;
}

/// Exports two spilled segments after `damage` to the first one's file, once it has shipped.
async fn reads_the_uploaded_copy_of(name: &str, damage: impl FnOnce(&std::path::Path)) {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir(name);
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;
    let (endpoint, _bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    wal.attach_object_store(&store);
    let (gone, frames) = two_spilled_segments(&wal).await;
    let lane_key = wal.lanes[0].lane_key.clone();
    wait_for("the segment to ship", || store.is_confirmed_uploaded(&lane_key, gone)).await;
    damage(&segment_path(&wal.lanes[0].dir, gone));

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    assert_eq!(
        imports.recv().await.unwrap().body,
        "{\"x\":\"first\"}\n{\"x\":\"second\"}\n"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_missing_segment_keeps_its_uploaded_copy_until_its_last_batch() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("spill-reload-two-batches");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;
    let (endpoint, _bucket) = fake_s3::spawn("maple-wal-test").await;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let store = test_wal_store(&endpoint);
    store.heartbeat().await.expect("heartbeat");
    wal.attach_object_store(&store);

    let mut segment = 0;
    for body in ["{\"x\":\"first\"}\n", "{\"x\":\"second\"}\n"] {
        let mut frame = wal_test_frame(0);
        frame.payload = Bytes::from_static(body.as_bytes());
        (segment, _, _) = wal.append(0, &frame).await.expect("append");
    }
    wal.seal_all();
    let budget = Some(Arc::new(ExportQueuePayloadBudget::new(0)));
    let frames = wal.replay_segment(0, segment, 0, budget).await.expect("replay");
    assert_eq!(frames.len(), 2);
    let lane = &wal.lanes[0];
    let lane_key = lane.lane_key.clone();
    wait_for("the segment to ship", || store.is_confirmed_uploaded(&lane_key, segment)).await;
    let held = lane.live_bytes.load(Ordering::Relaxed);
    std::fs::remove_file(segment_path(&lane.dir, segment)).unwrap();

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    for (index, body) in ["{\"x\":\"first\"}\n", "{\"x\":\"second\"}\n"].into_iter().enumerate() {
        let mut progress = BatchProgress::from(vec![false]);
        let pass = worker.export_and_mark(&frames[index..=index], &mut progress).await;
        assert_eq!(pass, Ok(ExportPass::Done));
        assert_eq!(imports.recv().await.unwrap().body, body);
        if index == 0 {
            // Time for the shipper to act on an `Exported` event, were one sent.
            sleep(Duration::from_millis(200)).await;
            assert!(store.is_confirmed_uploaded(&lane_key, segment));
        }
    }
    assert_eq!(wal.backlog_bytes(), 0);
    assert!(held > 0);
    assert_eq!(wal.lanes[0].live_bytes.load(Ordering::Relaxed), 0);

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_failed_read_still_sends_the_healthy_frames_of_its_group_once() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("spill-reload-partial-group");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let (broken, frames) = two_spilled_segments(&wal).await;
    let path = segment_path(&wal.lanes[0].dir, broken);
    std::fs::rename(&path, path.with_extension("away")).unwrap();
    std::fs::create_dir(&path).unwrap();

    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert!(matches!(pass, Ok(ExportPass::Retry(_))), "{pass:?}");
    assert_eq!(progress.acked, [false, true]);
    assert_eq!(imports.recv().await.unwrap().body, "{\"x\":\"second\"}\n");

    std::fs::remove_dir(&path).unwrap();
    std::fs::rename(path.with_extension("away"), &path).unwrap();
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    assert_eq!(imports.recv().await.unwrap().body, "{\"x\":\"first\"}\n");

    drop(std::fs::remove_dir_all(queue_dir));
}

/// One trace row per day from `first` on, `days` of them.
fn daily_trace_rows(first: u32, days: u32) -> Bytes {
    let start = chrono::NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    (first..first + days)
        .map(|day| {
            let date = start + chrono::Days::new(u64::from(day));
            format!("{{\"span_name\":\"d{day}\",\"start_time\":\"{date} 10:00:00.000000000\"}}\n")
        })
        .collect::<String>()
        .into()
}

fn start_dates(body: &str) -> std::collections::BTreeSet<String> {
    body.lines()
        .map(|line| {
            let row: Value = serde_json::from_str(line).unwrap();
            row["start_time"].as_str().unwrap()[..10].to_owned()
        })
        .collect()
}

#[tokio::test]
async fn an_insert_never_touches_more_days_than_tinybird_takes() {
    let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
    let queue_dir = unique_test_dir("export-day-split");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 1024 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = tinybird_url;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    // Two frames share days, one adds more than fit beside them, and one alone has too many.
    for (first, days) in [(0, 20), (10, 20), (100, 25), (200, 70), (200, 1)] {
        let mut frame = wal_test_frame(0);
        frame.payload = daily_trace_rows(first, days);
        frame.row_count = days as usize;
        wal.append(0, &frame).await.expect("append");
    }
    wal.seal_all();
    let frames = wal.replay(0).await.expect("replay");
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; frames.len()]);
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    assert_eq!(wal.backlog_bytes(), 0);

    let mut inserts = Vec::new();
    while let Ok(import) = imports.try_recv() {
        inserts.push((import.body.lines().count(), start_dates(&import.body).len()));
    }
    assert_eq!(
        inserts,
        [(40, 30), (25, 25), (30, 30), (30, 30), (10, 10), (1, 1)],
        "(rows, days) of each insert"
    );
    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_resumed_pass_does_not_resend_the_day_splits_already_accepted() {
    // Accepts the first insert, throttles the rest until told otherwise.
    async fn handler(
        State((tx, open)): State<(mpsc::UnboundedSender<String>, Arc<AtomicBool>)>,
        body: Bytes,
    ) -> StatusCode {
        let body = gunzip_text(&body);
        if body.contains("\"d0\"") || open.load(Ordering::SeqCst) {
            drop(tx.send(body));
            return StatusCode::ACCEPTED;
        }
        StatusCode::SERVICE_UNAVAILABLE
    }
    let (tx, mut imports) = mpsc::unbounded_channel();
    let open = Arc::new(AtomicBool::new(false));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/v0/events", post(handler))
        .with_state((tx, Arc::clone(&open)));
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let queue_dir = unique_test_dir("export-day-split-resume");
    std::fs::create_dir_all(&queue_dir).unwrap();
    let mut cfg = segmented_cfg(queue_dir.clone(), 1024 * 1024, WAL_SEGMENT_MAX_BYTES);
    cfg.endpoint = format!("http://{addr}");
    cfg.export_max_attempts = u32::MAX;
    let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
    let mut frame = wal_test_frame(0);
    frame.payload = daily_trace_rows(0, 45);
    frame.row_count = 45;
    wal.append(0, &frame).await.expect("append");
    wal.seal_all();
    let frames = wal.replay(0).await.expect("replay");
    let worker = fencing_export_worker(cfg, Arc::clone(&wal));
    let mut progress = BatchProgress::from(vec![false; 1]);

    // Cut off mid-export, as the upload fence does.
    let cut = tokio::time::timeout(
        Duration::from_millis(500),
        worker.export_and_mark(&frames, &mut progress),
    )
    .await;
    assert!(cut.is_err());
    assert!(!progress.acked[0], "half a frame is not an exported frame");

    open.store(true, Ordering::SeqCst);
    let pass = worker.export_and_mark(&frames, &mut progress).await;
    assert_eq!(pass, Ok(ExportPass::Done));
    let mut sizes = Vec::new();
    while let Ok(body) = imports.try_recv() {
        sizes.push(body.lines().count());
    }
    assert_eq!(sizes, [30, 15], "each part is accepted once");
    drop(std::fs::remove_dir_all(queue_dir));
}
