use std::borrow::Cow;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::sync::LazyLock;

use crate::retention::MAX_RETENTION_DAYS;
use crate::row_budget::{self, json_len, RowPiece, RowPlan};
use bytes::Bytes;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::LogRecord;
use opentelemetry_proto::tonic::metrics::v1::{
    metric, number_data_point, AggregationTemporality, Exemplar, ExponentialHistogramDataPoint,
    HistogramDataPoint, Metric, NumberDataPoint, SummaryDataPoint,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{span, status, Span};
use serde::Serialize;
use serde_json::{Map, Value};
use tracing::error;

use super::{
    AcceptStats, AttributeMappingRule, DatasourceNames, EncodedFrame, ExportDestination,
    MappingOperation, MappingSourceContext, PipelineError, RowSource, SamplingPolicy,
    TelemetrySignal,
};

/// Rewrites a single span's attribute map per the org's mapping rules. Rules
/// apply in order; an existing target key is never overwritten so customer-set
/// values win. `Move` deletes the source only when the source is a span
/// attribute — a resource attribute is shared across every span in the batch,
/// so deleting it per-span is ill-defined and is treated as `Copy`.
pub(super) fn apply_attribute_mappings(
    rules: &[AttributeMappingRule],
    resource_attrs: &Map<String, Value>,
    span_attrs: &mut Map<String, Value>,
) {
    for rule in rules {
        if span_attrs.contains_key(&rule.target_key) {
            continue;
        }
        match rule.source_context {
            MappingSourceContext::Span => {
                let Some(value) = span_attrs.get(&rule.source_key).cloned() else {
                    continue;
                };
                span_attrs.insert(rule.target_key.clone(), value);
                if rule.operation == MappingOperation::Move {
                    span_attrs.remove(&rule.source_key);
                }
            }
            MappingSourceContext::Resource => {
                if let Some(value) = resource_attrs.get(&rule.source_key) {
                    span_attrs.insert(rule.target_key.clone(), value.clone());
                }
            }
        }
    }
}

/// The row shapes a request encodes to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RowKind {
    Trace,
    Log,
    Gauge,
    Sum,
    Histogram,
    ExponentialHistogram,
}

impl RowKind {
    /// The `RowEstimate` slot holding this shape's bytes: one per datasource a
    /// request can write to.
    pub(crate) const fn slot(self) -> usize {
        match self {
            Self::Trace | Self::Log | Self::Gauge => 0,
            Self::Sum => 1,
            Self::Histogram => 2,
            Self::ExponentialHistogram => 3,
        }
    }
}

/// Bytes of a `kind` row with nothing in it, newline included: its keys,
/// punctuation and fixed-width values, which every row of that shape carries.
pub(crate) fn empty_row_len(kind: RowKind) -> u64 {
    static LENGTHS: LazyLock<[u64; 6]> = LazyLock::new(|| {
        let attrs = Map::new();
        // The longest stamp there is, so the estimate covers every period.
        let context = RowContext::new("", &attrs, "", None, &attrs, "", MAX_RETENTION_DAYS);
        let metric = Metric::default();
        let point = || metric_row(&metric, &context, &PointParts::default());
        // A counter takes every byte, so measuring a row cannot fail.
        let len = |row: Result<u64, serde_json::Error>| row.unwrap_or(4096) + 1;
        [
            len(json_len(&trace_row(
                &Span::default(),
                &context,
                "",
                Map::new(),
                MAX_RETENTION_DAYS,
            ))),
            len(json_len(&log_row(
                &LogRecord::default(),
                &context,
                String::new(),
                0,
            ))),
            len(json_len(&MetricRow {
                value: Some(0.0),
                ..point()
            })),
            len(json_len(&MetricRow {
                value: Some(0.0),
                aggregation_temporality: Some(0),
                is_monotonic: Some(false),
                ..point()
            })),
            len(json_len(&histogram_row(
                &HistogramDataPoint::default(),
                0,
                point(),
            ))),
            len(json_len(&exponential_histogram_row(
                &ExponentialHistogramDataPoint::default(),
                0,
                point(),
            ))),
        ]
    });
    LENGTHS[kind as usize]
}

/// What a piece whose rows outgrew their reservation fails with.
pub const ROWS_OVER_ESTIMATE: &str = "rows exceeded the memory reserved for them";

/// One datasource's rows, written straight into the payload its frame carries.
pub(super) struct RowBuffer {
    pub(super) payload: Vec<u8>,
    /// What the payload was sized for: the estimate this request was admitted on.
    estimate: u64,
    pub(super) rows: usize,
}

impl RowBuffer {
    /// Allocated once at the estimate, so the rows are never held twice.
    pub(super) fn with_capacity(estimate: u64) -> Self {
        Self {
            payload: Vec::with_capacity(usize::try_from(estimate).unwrap_or(0)),
            estimate,
            rows: 0,
        }
    }

    /// Refuses a row that takes the payload past its estimate before writing past it,
    /// so the buffer never grows beyond what was reserved and the piece is not written.
    pub(super) fn push(&mut self, row: &impl Serialize) -> Result<(), PipelineError> {
        let before = self.payload.len();
        let limit = usize::try_from(self.estimate).unwrap_or(usize::MAX);
        let mut out = BoundedWriter {
            out: &mut self.payload,
            limit,
        };
        let written = serde_json::to_writer(&mut out, row)
            .and_then(|()| out.write_all(b"\n").map_err(serde_json::Error::io));
        match written {
            Ok(()) => {
                self.rows += 1;
                Ok(())
            }
            Err(error) => {
                self.payload.truncate(before);
                if !error.is_io() {
                    return Err(PipelineError::Encode(error.to_string()));
                }
                error!(
                    estimate = self.estimate,
                    payload_bytes = before,
                    "Encoded rows exceeded the memory reserved for them"
                );
                Err(PipelineError::Encode(ROWS_OVER_ESTIMATE.to_owned()))
            }
        }
    }

    fn into_frame(
        self,
        org_id: &str,
        routing_key: u64,
        signal: TelemetrySignal,
        datasource: &str,
        retention_days: u16,
    ) -> Option<EncodedFrame> {
        if self.rows == 0 {
            return None;
        }
        let mut payload = self.payload;
        // The estimate can far exceed the rows; queued frames are charged their
        // length, so give back spare room over a quarter before queueing.
        if payload.capacity() - payload.len() > payload.len() / 4 {
            payload.shrink_to_fit();
        }
        Some(EncodedFrame {
            routing_key,
            org_id: org_id.to_owned(),
            signal,
            destination: ExportDestination::Tinybird,
            datasource: datasource.to_owned(),
            retention_days: Some(retention_days),
            row_count: self.rows,
            payload: Bytes::from(payload),
        })
    }
}

/// Appends to a buffer up to `limit` bytes; a write past it fails whole, so the
/// buffer never reallocates beyond its reservation.
struct BoundedWriter<'a> {
    out: &'a mut Vec<u8>,
    limit: usize,
}

impl Write for BoundedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.write_all(buf).map(|()| buf.len())
    }

    fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        if self.out.len().saturating_add(buf.len()) > self.limit {
            return Err(std::io::Error::other(ROWS_OVER_ESTIMATE));
        }
        self.out.extend_from_slice(buf);
        Ok(())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What every row under one resource and scope repeats.
struct RowContext<'a> {
    service_name: &'a str,
    resource_schema_url: &'a str,
    resource_attrs: &'a Map<String, Value>,
    scope_schema_url: &'a str,
    scope_name: &'a str,
    scope_version: &'a str,
    scope_attrs: &'a Map<String, Value>,
    /// The period the gateway resolved for the rows' source. Never the sender's.
    retention_days: u16,
}

impl<'a> RowContext<'a> {
    fn new(
        service_name: &'a str,
        resource_attrs: &'a Map<String, Value>,
        resource_schema_url: &'a str,
        scope: Option<&'a InstrumentationScope>,
        scope_attrs: &'a Map<String, Value>,
        scope_schema_url: &'a str,
        retention_days: u16,
    ) -> Self {
        Self {
            service_name,
            resource_schema_url,
            resource_attrs,
            scope_schema_url,
            scope_name: scope.map_or("", |scope| scope.name.as_str()),
            scope_version: scope.map_or("", |scope| scope.version.as_str()),
            scope_attrs,
            retention_days,
        }
    }
}

/// The service a resource's rows are stored under. A resource that names none gets the OTel
/// fallback, `unknown_service:<process.executable.name>` or `unknown_service` alone: rows
/// stored under an empty name drop out of every per-service rollup.
fn service_name(resource_attrs: &Map<String, Value>) -> Cow<'_, str> {
    let text = |key: &str| {
        let value = resource_attrs.get(key).and_then(Value::as_str);
        value.filter(|value| !value.is_empty())
    };
    match (text("service.name"), text("process.executable.name")) {
        (Some(name), _) => Cow::Borrowed(name),
        (None, Some(executable)) => Cow::Owned(format!("{UNKNOWN_SERVICE}:{executable}")),
        (None, None) => Cow::Borrowed(UNKNOWN_SERVICE),
    }
}

pub(crate) const UNKNOWN_SERVICE: &str = "unknown_service";

fn resource_attr_map(resource: Option<&Resource>) -> Map<String, Value> {
    resource
        .map(|resource| attr_map(&resource.attributes))
        .unwrap_or_default()
}

fn scope_attr_map(scope: Option<&InstrumentationScope>) -> Map<String, Value> {
    scope
        .map(|scope| attr_map(&scope.attributes))
        .unwrap_or_default()
}

/// Where a group of a request's items lies against the piece being built.
enum Reach {
    Before,
    Inside,
    After,
}

/// Walks a request's items in order and hands out the ones in one piece, so a piece
/// builds no resource or scope map it stores no row under.
struct PieceRange {
    start: usize,
    end: usize,
    /// The next item's number.
    index: usize,
}

impl PieceRange {
    const fn new(piece: &RowPiece) -> Self {
        Self {
            start: piece.start,
            end: piece.end,
            index: 0,
        }
    }

    /// A group of `len` items about to be walked; one with none in the piece is passed.
    fn enter(&mut self, len: usize) -> Reach {
        if self.index >= self.end {
            return Reach::After;
        }
        if len == 0 || self.index.saturating_add(len) <= self.start {
            self.index += len;
            return Reach::Before;
        }
        Reach::Inside
    }

    /// The items of `items` in the piece, `None` when there are none.
    fn take<'a, T>(&mut self, items: &'a [T]) -> Option<&'a [T]> {
        let within = self.within(items.len());
        if within.is_empty() {
            return None;
        }
        items.get(within)
    }

    /// Which of the next `len` items are in the piece, numbered from the first of them.
    fn within(&mut self, len: usize) -> std::ops::Range<usize> {
        let index = self.index;
        self.index += len;
        if len == 0 || index >= self.end || self.index <= self.start {
            return 0..0;
        }
        self.start.saturating_sub(index)..(self.end - index).min(len)
    }
}

/// Rows a summary point is stored as: its count, its sum and one per quantile.
fn summary_point_rows(point: &SummaryDataPoint) -> usize {
    2 + point.quantile_values.len()
}

/// The attribute a quantile's gauge row is told apart by.
pub(crate) const QUANTILE_ATTR: &str = "quantile";

/// Prometheus's prefix for a label that collides with one it writes itself.
pub(crate) const EXPORTED_PREFIX: &str = "exported_";

/// Whether `key` is `quantile` under any number of `exported_` prefixes. A quantile row moves
/// every such key of the sender's up one prefix, so no two attribute sets land on the same one.
pub(crate) fn is_quantile_family(key: &str) -> bool {
    let mut rest = key;
    while let Some(inner) = rest.strip_prefix(EXPORTED_PREFIX) {
        rest = inner;
    }
    rest == QUANTILE_ATTR
}
pub(crate) const SUMMARY_COUNT_SUFFIX: &str = "_count";
const SUMMARY_SUM_SUFFIX: &str = "_sum";

/// Rows a scope stores: one per data point, and a summary point's several.
fn scope_points(scope: &opentelemetry_proto::tonic::metrics::v1::ScopeMetrics) -> usize {
    scope
        .metrics
        .iter()
        .map(|metric| match metric.data.as_ref() {
            Some(metric::Data::Gauge(gauge)) => gauge.data_points.len(),
            Some(metric::Data::Sum(sum)) => sum.data_points.len(),
            Some(metric::Data::Histogram(histogram)) => histogram.data_points.len(),
            Some(metric::Data::ExponentialHistogram(exp)) => exp.data_points.len(),
            Some(metric::Data::Summary(summary)) => {
                summary.data_points.iter().map(summary_point_rows).sum()
            }
            None => 0,
        })
        .sum()
}

/// The shard key a request's rows have always gone to: its last span's trace id.
pub(crate) fn trace_routing_key(org_id: &str, request: &ExportTraceServiceRequest) -> u64 {
    let spans = request
        .resource_spans
        .iter()
        .rev()
        .flat_map(|resource| resource.scope_spans.iter().rev())
        .flat_map(|scope| scope.spans.iter().rev());
    spans
        .map(|span| bytes_hex(&span.trace_id))
        .find(|trace_id| !trace_id.is_empty())
        .map_or_else(|| hash64(org_id), |trace_id| hash64(&trace_id))
}

/// The last log record's trace id, as for spans.
pub(crate) fn log_routing_key(org_id: &str, request: &ExportLogsServiceRequest) -> u64 {
    let logs = request
        .resource_logs
        .iter()
        .rev()
        .flat_map(|resource| resource.scope_logs.iter().rev())
        .flat_map(|scope| scope.log_records.iter().rev());
    logs.map(|log| bytes_hex(&log.trace_id))
        .find(|trace_id| !trace_id.is_empty())
        .map_or_else(|| hash64(org_id), |trace_id| hash64(&trace_id))
}

/// The last metric's name.
pub(crate) fn metric_routing_key(org_id: &str, request: &ExportMetricsServiceRequest) -> u64 {
    request
        .resource_metrics
        .iter()
        .rev()
        .flat_map(|resource| resource.scope_metrics.iter().rev())
        .flat_map(|scope| scope.metrics.iter().rev())
        .next()
        .map_or_else(|| hash64(org_id), |metric| hash64(&metric.name))
}

/// One span as the traces datasource stores it. The fields are in key order, the
/// order rows have always been written in; shared strings are borrowed, not copied.
#[derive(Serialize)]
struct TraceRow<'a> {
    /// What the SDK dropped at its limits, as the span reports it.
    dropped_attributes_count: u32,
    dropped_events_count: u32,
    dropped_links_count: u32,
    duration: u64,
    events_attributes: Vec<Map<String, Value>>,
    events_name: Vec<&'a str>,
    /// The events period of the span's source, the gateway's like `retention_days`:
    /// what `product_events` rows the views derive from the span are kept for.
    events_retention_days: u16,
    events_timestamp: Vec<String>,
    /// OTLP span flags: the W3C trace flags, then whether the parent is remote.
    flags: u32,
    links_attributes: Vec<Map<String, Value>>,
    links_span_id: Vec<String>,
    links_trace_id: Vec<String>,
    links_trace_state: Vec<&'a str>,
    parent_span_id: String,
    resource_attributes: &'a Map<String, Value>,
    resource_schema_url: &'a str,
    retention_days: u16,
    scope_attributes: &'a Map<String, Value>,
    scope_name: &'a str,
    scope_schema_url: &'a str,
    scope_version: &'a str,
    service_name: &'a str,
    span_attributes: Map<String, Value>,
    span_id: String,
    span_kind: &'static str,
    span_name: &'a str,
    start_time: String,
    status_code: &'static str,
    status_message: &'a str,
    trace_id: &'a str,
    trace_state: &'a str,
}

fn trace_row<'a>(
    span: &'a Span,
    context: &RowContext<'a>,
    trace_id: &'a str,
    span_attributes: Map<String, Value>,
    events_retention_days: u16,
) -> TraceRow<'a> {
    let status = span.status.as_ref();
    TraceRow {
        dropped_attributes_count: span.dropped_attributes_count,
        dropped_events_count: span.dropped_events_count,
        dropped_links_count: span.dropped_links_count,
        duration: span
            .end_time_unix_nano
            .saturating_sub(span.start_time_unix_nano),
        events_attributes: span
            .events
            .iter()
            .map(|event| attr_map(&event.attributes))
            .collect(),
        events_name: span
            .events
            .iter()
            .map(|event| event.name.as_str())
            .collect(),
        events_retention_days,
        events_timestamp: span
            .events
            .iter()
            .map(|event| format_timestamp_nano(event.time_unix_nano))
            .collect(),
        flags: span.flags,
        links_attributes: span
            .links
            .iter()
            .map(|link| attr_map(&link.attributes))
            .collect(),
        links_span_id: span
            .links
            .iter()
            .map(|link| bytes_hex(&link.span_id))
            .collect(),
        links_trace_id: span
            .links
            .iter()
            .map(|link| bytes_hex(&link.trace_id))
            .collect(),
        links_trace_state: span
            .links
            .iter()
            .map(|link| link.trace_state.as_str())
            .collect(),
        parent_span_id: bytes_hex(&span.parent_span_id),
        resource_attributes: context.resource_attrs,
        resource_schema_url: context.resource_schema_url,
        retention_days: context.retention_days,
        scope_attributes: context.scope_attrs,
        scope_name: context.scope_name,
        scope_schema_url: context.scope_schema_url,
        scope_version: context.scope_version,
        service_name: context.service_name,
        span_attributes,
        span_id: bytes_hex(&span.span_id),
        span_kind: span_kind(span.kind),
        span_name: &span.name,
        start_time: format_timestamp_nano(span.start_time_unix_nano),
        status_code: status_code(status.map(|status| status.code).unwrap_or_default()),
        status_message: status.map_or("", |status| status.message.as_str()),
        trace_id,
        trace_state: &span.trace_state,
    }
}

#[hotpath::measure]
pub(super) fn encode_traces(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportTraceServiceRequest,
    policy: &SamplingPolicy,
    attribute_mappings: &[AttributeMappingRule],
    plan: &RowPlan,
    piece: &RowPiece,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let RowPlan {
        routing_key,
        events,
        ..
    } = plan;
    let routing_key = *routing_key;
    let rows = &piece.estimate;
    let mut out = RowBuffer::with_capacity(rows.payload_bytes[RowKind::Trace.slot()]);
    let mut dropped = 0usize;
    let sample_rate = 1.0 / policy.clamped_ratio();
    let mut range = PieceRange::new(piece);

    for resource_spans in &request.resource_spans {
        let items = resource_spans
            .scope_spans
            .iter()
            .map(|scope| scope.spans.len());
        match range.enter(items.sum()) {
            Reach::Before => continue,
            Reach::After => break,
            Reach::Inside => {}
        }
        let resource_attrs = resource_attr_map(resource_spans.resource.as_ref());
        let service_name = service_name(&resource_attrs);
        let events_retention_days = events.of(resource_spans.resource.as_ref());

        for scope_spans in &resource_spans.scope_spans {
            let Some(spans) = range.take(&scope_spans.spans) else {
                continue;
            };
            let scope = scope_spans.scope.as_ref();
            let scope_attrs = scope_attr_map(scope);
            let context = RowContext::new(
                &service_name,
                &resource_attrs,
                &resource_spans.schema_url,
                scope,
                &scope_attrs,
                &scope_spans.schema_url,
                piece.retention_days,
            );

            for span in spans {
                let trace_id = bytes_hex(&span.trace_id);
                let kept = sampling_verdict(org_id, &trace_id, span, policy);
                if kept == Sampling::Dropped {
                    dropped += 1;
                    continue;
                }

                let mut span_attrs = attr_map(&span.attributes);
                // Only a span the ratio kept stands for the ones it dropped, on top of
                // whatever an upstream sampler or an ingest rule already made it stand for.
                if kept == Sampling::ByRatio {
                    let carried = span_attrs.get(SAMPLE_RATE_ATTR).and_then(Value::as_str);
                    let weight = scaled_sample_rate(carried, &span.trace_state, sample_rate);
                    span_attrs.insert(SAMPLE_RATE_ATTR.to_owned(), Value::String(weight));
                }
                apply_attribute_mappings(attribute_mappings, &resource_attrs, &mut span_attrs);

                out.push(&trace_row(
                    span,
                    &context,
                    &trace_id,
                    span_attrs,
                    events_retention_days,
                ))?;
            }
        }
    }

    let stats = AcceptStats {
        rows: out.rows,
        dropped,
        non_finite: 0,
    };
    let frames = out
        .into_frame(
            org_id,
            routing_key,
            TelemetrySignal::Traces,
            &datasources.traces,
            piece.retention_days,
        )
        .into_iter()
        .collect();
    Ok((frames, stats))
}

/// One log record as the logs datasource stores it, fields in key order.
#[derive(Serialize)]
struct LogRow<'a> {
    body: Cow<'a, str>,
    /// Attributes the SDK dropped from the record.
    dropped_attributes_count: u32,
    flags: u32,
    log_attributes: Map<String, Value>,
    /// When an OpenTelemetry component first saw the record (`log_observed_unix_nano`).
    observed_timestamp: String,
    resource_attributes: &'a Map<String, Value>,
    resource_schema_url: &'a str,
    retention_days: u16,
    scope_attributes: &'a Map<String, Value>,
    scope_name: &'a str,
    scope_schema_url: &'a str,
    scope_version: &'a str,
    service_name: &'a str,
    severity_number: i32,
    severity_text: &'a str,
    span_id: String,
    timestamp: String,
    trace_id: String,
}

/// A record's attributes, plus its OTLP `event_name` as `event.name`: the logs datasource has no
/// column for it, and `ai_evaluations_mv` keys on it (`gen_ai.evaluation.result`). An emitter's own
/// `event.name` attribute wins.
pub(super) fn log_attributes(log: &LogRecord) -> Map<String, Value> {
    let mut attributes = attr_map(&log.attributes);
    if !log.event_name.is_empty() && !attributes.contains_key(LOG_EVENT_NAME_ATTR) {
        attributes.insert(
            LOG_EVENT_NAME_ATTR.to_owned(),
            Value::String(log.event_name.clone()),
        );
    }
    attributes
}

const LOG_EVENT_NAME_ATTR: &str = "event.name";

/// Moves a record's `event_name` into its attributes as `event.name`, where ingest rules read
/// attributes. An emitter's own `event.name` attribute wins. The field is emptied either way, so
/// `log_attributes` cannot restore a name a `remove` rule deleted.
pub(crate) fn lift_log_event_name(record: &mut LogRecord) {
    let event_name = std::mem::take(&mut record.event_name);
    if event_name.is_empty()
        || record
            .attributes
            .iter()
            .any(|attribute| attribute.key == LOG_EVENT_NAME_ATTR)
    {
        return;
    }
    record.attributes.push(KeyValue {
        key: LOG_EVENT_NAME_ATTR.to_owned(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(event_name)),
        }),
        ..Default::default()
    });
}

/// A time a sender set and DateTime64 can hold. Zero is OTLP's "not set", and one past
/// `i64::MAX` counts as missing too: stored as the epoch, the record would be past its
/// retention and deleted unseen.
fn sent_time(unix_nano: u64) -> Option<u64> {
    (unix_nano != 0 && i64::try_from(unix_nano).is_ok()).then_some(unix_nano)
}

/// When an OpenTelemetry component first saw a record: the sender's observed time, else the
/// gateway's receive time. The gateway is then the first to observe it, and the data model
/// has the field set from that point on.
fn log_observed_unix_nano(log: &LogRecord, received_unix_nano: u64) -> u64 {
    sent_time(log.observed_time_unix_nano).unwrap_or(received_unix_nano)
}

/// The time a record is stored at: when it happened, else when it was observed.
fn log_time_unix_nano(log: &LogRecord, received_unix_nano: u64) -> u64 {
    sent_time(log.time_unix_nano)
        .unwrap_or_else(|| log_observed_unix_nano(log, received_unix_nano))
}

fn log_row<'a>(
    log: &'a LogRecord,
    context: &RowContext<'a>,
    trace_id: String,
    received_unix_nano: u64,
) -> LogRow<'a> {
    LogRow {
        body: log.body.as_ref().map(any_value_text).unwrap_or_default(),
        dropped_attributes_count: log.dropped_attributes_count,
        flags: log.flags,
        log_attributes: log_attributes(log),
        observed_timestamp: format_timestamp_nano(log_observed_unix_nano(log, received_unix_nano)),
        resource_attributes: context.resource_attrs,
        resource_schema_url: context.resource_schema_url,
        retention_days: context.retention_days,
        scope_attributes: context.scope_attrs,
        scope_name: context.scope_name,
        scope_schema_url: context.scope_schema_url,
        scope_version: context.scope_version,
        service_name: context.service_name,
        // A number the sender set is kept; with none, the text names one.
        severity_number: if log.severity_number == 0 {
            crate::ingest_rules::severity_from_text(&log.severity_text).unwrap_or(0)
        } else {
            log.severity_number
        },
        severity_text: if log.severity_text.is_empty() {
            severity_number_to_text(log.severity_number)
        } else {
            log.severity_text.as_str()
        },
        span_id: bytes_hex(&log.span_id),
        timestamp: format_timestamp_nano(log_time_unix_nano(log, received_unix_nano)),
        trace_id,
    }
}

#[hotpath::measure]
pub(super) fn encode_logs(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportLogsServiceRequest,
    plan: &RowPlan,
    piece: &RowPiece,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let RowPlan {
        routing_key,
        received_unix_nano,
        ..
    } = *plan;
    let mut out = RowBuffer::with_capacity(piece.estimate.payload_bytes[RowKind::Log.slot()]);
    let mut range = PieceRange::new(piece);

    for resource_logs in &request.resource_logs {
        let items = resource_logs
            .scope_logs
            .iter()
            .map(|scope| scope.log_records.len());
        match range.enter(items.sum()) {
            Reach::Before => continue,
            Reach::After => break,
            Reach::Inside => {}
        }
        let resource_attrs = resource_attr_map(resource_logs.resource.as_ref());
        let service_name = service_name(&resource_attrs);

        for scope_logs in &resource_logs.scope_logs {
            let Some(logs) = range.take(&scope_logs.log_records) else {
                continue;
            };
            let scope = scope_logs.scope.as_ref();
            let scope_attrs = scope_attr_map(scope);
            let context = RowContext::new(
                &service_name,
                &resource_attrs,
                &resource_logs.schema_url,
                scope,
                &scope_attrs,
                &scope_logs.schema_url,
                piece.retention_days,
            );

            for log in logs {
                let trace_id = bytes_hex(&log.trace_id);
                out.push(&log_row(log, &context, trace_id, received_unix_nano))?;
            }
        }
    }

    let stats = AcceptStats {
        rows: out.rows,
        ..AcceptStats::default()
    };
    let frames = out
        .into_frame(
            org_id,
            routing_key,
            TelemetrySignal::Logs,
            &datasources.logs,
            piece.retention_days,
        )
        .into_iter()
        .collect();
    Ok((frames, stats))
}

/// One data point as its metrics datasource stores it, fields in key order. Each
/// shape writes the columns it has: a column left `None` is not written, and a
/// histogram's `Some(None)` minimum or maximum is written as null.
#[derive(Serialize)]
#[expect(
    clippy::option_option,
    reason = "a histogram writes a missing minimum as null, a number row does not write the column"
)]
struct MetricRow<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    aggregation_temporality: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bucket_counts: Option<&'a [u64]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<u64>,
    exemplars_filtered_attributes: Vec<Map<String, Value>>,
    exemplars_span_id: Vec<String>,
    exemplars_timestamp: Vec<String>,
    exemplars_trace_id: Vec<String>,
    exemplars_value: Vec<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    explicit_bounds: Option<&'a [f64]>,
    flags: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_monotonic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max: Option<Option<f64>>,
    metric_attributes: Map<String, Value>,
    metric_description: &'a str,
    metric_name: &'a str,
    metric_unit: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    min: Option<Option<f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    negative_bucket_counts: Option<&'a [u64]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    negative_offset: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    positive_bucket_counts: Option<&'a [u64]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    positive_offset: Option<i32>,
    resource_attributes: &'a Map<String, Value>,
    resource_schema_url: &'a str,
    retention_days: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    scale: Option<i32>,
    scope_attributes: &'a Map<String, Value>,
    scope_name: &'a str,
    scope_schema_url: &'a str,
    scope_version: &'a str,
    service_name: &'a str,
    start_timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sum: Option<f64>,
    timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    zero_count: Option<u64>,
}

/// What every shape of data point carries.
#[derive(Default)]
struct PointParts<'a> {
    attributes: &'a [KeyValue],
    start_time_unix_nano: u64,
    time_unix_nano: u64,
    flags: u32,
    exemplars: &'a [Exemplar],
}

/// A data point's row with the columns every shape shares; the caller adds its own.
fn metric_row<'a>(
    metric: &'a Metric,
    context: &RowContext<'a>,
    point: &PointParts<'a>,
) -> MetricRow<'a> {
    let exemplars = encode_exemplars(point.exemplars);
    MetricRow {
        aggregation_temporality: None,
        bucket_counts: None,
        count: None,
        exemplars_filtered_attributes: exemplars.filtered_attributes,
        exemplars_span_id: exemplars.span_ids,
        exemplars_timestamp: exemplars.timestamps,
        exemplars_trace_id: exemplars.trace_ids,
        exemplars_value: exemplars.values,
        explicit_bounds: None,
        flags: point.flags,
        is_monotonic: None,
        max: None,
        metric_attributes: attr_map(point.attributes),
        metric_description: &metric.description,
        metric_name: &metric.name,
        metric_unit: &metric.unit,
        min: None,
        negative_bucket_counts: None,
        negative_offset: None,
        positive_bucket_counts: None,
        positive_offset: None,
        resource_attributes: context.resource_attrs,
        resource_schema_url: context.resource_schema_url,
        retention_days: context.retention_days,
        scale: None,
        scope_attributes: context.scope_attrs,
        scope_name: context.scope_name,
        scope_schema_url: context.scope_schema_url,
        scope_version: context.scope_version,
        service_name: context.service_name,
        start_timestamp: format_timestamp_nano(point.start_time_unix_nano),
        sum: None,
        timestamp: format_timestamp_nano(point.time_unix_nano),
        value: None,
        zero_count: None,
    }
}

fn number_row<'a>(
    point: &'a NumberDataPoint,
    metric: &'a Metric,
    context: &RowContext<'a>,
) -> MetricRow<'a> {
    let value = match point.value {
        Some(number_data_point::Value::AsDouble(value)) => value,
        #[expect(
            clippy::cast_precision_loss,
            reason = "the row carries one numeric column, so int points widen to f64 on the way in"
        )]
        Some(number_data_point::Value::AsInt(value)) => value as f64,
        None => 0.0,
    };
    MetricRow {
        value: Some(value),
        ..metric_row(
            metric,
            context,
            &PointParts {
                attributes: &point.attributes,
                start_time_unix_nano: point.start_time_unix_nano,
                time_unix_nano: point.time_unix_nano,
                flags: point.flags,
                exemplars: &point.exemplars,
            },
        )
    }
}

fn histogram_row<'a>(
    point: &'a HistogramDataPoint,
    aggregation_temporality: i32,
    row: MetricRow<'a>,
) -> MetricRow<'a> {
    MetricRow {
        aggregation_temporality: Some(aggregation_temporality),
        bucket_counts: Some(&point.bucket_counts),
        count: Some(point.count),
        explicit_bounds: Some(&point.explicit_bounds),
        max: Some(point.max),
        min: Some(point.min),
        sum: Some(point.sum.unwrap_or(0.0)),
        ..row
    }
}

fn exponential_histogram_row<'a>(
    point: &'a ExponentialHistogramDataPoint,
    aggregation_temporality: i32,
    row: MetricRow<'a>,
) -> MetricRow<'a> {
    let positive = point.positive.as_ref();
    let negative = point.negative.as_ref();
    MetricRow {
        aggregation_temporality: Some(aggregation_temporality),
        count: Some(point.count),
        max: Some(point.max),
        min: Some(point.min),
        negative_bucket_counts: Some(negative.map_or(&[], |buckets| &buckets.bucket_counts)),
        negative_offset: Some(negative.map_or(0, |buckets| buckets.offset)),
        positive_bucket_counts: Some(positive.map_or(&[], |buckets| &buckets.bucket_counts)),
        positive_offset: Some(positive.map_or(0, |buckets| buckets.offset)),
        scale: Some(point.scale),
        sum: Some(point.sum.unwrap_or(0.0)),
        zero_count: Some(point.zero_count),
        ..row
    }
}

fn summary_parts(point: &SummaryDataPoint) -> PointParts<'_> {
    PointParts {
        attributes: &point.attributes,
        start_time_unix_nano: point.start_time_unix_nano,
        time_unix_nano: point.time_unix_nano,
        flags: point.flags,
        exemplars: &[],
    }
}

/// A summary metric's two totals, stored the way Prometheus names them and the scrape and
/// remote-write paths already land them: `<name>_count` and `<name>_sum`, cumulative sums.
struct SummaryNames<'a> {
    metric: &'a Metric,
    count: String,
    sum: String,
}

impl<'a> SummaryNames<'a> {
    fn of(metric: &'a Metric) -> Self {
        // Sized up front: a name that grew as it was written would outrun its row's reserve.
        let named = |suffix: &str| {
            let mut name = String::with_capacity(metric.name.len() + suffix.len());
            name.push_str(&metric.name);
            name.push_str(suffix);
            name
        };
        Self {
            metric,
            count: named(SUMMARY_COUNT_SUFFIX),
            sum: named(SUMMARY_SUM_SUFFIX),
        }
    }

    /// Row 0 of a point: how many observations it has seen. Row 1: their sum, which falls
    /// when an observation is negative.
    fn total_row<'r>(
        &'r self,
        row: usize,
        point: &'r SummaryDataPoint,
        context: &RowContext<'r>,
    ) -> MetricRow<'r> {
        let base = MetricRow {
            aggregation_temporality: Some(AggregationTemporality::Cumulative as i32),
            ..metric_row(self.metric, context, &summary_parts(point))
        };
        if row == 0 {
            #[expect(
                clippy::cast_precision_loss,
                reason = "the row carries one numeric column, so the count widens to f64"
            )]
            let count = point.count as f64;
            return MetricRow {
                is_monotonic: Some(true),
                metric_name: &self.count,
                metric_unit: "1",
                value: Some(count),
                ..base
            };
        }
        MetricRow {
            is_monotonic: Some(false),
            metric_name: &self.sum,
            value: Some(point.sum),
            ..base
        }
    }
}

/// A summary point's quantile `index` as a gauge point of the metric itself, told apart by
/// its `quantile` attribute. A `quantile` the sender set is kept as `exported_quantile`.
fn quantile_row<'a>(
    index: usize,
    point: &'a SummaryDataPoint,
    metric: &'a Metric,
    context: &RowContext<'a>,
) -> MetricRow<'a> {
    let quantile = &point.quantile_values[index];
    let mut row = metric_row(metric, context, &summary_parts(point));
    let label = Value::String(quantile.quantile.to_string());
    let attributes = &mut row.metric_attributes;
    let mut family: Vec<String> = attributes.keys().filter(|key| is_quantile_family(key)).cloned().collect();
    // Longest first, so a key never lands on one that has yet to move.
    family.sort_unstable_by_key(|key| std::cmp::Reverse(key.len()));
    for key in family {
        if let Some(own) = attributes.remove(&key) {
            attributes.insert(format!("{EXPORTED_PREFIX}{key}"), own);
        }
    }
    attributes.insert(QUANTILE_ATTR.to_owned(), label);
    row.value = Some(quantile.value);
    row
}

/// Writes a metric row unless its value or sum is NaN or infinite, which `non_finite` counts. The row
/// is JSON, where such a number is `null`: Tinybird quarantines the row, ClickHouse stores a real 0.
fn push_metric(
    buffer: &mut RowBuffer,
    row: &MetricRow,
    non_finite: &mut usize,
) -> Result<(), PipelineError> {
    if [row.value, row.sum].into_iter().flatten().any(|number| !number.is_finite()) {
        *non_finite += 1;
        return Ok(());
    }
    buffer.push(row)
}

#[hotpath::measure]
#[expect(
    clippy::too_many_lines,
    reason = "one branch per OTLP shape, flattened into the row this datasource stores"
)]
pub(super) fn encode_metrics(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportMetricsServiceRequest,
    routing_key: u64,
    piece: &RowPiece,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    // One buffer per shape, each going to its own datasource.
    let rows = &piece.estimate;
    let buffer = |kind: RowKind| RowBuffer::with_capacity(rows.payload_bytes[kind.slot()]);
    let mut gauges = buffer(RowKind::Gauge);
    let mut sums = buffer(RowKind::Sum);
    let mut histograms = buffer(RowKind::Histogram);
    let mut exponential_histograms = buffer(RowKind::ExponentialHistogram);
    let mut range = PieceRange::new(piece);
    let mut non_finite = 0;

    for resource_metrics in &request.resource_metrics {
        let items = resource_metrics.scope_metrics.iter().map(scope_points);
        match range.enter(items.sum()) {
            Reach::Before => continue,
            Reach::After => break,
            Reach::Inside => {}
        }
        let resource_attrs = resource_attr_map(resource_metrics.resource.as_ref());
        let service_name = service_name(&resource_attrs);

        for scope_metrics in &resource_metrics.scope_metrics {
            match range.enter(scope_points(scope_metrics)) {
                Reach::Before => continue,
                Reach::After => break,
                Reach::Inside => {}
            }
            let scope = scope_metrics.scope.as_ref();
            let scope_attrs = scope_attr_map(scope);
            let context = RowContext::new(
                &service_name,
                &resource_attrs,
                &resource_metrics.schema_url,
                scope,
                &scope_attrs,
                &scope_metrics.schema_url,
                piece.retention_days,
            );

            for metric in &scope_metrics.metrics {
                match metric.data.as_ref() {
                    Some(metric::Data::Gauge(gauge)) => {
                        for point in range.take(&gauge.data_points).unwrap_or_default() {
                            push_metric(&mut gauges, &number_row(point, metric, &context), &mut non_finite)?;
                        }
                    }
                    Some(metric::Data::Sum(sum)) => {
                        for point in range.take(&sum.data_points).unwrap_or_default() {
                            let row = MetricRow {
                                aggregation_temporality: Some(sum.aggregation_temporality),
                                is_monotonic: Some(sum.is_monotonic),
                                ..number_row(point, metric, &context)
                            };
                            push_metric(&mut sums, &row, &mut non_finite)?;
                        }
                    }
                    Some(metric::Data::Histogram(histogram_data)) => {
                        let points = range.take(&histogram_data.data_points);
                        for point in points.unwrap_or_default() {
                            let row = metric_row(
                                metric,
                                &context,
                                &PointParts {
                                    attributes: &point.attributes,
                                    start_time_unix_nano: point.start_time_unix_nano,
                                    time_unix_nano: point.time_unix_nano,
                                    flags: point.flags,
                                    exemplars: &point.exemplars,
                                },
                            );
                            let row =
                                histogram_row(point, histogram_data.aggregation_temporality, row);
                            push_metric(&mut histograms, &row, &mut non_finite)?;
                        }
                    }
                    Some(metric::Data::ExponentialHistogram(exp)) => {
                        for point in range.take(&exp.data_points).unwrap_or_default() {
                            let row = metric_row(
                                metric,
                                &context,
                                &PointParts {
                                    attributes: &point.attributes,
                                    start_time_unix_nano: point.start_time_unix_nano,
                                    time_unix_nano: point.time_unix_nano,
                                    flags: point.flags,
                                    exemplars: &point.exemplars,
                                },
                            );
                            let row =
                                exponential_histogram_row(point, exp.aggregation_temporality, row);
                            push_metric(&mut exponential_histograms, &row, &mut non_finite)?;
                        }
                    }
                    Some(metric::Data::Summary(summary)) => {
                        // Built for the first count or sum row of this piece: an empty summary,
                        // or a piece holding only quantile rows, reserves nothing for them.
                        let names = std::cell::OnceCell::new();
                        for point in &summary.data_points {
                            for row in range.within(summary_point_rows(point)) {
                                let (buffer, row) = match row {
                                    0 | 1 => {
                                        let names = names.get_or_init(|| SummaryNames::of(metric));
                                        (&mut sums, names.total_row(row, point, &context))
                                    }
                                    _ => (&mut gauges, quantile_row(row - 2, point, metric, &context)),
                                };
                                push_metric(buffer, &row, &mut non_finite)?;
                            }
                        }
                    }
                    None => {}
                }
            }
        }
    }

    let row_count = gauges.rows + sums.rows + histograms.rows + exponential_histograms.rows;
    let mut frames: Vec<EncodedFrame> = [
        (gauges, &datasources.metrics_gauge),
        (sums, &datasources.metrics_sum),
        (histograms, &datasources.metrics_histogram),
        (
            exponential_histograms,
            &datasources.metrics_exponential_histogram,
        ),
    ]
    .into_iter()
    .filter_map(|(buffer, datasource)| {
        buffer.into_frame(
            org_id,
            routing_key,
            TelemetrySignal::Metrics,
            datasource,
            piece.retention_days,
        )
    })
    .collect();
    // Committed in datasource order, as the frames always were.
    frames.sort_by(|a, b| a.datasource.cmp(&b.datasource));

    Ok((
        frames,
        AcceptStats {
            rows: row_count,
            dropped: 0,
            non_finite,
        },
    ))
}

/// The exemplar columns of one metric row: five parallel arrays, one per column.
struct EncodedExemplars {
    trace_ids: Vec<String>,
    span_ids: Vec<String>,
    timestamps: Vec<String>,
    values: Vec<f64>,
    filtered_attributes: Vec<Map<String, Value>>,
}

fn encode_exemplars(exemplars: &[Exemplar]) -> EncodedExemplars {
    let mut trace_ids = Vec::with_capacity(exemplars.len());
    let mut span_ids = Vec::with_capacity(exemplars.len());
    let mut timestamps = Vec::with_capacity(exemplars.len());
    let mut values = Vec::with_capacity(exemplars.len());
    let mut filtered_attributes = Vec::with_capacity(exemplars.len());
    for exemplar in exemplars {
        trace_ids.push(bytes_hex(&exemplar.trace_id));
        span_ids.push(bytes_hex(&exemplar.span_id));
        timestamps.push(format_timestamp_nano(exemplar.time_unix_nano));
        values.push(match exemplar.value {
            Some(opentelemetry_proto::tonic::metrics::v1::exemplar::Value::AsDouble(value)) => {
                value
            }
            #[expect(
                clippy::cast_precision_loss,
                reason = "exemplars share the f64 column of the point they annotate"
            )]
            Some(opentelemetry_proto::tonic::metrics::v1::exemplar::Value::AsInt(value)) => {
                value as f64
            }
            None => 0.0,
        });
        filtered_attributes.push(attr_map(&exemplar.filtered_attributes));
    }
    EncodedExemplars {
        trace_ids,
        span_ids,
        timestamps,
        values,
        filtered_attributes,
    }
}

/// The signal of a frame of pre-serialized rows and what its rows are stamped with.
#[derive(Clone, Copy)]
pub(super) struct FrameStamp {
    pub(super) signal: TelemetrySignal,
    pub(super) retention_days: Option<u16>,
}

/// Pre-serialized rows as one frame, each row followed by a newline.
pub(super) fn rows_to_frames(
    org_id: &str,
    routing_key: u64,
    stamp: FrameStamp,
    datasource: String,
    rows: &[Vec<u8>],
) -> Vec<EncodedFrame> {
    if rows.is_empty() {
        return Vec::new();
    }
    let FrameStamp {
        signal,
        retention_days,
    } = stamp;
    debug_assert!(
        rows.iter().all(|row| row_stamp(row) == retention_days),
        "a {datasource} row is not stamped with its frame's retention_days"
    );
    let mut payload = Vec::with_capacity(rows.iter().map(Vec::len).sum::<usize>() + rows.len());
    for row in rows {
        payload.extend_from_slice(row);
        payload.push(b'\n');
    }
    vec![EncodedFrame {
        routing_key,
        org_id: org_id.to_owned(),
        signal,
        destination: ExportDestination::Tinybird,
        datasource,
        retention_days,
        row_count: rows.len(),
        payload: Bytes::from(payload),
    }]
}

/// The top-level `retention_days` of one NDJSON row, the only part of it read.
#[derive(serde::Deserialize)]
struct StampedRow {
    retention_days: Option<u16>,
}

fn row_stamp(row: &[u8]) -> Option<u16> {
    serde_json::from_slice::<StampedRow>(row)
        .ok()
        .and_then(|row| row.retention_days)
}

/// The column a row's day is read from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DayField {
    StartTime,
    Timestamp,
    OccurredAt,
}

/// The first ten characters of a row's time, its date. Any other spelling of a time only
/// splits finer. Zeros when the row has none.
pub(super) type RowDay = [u8; 10];

#[derive(serde::Deserialize)]
struct DatedRow<'a> {
    start_time: Option<&'a str>,
    timestamp: Option<&'a str>,
    #[serde(rename = "OccurredAt")]
    occurred_at: Option<&'a str>,
}

pub(super) fn row_day(row: &[u8], field: DayField) -> RowDay {
    let date = |time: &str| {
        let mut day = RowDay::default();
        for (slot, byte) in day.iter_mut().zip(time.bytes()) {
            *slot = byte;
        }
        day
    };
    if let Ok(row) = serde_json::from_slice::<DatedRow>(row) {
        let time = match field {
            DayField::StartTime => row.start_time,
            DayField::Timestamp => row.timestamp,
            DayField::OccurredAt => row.occurred_at,
        };
        return time.map(date).unwrap_or_default();
    }
    // A sender's own row may hold a time as a number or with escapes.
    let key = match field {
        DayField::StartTime => "start_time",
        DayField::Timestamp => "timestamp",
        DayField::OccurredAt => "OccurredAt",
    };
    match serde_json::from_slice::<Value>(row).ok().and_then(|mut row| row.get_mut(key).map(Value::take)) {
        Some(Value::String(time)) => date(&time),
        Some(time) => date(&time.to_string()),
        None => RowDay::default(),
    }
}

/// The stamp of a frame read back from the WAL, whose head carries none: its first
/// row's. Rows without one (written by an older build) take the signal's default.
pub(super) fn replayed_stamp(signal: TelemetrySignal, payload: &[u8]) -> Option<u16> {
    let default = signal.retention_signal()?.default_stamp();
    let first = payload.split(|byte| *byte == b'\n').next();
    Some(first.and_then(row_stamp).unwrap_or(default))
}

/// Whether the encoder stores `span` under `policy`, for the row estimate.
pub(crate) fn keeps_span(org_id: &str, span: &Span, policy: &SamplingPolicy) -> bool {
    should_keep_trace(org_id, &bytes_hex(&span.trace_id), span, policy)
}

/// What the gateway sampler decided for a span, which sets the weight it is stored with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Sampling {
    Dropped,
    /// Kept with certainty: nothing is sampled, or an always-keep rule matched.
    Certain,
    /// Kept by the ratio, so it stands for 1/ratio spans.
    ByRatio,
}

pub(super) fn should_keep_trace(org_id: &str, trace_id: &str, span: &Span, policy: &SamplingPolicy) -> bool {
    sampling_verdict(org_id, trace_id, span, policy) != Sampling::Dropped
}

pub(super) fn sampling_verdict(org_id: &str, trace_id: &str, span: &Span, policy: &SamplingPolicy) -> Sampling {
    let ratio = policy.clamped_ratio();
    if ratio >= 1.0 {
        return Sampling::Certain;
    }
    if policy.always_keep_error_spans
        && span
            .status
            .as_ref()
            .is_some_and(|status| status.code == status::StatusCode::Error as i32)
    {
        return Sampling::Certain;
    }
    if let Some(ms) = policy.always_keep_slow_spans_ms {
        let duration_ms = span
            .end_time_unix_nano
            .saturating_sub(span.start_time_unix_nano)
            / 1_000_000;
        if duration_ms >= ms {
            return Sampling::Certain;
        }
    }
    let key = if trace_id.is_empty() {
        format!("{org_id}:{}", bytes_hex(&span.span_id))
    } else {
        format!("{org_id}:{trace_id}")
    };
    #[expect(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "float-to-int casts saturate, so ratios of 0.0 and 1.0 land exactly on 0 and \
                  u64::MAX; the mantissa loss in between moves the threshold by less than one trace"
    )]
    let threshold = (ratio * u64::MAX as f64) as u64;
    if hash64(&key) <= threshold {
        Sampling::ByRatio
    } else {
        Sampling::Dropped
    }
}

fn format_sample_rate(sample_rate: f64) -> String {
    if sample_rate.fract() == 0.0 {
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "the branch has already established an integral value, and saturation is the \
                      right answer for the out-of-range rates that never reach here"
        )]
        let whole = sample_rate as u64;
        format!("{whole}")
    } else {
        // Whole millionths, halves rounded up: the rule engine's TypeScript twin writes the
        // same digits, where `{:.6}` would round an exact half to even.
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "a rate with a fraction is below 2^52, so its millionths fit"
        )]
        let millionths = (sample_rate * 1e6).round() as u128;
        format!("{}.{:06}", millionths / 1_000_000, millionths % 1_000_000)
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    }
}

/// The span attribute the warehouse reads a span's sampling weight from.
pub(crate) const SAMPLE_RATE_ATTR: &str = "SampleRate";

/// The weight a tracestate `th:` rejection threshold gives a span.
fn threshold_weight(trace_state: &str) -> Option<f64> {
    let is_hex = |byte: &u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    let digits = trace_state
        .match_indices("th:")
        .map(|(at, tag)| &trace_state.as_bytes()[at + tag.len()..])
        .find(|rest| rest.first().is_some_and(is_hex))?;
    // The first sixteen digits, zero-padded on the right: a fraction of 2^64.
    let threshold = digits
        .iter()
        .take_while(|byte| is_hex(byte))
        .chain(std::iter::repeat(&b'0'))
        .take(16)
        .filter_map(|byte| char::from(*byte).to_digit(16))
        .fold(0_u64, |value, digit| value << 4 | u64::from(digit));
    #[expect(
        clippy::cast_precision_loss,
        reason = "the warehouse divides the same integer as a float"
    )]
    let rejected = threshold as f64 / 2f64.powi(64);
    Some(1.0 / (1.0 - rejected).max(0.0001))
}

/// The weight a span already carries, as the warehouse works it out (`SAMPLE_RATE_EXPR` in
/// `packages/domain/src/tinybird/datasources.ts`): its `SampleRate` attribute when that is at
/// least 1, else its tracestate threshold, else 1. One difference: an infinite `SampleRate` is
/// no weight here, since writing it on would make every sum over the span infinite.
fn carried_sample_weight(sample_rate: Option<&str>, trace_state: &str) -> f64 {
    sample_rate
        .and_then(|text| text.parse::<f64>().ok())
        .filter(|weight| weight.is_finite() && *weight >= 1.0)
        .or_else(|| threshold_weight(trace_state))
        .unwrap_or(1.0)
}

/// The `SampleRate` of a span one more sampler kept one in `factor` of: the weight it carried
/// times `factor`. Written as the attribute, it is what the warehouse reads first.
pub(crate) fn scaled_sample_rate(sample_rate: Option<&str>, trace_state: &str, factor: f64) -> String {
    let weight = carried_sample_weight(sample_rate, trace_state) * factor;
    format_sample_rate(weight.min(1e18))
}

fn attr_map(attributes: &[KeyValue]) -> Map<String, Value> {
    let mut out = Map::with_capacity(attributes.len());
    for attribute in attributes {
        // The value's text moves into the map: a row holds one copy of it.
        let value = attribute
            .value
            .as_ref()
            .map(any_value_string)
            .unwrap_or_default();
        out.insert(attribute.key.clone(), Value::String(value));
    }
    out
}

pub(crate) fn any_value_string(value: &AnyValue) -> String {
    any_value_text(value).into_owned()
}

/// A value as the text a row stores, borrowed where it already is that text.
fn any_value_text(value: &AnyValue) -> Cow<'_, str> {
    match value.value.as_ref() {
        Some(any_value::Value::StringValue(value)) => Cow::Borrowed(value),
        Some(any_value::Value::BoolValue(value)) => Cow::Owned(value.to_string()),
        Some(any_value::Value::IntValue(value)) => Cow::Owned(value.to_string()),
        Some(any_value::Value::DoubleValue(value)) => Cow::Owned(value.to_string()),
        // Text sent as bytes (LangSmith's prompt and completion) stays
        // readable. Binary is hex, including binary that happens to be valid
        // UTF-8: a control character other than whitespace marks it.
        Some(any_value::Value::BytesValue(value)) => match std::str::from_utf8(value) {
            Ok(text)
                if !text
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r')) =>
            {
                Cow::Borrowed(text)
            }
            _ => Cow::Owned(bytes_hex(value)),
        },
        Some(any_value::Value::ArrayValue(_) | any_value::Value::KvlistValue(_)) => {
            Cow::Owned(serde_json::to_string(&any_value_json(value)).unwrap_or_default())
        }
        // String-table references (OTLP 1.9 experimental encoding) cannot be resolved
        // without the sender's dictionary, which the gateway does not accept yet.
        Some(any_value::Value::StringValueStrindex(_)) | None => Cow::Borrowed(""),
    }
}

/// An array or map as JSON. Scalars keep their string form, as flat arrays and
/// maps always have, but a nested array or map stays JSON instead of becoming
/// a string of escaped JSON (structured `gen_ai.input.messages`).
fn any_value_json(value: &AnyValue) -> Value {
    match value.value.as_ref() {
        Some(any_value::Value::ArrayValue(array)) => {
            Value::Array(array.values.iter().map(any_value_json).collect())
        }
        Some(any_value::Value::KvlistValue(kvlist)) => Value::Object(
            kvlist
                .values
                .iter()
                .map(|kv| {
                    let value = kv.value.as_ref().map_or(Value::from(""), any_value_json);
                    (kv.key.clone(), value)
                })
                .collect(),
        ),
        _ => Value::String(any_value_string(value)),
    }
}

fn span_kind(kind: i32) -> &'static str {
    match kind {
        x if x == span::SpanKind::Internal as i32 => "Internal",
        x if x == span::SpanKind::Server as i32 => "Server",
        x if x == span::SpanKind::Client as i32 => "Client",
        x if x == span::SpanKind::Producer as i32 => "Producer",
        x if x == span::SpanKind::Consumer as i32 => "Consumer",
        _ => "Unspecified",
    }
}

fn status_code(code: i32) -> &'static str {
    match code {
        x if x == status::StatusCode::Ok as i32 => "Ok",
        x if x == status::StatusCode::Error as i32 => "Error",
        _ => "Unset",
    }
}

fn severity_number_to_text(n: i32) -> &'static str {
    match n {
        1..=4 => "TRACE",
        5..=8 => "DEBUG",
        9..=12 => "INFO",
        13..=16 => "WARN",
        17..=20 => "ERROR",
        21..=24 => "FATAL",
        _ => "",
    }
}

pub(crate) fn bytes_hex(bytes: &[u8]) -> String {
    if bytes.is_empty() || bytes.iter().all(|byte| *byte == 0) {
        return String::new();
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn format_timestamp_nano(unix_nano: u64) -> String {
    // DateTime64(9) is an Int64 of nanoseconds: anything past i64::MAX (year 2262+)
    // fails the whole insert with DECIMAL_OVERFLOW, so it maps to epoch like 0 does.
    let Ok(unix_nano) = i64::try_from(unix_nano) else {
        return "1970-01-01 00:00:00.000000000".to_owned();
    };
    if unix_nano == 0 {
        return "1970-01-01 00:00:00.000000000".to_owned();
    }
    let secs = unix_nano / 1_000_000_000;
    let nanos = u32::try_from(unix_nano % 1_000_000_000).unwrap_or_default();
    let Some(dt) = chrono::DateTime::from_timestamp(secs, nanos) else {
        return "1970-01-01 00:00:00.000000000".to_owned();
    };
    dt.format("%Y-%m-%d %H:%M:%S.%f").to_string()
}

pub(super) fn hash64(value: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

/// Each frame's rows for a request, planned and then encoded piece by piece as
/// `accept_*` does but with no pipeline behind it: for the benches and the tests.
#[doc(hidden)]
pub fn encode_frames(
    org_id: &str,
    source: RowSource<'_>,
    piece_bytes: u64,
) -> Result<Vec<(String, Bytes)>, PipelineError> {
    let plan = source.plan(org_id, piece_bytes);
    let mut out = Vec::new();
    encode_pieces(org_id, source, &plan, |frames| out.extend(frames))?;
    Ok(out)
}

/// Each piece of `plan` in turn, handed to `sink` before the next is built.
#[doc(hidden)]
pub fn encode_pieces(
    org_id: &str,
    source: RowSource<'_>,
    plan: &RowPlan,
    mut sink: impl FnMut(Vec<(String, Bytes)>),
) -> Result<(), PipelineError> {
    let datasources = DatasourceNames::defaults();
    for piece in &plan.pieces {
        let (frames, _) = source.encode(&datasources, org_id, plan, piece)?;
        sink(
            frames
                .into_iter()
                .map(|frame| (frame.datasource, frame.payload))
                .collect(),
        );
    }
    Ok(())
}

fn payloads(frames: Vec<(String, Bytes)>) -> Vec<Bytes> {
    frames.into_iter().map(|(_, payload)| payload).collect()
}

#[doc(hidden)]
pub fn encode_trace_rows(
    org_id: &str,
    request: &ExportTraceServiceRequest,
    policy: &SamplingPolicy,
    attribute_mappings: &[AttributeMappingRule],
) -> Result<Vec<Bytes>, PipelineError> {
    let source = RowSource::Traces {
        request,
        policy,
        mappings: attribute_mappings,
    };
    encode_frames(org_id, source, row_budget::ROW_PIECE_BYTES).map(payloads)
}

#[doc(hidden)]
pub fn encode_log_rows(request: &ExportLogsServiceRequest) -> Result<Vec<Bytes>, PipelineError> {
    encode_frames("org", RowSource::Logs(request), row_budget::ROW_PIECE_BYTES).map(payloads)
}

#[doc(hidden)]
pub fn encode_metric_rows(
    request: &ExportMetricsServiceRequest,
) -> Result<Vec<Bytes>, PipelineError> {
    encode_frames(
        "org",
        RowSource::Metrics(request),
        row_budget::ROW_PIECE_BYTES,
    )
    .map(payloads)
}
