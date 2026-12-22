use super::*;
use maple_ingest::clickhouse_insert_mappings::SCHEMA_VERSION as CLICKHOUSE_SCHEMA_VERSION;
use maple_ingest::decode_budget::DecodeReservation;
use maple_ingest::metrics;
use maple_ingest::row_budget::RowEstimate;
use maple_ingest::telemetry::{ExportDestination, RowSource};
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::metrics::v1::metric;
use tracing::Instrument;

use crate::admission::KeyAdmission;
use crate::config::{batch_was_stored, uses_forward_path_for, uses_native_pipeline_for};
use crate::delivery::{
    admit_rows, process_error_kind, record_managed_stored_bytes, record_stored_bytes, Received,
    RowStage,
};
use crate::enrichment::{ClaimOutcome, Retained};
use crate::grpc::accept_grpc_decoded;
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::tests::profile_exports::profiles_test_state;
use crate::{PROFILES_FEATURE_ID, SENTINEL_ORG_ID};

#[test]
fn pipeline_failures_carry_distinct_tags_and_retry_semantics() {
    let queue = api_error_from_pipeline(&PipelineError::QueueUnavailable("wal closed".into()));
    let encode = api_error_from_pipeline(&PipelineError::Encode("bad row".into()));

    // One is worth retrying and the other never is: the statuses say so, where the
    // single "Telemetry backend unavailable" string said neither.
    assert_eq!(queue.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(encode.status, StatusCode::BAD_REQUEST);
    assert_ne!(queue.kind.tag, encode.kind.tag);
    assert!(queue.kind.retryable);
    assert!(!encode.kind.retryable);
    assert_eq!(encode.kind.recovery, "contact_support");

    // The cause survives on the span even though it is off the wire.
    assert!(queue.reason().contains("wal closed"));
}

#[test]
fn pipeline_error_kinds_match_the_pipeline_vocabulary() {
    for error in [
        PipelineError::Throttled("x"),
        PipelineError::Backpressure("x"),
        PipelineError::QueueUnavailable("x".into()),
        PipelineError::Encode("x".into()),
    ] {
        assert_eq!(api_error_from_pipeline(&error).error_kind(), error.kind());
    }
}

#[test]
fn api_error_from_pipeline_maps_variants_to_status() {
    // Transient queue conditions are retryable → 429 (classified Ok via
    // otel_status_for_rejection, so a stalled BYO-ClickHouse target backing
    // the lane up does not flood the error dashboards as "Unknown Error").
    assert_eq!(
        api_error_from_pipeline(&PipelineError::Throttled("x")).status,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        api_error_from_pipeline(&PipelineError::Backpressure("x")).status,
        StatusCode::TOO_MANY_REQUESTS
    );
    // A backend failure worth resending stays 503 (Error), labeled via the span's
    // otel.status_description rather than surfacing as "Unknown Error".
    assert_eq!(
        api_error_from_pipeline(&PipelineError::QueueUnavailable("x".into())).status,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // Permanent, so a 400 an exporter does not resend; its span is still an Error.
    assert_eq!(
        api_error_from_pipeline(&PipelineError::Encode("x".into())).status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(otel_status_for_rejection(400, "encode"), "Error");
    assert_eq!(otel_status_for_rejection(429, "forward"), "Ok");
    assert_eq!(otel_status_for_rejection(503, "forward"), "Error");
}

#[test]
fn clickhouse_destination_uses_native_pipeline_even_in_forward_mode() {
    assert!(uses_native_pipeline_for(
        WriteMode::Forward,
        ExportDestination::ClickHouse
    ));
    assert!(!uses_forward_path_for(
        WriteMode::Forward,
        ExportDestination::ClickHouse
    ));
}

#[test]
fn tinybird_destination_keeps_forward_mode_on_forward_path() {
    assert!(!uses_native_pipeline_for(
        WriteMode::Forward,
        ExportDestination::Tinybird
    ));
    assert!(uses_forward_path_for(
        WriteMode::Forward,
        ExportDestination::Tinybird
    ));
}

#[test]
fn clickhouse_destination_is_terminal_in_dual_mode() {
    assert!(uses_native_pipeline_for(
        WriteMode::Dual,
        ExportDestination::ClickHouse
    ));
    assert!(!uses_forward_path_for(
        WriteMode::Dual,
        ExportDestination::ClickHouse
    ));
}

#[test]
fn a_refused_relay_still_counts_when_the_native_pipeline_took_the_batch() {
    let refused = false;
    assert!(!batch_was_stored(
        refused,
        WriteMode::Forward,
        ExportDestination::Tinybird
    ));
    assert!(batch_was_stored(
        refused,
        WriteMode::Dual,
        ExportDestination::Tinybird
    ));
    assert!(batch_was_stored(
        true,
        WriteMode::Forward,
        ExportDestination::Tinybird
    ));
}

// Storage is billed only for what Maple stores: never the sentinel org, never an org's own
// ClickHouse, and nothing where ingest is not billed.
#[tokio::test]
async fn stored_bytes_skip_the_sentinel_org_and_own_clickhouse() {
    let queue_dir = unique_main_test_dir("storage-ledger-skips");
    let store = private_key_store("maple_sk_test_ledger_skips", "org_real", false);
    let (state, _imports) = profiles_test_state(store, queue_dir.clone()).await;
    let shares = [(30_u16, 1_usize)];
    record_stored_bytes(&state, &test_key(), "logs", &shares, 10);
    assert_eq!(state.storage_ledger.take(), Vec::new(), "ingest is not billed here");

    let (state, _rx) = with_fake_autumn(state).await;
    let sentinel = ResolvedIngestKey {
        org_id: SENTINEL_ORG_ID.to_owned(),
        ..test_key()
    };
    let own_clickhouse = ResolvedIngestKey {
        clickhouse_ready: true,
        ..test_key()
    };
    record_stored_bytes(&state, &sentinel, "logs", &shares, 10);
    record_stored_bytes(&state, &own_clickhouse, "logs", &shares, 10);
    assert_eq!(state.storage_ledger.take(), Vec::new());
    record_stored_bytes(&state, &test_key(), "logs", &shares, 10);
    let rows = state.storage_ledger.take();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].org_id.as_str(), rows[0].bytes), ("org_real", 10));
    // Profiles stay in Maple's storage for an org on its own ClickHouse, so they are billed.
    record_managed_stored_bytes(&state, &own_clickhouse, PROFILES_FEATURE_ID, &shares, 10);
    assert_eq!(state.storage_ledger.take().len(), 1);
    drop(std::fs::remove_dir_all(&queue_dir));
}

// A store that keeps failing loses nothing: the rows wait, however many flushes fail.
#[tokio::test]
async fn a_failing_store_keeps_the_storage_ledger_rows() {
    let store = FakeKeyStore::default();
    store.storage_ledger_errors.store(true, Ordering::Relaxed);
    let sink = StorageLedgerSink::default();
    sink.record("org_a", "logs", 30, 10, 1_764_072_000_000);
    for _ in 0..40 {
        assert_eq!(sink.flush(&store).await, 0);
    }
    assert_eq!(*store.storage_ledger.lock().unwrap(), Vec::new());

    store.storage_ledger_errors.store(false, Ordering::Relaxed);
    sink.flush(&store).await;
    let written = store.storage_ledger.lock().unwrap().clone();
    assert_eq!(written.len(), 1);
    assert_eq!(written[0].bytes, 10);
}

// A write that may have committed is not retried: the upsert adds, so it could bill twice.
#[tokio::test]
async fn a_write_that_may_have_committed_is_not_retried() {
    let store = FakeKeyStore::default();
    store.storage_ledger_unconfirmed.store(true, Ordering::Relaxed);
    let sink = StorageLedgerSink::default();
    sink.record("org_a", "logs", 30, 10, 1_764_072_000_000);
    sink.flush(&store).await;

    store.storage_ledger_unconfirmed.store(false, Ordering::Relaxed);
    sink.flush(&store).await;
    assert_eq!(*store.storage_ledger.lock().unwrap(), Vec::new());
}

const SHARED_STRING: usize = 64 * 1024;

/// `points` empty data points under one metric with a long description: a few
/// hundred bytes compressed, and the description again on every row.
fn repeated_description(points: usize) -> ExportMetricsServiceRequest {
    use opentelemetry_proto::tonic::metrics::v1::{
        Gauge, Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics,
    };
    ExportMetricsServiceRequest {
        resource_metrics: vec![ResourceMetrics {
            scope_metrics: vec![ScopeMetrics {
                metrics: vec![Metric {
                    name: "m".to_owned(),
                    description: "d".repeat(SHARED_STRING),
                    data: Some(metric::Data::Gauge(Gauge {
                        data_points: vec![NumberDataPoint::default(); points],
                    })),
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
}

/// `spans` empty spans under a resource with one long attribute.
fn repeated_resource_attribute(spans: usize) -> ExportTraceServiceRequest {
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span as OtlpSpan};
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                attributes: vec![KeyValue {
                    key: "process.command_line".to_owned(),
                    key_strindex: 0,
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue("c".repeat(SHARED_STRING))),
                    }),
                }],
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            scope_spans: vec![ScopeSpans {
                spans: vec![OtlpSpan::default(); spans],
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
}

/// `records` empty log records under a scope with a long name.
fn repeated_scope_name(records: usize) -> ExportLogsServiceRequest {
    let mut request = test_log_request("");
    let scope_logs = &mut request.resource_logs[0].scope_logs[0];
    scope_logs.scope = Some(InstrumentationScope {
        name: "s".repeat(SHARED_STRING),
        ..Default::default()
    });
    scope_logs.log_records = vec![LogRecord::default(); records];
    request
}

/// Sends `points` empty data points under a long description, as protobuf.
async fn send_repeated_description(
    state: &AppState,
    raw_key: &str,
    points: usize,
) -> Result<(Response, usize, String, usize), (ApiError, &'static str)> {
    handle_signal_inner(
        state,
        &test_headers(raw_key),
        Bytes::from(repeated_description(points).encode_to_vec()),
        Ingress::Otlp(Signal::Metrics),
    )
    .await
}

/// Each signal's request that repeats one shared string on thousands of rows.
fn repeating_requests() -> [(Signal, Vec<u8>); 3] {
    [
        (Signal::Metrics, repeated_description(8_000).encode_to_vec()),
        (
            Signal::Traces,
            repeated_resource_attribute(8_000).encode_to_vec(),
        ),
        (Signal::Logs, repeated_scope_name(8_000).encode_to_vec()),
    ]
}

#[tokio::test]
async fn a_request_that_repeats_a_shared_string_is_refused_before_anything_is_stored() {
    let queue_dir = unique_main_test_dir("row-expansion");
    let raw_key = "maple_sk_test_row_expansion";
    let (state, mut imports) =
        native_test_state(raw_key, "org_row_expansion", &queue_dir).await;
    let pipeline = state.telemetry_pipeline.clone().unwrap();
    let counted = metrics::data_loss_count("row_expansion");

    for (signal, protobuf) in repeating_requests() {
        let body = gzip_bytes(&protobuf);
        assert!(body.len() < 2 * 1024, "{}: tiny on the wire", signal.path());
        let (error, error_kind) =
            handle_signal_inner(&state, &gzip_headers(raw_key), body, Ingress::Otlp(signal))
                .await
                .expect_err(signal.path());
        // The same refusal whichever signal carries the repeated string.
        assert_eq!(
            error.status,
            StatusCode::PAYLOAD_TOO_LARGE,
            "{}",
            signal.path()
        );
        assert_eq!(
            error.kind.tag,
            "@maple/ingest/RowExpansion",
            "{}",
            signal.path()
        );
        assert_eq!(error_kind, "row_expansion", "{}", signal.path());
        assert_eq!(
            pipeline.wal_backlog_bytes(),
            0,
            "{}: no row committed",
            signal.path()
        );
        assert_eq!(state.decode_memory.reserved_bytes(), 0, "{}", signal.path());
    }
    assert!(
        metrics::data_loss_count("row_expansion") >= counted + 3,
        "each refusal is counted as lost data"
    );
    assert!(nothing_is_exported(&mut imports).await);

    // Over gRPC the refusal is one an exporter does not retry.
    let status = accept_grpc_decoded(
        &state,
        Signal::Metrics,
        DecodedPayload::Metrics(repeated_description(8_000)),
        &state
            .resolver
            .resolve_ingest_key(raw_key)
            .await
            .unwrap()
            .unwrap(),
        KeyAdmission::Ingest,
        Received::unbudgeted(repeated_description(8_000).encoded_len()),
        &ClaimOutcome::default(),
        None,
    )
    .await
    .expect_err("refused over gRPC too");
    assert_eq!(status.code(), tonic::Code::InvalidArgument);
    assert_eq!(pipeline.wal_backlog_bytes(), 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_request_that_repeats_a_shared_string_is_not_forwarded() {
    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("row-expansion-forward");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_row_expansion_forward";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_row_expansion_forward".to_owned(),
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

    let (error, error_kind) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(repeated_scope_name(8_000).encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect_err("the collector would store the same rows");
    assert_eq!(
        (error.status, error_kind),
        (StatusCode::PAYLOAD_TOO_LARGE, "row_expansion")
    );
    assert!(
        forward_rx.try_recv().is_err(),
        "nothing refused is forwarded"
    );
    assert_eq!(state.decode_memory.reserved_bytes(), 0);

    // The same records without the long scope name are forwarded as ever.
    let mut ordinary = repeated_scope_name(8_000);
    ordinary.resource_logs[0].scope_logs[0].scope = None;
    let body = ordinary.encode_to_vec();
    let (response, item_count, _, metered) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(body.clone()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("an ordinary batch is forwarded");
    assert_eq!(
        (response.status(), item_count, metered),
        (StatusCode::OK, 8_000, body.len())
    );
    assert!(
        forward_rx.try_recv().is_ok(),
        "the batch reached the collector"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn the_row_expansion_ceiling_is_a_setting() {
    let queue_dir = unique_main_test_dir("row-expansion-setting");
    let raw_key = "maple_sk_test_row_expansion_setting";
    let (mut state, mut imports) =
        native_test_state(raw_key, "org_row_expansion_setting", &queue_dir).await;
    // 500 rows of a 64 KiB description: about 480 times the request's size.
    let body_len = repeated_description(500).encoded_len();

    state.config.max_row_expansion = 400;
    let (error, error_kind) = send_repeated_description(&state, raw_key, 500)
        .await
        .expect_err("past the ceiling");
    assert_eq!(
        (error.status, error_kind),
        (StatusCode::PAYLOAD_TOO_LARGE, "row_expansion")
    );
    assert!(nothing_is_exported(&mut imports).await);

    // Under the default ceiling, and with the ceiling off, it is stored whole.
    for ceiling in [DEFAULT_MAX_ROW_EXPANSION, 0] {
        state.config.max_row_expansion = ceiling;
        let (response, item_count, _, metered) =
            send_repeated_description(&state, raw_key, 500)
                .await
                .expect("within the ceiling");
        assert_eq!(
            (response.status(), item_count, metered),
            (StatusCode::OK, 1, body_len),
            "ceiling {ceiling}"
        );
        assert_eq!(exported_rows(&mut imports, 500).await.len(), 500);
    }

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn rows_larger_than_the_shared_memory_are_stored_a_piece_at_a_time() {
    let queue_dir = unique_main_test_dir("row-memory");
    let raw_key = "maple_sk_test_row_memory";
    let (mut state, mut imports) =
        native_test_state(raw_key, "org_row_memory", &queue_dir).await;
    let pipeline = state.telemetry_pipeline.clone().unwrap();
    // Only the memory bounds what these store.
    state.config.max_row_expansion = 0;
    let memory = state.decode_memory.clone();
    let send = |points: usize| send_repeated_description(&state, raw_key, points);

    // While other requests hold all but less than a piece, it is shed before any
    // row is written, with a retryable 503.
    let mut others = memory.reservation();
    assert!(others.try_add(memory.total_bytes() - 4 * 1024 * 1024));
    let (error, error_kind) = send(1_000).await.expect_err("no room for a piece");
    assert_eq!(
        (error.status, error_kind),
        (StatusCode::SERVICE_UNAVAILABLE, "decode_busy")
    );
    assert!(error.message.contains("storing"), "shed at the row stage");
    assert_eq!(error.into_response().headers()[RETRY_AFTER], "1");
    assert_eq!(pipeline.wal_backlog_bytes(), 0, "nothing was committed");
    assert!(nothing_is_exported(&mut imports).await);
    drop(others);

    // 2,200 rows of 64 KiB are more than the 128 MiB this gateway has in all, and
    // are stored whole: a piece of them is reserved and written at a time.
    let points = 2_200;
    let rows_bytes = (points * SHARED_STRING) as u64;
    assert!(rows_bytes > memory.total_bytes());
    let body_len = repeated_description(points).encoded_len();
    let (response, item_count, _, metered) = send(points).await.expect("stored in pieces");
    assert_eq!(
        (response.status(), item_count, metered),
        (StatusCode::OK, 1, body_len)
    );
    assert_eq!(memory.reserved_bytes(), 0, "a finished request returns its memory");
    let rows = exported_rows(&mut imports, points).await;
    assert_eq!(rows.len(), points, "every row once");
    assert!(rows.iter().all(|(datasource, row)| {
        datasource == "metrics_gauge"
            && row["metric_description"].as_str().map(str::len) == Some(SHARED_STRING)
    }));

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A batch shaped like a JVM service's, whose rows come to more than the gateway's
/// whole shared memory, is accepted: only a piece of its rows is held at a time.
#[tokio::test]
async fn an_ordinary_batch_whose_rows_outgrow_the_shared_memory_is_accepted() {
    let queue_dir = unique_main_test_dir("row-outgrow");
    let raw_key = "maple_sk_test_row_outgrow";
    let (mut state, mut imports) =
        native_test_state(raw_key, "org_row_outgrow", &queue_dir).await;
    state.decode_memory = DecodeMemory::new(40 * 1024 * 1024);
    let mut batch = test_log_request("GET /api/orders 200");
    let resource = batch.resource_logs[0].resource.as_mut().unwrap();
    resource.attributes.push(KeyValue {
        key: "process.command_line".to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(
                "/usr/lib/jvm/bin/java -Xmx2g -javaagent:/otel.jar ".repeat(40),
            )),
        }),
    });
    let records = &mut batch.resource_logs[0].scope_logs[0].log_records;
    *records = vec![records[0].clone(); 20_000];
    let rows = RowSource::Logs(&batch).plan("org", ROW_PIECE_BYTES).total;
    assert!(rows.row_bytes() > state.decode_memory.total_bytes(), "{rows:?}");
    let body = gzip_bytes(batch.encode_to_vec());

    let (response, item_count, _, _) =
        handle_signal_inner(&state, &gzip_headers(raw_key), body, Ingress::Otlp(Signal::Logs))
            .await
            .expect("an ordinary batch is never refused for its size");
    assert_eq!((response.status(), item_count), (StatusCode::OK, 20_000));
    assert_eq!(exported_rows(&mut imports, 20_000).await.len(), 20_000);
    assert_eq!(state.decode_memory.reserved_bytes(), 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// An ordinary batch spread across many pieces reaches the warehouse whole and once,
/// each row as it is when the batch is built in one piece.
#[tokio::test]
async fn a_batch_built_in_many_pieces_is_stored_whole() {
    let queue_dir = unique_main_test_dir("row-pieces");
    let raw_key = "maple_sk_test_row_pieces";
    let (mut state, mut imports) =
        native_test_state(raw_key, "org_row_pieces", &queue_dir).await;
    let request = test_log_request("piece");
    let mut batch = request.clone();
    let records = &mut batch.resource_logs[0].scope_logs[0].log_records;
    let record = records[0].clone();
    *records = (0..3_000)
        .map(|index| LogRecord {
            time_unix_nano: 1_700_000_000_000_000_000 + index,
            ..record.clone()
        })
        .collect();
    let whole: Vec<serde_json::Value> = maple_ingest::telemetry::encode_log_rows(&batch)
        .unwrap()
        .iter()
        .flat_map(|payload| payload.split(|byte| *byte == b'\n'))
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).unwrap())
        .collect();

    state.config.row_piece_bytes = 16 * 1024;
    let plan = RowSource::Logs(&batch).plan("org_row_pieces", state.config.row_piece_bytes);
    assert!(plan.pieces.len() > 20, "{} pieces", plan.pieces.len());
    let (response, item_count, _, _) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(batch.encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("accepted");
    assert_eq!((response.status(), item_count), (StatusCode::OK, 3_000));
    let mut rows: Vec<serde_json::Value> = exported_rows(&mut imports, 3_000)
        .await
        .into_iter()
        .map(|(_, row)| row)
        .collect();
    let key = |row: &serde_json::Value| row["timestamp"].as_str().unwrap_or("").to_owned();
    rows.sort_by_key(key);
    let mut expected = whole;
    expected.sort_by_key(key);
    assert_eq!(rows.len(), 3_000);
    // The enrichment the gateway adds is the same on every row of both.
    for (row, expected) in rows.iter().zip(&expected) {
        assert_eq!(row["timestamp"], expected["timestamp"]);
        assert_eq!(row["body"], expected["body"]);
    }
    assert!(nothing_is_exported(&mut imports).await, "no row twice");
    assert_eq!(state.decode_memory.reserved_bytes(), 0);

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// A batch whose rows the org's queue could never hold at once is refused before
/// its first piece, instead of storing pieces until the cap and failing.
#[tokio::test]
async fn rows_larger_than_the_org_queue_are_refused_before_any_piece_is_written() {
    let queue_dir = unique_main_test_dir("rows-exceed-queue");
    let raw_key = "maple_sk_test_rows_exceed_queue";
    let mib = 1024 * 1024;
    let (mut state, mut imports) =
        native_test_state_capped(raw_key, "org_rows_exceed_queue", &queue_dir, 16 * mib).await;
    // Expansion is not what this refuses.
    state.config.max_row_expansion = 0;
    let pipeline = state.telemetry_pipeline.clone().unwrap();
    let request = repeated_description(400);
    let plan = RowSource::Metrics(&request).plan("org_rows_exceed_queue", ROW_PIECE_BYTES);
    assert!(plan.pieces.len() > 2, "stored in several pieces");
    assert!(plan.total.row_bytes() > 16 * mib);
    assert!(
        plan.largest_piece_heap() < 16 * mib,
        "any one piece fits the queue"
    );
    let counted = metrics::data_loss_count("rows_exceed_queue");

    let (error, error_kind) = send_repeated_description(&state, raw_key, 400)
        .await
        .expect_err("larger than the org queue");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(error.kind.tag, "@maple/ingest/RowsExceedQueue");
    assert!(!error.kind.retryable);
    assert_eq!(error_kind, "rows_exceed_queue");
    assert_eq!(pipeline.wal_backlog_bytes(), 0, "no piece written");
    assert_eq!(state.decode_memory.reserved_bytes(), 0);
    assert_eq!(metrics::data_loss_count("rows_exceed_queue"), counted + 1);
    assert!(nothing_is_exported(&mut imports).await);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn the_row_stage_is_admitted_on_what_it_stores_and_allocates() {
    let queue_dir = unique_main_test_dir("row-admission");
    let (state, _imports) = native_test_state(
        "maple_sk_test_row_admission",
        "org_row_admission",
        &queue_dir,
    )
    .await;
    let mib = 1024 * 1024;
    let rows = RowEstimate {
        rows: 100,
        payload_bytes: [8 * mib, 0, 0, 0],
        work_bytes: mib,
    };
    let stage = RowStage {
        metered_bytes: 1024 * 1024,
        decode_heap: 4 * mib,
        native: true,
        forward_bytes: 2 * mib,
        parse_heap: 0,
    };
    let admit = |stage: RowStage, memory: &mut DecodeReservation| {
        admit_rows(
            &state,
            Signal::Logs,
            "org_row_admission",
            &rows,
            rows.heap_bytes(),
            stage,
            memory,
        )
    };

    // The rows and the forward body are both reserved, before either exists.
    let mut memory = state.decode_memory.reservation();
    admit(stage, &mut memory).expect("eight times its size, well inside the memory");
    assert_eq!(memory.held_bytes(), rows.heap_bytes() + 2 * mib);
    // A forward-only request builds no rows here, only the body.
    let mut forward_only = state.decode_memory.reservation();
    let forwarded = RowStage {
        native: false,
        ..stage
    };
    admit(forwarded, &mut forward_only).expect("forward only");
    assert_eq!(forward_only.held_bytes(), 2 * mib);
    drop((memory, forward_only));

    // Past the ceiling on what it is metered for, in either mode.
    for native in [true, false] {
        let expanded = RowStage {
            metered_bytes: 8 * 1024,
            native,
            ..stage
        };
        let error = admit(expanded, &mut state.decode_memory.reservation())
            .expect_err("1024 times its metered size");
        assert_eq!(error.kind.tag, "@maple/ingest/RowExpansion");
    }

    // With the decode memory the request still holds it could never fit, so
    // retrying is pointless; without it, it is only waiting on other requests.
    let total = state.decode_memory.total_bytes();
    let holding = RowStage {
        decode_heap: total - 8 * mib,
        ..stage
    };
    let error = admit(holding, &mut state.decode_memory.reservation())
        .expect_err("more than the gateway has, with what it already holds");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    // The forward body is reserved at its real size: one that could never fit is a
    // 413, and one that fits only an idle gateway waits as rows do.
    let mut forward_only = state.decode_memory.reservation();
    let whole_budget = RowStage {
        native: false,
        forward_bytes: 2 * total,
        ..stage
    };
    let error = admit(whole_budget, &mut forward_only).expect_err("larger than the budget");
    assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        forward_only.held_bytes(),
        0,
        "nothing reserved for a refusal"
    );
    let most_of_it = RowStage {
        native: false,
        forward_bytes: total - 8 * mib,
        ..stage
    };
    admit(most_of_it, &mut forward_only).expect("fits an idle gateway");
    assert_eq!(forward_only.held_bytes(), total - 8 * mib, "reserved whole");
    let error = admit(most_of_it, &mut state.decode_memory.reservation())
        .expect_err("the first one holds the memory");
    assert_eq!(error.kind.tag, "@maple/ingest/DecodeBusy");
    assert!(error.kind.retryable);
    drop(forward_only);
    let mut others = state.decode_memory.reservation();
    assert!(others.try_add(total - 8 * mib));
    let error = admit(stage, &mut state.decode_memory.reservation())
        .expect_err("other requests hold the memory");
    assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(error.kind.retryable);
    drop(others);

    // What parse rules wrote is reserved with the rows: it fits an idle gateway, and waits
    // when other requests leave room for the rows but not for it.
    let parsed = RowStage { parse_heap: mib, ..stage };
    let mut memory = state.decode_memory.reservation();
    admit(parsed, &mut memory).expect("fits an idle gateway");
    assert_eq!(memory.held_bytes(), rows.heap_bytes() + 2 * mib + mib);
    drop(memory);
    let mut others = state.decode_memory.reservation();
    assert!(others.try_add(total - rows.heap_bytes() - 2 * mib - mib / 2));
    admit(stage, &mut state.decode_memory.reservation()).expect("the rows alone still fit");
    let error = admit(parsed, &mut state.decode_memory.reservation())
        .expect_err("no room left for the parsed attributes");
    assert_eq!(error.kind.tag, "@maple/ingest/DecodeBusy");
    assert!(error.kind.retryable);
    drop(others);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn ordinary_batches_are_stored_and_metered_on_their_decoded_size() {
    use opentelemetry_proto::tonic::metrics::v1::{
        Gauge, Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics,
    };
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span as OtlpSpan};
    let queue_dir = unique_main_test_dir("row-ordinary");
    let raw_key = "maple_sk_test_row_ordinary";
    let (state, mut imports) = native_test_state(raw_key, "org_row_ordinary", &queue_dir).await;
    let resource = || test_log_request("").resource_logs[0].resource.clone();
    let logs = {
        let mut request = test_log_request("checkout priced a cart");
        let records = &mut request.resource_logs[0].scope_logs[0].log_records;
        *records = vec![records[0].clone(); 40];
        request
    };
    let traces = ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: resource(),
            scope_spans: vec![ScopeSpans {
                spans: (1..=40)
                    .map(|index| OtlpSpan {
                        trace_id: vec![index; 16],
                        span_id: vec![index; 8],
                        name: "GET /carts".to_owned(),
                        start_time_unix_nano: 1_700_000_000_000_000_000,
                        end_time_unix_nano: 1_700_000_000_040_000_000,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            }],
            ..Default::default()
        }],
    };
    let metrics = ExportMetricsServiceRequest {
        resource_metrics: vec![ResourceMetrics {
            resource: resource(),
            scope_metrics: vec![ScopeMetrics {
                metrics: vec![Metric {
                    name: "process.cpu.time".to_owned(),
                    description: "CPU seconds used by the process.".to_owned(),
                    unit: "s".to_owned(),
                    data: Some(metric::Data::Gauge(Gauge {
                        data_points: vec![
                            NumberDataPoint {
                                time_unix_nano: 1_700_000_000_000_000_000,
                                ..Default::default()
                            };
                            40
                        ],
                    })),
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        }],
    };

    // Items are records and spans, and for metrics the metrics themselves.
    for (signal, protobuf, datasource, items) in [
        (Signal::Logs, logs.encode_to_vec(), "logs", 40),
        (Signal::Traces, traces.encode_to_vec(), "traces", 40),
        (Signal::Metrics, metrics.encode_to_vec(), "metrics_gauge", 1),
    ] {
        let path = signal.path();
        let (response, item_count, _, metered) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(protobuf.clone()),
            Ingress::Otlp(signal),
        )
        .await
        .expect(path);
        // Metered on the bytes it decoded to, whatever its rows come to.
        assert_eq!(
            (response.status(), item_count, metered),
            (StatusCode::OK, items, protobuf.len()),
            "{}",
            signal.path()
        );
        let rows = exported_rows(&mut imports, 40).await;
        assert_eq!(rows.len(), 40, "{}", signal.path());
        assert!(
            rows.iter().all(|(name, row)| {
                name == datasource && row["service_name"] == "routing-test"
            }),
            "{}: each row carries its resource",
            signal.path()
        );
        assert_eq!(state.decode_memory.reserved_bytes(), 0, "{}", signal.path());
    }

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Records `(thread, span name, parent span name)` for every span opened
/// while it is installed, so a test can assert the shape of the trace rather
/// than just that individual spans exist.
///
/// Installed as the *global* default rather than a thread-local one: callsite
/// interest is cached process-wide, so with a thread-local subscriber a
/// sibling test reaching a span macro first caches `Interest::never` and the
/// span silently never gets created for us. `set_global_default` rebuilds
/// that cache. The cost is that concurrently-running tests land in the same
/// capture, which is why every record is tagged with its thread.
/// One opened span: the thread that opened it, its name, and its parent's
/// name (`None` for a root).
type CapturedSpan = (std::thread::ThreadId, String, Option<String>);

#[derive(Clone, Default)]
struct SpanTreeCapture {
    spans: Arc<std::sync::Mutex<Vec<CapturedSpan>>>,
}

static SPAN_TREE_CAPTURE: std::sync::OnceLock<SpanTreeCapture> = std::sync::OnceLock::new();

/// Install the capture globally, once per test process.
fn install_span_capture() -> &'static SpanTreeCapture {
    SPAN_TREE_CAPTURE.get_or_init(|| {
        let capture = SpanTreeCapture::default();
        tracing::subscriber::set_global_default(
            tracing_subscriber::registry().with(capture.clone()),
        )
        .expect("no other test may install a global subscriber");
        capture
    })
}

impl SpanTreeCapture {
    /// Scoped to the calling thread. `#[tokio::test]` uses a current-thread
    /// runtime, so the handler and the export worker it spawns both run here
    /// (and children inherit it), while other tests' spans are filtered out.
    #[expect(
        clippy::option_option,
        reason = "the two levels are distinct answers: the outer is whether the span was \
                  recorded at all, the inner is whether it had a parent"
    )]
    fn parent_of(&self, name: &str) -> Option<Option<String>> {
        let this_thread = std::thread::current().id();
        self.spans
            .lock()
            .unwrap()
            .iter()
            .find(|(thread, span, _)| *thread == this_thread && span == name)
            .map(|(_, _, parent)| parent.clone())
    }

    fn assert_child_of(&self, child: &str, parent: &str) {
        let observed = self
            .parent_of(child)
            .unwrap_or_else(|| panic!("span `{child}` was never created"));
        assert_eq!(
            observed.as_deref(),
            Some(parent),
            "span `{child}` should be a child of `{parent}`"
        );
    }
}

impl<S> tracing_subscriber::Layer<S> for SpanTreeCapture
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    fn on_new_span(
        &self,
        _attrs: &tracing::span::Attributes<'_>,
        id: &tracing::Id,
        ctx: tracing_subscriber::layer::Context<'_, S>,
    ) {
        let Some(span) = ctx.span(id) else {
            return;
        };
        // A child keeps its parent's thread, so a test's tree stays together
        // across work moved to the blocking pool.
        let parent = span.parent();
        let thread = parent
            .as_ref()
            .and_then(|parent| parent.extensions().get::<std::thread::ThreadId>().copied())
            .unwrap_or_else(|| std::thread::current().id());
        span.extensions_mut().insert(thread);
        let parent = parent.map(|parent| parent.name().to_owned());
        self.spans
            .lock()
            .unwrap()
            .push((thread, span.name().to_owned(), parent));
    }
}

/// The whole point of the child spans: a single slow request must show *which*
/// stage was slow. Without this the trace collapses to one server span and the
/// per-stage histograms are the only signal, which cannot attribute an
/// individual request.
/// `PipelineError::is_server_fault` decides the stage span's status and
/// `api_error_from_pipeline` the reply, which decides the server span's. A new
/// variant that gets one right and the other wrong would mislabel error dashboards.
#[test]
fn pipeline_error_fault_split_matches_the_server_span() {
    for error in [
        PipelineError::Backpressure("lane full"),
        PipelineError::Throttled("org cap"),
        PipelineError::QueueUnavailable("wal io".to_owned()),
        PipelineError::Encode("bad row".to_owned()),
    ] {
        let reply = api_error_from_pipeline(&error);
        let status = reply.status.as_u16();
        let on_span = otel_status_for_rejection(status, process_error_kind(&reply));
        assert_eq!(
            on_span == "Error",
            error.is_server_fault(),
            "{} answers HTTP {status} with a span that is {on_span}",
            error.kind()
        );
        // Only a failure worth resending is a 5xx, which an exporter retries.
        assert_eq!(
            status >= 500,
            matches!(error, PipelineError::QueueUnavailable(_)),
            "{}",
            error.kind()
        );
    }
    // The exception: more than the queue holds is the caller's, and its data is lost.
    let too_large = PipelineError::TooLarge("more than the queue holds".to_owned());
    let reply = api_error_from_pipeline(&too_large);
    let on_span = otel_status_for_rejection(reply.status.as_u16(), process_error_kind(&reply));
    assert_eq!((on_span, too_large.is_server_fault()), ("Error", false));
}

#[tokio::test]
async fn native_request_emits_a_span_per_pipeline_stage() {
    let (ch_tx, mut ch_rx) = tokio::sync::mpsc::unbounded_channel();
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

    let queue_dir = unique_main_test_dir("span-tree");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_span_tree";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_span_tree".to_owned(),
            self_managed: true,
            clickhouse_ready: true,
        },
    );
    store.insert_clickhouse_target(
        "org_span_tree",
        ClickHouseTargetRow {
            ch_url: format!("http://{ch_addr}"),
            ch_user: "ingest".to_owned(),
            ch_password_ciphertext: None,
            ch_password_iv: None,
            ch_password_tag: None,
            ch_database: "maple".to_owned(),
            schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
        },
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_millis(5),
    )
    .await;

    let capture = install_span_capture();

    // Stands in for the `ingest` server span that handle_signal creates.
    let server_span = tracing::info_span!("ingest");
    let (response, item_count, _, _) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(test_log_request("span tree").encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .instrument(server_span)
    .await
    .expect("request should be accepted through the native ClickHouse path");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(item_count, 1);

    capture.assert_child_of("ingest.authenticate", "ingest");
    capture.assert_child_of("ingest.decode", "ingest");
    capture.assert_child_of("ingest.parse", "ingest");
    capture.assert_child_of("ingest.accept", "ingest");
    capture.assert_child_of("ingest.encode_rows", "ingest.accept");
    capture.assert_child_of("ingest.wal_commit", "ingest.accept");

    // The export lane drains asynchronously, so its batch is deliberately a
    // root: one batch aggregates frames from many requests and cannot be
    // parented under any single one.
    tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
        .await
        .expect("ready org should write to ClickHouse")
        .expect("ClickHouse channel should stay open");
    assert_eq!(
        capture.parent_of("ingest.export_batch"),
        Some(None),
        "export batches must stay root spans and link back instead"
    );
}

#[tokio::test]
#[expect(
    clippy::too_many_lines,
    reason = "an end-to-end scenario test; the setup is the test"
)]
async fn forward_mode_switches_ready_org_to_clickhouse_without_forwarding_again() {
    let (ch_tx, mut ch_rx) = tokio::sync::mpsc::unbounded_channel();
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

    let queue_dir = unique_main_test_dir("forward-ready-clickhouse");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_test_forward_ready";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_forward_ready".to_owned(),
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

    let first_payload = test_log_request("before setup").encode_to_vec();
    let (first_response, first_count, _, _) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(first_payload),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("non-ready request should be accepted through forward path");
    assert_eq!(first_response.status(), StatusCode::OK);
    assert_eq!(first_count, 1);
    let first_forward = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("non-ready org should forward")
        .expect("forward channel should stay open");
    assert_eq!(first_forward.content_type, "application/x-protobuf");
    assert_eq!(first_forward.content_encoding, "");
    assert!(first_forward.body_len > 0);
    assert!(
        tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
            .await
            .is_err(),
        "non-ready org must not write to ClickHouse"
    );

    store.set_org_routing(
        "org_forward_ready",
        OrgRouting {
            self_managed: true,
            clickhouse_ready: true,
        },
    );
    store.insert_clickhouse_target(
        "org_forward_ready",
        ClickHouseTargetRow {
            ch_url: format!("http://{ch_addr}"),
            ch_user: "ingest".to_owned(),
            ch_password_ciphertext: None,
            ch_password_iv: None,
            ch_password_tag: None,
            ch_database: "maple".to_owned(),
            schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
        },
    );
    tokio::time::sleep(Duration::from_millis(10)).await;

    let second_payload = test_log_request("after setup").encode_to_vec();
    let (second_response, second_count, _, _) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(second_payload),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("ready request should be accepted through ClickHouse path");
    assert_eq!(second_response.status(), StatusCode::OK);
    assert_eq!(second_count, 1);

    let clickhouse = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
        .await
        .expect("ready org should write to ClickHouse")
        .expect("ClickHouse channel should stay open");
    assert!(clickhouse.query.starts_with("INSERT INTO logs"));
    assert!(clickhouse.query.contains(" FROM input('"));
    assert!(clickhouse.query.ends_with(" FORMAT JSONEachRow"));
    assert_eq!(clickhouse.database, "maple");
    assert_eq!(clickhouse.user, "ingest");
    assert_eq!(clickhouse.content_encoding, "gzip");
    assert!(clickhouse.body.contains("after setup"));
    assert!(
        !clickhouse.body.contains("before setup"),
        "the earlier Tinybird-routed request must not be replayed into ClickHouse"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "ready org must not forward to the Tinybird collector path"
    );
    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        1,
        "same key should stay auth-cached across setup transition"
    );
    assert!(
        store.routing_fetches.load(Ordering::Relaxed) >= 1,
        "routing cache should refresh independently from auth cache"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn a_batch_the_collector_refuses_does_not_count_as_key_use() {
    let forward_url = spawn_refusing_logs_collector(StatusCode::BAD_REQUEST).await;
    let queue_dir = unique_main_test_dir("source-refused");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_src_refused_by_collector_000000000000";
    store.insert_source(
        raw_key,
        source_row("org_custom", source_config(None, None, "[]")),
    );
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    let body = Bytes::from(test_log_request("refused").encode_to_vec());

    let (response, _items, _org_id, metered_bytes) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        body,
        Ingress::Otlp(Signal::Logs),
    )
            .await
            .expect("a collector 4xx is relayed, not raised");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(metered_bytes, 0, "a refused batch is not billed");
    assert!(recorded_key_uses(&store).await.is_empty());

    // Over gRPC a collector 4xx refusal in Forward mode must surface a non-OK
    // gRPC status instead of silently acknowledging, and is not key use either.
    let resolved = state
        .resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("resolution should not fail")
        .expect("the test key resolves");
    let payload = test_log_request("refused over grpc");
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
    .expect_err("a collector 4xx refusal over gRPC must return an error status");
    assert_eq!(status.code(), tonic::Code::InvalidArgument);
    assert!(recorded_key_uses(&store).await.is_empty());

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[test]
fn retained_share_composes_and_never_exceeds_what_was_received() {
    let mut retained = Retained::default();
    assert_eq!(retained.metered_bytes(1_000), 1_000);
    // A paused-source drop keeps half, then the rules keep half of that.
    retained.retain(200, 100);
    retained.retain(80, 40);
    assert_eq!(retained.metered_bytes(1_000), 250);
    // Hashing that grows the payload bills no more than before it.
    retained.retain(40, 60);
    assert_eq!(retained.metered_bytes(1_000), 250);
    // Items are what the rules left, recounted, not the count before them.
    assert_eq!(retained.metered_items(3), 3);
    retained.kept_items = Some(1);
    assert_eq!(retained.metered_items(3), 1);
}
