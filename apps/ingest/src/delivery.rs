//! Delivers a decoded payload: ingest rules, row admission, then the WAL or the collector.
use std::sync::Arc;
use std::time::Instant;

use axum::http::header::{CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::decode_budget::DecodeReservation;
use maple_ingest::ingest_rules::{self, RuleStats};
use maple_ingest::metrics;
use maple_ingest::otel::{
    accept_internal_span, forward_client_span, record_stage_error, resolve_config_internal_span,
};
use maple_ingest::retention::{self, RetentionSignal};
use maple_ingest::row_budget::RowEstimate;
use maple_ingest::telemetry::{
    AcceptStats, EventsStamps, ExportDestination, PipelineError, PlannedFailure, RowSource,
    SourceStamps, TelemetryPipeline,
};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use tracing::{debug, error, warn, Instrument, Span};

use crate::admission::{
    ApiError, INGEST_BACKPRESSURE, INGEST_COLLECTOR_UNAVAILABLE, INGEST_ENCODE_FAILED,
    INGEST_PAYLOAD_TOO_LARGE, INGEST_QUEUE_UNAVAILABLE, INGEST_ROWS_EXCEED_QUEUE,
    INGEST_ROW_EXPANSION, INGEST_RULES_SCAN_BUDGET, INGEST_RULES_UNAVAILABLE, INGEST_THROTTLED,
};
use crate::config::{
    batch_was_stored, duration_millis, uses_forward_path_for, uses_native_pipeline_for,
};
use crate::enrichment::Retained;
use crate::payload::{DecodedPayload, PayloadFormat, INGEST_DECODE_BUSY};
use crate::resolvers::NamedSource;
use crate::{
    current_time_millis, rules_gateway, AppState, ResolvedIngestKey, Signal, SENTINEL_ORG_ID,
};

/// Map a telemetry pipeline rejection to the client-facing HTTP error.
///
/// Transient queue conditions (`Throttled` = per-org byte cap, `Backpressure` =
/// lane channel full) are retryable and surface as **429** — via
/// `otel_status_for_rejection` these become `Ok` spans, so a customer's slow
/// BYO-ClickHouse target (which backs the lane up) does not flood our error
/// dashboards as "Unknown Error" 503s. A backend failure worth resending
/// (`QueueUnavailable` = WAL I/O) stays **503**. `Encode` is permanent, so it is a
/// **400** an exporter does not retry, and still an `Error` span.
///
/// Single source of truth for both the OTLP signal path and the session-replay
/// handlers, which previously diverged (the replay paths blanket-mapped every
/// variant to 503).
pub(crate) fn api_error_from_pipeline(error: &PipelineError) -> ApiError {
    match error {
        PipelineError::Throttled(detail) => ApiError::tagged(
            StatusCode::TOO_MANY_REQUESTS,
            &INGEST_THROTTLED,
            "This org's ingest queue is at capacity. No data was written; resend this batch after the suggested delay.",
        )
        .with_detail(*detail),
        PipelineError::Backpressure(detail) => ApiError::tagged(
            StatusCode::TOO_MANY_REQUESTS,
            &INGEST_BACKPRESSURE,
            "The export lane for this org is saturated. No data was written; resend this batch after the suggested delay.",
        )
        .with_detail(*detail),
        PipelineError::QueueUnavailable(detail) => ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_QUEUE_UNAVAILABLE,
            "Maple could not durably queue this batch. No data was written; resend it after the suggested delay.",
        )
        .with_detail(detail.clone()),
        // 400, not 503: an exporter resends a 503, and the part already written is stored again.
        PipelineError::Encode(detail) => ApiError::tagged(
            StatusCode::BAD_REQUEST,
            &INGEST_ENCODE_FAILED,
            "Maple could not encode this batch for storage. Resending the same payload will fail again. Contact support with this request's trace id.",
        )
        .with_detail(detail.clone()),
        PipelineError::TooLarge(detail) => ApiError::tagged(
            StatusCode::PAYLOAD_TOO_LARGE,
            &INGEST_ROWS_EXCEED_QUEUE,
            "This batch's stored rows are larger than the ingest queue can hold at once. No data was written; send it in smaller batches.",
        )
        .with_detail(detail.clone()),
    }
}

/// A forward to the upstream collector could not be completed. `message` is the
/// safe, caller-facing sentence; `detail` is the internal cause, which stays on
/// the span and out of the response body.
fn collector_unavailable(message: &'static str, detail: impl Into<String>) -> ApiError {
    ApiError::tagged(
        StatusCode::SERVICE_UNAVAILABLE,
        &INGEST_COLLECTOR_UNAVAILABLE,
        message,
    )
    .with_detail(detail)
}

pub(crate) fn native_destination_for(resolved_key: &ResolvedIngestKey) -> ExportDestination {
    if resolved_key.clickhouse_ready {
        ExportDestination::ClickHouse
    } else {
        ExportDestination::Tinybird
    }
}

pub(crate) fn native_rows_pipeline_for<'a>(
    state: &'a AppState,
    destination: ExportDestination,
    unavailable_message: &'static str,
) -> Result<&'a TelemetryPipeline, ApiError> {
    if destination == ExportDestination::Tinybird && !state.config.write_mode.uses_tinybird() {
        return Err(ApiError::service_unavailable(unavailable_message));
    }
    state
        .telemetry_pipeline
        .as_ref()
        .ok_or_else(|| ApiError::service_unavailable(unavailable_message))
}

#[hotpath::measure]
#[expect(
    clippy::cognitive_complexity,
    reason = "a retry loop whose branches are the retry policy"
)]
pub(crate) async fn forward_to_collector(
    state: &AppState,
    signal: Signal,
    content_type: &str,
    content_encoding: Option<&str>,
    body: Vec<u8>,
    resolved_key: &ResolvedIngestKey,
    already_stored_natively: bool,
) -> Result<Response, ApiError> {
    let endpoint = state.config.forward_endpoint.as_str();
    let upstream_pool = "shared";

    let url = format!("{endpoint}/v1/{}", signal.path());
    let outbound_bytes = body.len();
    Span::current().record("maple.ingest.upstream_pool", upstream_pool);
    Span::current().record("url.full", url.as_str());
    if let Ok(parsed) = url::Url::parse(&url) {
        if let Some(host) = parsed.host_str() {
            Span::current().record("server.address", host);
        }
    }

    debug!(url = %url, upstream_pool, outbound_bytes, "Forwarding to collector");

    let mut request_builder = state
        .http_client
        .request(Method::POST, &url)
        .header(CONTENT_TYPE, content_type)
        .body(body);

    if let Some(content_encoding) = content_encoding {
        request_builder = request_builder.header(CONTENT_ENCODING, content_encoding);
    }

    let forward_start = Instant::now();
    let response = request_builder.send().await.map_err(|error| {
        let forward_duration = forward_start.elapsed();
        Span::current().record("error.type", "transport");
        Span::current().record("otel.status_code", "Error");
        metrics::forward_duration(signal.path(), upstream_pool, forward_duration.as_secs_f64());
        metrics::forward_response(signal.path(), "error", upstream_pool);
        error!(
            error = %error,
            signal = signal.path(),
            org_id = %resolved_key.org_id,
            key_id = %resolved_key.key_id,
            upstream_pool,
            url = %url,
            "Collector forwarding failed"
        );
        let message = if already_stored_natively {
            "Maple stored this batch in the native pipeline, but could not reach the upstream collector; resending may duplicate data."
        } else {
            "Maple could not reach the upstream collector. No data was stored; resend this batch after the suggested delay."
        };
        collector_unavailable(message, error.to_string())
    })?;

    let forward_duration = forward_start.elapsed();
    metrics::forward_duration(signal.path(), upstream_pool, forward_duration.as_secs_f64());

    let upstream_status_code = response.status().as_u16();
    Span::current().record("http.response.status_code", upstream_status_code);
    Span::current().record(
        "otel.status_code",
        if response.status().is_success() {
            "Ok"
        } else {
            "Error"
        },
    );
    let status_bucket = match upstream_status_code {
        200..=299 => "2xx",
        400..=499 => "4xx",
        500..=599 => "5xx",
        _ => "other",
    };
    metrics::forward_response(signal.path(), status_bucket, upstream_pool);

    debug!(
        upstream_status = upstream_status_code,
        forward_ms = duration_millis(forward_duration),
        "Collector response"
    );

    if response.status().is_server_error() {
        error!(
            upstream_status = upstream_status_code,
            signal = signal.path(),
            org_id = %resolved_key.org_id,
            "Collector returned error"
        );
        let message = if already_stored_natively {
            "Maple stored this batch in the native pipeline, but the upstream collector rejected it with a server error; resending may duplicate data."
        } else {
            "The upstream collector rejected this batch with a server error. No data was stored; resend it after the suggested delay."
        };
        return Err(collector_unavailable(
            message,
            format!("collector responded {upstream_status_code}"),
        ));
    }

    relay_collector_response(
        response,
        upstream_status_code,
        signal,
        resolved_key,
        already_stored_natively,
    )
    .await
}

/// Copy the collector's own (non-5xx) answer back to the caller verbatim, so an
/// OTLP partial-success body reaches the SDK unchanged.
async fn relay_collector_response(
    response: reqwest::Response,
    upstream_status_code: u16,
    signal: Signal,
    resolved_key: &ResolvedIngestKey,
    already_stored_natively: bool,
) -> Result<Response, ApiError> {
    let status = StatusCode::from_u16(upstream_status_code).unwrap_or(StatusCode::BAD_GATEWAY);

    let upstream_content_type = response.headers().get(CONTENT_TYPE).cloned();
    let upstream_body = response.bytes().await.map_err(|error| {
        error!(
            error = %error,
            signal = signal.path(),
            org_id = %resolved_key.org_id,
            key_id = %resolved_key.key_id,
            "Failed reading collector response"
        );
        let message = if already_stored_natively {
            "Maple stored this batch in the native pipeline, but could not read the upstream collector's response."
        } else {
            "Maple could not read the upstream collector's response. The batch may or may not have been stored; resend it after the suggested delay."
        };
        collector_unavailable(message, error.to_string())
    })?;

    let mut response = Response::builder().status(status);
    if let Some(content_type) = upstream_content_type {
        response = response.header(CONTENT_TYPE, content_type);
    }

    response
        .body(axum::body::Body::from(upstream_body))
        .map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Maple could not relay the upstream collector's response.",
            )
            .with_detail(error.to_string())
        })
}

/// What one payload's rule pass did, recorded once the payload is written.
struct RulesApplied {
    rules: Arc<rules_gateway::OrgRules>,
    stats: RuleStats,
}

/// Applies the org's ingest rules in place and folds what they removed into `retained`.
/// `None` when the feature is off or no rule reads the signal, at no cost. A rule lookup
/// with nothing to fall back on refuses the payload rather than storing it unredacted.
async fn apply_ingest_rules(
    state: &AppState,
    decoded: &mut DecodedPayload,
    org_id: &str,
    retained: &mut Retained,
    mut decode_memory: Option<&mut DecodeReservation>,
) -> Result<Option<RulesApplied>, ApiError> {
    let resolver = &state.ingest_rule_resolver;
    if !resolver.enabled() || org_id == SENTINEL_ORG_ID {
        return Ok(None);
    }
    let rules = resolver.resolve_rules(org_id).await.map_err(|unavailable| {
        let message = match unavailable {
            rules_gateway::RulesUnavailable::Store => "Ingest rules could not be loaded; retry shortly",
            rules_gateway::RulesUnavailable::RegexBudget => {
                "This organization's ingest rule regexes are too large to compile together; simplify or remove some"
            }
        };
        ApiError::tagged(StatusCode::SERVICE_UNAVAILABLE, &INGEST_RULES_UNAVAILABLE, message)
    })?;
    let signal = decoded.signal();
    if rules.compiled.is_signal_blocked(signal.ingest_signal()) {
        return Err(ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_RULES_UNAVAILABLE,
            "One or more redact ingest rules for this signal are invalid and cannot be applied; fix or remove them",
        ));
    }
    if !rules.compiled.covers(signal.ingest_signal()) {
        return Ok(None);
    }
    let rules_for_blocking = Arc::clone(&rules);
    let mut owned = std::mem::replace(
        decoded,
        DecodedPayload::Logs(ExportLogsServiceRequest::default()),
    );
    // Move the caller's decode reservation into the blocking worker alongside `owned` so that if
    // the request deadline expires mid-scan, the permits stay held until the worker drops `owned`.
    let moved_reservation = decode_memory
        .as_deref_mut()
        .map(|reservation| std::mem::replace(reservation, state.decode_memory.reservation()));
    let (owned, moved_reservation, applied_result) = tokio::task::spawn_blocking(move || {
        let mut stats = RuleStats::default();
        let outcome = match &mut owned {
            DecodedPayload::Traces(request) => {
                ingest_rules::apply_traces(&rules_for_blocking.compiled, request, &mut stats)
            }
            DecodedPayload::Logs(request) => {
                ingest_rules::apply_logs(&rules_for_blocking.compiled, request, &mut stats)
            }
            DecodedPayload::Metrics(request) => {
                ingest_rules::apply_metrics(&rules_for_blocking.compiled, request, &mut stats)
            }
        };
        let result = outcome.map(|()| {
            let changed_metrics = if stats.total.dropped > 0 || stats.total.redacted_values > 0 {
                let encoded = i64::try_from(owned.encoded_len()).unwrap_or(i64::MAX);
                let kept_items = (stats.total.dropped > 0).then(|| owned.item_count());
                Some((encoded, kept_items))
            } else {
                None
            };
            (stats, changed_metrics)
        });
        (owned, moved_reservation, result)
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Ingest rules task failed");
        ApiError::service_unavailable("Ingest gateway failed to apply ingest rules")
    })?;
    if let (Some(target), Some(returned)) = (decode_memory, moved_reservation) {
        *target = returned;
    }
    *decoded = owned;
    let (stats, changed_metrics) = applied_result.map_err(|ingest_rules::ScanBudgetExceeded| {
        warn!(
            org_id,
            signal = signal.path(),
            "Payload exceeds the ingest rule scan budget; refused"
        );
        // Counted per refusal; a transport that retries a 413 counts each attempt.
        metrics::org_data_loss(org_id, signal.path(), INGEST_RULES_SCAN_BUDGET.error_kind);
        ApiError::tagged(
            StatusCode::PAYLOAD_TOO_LARGE,
            &INGEST_RULES_SCAN_BUDGET,
            "This payload needs more ingest rule scanning than one request may use; send smaller batches",
        )
    })?;
    let span = Span::current();
    span.record("maple.ingest.rules.count", rules.compiled.len());
    span.record("maple.ingest.rules.dropped_items", stats.total.dropped);
    span.record("maple.ingest.rules.redacted_values", stats.total.redacted_values);
    span.record("maple.ingest.rules.parse_failed", stats.total.parse_failed);
    if let Some((encoded, kept_items)) = changed_metrics {
        // One walk, only when something changed. Redaction's size change is not tracked, so
        // `before` is after plus the dropped bytes: drops are discounted, redaction never bills more.
        // Parsing's net size change and the `maple.redacted.keys` notes are taken back out, so
        // neither moves the bill.
        let after = usize::try_from(encoded.saturating_sub(stats.parse_size_change)).unwrap_or(0);
        let dropped_bytes = usize::try_from(stats.total.dropped_bytes).unwrap_or(usize::MAX);
        retained.retain(after.saturating_add(dropped_bytes), after);
        if let Some(kept) = kept_items {
            retained.kept_items = Some(kept);
            metrics::ingest_rules_dropped_bytes(org_id, signal.path(), stats.total.dropped_bytes);
        }
    }
    Ok(Some(RulesApplied { rules, stats }))
}

/// Adds a written payload's rule counts to the stats sink.
fn record_rule_stats(state: &AppState, signal: Signal, applied: Option<&RulesApplied>) {
    if let Some(applied) = applied {
        state.ingest_rule_stats.record(
            signal.path(),
            &applied.rules,
            &applied.stats,
            current_time_millis(),
        );
    }
}

/// What a request cost before its rows are built: the bytes it is metered on and
/// the decode memory it still holds.
#[derive(Clone, Copy)]
pub(crate) struct Received {
    pub(crate) bytes: usize,
    pub(crate) decode_heap: u64,
}

impl Received {
    /// A connector's batch, built by the gateway outside the decode budget.
    pub(crate) const fn unbudgeted(bytes: usize) -> Self {
        Self {
            bytes,
            decode_heap: 0,
        }
    }
}

/// What the stage after decoding is admitted on.
#[derive(Clone, Copy)]
pub(crate) struct RowStage {
    /// The bytes the request is billed for, after drops.
    pub(crate) metered_bytes: usize,
    pub(crate) decode_heap: u64,
    /// Whether the rows are built here; a forward-only request only encodes a body.
    pub(crate) native: bool,
    /// What building the body forwarded to a collector allocates.
    pub(crate) forward_bytes: u64,
    /// What the attributes parse rules wrote hold; they were allocated after the decode
    /// reservation, so they are reserved here with the rows.
    pub(crate) parse_heap: u64,
}

/// Admits the stage after decoding, before any of it runs: refuses a request whose
/// rows come to far more than it is metered on, then reserves the largest piece its
/// rows are built in (`piece_heap`, held while every piece is written in turn) and
/// its forward body. Nothing is written yet, so a refusal leaves nothing.
pub(crate) fn admit_rows(
    state: &AppState,
    signal: Signal,
    org_id: &str,
    rows: &RowEstimate,
    piece_heap: u64,
    stage: RowStage,
    memory: &mut DecodeReservation,
) -> Result<(), ApiError> {
    let refuse = |error: ApiError| {
        warn!(
            signal = signal.path(),
            org_id,
            rows = rows.rows,
            row_bytes = rows.row_bytes(),
            metered_bytes = stage.metered_bytes,
            reason = %error.message,
            "Payload refused before its rows were built"
        );
        record_stage_error(
            &Span::current(),
            error.error_kind(),
            &error.message,
            error.status.is_server_error(),
        );
        error
    };
    let ceiling = state.config.max_row_expansion;
    let allowed = (stage.metered_bytes as u64).saturating_mul(ceiling);
    if ceiling > 0 && rows.row_bytes() > allowed {
        // Counted per refusal, as a scan-budget refusal is: the batch is not stored.
        metrics::org_data_loss(org_id, signal.path(), INGEST_ROW_EXPANSION.error_kind);
        return Err(refuse(ApiError::tagged(
            StatusCode::PAYLOAD_TOO_LARGE,
            &INGEST_ROW_EXPANSION,
            format!(
                "This batch would be stored as more than {ceiling} times its size, because every \
                 row repeats its resource, scope and metric attributes; shorten them or send \
                 fewer items per resource"
            ),
        )));
    }
    let rows_heap = if stage.native { piece_heap } else { 0 };
    let room = state
        .decode_memory
        .total_bytes()
        .saturating_sub(stage.decode_heap);
    // Only a single row larger than the whole budget gets here: pieces are small.
    if rows_heap > room {
        metrics::org_data_loss(org_id, signal.path(), INGEST_PAYLOAD_TOO_LARGE.error_kind);
        return Err(refuse(ApiError::payload_too_large(format!(
            "One item needs {} MiB to store, more than the gateway allows one request; send \
             smaller items",
            rows_heap / (1024 * 1024)
        ))));
    }
    // The forward body is reserved whole. Within the decode limits it always fits an
    // otherwise idle budget, so this refusal is for a gateway configured too small.
    let needed = rows_heap
        .saturating_add(stage.forward_bytes)
        .saturating_add(stage.parse_heap);
    if needed > room {
        metrics::org_data_loss(org_id, signal.path(), INGEST_PAYLOAD_TOO_LARGE.error_kind);
        return Err(refuse(ApiError::payload_too_large(format!(
            "This batch needs {} MiB to forward and store, more than the gateway allows one \
             request; send smaller batches",
            needed / (1024 * 1024)
        ))));
    }
    if !memory.try_add(needed) {
        return Err(refuse(ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_DECODE_BUSY,
            "Ingest gateway is busy storing other requests; retry shortly",
        )));
    }
    Ok(())
}

/// The `error.type` of a `process_decoded_payload` refusal: its own kind where the
/// refusal has one, `forward` for the rest.
/// The `error.type` of a connector delivery `process_decoded_payload` refused. A
/// permanent encode failure keeps its kind, so its 400 still reads as a gateway error.
pub(crate) fn delivery_error_kind(error: &ApiError) -> &'static str {
    if error.error_kind() == INGEST_ENCODE_FAILED.error_kind {
        INGEST_ENCODE_FAILED.error_kind
    } else {
        "forward"
    }
}

pub(crate) fn process_error_kind(error: &ApiError) -> &'static str {
    let kind = error.error_kind();
    let own = [
        &INGEST_RULES_SCAN_BUDGET,
        &INGEST_ROW_EXPANSION,
        &INGEST_PAYLOAD_TOO_LARGE,
        &INGEST_DECODE_BUSY,
        &INGEST_ROWS_EXCEED_QUEUE,
        &INGEST_ENCODE_FAILED,
    ];
    if own.iter().any(|failure| failure.error_kind == kind) {
        kind
    } else {
        "forward"
    }
}

/// How a payload `process_decoded_payload` took is answered.
pub(crate) enum Processed {
    /// Stored by the gateway, or dropped whole by the org's own rules: the gateway's reply.
    Stored,
    /// The collector's answer, relayed as it came.
    Relayed(Response),
}

impl Processed {
    pub(crate) fn status(&self) -> StatusCode {
        match self {
            Self::Stored => StatusCode::OK,
            Self::Relayed(response) => response.status(),
        }
    }
}

/// The reply to a sender with its own format, which reads the status only.
impl IntoResponse for Processed {
    fn into_response(self) -> Response {
        match self {
            Self::Stored => StatusCode::OK.into_response(),
            Self::Relayed(response) => response,
        }
    }
}

#[hotpath::measure]
#[expect(
    clippy::too_many_arguments,
    reason = "one request's signal, wire format, payload, key, named sources and what it is \
              metered on; a struct would only be built and taken apart again at each of five \
              call sites"
)]
pub(crate) async fn process_decoded_payload(
    state: &AppState,
    signal: Signal,
    payload_format: PayloadFormat,
    content_encoding: Option<&str>,
    decoded: &mut DecodedPayload,
    resolved_key: &ResolvedIngestKey,
    named_sources: &[NamedSource],
    retained: &mut Retained,
    received: Received,
    decode_memory: Option<&mut DecodeReservation>,
) -> Result<Processed, ApiError> {
    // Before the native/forward split: the WAL, S3 shipping and the collector never see raw values.
    let applied =
        apply_ingest_rules(state, decoded, &resolved_key.org_id, retained, decode_memory).await?;
    if applied.is_some() && decoded.resource_count() == 0 {
        // Every record was dropped by a rule: success to the sender, nothing written.
        record_rule_stats(state, signal, applied.as_ref());
        return Ok(Processed::Stored);
    }
    let destination = native_destination_for(resolved_key);
    Span::current().record("maple.ingest.destination", destination.as_str());

    let native = uses_native_pipeline_for(state.config.write_mode, destination);
    let forward = uses_forward_path_for(state.config.write_mode, destination);
    let forward_gzip = match content_encoding {
        Some("gzip") => true,
        Some(_) if forward => {
            return Err(ApiError::unsupported_media_type(
                "Unsupported content-encoding (only gzip is supported for OTLP)",
            ));
        }
        _ => false,
    };
    let forward_body = if forward {
        Some(decoded.forward_body(payload_format, forward_gzip)?)
    } else {
        None
    };
    let stage = RowStage {
        metered_bytes: retained.metered_bytes(received.bytes),
        decode_heap: received.decode_heap,
        parse_heap: applied.as_ref().map_or(0, |applied| applied.stats.parse_heap_added),
        native,
        forward_bytes: forward_body.map_or(0, |body| body.heap_bytes()),
    };
    // Held until the rows are in the WAL and the forward body is sent.
    let mut memory = state.decode_memory.reservation();

    if native {
        let named = named_source_stamps(resolved_key, named_sources, decoded.retention_signal());
        let stamps = SourceStamps::new(
            resolved_key.retention.get(decoded.retention_signal()),
            &named,
        );
        // A frame holds one period, so resources of one period are stored together:
        // a request naming several sources is then at most a frame per period more.
        if !stamps.is_uniform() {
            decoded.group_by_stamp(stamps);
        }
        // Only trace rows carry the events period.
        let events = match &*decoded {
            DecodedPayload::Traces(_) => events_stamps(resolved_key, named_sources),
            DecodedPayload::Logs(_) | DecodedPayload::Metrics(_) => EventsStamps::default(),
        };
        accept_native_decoded_payload(
            state,
            signal,
            decoded,
            NativeTarget {
                org_id: &resolved_key.org_id,
                destination,
                stamps,
                events: &events,
            },
            stage,
            &mut memory,
        )
        .instrument(accept_internal_span(signal.path(), destination.as_str()))
        .await?;
        if destination == ExportDestination::ClickHouse {
            record_rule_stats(state, signal, applied.as_ref());
            return Ok(Processed::Stored);
        }
    } else if forward {
        // The collector builds the same rows, so the same ceiling applies.
        let rows = decoded.rows(&resolved_key.org_id);
        admit_rows(
            state,
            signal,
            &resolved_key.org_id,
            &rows,
            0,
            stage,
            &mut memory,
        )?;
    }

    if let Some(forward_body) = forward_body {
        let outbound_body = decoded.encode(&forward_body)?;
        let outbound_bytes = outbound_body.len();
        let forward_span = forward_client_span("collector", outbound_bytes, signal.path());
        let response = forward_to_collector(
            state,
            signal,
            payload_format.content_type(),
            content_encoding,
            outbound_body,
            resolved_key,
            native,
        )
        .instrument(forward_span)
        .await?;
        // Counted once the batch was stored (collector 2xx, or native in dual mode).
        if batch_was_stored(
            response.status().is_success(),
            state.config.write_mode,
            destination,
        ) {
            record_rule_stats(state, signal, applied.as_ref());
        }
        return Ok(Processed::Relayed(response));
    }

    record_rule_stats(state, signal, applied.as_ref());
    Ok(Processed::Stored)
}

/// What each resource a request names is stamped with for `signal`: that source's
/// own override, else the org's, as for any source.
pub(crate) fn named_source_stamps(
    resolved_key: &ResolvedIngestKey,
    named_sources: &[NamedSource],
    signal: RetentionSignal,
) -> Vec<(String, u16)> {
    named_sources
        .iter()
        .map(|(source_id, overrides)| {
            let stamp = retention::stamp_days(&resolved_key.org_retention, overrides, signal);
            (source_id.clone(), stamp)
        })
        .collect()
}

/// A request's items per storage period, as its resources are stamped.
pub(crate) fn request_stamp_shares(
    resolved_key: &ResolvedIngestKey,
    named_sources: &[NamedSource],
    decoded: &DecodedPayload,
) -> Vec<(u16, usize)> {
    let signal = decoded.retention_signal();
    let named = named_source_stamps(resolved_key, named_sources, signal);
    decoded.stamp_shares(SourceStamps::new(resolved_key.retention.get(signal), &named))
}

/// Adds billed bytes to the storage ledger, split over the periods they are kept for.
/// Only billed ingest is recorded, and nothing an org's own ClickHouse stores.
pub(crate) fn record_stored_bytes(
    state: &AppState,
    resolved_key: &ResolvedIngestKey,
    feature_id: &'static str,
    shares: &[(u16, usize)],
    bytes: u64,
) {
    if native_destination_for(resolved_key) == ExportDestination::ClickHouse {
        return;
    }
    record_managed_stored_bytes(state, resolved_key, feature_id, shares, bytes);
}

/// `record_stored_bytes` for a signal Maple stores whatever the org's routing, as profiles are.
pub(crate) fn record_managed_stored_bytes(
    state: &AppState,
    resolved_key: &ResolvedIngestKey,
    feature_id: &'static str,
    shares: &[(u16, usize)],
    bytes: u64,
) {
    if state.autumn_tracker.is_none() || resolved_key.org_id == SENTINEL_ORG_ID {
        return;
    }
    state.storage_ledger.record_split(
        &resolved_key.org_id,
        feature_id,
        shares,
        bytes,
        current_time_millis(),
    );
}

/// The events period each resource of a request carries as `events_retention_days`, so
/// the `product_events` rows views derive from its spans keep its source's period.
pub(crate) fn events_stamps(resolved_key: &ResolvedIngestKey, named_sources: &[NamedSource]) -> EventsStamps {
    EventsStamps::new(
        resolved_key.retention.get(RetentionSignal::Events),
        named_source_stamps(resolved_key, named_sources, RetentionSignal::Events),
    )
}

/// Where a request's rows are written and what they are stamped with.
#[derive(Clone, Copy)]
struct NativeTarget<'a> {
    org_id: &'a str,
    destination: ExportDestination,
    stamps: SourceStamps<'a>,
    /// Read by trace rows only.
    events: &'a EventsStamps,
}

#[hotpath::measure]
async fn accept_native_decoded_payload(
    state: &AppState,
    signal: Signal,
    decoded: &DecodedPayload,
    target: NativeTarget<'_>,
    stage: RowStage,
    memory: &mut DecodeReservation,
) -> Result<(), ApiError> {
    let native_start = Instant::now();
    let org_id = target.org_id;
    let stats = match decoded {
        DecodedPayload::Traces(request) => {
            // Both lookups are 30s-TTL cached; the span exists so a TTL miss that
            // stalls on PSBouncer is attributable instead of vanishing into
            // native_accept_duration.
            let config_span = resolve_config_internal_span();
            let config_span_handle = config_span.clone();
            let (policy, attribute_mappings) = async {
                let policy = state.sampling_resolver.resolve_policy(org_id).await;
                let attribute_mappings = state
                    .attribute_mapping_resolver
                    .resolve_mappings(org_id)
                    .await;
                (policy, attribute_mappings)
            }
            .instrument(config_span)
            .await;
            config_span_handle.record("maple.ingest.sampling_ratio", policy.trace_sample_ratio);
            config_span_handle.record(
                "maple.ingest.attribute_mapping_count",
                attribute_mappings.len(),
            );
            let source = RowSource::Traces {
                request,
                policy: &policy,
                mappings: attribute_mappings.as_slice(),
            };
            accept_row_source(state, signal, source, target, stage, memory).await?
        }
        DecodedPayload::Logs(request) => {
            let source = RowSource::Logs(request);
            accept_row_source(state, signal, source, target, stage, memory).await?
        }
        DecodedPayload::Metrics(request) => {
            let source = RowSource::Metrics(request);
            accept_row_source(state, signal, source, target, stage, memory).await?
        }
    };
    metrics::native_accept_duration(signal.path(), native_start.elapsed().as_secs_f64());
    metrics::native_rows(signal.path(), stats.rows as u64);
    if stats.dropped > 0 {
        metrics::native_sampled_dropped(signal.path(), stats.dropped as u64);
    }
    if stats.non_finite > 0 {
        metrics::non_finite_points_dropped(org_id, stats.non_finite as u64);
    }
    Span::current().record("maple.ingest.native_rows", stats.rows as u64);
    Span::current().record("maple.ingest.sampled_dropped", stats.dropped as u64);
    Span::current().record("maple.ingest.non_finite_dropped", stats.non_finite as u64);
    Ok(())
}

/// Plans a request's rows in pieces, admits it on its largest piece, then builds and
/// commits the pieces in order from one up-front queue reservation. Only a WAL write
/// or sync failure, or a dropped request, can stop it after a piece is written.
async fn accept_row_source(
    state: &AppState,
    signal: Signal,
    source: RowSource<'_>,
    target: NativeTarget<'_>,
    stage: RowStage,
    memory: &mut DecodeReservation,
) -> Result<AcceptStats, ApiError> {
    let NativeTarget {
        org_id,
        destination,
        stamps,
        events,
    } = target;
    let pipeline = state
        .telemetry_pipeline
        .as_ref()
        .ok_or_else(|| ApiError::service_unavailable("Telemetry pipeline is not configured"))?;
    let plan = source
        .plan_stamped(org_id, state.config.row_piece_bytes, stamps)
        .with_events(events.clone());
    Span::current().record("maple.ingest.row_pieces", plan.pieces.len());
    admit_rows(
        state,
        signal,
        org_id,
        &plan.total,
        plan.largest_piece_heap(),
        stage,
        memory,
    )?;
    pipeline
        .accept_planned(org_id, source, destination, &plan)
        .await
        .map_err(|failure| {
            let PlannedFailure {
                error,
                pieces_written,
                ..
            } = &failure;
            let stored_any = failure.stored_any();
            let mut api_error = api_error_from_pipeline(error);
            error!(
                error = %failure,
                signal = signal.path(),
                org_id,
                "Native telemetry pipeline rejected payload"
            );
            if stored_any {
                api_error.message =
                    partial_write_message(error, *pieces_written, plan.pieces.len());
            }
            match error {
                // Resending fails the same way: the batch is lost, or the unwritten part of it.
                PipelineError::Encode(_) if stored_any => {
                    metrics::org_data_loss(org_id, signal.path(), "encode_partial");
                }
                PipelineError::Encode(_) | PipelineError::TooLarge(_) => {
                    metrics::org_data_loss(org_id, signal.path(), error.kind());
                }
                _ => {}
            }
            record_stage_error(
                &Span::current(),
                error.kind(),
                &error.to_string(),
                error.is_server_fault(),
            );
            api_error
        })
}

/// The answer to a request that failed after some of its pieces were durable: those
/// are exported, so it must not say nothing was written.
fn partial_write_message(error: &PipelineError, written: usize, pieces: usize) -> String {
    let stored = if written == 0 {
        format!("Part of the first of the {pieces} pieces this batch was stored in was written and will be exported.")
    } else {
        format!("At least {written} of the {pieces} pieces this batch was stored in were written and will be exported.")
    };
    if matches!(error, PipelineError::Encode(_)) {
        format!("Maple could not encode the rest of this batch for storage. {stored} Resending fails the same way; contact support with this request's trace id.")
    } else {
        format!("Maple could not durably queue the rest of this batch. {stored} Resend it after the suggested delay; the written part is stored again.")
    }
}
