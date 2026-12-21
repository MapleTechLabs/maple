//! Inflates and decodes request bodies into OTLP, inside the decode memory budget.
use axum::body::Bytes;
use axum::http::StatusCode;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::decompress::{
    gunzip_declared, gunzip_members_declared, gunzip_members_len_bounded, snappy_declared_len,
    unsnap_declared, GunzipError, SnappyError,
};
use maple_ingest::otel::{decode_internal_span, parse_internal_span, record_stage_error};
use maple_ingest::otlp_json;
use maple_ingest::prometheus_remote_write;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::row_budget::{self, ForwardBody, RowEstimate};
use maple_ingest::telemetry::{SamplingPolicy, SourceStamps};
use maple_ingest::vercel_ai_gateway_drain;
use maple_ingest::vercel_event_drains::{self, EventDrain};
use maple_ingest::vercel_logs;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::logs::v1::LogRecord;
use prost::Message;
use tracing::{error, warn, Span};

use crate::admission::{ApiError, FailureKind};
use crate::otlp_ingest::Ingress;
use crate::{current_time_unix_nano, AppState, Signal};

pub(crate) enum DecodedPayload {
    Traces(ExportTraceServiceRequest),
    Logs(ExportLogsServiceRequest),
    Metrics(ExportMetricsServiceRequest),
}

impl DecodedPayload {
    pub(crate) fn signal(&self) -> Signal {
        match self {
            Self::Traces(_) => Signal::Traces,
            Self::Logs(_) => Signal::Logs,
            Self::Metrics(_) => Signal::Metrics,
        }
    }

    pub(crate) fn encoded_len(&self) -> usize {
        match self {
            Self::Traces(request) => request.encoded_len(),
            Self::Logs(request) => request.encoded_len(),
            Self::Metrics(request) => request.encoded_len(),
        }
    }

    pub(crate) fn resource_count(&self) -> usize {
        match self {
            Self::Traces(request) => request.resource_spans.len(),
            Self::Logs(request) => request.resource_logs.len(),
            Self::Metrics(request) => request.resource_metrics.len(),
        }
    }

    /// The retention policy the payload's rows are kept under.
    pub(crate) const fn retention_signal(&self) -> RetentionSignal {
        match self {
            Self::Traces(_) => RetentionSignal::Traces,
            Self::Logs(_) => RetentionSignal::Logs,
            Self::Metrics(_) => RetentionSignal::Metrics,
        }
    }

    /// Orders the resources by the period their rows are stored for, each period's
    /// in the order they came, so one period's rows are planned as one run.
    pub(crate) fn group_by_stamp(&mut self, stamps: SourceStamps<'_>) {
        match self {
            Self::Traces(request) => request
                .resource_spans
                .sort_by_key(|resource| stamps.of(resource.resource.as_ref())),
            Self::Logs(request) => request
                .resource_logs
                .sort_by_key(|resource| stamps.of(resource.resource.as_ref())),
            Self::Metrics(request) => request
                .resource_metrics
                .sort_by_key(|resource| stamps.of(resource.resource.as_ref())),
        }
    }

    /// The items of each resource with the period they are stored for, to split billed bytes by.
    pub(crate) fn stamp_shares(&self, stamps: SourceStamps<'_>) -> Vec<(u16, usize)> {
        if stamps.is_uniform() {
            return vec![(stamps.of(None), 1)];
        }
        match self {
            Self::Traces(request) => request
                .resource_spans
                .iter()
                .map(|resource| {
                    let items: usize = resource.scope_spans.iter().map(|scope| scope.spans.len()).sum();
                    (stamps.of(resource.resource.as_ref()), items)
                })
                .collect(),
            Self::Logs(request) => request
                .resource_logs
                .iter()
                .map(|resource| {
                    let items: usize = resource.scope_logs.iter().map(|scope| scope.log_records.len()).sum();
                    (stamps.of(resource.resource.as_ref()), items)
                })
                .collect(),
            Self::Metrics(request) => request
                .resource_metrics
                .iter()
                .map(|resource| {
                    let items: usize = resource.scope_metrics.iter().map(|scope| scope.metrics.len()).sum();
                    (stamps.of(resource.resource.as_ref()), items)
                })
                .collect(),
        }
    }

    pub(crate) fn item_count(&self) -> usize {
        match self {
            Self::Traces(request) => count_trace_items(request),
            Self::Logs(request) => count_log_items(request),
            Self::Metrics(request) => count_metric_items(request),
        }
    }

    /// The rows this payload would be stored as, unsampled: what a collector it is
    /// forwarded to writes.
    pub(crate) fn rows(&self, org_id: &str) -> RowEstimate {
        match self {
            Self::Traces(request) => {
                row_budget::trace_rows(org_id, request, &SamplingPolicy::default(), &[])
            }
            Self::Logs(request) => row_budget::log_rows(request),
            Self::Metrics(request) => row_budget::metric_rows(request),
        }
    }

    /// The body this payload is forwarded as, costed so it is reserved before it is built.
    pub(crate) fn forward_body(
        &self,
        payload_format: PayloadFormat,
        gzip: bool,
    ) -> Result<ForwardBody, ApiError> {
        let json = matches!(payload_format, PayloadFormat::Json);
        match self {
            Self::Traces(request) => ForwardBody::of(request, json, gzip),
            Self::Logs(request) => ForwardBody::of(request, json, gzip),
            Self::Metrics(request) => ForwardBody::of(request, json, gzip),
        }
        .map_err(|_| self.serialize_failed())
    }

    pub(crate) fn encode(&self, body: &ForwardBody) -> Result<Vec<u8>, ApiError> {
        match self {
            Self::Traces(request) => body.build(request),
            Self::Logs(request) => body.build(request),
            Self::Metrics(request) => body.build(request),
        }
        .map_err(|_| self.serialize_failed())
    }

    fn serialize_failed(&self) -> ApiError {
        ApiError::service_unavailable(format!(
            "Failed to serialize {} payload",
            self.signal().path()
        ))
    }
}

#[derive(Clone, Copy)]
pub(crate) enum PayloadFormat {
    Protobuf,
    Json,
}

impl PayloadFormat {
    pub(crate) fn content_type(self) -> &'static str {
        match self {
            Self::Protobuf => "application/x-protobuf",
            Self::Json => "application/json",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Protobuf => "protobuf",
            Self::Json => "json",
        }
    }
}

pub(crate) fn detect_payload_format(content_type: &str) -> Result<PayloadFormat, ApiError> {
    if content_type.contains("json") {
        return Ok(PayloadFormat::Json);
    }

    if content_type.contains("protobuf") || content_type == "application/octet-stream" {
        return Ok(PayloadFormat::Protobuf);
    }

    Err(ApiError::unsupported_media_type(
        "Unsupported content type (expected OTLP protobuf/json)",
    ))
}

/// What decoding `payload` would allocate, refused past `heap_budget` before any
/// of it is allocated.
fn otlp_decode_cost(
    signal: Signal,
    payload_format: PayloadFormat,
    payload: &[u8],
    heap_budget: u64,
) -> Result<u64, ApiError> {
    match payload_format {
        PayloadFormat::Protobuf => {
            decode_budget::protobuf_cost(signal.otlp_signal(), payload, heap_budget)
        }
        PayloadFormat::Json => decode_budget::json_cost(payload, heap_budget),
    }
    .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))
}

pub(crate) fn over_decode_budget(heap_budget: u64) -> ApiError {
    ApiError::payload_too_large(format!(
        "Request decodes past the {} MiB the gateway allows one request; send smaller batches",
        heap_budget / (1024 * 1024)
    ))
}

/// Why `decode_otlp_body` refused a body, and the stage that refused it, named as
/// the ingest spans' `error.type`.
pub(crate) struct DecodeRefusal {
    pub(crate) error: ApiError,
    pub(crate) stage: &'static str,
}

/// An OTLP body inflated and decoded, and the decode memory it holds until dropped.
pub(crate) struct DecodedBody {
    pub(crate) payload: DecodedPayload,
    pub(crate) decoded_bytes: usize,
    pub(crate) memory: DecodeReservation,
    /// What a Prometheus remote write body held, for that ingress only.
    pub(crate) prometheus: Option<prometheus_remote_write::Stats>,
    /// Items an OTLP/JSON body carried that did not decode and were left out.
    pub(crate) undecodable: usize,
}

/// How a request body is compressed.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum BodyEncoding {
    Identity,
    Gzip,
    /// A snappy block, as Prometheus remote write sends.
    Snappy,
}

impl BodyEncoding {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Identity => "identity",
            Self::Gzip => "gzip",
            Self::Snappy => "snappy",
        }
    }
}

pub(crate) static INGEST_DECODE_BUSY: FailureKind = FailureKind {
    tag: "@maple/ingest/DecodeBusy",
    code: "ingest_decode_busy",
    title: "Ingest gateway busy",
    recovery: "retry",
    retryable: true,
    error_kind: "decode_busy",
    retry_after_seconds: Some(1),
};

pub(crate) fn decode_busy() -> ApiError {
    ApiError::tagged(
        StatusCode::SERVICE_UNAVAILABLE,
        &INGEST_DECODE_BUSY,
        "Ingest gateway is busy decoding other requests; retry shortly",
    )
}

/// Inflates and decodes an OTLP body on the blocking pool, inside the process-wide
/// decode memory budget: the inflated size and the decode estimate are reserved
/// before they are allocated, and a request that does not fit is shed with a 503.
pub(crate) async fn decode_otlp_body(
    state: &AppState,
    body: Bytes,
    mut reservation: DecodeReservation,
    encoding: BodyEncoding,
    ingress: Ingress,
    payload_format: PayloadFormat,
) -> Result<DecodedBody, DecodeRefusal> {
    let signal = ingress.signal();
    let (max_decoded, heap_budget) = (
        state.config.max_decoded_body_bytes,
        state.config.max_decode_heap_bytes,
    );
    let parent = Span::current();
    tokio::task::spawn_blocking(move || {
        let refuse = |span: &Span, error: ApiError, stage: &'static str| {
            record_stage_error(span, stage, &error.message, error.status.is_server_error());
            DecodeRefusal { error, stage }
        };
        let decode_span = parent.in_scope(|| decode_internal_span(encoding.label(), body.len()));
        let payload = {
            let _guard = decode_span.enter();
            // Ensure the raw body is accounted for (a no-op when already reserved by `read_body_limited`).
            if !reservation.try_reserve_to(body.len() as u64) {
                return Err(refuse(&decode_span, decode_busy(), "decode_busy"));
            }
            let payload = if encoding == BodyEncoding::Identity {
                body
            } else {
                let invalid =
                    || ApiError::bad_request(format!("Invalid {} body", encoding.label()));
                // The size the body declares, checked and reserved before it is inflated.
                let declared = if encoding == BodyEncoding::Gzip {
                    decode_budget::gzip_declared_len(&body)
                } else {
                    snappy_declared_len(&body)
                }
                .ok_or_else(|| refuse(&decode_span, invalid(), "decode"))?;
                let declared = usize::try_from(declared).unwrap_or(usize::MAX);
                if declared > max_decoded {
                    return Err(refuse(&decode_span, too_large_decoded(), "payload_too_large"));
                }
                if !reservation.try_add(declared as u64) {
                    return Err(refuse(&decode_span, decode_busy(), "decode_busy"));
                }
                let inflated = if encoding == BodyEncoding::Gzip {
                    gunzip_otlp_body(&body, declared, max_decoded, &mut reservation)
                        .map_err(|(error, stage)| refuse(&decode_span, error, stage))
                } else {
                    unsnap_declared(&body, declared).map_err(|error| match error {
                        SnappyError::Invalid => refuse(&decode_span, invalid(), "decode"),
                        SnappyError::TooLarge => {
                            refuse(&decode_span, too_large_decoded(), "payload_too_large")
                        }
                    })
                }?;
                drop(body);
                Bytes::from(inflated)
            };
            decode_span.record("maple.ingest.decoded_bytes", payload.len());
            payload
        };
        let parse_span =
            parent.in_scope(|| parse_internal_span(payload_format.label(), signal.path()));
        let _guard = parse_span.enter();
        let mut retained = None;
        // A drain's body is JSON whatever `payload_format` it is forwarded as.
        let estimate = match ingress {
            Ingress::Otlp(_) => otlp_decode_cost(signal, payload_format, &payload, heap_budget),
            Ingress::VercelLogDrain
            | Ingress::VercelAiGatewayDrain
            | Ingress::VercelEventDrain(_) => decode_budget::ndjson_cost(&payload, heap_budget)
                .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget)),
            Ingress::PrometheusRemoteWrite => {
                prometheus_remote_write::decode_cost(&payload, heap_budget)
                    .map(|cost| {
                        // Less than the peak: the decoded request is gone once mapped.
                        retained = Some(cost.retained);
                        cost.peak
                    })
                    .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))
            }
        }
        .map_err(|error| refuse(&parse_span, error, "payload_too_large"))?;
        parse_span.record("maple.ingest.decode_heap_estimate", estimate);
        if !reservation.try_add(estimate) {
            return Err(refuse(&parse_span, decode_busy(), "decode_busy"));
        }
        let mut prometheus = None;
        let mut undecodable = Undecodable::default();
        let decoded = match ingress {
            Ingress::Otlp(_) => {
                decode_otlp_payload(signal, payload_format, &payload).map(|(decoded, lost)| {
                    undecodable = lost;
                    decoded
                })
            }
            Ingress::VercelLogDrain => decode_vercel_logs(&payload),
            Ingress::VercelAiGatewayDrain => decode_vercel_ai_gateway(&payload),
            Ingress::VercelEventDrain(drain) => decode_vercel_event_drain(drain, &payload),
            Ingress::PrometheusRemoteWrite => {
                decode_prometheus_remote_write(&payload).map(|(decoded, stats)| {
                    prometheus = Some(stats);
                    decoded
                })
            }
        }
        .map_err(|error| refuse(&parse_span, error, "enrich"))?;
        parse_span.record("maple.ingest.item_count", decoded.item_count());
        parse_span.record("maple.ingest.undecodable_items", undecodable.items);
        // A remote write is metered as the OTLP it becomes. On the wire a series carries
        // its labels once and every stored point carries them, so the wire size would
        // let a series with many samples store far more than it is billed for.
        let decoded_bytes = match (&decoded, ingress) {
            (DecodedPayload::Metrics(request), Ingress::PrometheusRemoteWrite) => {
                request.encoded_len()
            }
            // Items taken out of the request as undecodable are not metered.
            _ => payload
                .len()
                .saturating_sub(undecodable.bytes)
                .max(undecodable.kept_bytes),
        };
        // Everything after decoding is sized for a body of at most `max_decoded` bytes,
        // so a write may not fan out into more OTLP than an OTLP request may carry.
        if matches!(ingress, Ingress::PrometheusRemoteWrite) && decoded_bytes > max_decoded {
            return Err(refuse(&parse_span, too_large_mapped(), "payload_too_large"));
        }
        // Only the decoded form outlives this closure; the buffers go with it.
        drop(payload);
        reservation.shrink_to(retained.unwrap_or(estimate));
        Ok(DecodedBody {
            payload: decoded,
            decoded_bytes,
            memory: reservation,
            prometheus,
            undecodable: undecodable.items,
        })
    })
    .await
    .unwrap_or_else(|join_error| {
        error!(error = %join_error, "OTLP decode task failed");
        Err(DecodeRefusal {
            error: ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            stage: "decode_panic",
        })
    })
}

/// Inflates a gzip body whose trailer declares `declared` bytes, already reserved.
/// The trailer covers the last member only, so a body the one-member read refuses is
/// measured whole under the ceiling and, when it is several members, read as one.
pub(crate) fn gunzip_otlp_body(
    body: &[u8],
    declared: usize,
    max_decoded: usize,
    reservation: &mut DecodeReservation,
) -> Result<Vec<u8>, (ApiError, &'static str)> {
    let refusal = |error: GunzipError| match error {
        GunzipError::Invalid(_) => (ApiError::bad_request("Invalid gzip body"), "decode"),
        GunzipError::TooLarge => (too_large_decoded(), "payload_too_large"),
    };
    if let Ok(inflated) = gunzip_declared(body, declared) {
        return Ok(inflated);
    }
    let total = gunzip_members_len_bounded(body, max_decoded).map_err(refusal)?;
    let total = usize::try_from(total).unwrap_or(usize::MAX);
    if total > declared && !reservation.try_add((total - declared) as u64) {
        return Err((decode_busy(), "decode_busy"));
    }
    gunzip_members_declared(body, total).map_err(refusal)
}

pub(crate) fn too_large_decoded() -> ApiError {
    ApiError::payload_too_large("Decompressed request body too large")
}

fn too_large_mapped() -> ApiError {
    ApiError::payload_too_large(
        "This remote write holds more metric data than one request may carry; send fewer \
         samples per request",
    )
}

#[hotpath::measure]
pub(crate) fn decode_otlp_payload(
    signal: Signal,
    payload_format: PayloadFormat,
    payload: &[u8],
) -> Result<(DecodedPayload, Undecodable), ApiError> {
    use opentelemetry_proto::tonic::logs::v1::LogRecord;
    use opentelemetry_proto::tonic::metrics::v1::Metric;
    use opentelemetry_proto::tonic::trace::v1::Span as OtlpSpan;

    // Protobuf decodes whole or not at all.
    let whole = |decoded| Ok((decoded, Undecodable::default()));
    match (signal, payload_format) {
        (Signal::Traces, PayloadFormat::Protobuf) => {
            let request = ExportTraceServiceRequest::decode(payload)
                .map_err(|e| invalid_payload("traces", "protobuf", e))?;
            whole(DecodedPayload::Traces(request))
        }
        (Signal::Logs, PayloadFormat::Protobuf) => {
            let request = ExportLogsServiceRequest::decode(payload)
                .map_err(|e| invalid_payload("logs", "protobuf", e))?;
            whole(DecodedPayload::Logs(request))
        }
        (Signal::Metrics, PayloadFormat::Protobuf) => {
            let request = ExportMetricsServiceRequest::decode(payload)
                .map_err(|e| invalid_payload("metrics", "protobuf", e))?;
            whole(DecodedPayload::Metrics(request))
        }
        (Signal::Traces, PayloadFormat::Json) => {
            let (request, lost) = decode_otlp_json::<_, OtlpSpan>(
                payload,
                "traces",
                &otlp_json::SPANS,
                count_trace_items,
            )?;
            Ok((DecodedPayload::Traces(request), lost))
        }
        (Signal::Logs, PayloadFormat::Json) => {
            let (request, lost) = decode_otlp_json::<_, LogRecord>(
                payload,
                "logs",
                &otlp_json::LOG_RECORDS,
                count_log_items,
            )?;
            Ok((DecodedPayload::Logs(request), lost))
        }
        (Signal::Metrics, PayloadFormat::Json) => {
            let (request, lost) = decode_otlp_json::<_, Metric>(
                payload,
                "metrics",
                &otlp_json::METRICS,
                count_metric_points,
            )?;
            Ok((DecodedPayload::Metrics(request), lost))
        }
    }
}

fn decode_prometheus_remote_write(
    payload: &[u8],
) -> Result<(DecodedPayload, prometheus_remote_write::Stats), ApiError> {
    let (request, stats) = prometheus_remote_write::decode(payload).map_err(|_| {
        ApiError::bad_request(
            "Invalid Prometheus remote write payload (expected a prometheus.WriteRequest)",
        )
    })?;
    Ok((DecodedPayload::Metrics(request), stats))
}

pub(crate) fn decode_vercel_logs(payload: &[u8]) -> Result<DecodedPayload, ApiError> {
    let parsed = vercel_logs::parse(payload)
        .map_err(|e| ApiError::bad_request(format!("Invalid Vercel log drain payload: {e}")))?;
    if parsed.malformed_lines > 0 {
        warn!(
            malformed_lines = parsed.malformed_lines,
            "Vercel log drain delivery had lines that are not JSON; skipped them"
        );
    }
    Ok(DecodedPayload::Logs(vercel_logs::build_logs_request(
        &parsed.entries,
        current_time_unix_nano(),
    )))
}

pub(crate) fn decode_vercel_ai_gateway(payload: &[u8]) -> Result<DecodedPayload, ApiError> {
    let parsed = vercel_logs::parse(payload).map_err(|e| {
        ApiError::bad_request(format!("Invalid Vercel AI Gateway drain payload: {e}"))
    })?;
    if parsed.malformed_lines > 0 {
        warn!(
            malformed_lines = parsed.malformed_lines,
            "Vercel AI Gateway drain delivery had lines that are not JSON; skipped them"
        );
    }
    Ok(DecodedPayload::Traces(
        vercel_ai_gateway_drain::build_traces_request(&parsed.entries),
    ))
}

pub(crate) fn decode_vercel_event_drain(
    drain: EventDrain,
    payload: &[u8],
) -> Result<DecodedPayload, ApiError> {
    let label = drain.label();
    let parsed = vercel_logs::parse(payload)
        .map_err(|e| ApiError::bad_request(format!("Invalid Vercel {label} drain payload: {e}")))?;
    if parsed.malformed_lines > 0 {
        warn!(
            malformed_lines = parsed.malformed_lines,
            drain = label,
            "Vercel drain delivery had lines that are not JSON; skipped them"
        );
    }
    Ok(DecodedPayload::Logs(
        vercel_event_drains::build_logs_request(drain, &parsed.entries, current_time_unix_nano()),
    ))
}

/// OTLP/JSON decode, via the leniency pass in `otlp_json`.
///
/// Deserializing straight into the generated types rejects encodings the spec
/// says a receiver must accept (a `time_unix_nano` sent as a JSON number) and,
/// for metrics, silently discards the data points instead of failing. So the
/// payload goes through `serde_json::Value` first and is normalized onto the
/// encoding the derives handle. See `otlp_json` for the full list.
///
/// One item that does not decode is left out and counted, and the rest is taken.
/// `Item` is the type at `path`, and `count` what the decoded request holds of it.
fn decode_otlp_json<T, Item>(
    payload: &[u8],
    signal: &str,
    path: &otlp_json::ItemPath,
    count: fn(&T) -> usize,
) -> Result<(T, Undecodable), ApiError>
where
    T: serde::de::DeserializeOwned,
    Item: serde::de::DeserializeOwned,
{
    let root_field = path.root;
    let mut json: serde_json::Value =
        serde_json::from_slice(payload).map_err(|e| invalid_payload(signal, "JSON", e))?;
    if let Some(found) = otlp_json::snake_case_root(&json, root_field) {
        return Err(ApiError::bad_request(format!(
            "Invalid OTLP {signal} JSON payload: found the key `{found}`, but OTLP/JSON keys are \
             lowerCamelCase (`{root_field}`). Send lowerCamelCase keys, or protobuf."
        )));
    }
    otlp_json::normalize(&mut json, root_field);
    let sent = path.count(&json);
    let (request, sent, dropped, kept_bytes) = match serde_json::from_value::<T>(json) {
        Ok(request) => (request, sent, otlp_json::Dropped::default(), 0),
        Err(error) => {
            let refused = || invalid_payload(signal, "JSON", &error);
            // The tree went into the failed decode: read it again and leave out the
            // items that do not decode on their own.
            let mut json: serde_json::Value =
                serde_json::from_slice(payload).map_err(|_| refused())?;
            otlp_json::normalize(&mut json, root_field);
            let dropped =
                path.drop_undecodable(&mut json, |item| Item::deserialize(item).is_ok());
            let sent = path.count(&json);
            if dropped.removed == 0 || sent == 0 {
                return Err(refused());
            }
            let kept_bytes = json.to_string().len();
            let request = serde_json::from_value::<T>(json).map_err(|_| refused())?;
            (request, sent, dropped, kept_bytes)
        }
    };
    // A metric whose data does not decode still decodes, as a metric with no data.
    let decoded = count(&request);
    if decoded == 0 && sent > 0 {
        return Err(ApiError::bad_request(format!(
            "Invalid OTLP {signal} JSON payload: none of its {sent} {} could be decoded",
            if path.in_points { "data points" } else { "items" },
        )));
    }
    let undecodable = Undecodable {
        items: dropped.count + sent.saturating_sub(decoded),
        bytes: dropped.bytes,
        kept_bytes,
    };
    Ok((request, undecodable))
}

/// What an OTLP/JSON body carried that did not decode: the items, counted as a
/// partial success counts them, and the bytes of those left out of the request.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Undecodable {
    items: usize,
    bytes: usize,
    /// Compact size of what was kept: compact refused items can outgrow their raw text.
    kept_bytes: usize,
}

/// The parser's own complaint is the only thing that says *which* field a
/// customer's SDK got wrong, so it goes in the response body (and from there
/// onto the span) rather than being flattened into "Invalid OTLP payload".
/// Bounded because it is attacker-influenced and lands on a span attribute.
pub(crate) fn invalid_payload(signal: &str, format: &str, error: impl std::fmt::Display) -> ApiError {
    let mut detail = error.to_string();
    if detail.len() > MAX_PAYLOAD_ERROR_DETAIL {
        detail.truncate(
            (0..=MAX_PAYLOAD_ERROR_DETAIL)
                .rev()
                .find(|i| detail.is_char_boundary(*i))
                .unwrap_or(0),
        );
        detail.push('…');
    }
    ApiError::bad_request(format!("Invalid OTLP {signal} {format} payload: {detail}"))
}

pub(crate) const MAX_PAYLOAD_ERROR_DETAIL: usize = 200;

fn count_trace_items(request: &ExportTraceServiceRequest) -> usize {
    request
        .resource_spans
        .iter()
        .flat_map(|rs| &rs.scope_spans)
        .map(|ss| ss.spans.len())
        .sum()
}

pub(crate) fn count_log_items(request: &ExportLogsServiceRequest) -> usize {
    request
        .resource_logs
        .iter()
        .flat_map(|rl| &rl.scope_logs)
        .map(|sl| sl.log_records.len())
        .sum()
}

fn count_metric_items(request: &ExportMetricsServiceRequest) -> usize {
    request
        .resource_metrics
        .iter()
        .flat_map(|rm| &rm.scope_metrics)
        .map(|sm| sm.metrics.len())
        .sum()
}

/// Every data point of a metrics export, of every type, stored or not.
fn count_metric_points(request: &ExportMetricsServiceRequest) -> usize {
    use opentelemetry_proto::tonic::metrics::v1::metric::Data;

    request
        .resource_metrics
        .iter()
        .flat_map(|resource| &resource.scope_metrics)
        .flat_map(|scope| &scope.metrics)
        .map(|metric| match metric.data.as_ref() {
            Some(Data::Gauge(gauge)) => gauge.data_points.len(),
            Some(Data::Sum(sum)) => sum.data_points.len(),
            Some(Data::Histogram(histogram)) => histogram.data_points.len(),
            Some(Data::ExponentialHistogram(histogram)) => histogram.data_points.len(),
            Some(Data::Summary(summary)) => summary.data_points.len(),
            None => 0,
        })
        .sum()
}
