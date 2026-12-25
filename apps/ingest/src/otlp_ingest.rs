//! The OTLP signals, and the senders mapped onto them (Prometheus, Vercel drains).
use std::sync::Arc;
use std::time::Instant;

use axum::extract::{Path, State};
use axum::http::header::{CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::metrics;
use maple_ingest::otel::{auth_internal_span, record_stage_error};
use maple_ingest::prometheus_remote_write;
use maple_ingest::vercel_ai_gateway_drain;
use maple_ingest::vercel_event_drains::EventDrain;
use maple_ingest::vercel_logs;
use maple_ingest::vercel_traces;
use opentelemetry_proto::tonic::collector::logs::v1::{
    ExportLogsPartialSuccess, ExportLogsServiceResponse,
};
use opentelemetry_proto::tonic::collector::metrics::v1::{
    ExportMetricsPartialSuccess, ExportMetricsServiceResponse,
};
use opentelemetry_proto::tonic::collector::profiles::v1development::{
    ExportProfilesPartialSuccess, ExportProfilesServiceResponse,
};
use opentelemetry_proto::tonic::collector::trace::v1::{
    ExportTracePartialSuccess, ExportTraceServiceResponse,
};
use prost::Message;
use serde_json::Map as JsonMap;
use tracing::{debug, error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request, authorize_source, read_body_limited, record_accepted_usage, ApiError,
    InFlightGuard, KeyAdmission, INGEST_SIGNAL_NOT_ALLOWED,
};
use crate::audit_trail_ingest::handle_vercel_audit_trail;
use crate::config::{batch_was_stored, duration_millis};
use crate::credentials::{
    extract_ingest_key, extract_prometheus_ingest_key, missing_ingest_key_message,
};
use crate::delivery::{
    native_destination_for, process_decoded_payload, process_error_kind, record_stored_bytes,
    request_stamp_shares, Processed, Received,
};
use crate::enrichment::{apply_header_source_claim, stamp_drain_source, verify_claims_and_enrich};
use crate::payload::{
    decode_otlp_body, detect_payload_format, BodyEncoding, DecodeRefusal, DecodedBody,
    DecodedPayload, PayloadFormat,
};
use crate::{
    is_sentinel_token, record_client_identity, record_rejection_reason, AppState, IngestKeyType,
    ResolvedIngestKey, Signal, SENTINEL_ORG_ID,
};

/// What a request body holds: an OTLP export, or a sender's own format that is
/// mapped onto OTLP.
#[derive(Clone, Copy)]
pub(crate) enum Ingress {
    Otlp(Signal),
    VercelLogDrain,
    VercelAiGatewayDrain,
    VercelEventDrain(EventDrain),
    /// Prometheus remote write 1.0, mapped to OTLP metrics.
    PrometheusRemoteWrite,
}

impl Ingress {
    pub(crate) fn signal(self) -> Signal {
        match self {
            Self::Otlp(signal) => signal,
            Self::PrometheusRemoteWrite => Signal::Metrics,
            Self::VercelLogDrain | Self::VercelEventDrain(_) => Signal::Logs,
            Self::VercelAiGatewayDrain => Signal::Traces,
        }
    }

    fn route(self) -> String {
        match self {
            Self::Otlp(signal) => format!("/v1/{}", signal.path()),
            Self::VercelLogDrain => "/v1/logpush/vercel".to_owned(),
            Self::VercelAiGatewayDrain => "/v1/vercel/ai-gateway".to_owned(),
            Self::VercelEventDrain(drain) => drain.route().to_owned(),
            Self::PrometheusRemoteWrite => prometheus_remote_write::ROUTE.to_owned(),
        }
    }

    /// Server-only push endpoints (Prometheus remote write and Maple-provisioned Vercel
    /// drains) refuse `maple_pk_` keys so a key copied from a browser bundle cannot
    /// impersonate server infrastructure or drains.
    fn reject_public_key(self, resolved_key: &ResolvedIngestKey) -> Result<(), (ApiError, &'static str)> {
        if !matches!(resolved_key.key_type, IngestKeyType::Public) {
            return Ok(());
        }
        let message = match self {
            Self::Otlp(_) => return Ok(()),
            Self::PrometheusRemoteWrite => {
                "Public ingest keys are not allowed on Prometheus remote write; use a private ingest key or source token"
            }
            Self::VercelLogDrain | Self::VercelAiGatewayDrain | Self::VercelEventDrain(_) => {
                "Public ingest keys are not allowed on Vercel drain endpoints; use a private ingest key"
            }
        };
        warn!(
            org_id = resolved_key.org_id.as_str(),
            route = %self.route(),
            "Public ingest key rejected on server-only endpoint"
        );
        let error = ApiError::tagged(StatusCode::FORBIDDEN, &INGEST_SIGNAL_NOT_ALLOWED, message);
        let error_kind = error.error_kind();
        Err((error, error_kind))
    }
}

// The request entry points (`handle_*`, `handle_*_inner`, `accept_grpc_decoded`)
// are deliberately not `#[hotpath::measure]`d: wrapping their futures pushed the
// fully-inlined request state machine over the 2 MB tokio worker stack
// (release overflowed at the axum handlers, debug one level down). The stages
// underneath (`resolve_ingest_key`, `decode_otlp_payload`,
// `process_decoded_payload`, `forward_to_collector`, and the pipeline in
// `telemetry.rs`) are measured and add up to the same work.
pub(crate) async fn handle_traces(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::Otlp(Signal::Traces)).await
}

pub(crate) async fn handle_logs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::Otlp(Signal::Logs)).await
}

pub(crate) async fn handle_metrics(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::Otlp(Signal::Metrics)).await
}

/// Prometheus remote write, authenticated by the org's ingest key like OTLP,
/// which Prometheus sends as a bearer token or as the basic-auth password.
pub(crate) async fn handle_prometheus_write(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::PrometheusRemoteWrite).await
}

/// A Vercel log drain, authenticated by the org's ingest key like OTLP.
pub(crate) async fn handle_vercel_logpush(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::VercelLogDrain).await
}

/// A Vercel AI Gateway drain, authenticated by the org's ingest key like OTLP.
pub(crate) async fn handle_vercel_ai_gateway(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::VercelAiGatewayDrain).await
}

/// A Vercel Speed Insights, Web Analytics or Audit Log drain, authenticated by
/// the org's ingest key like OTLP.
pub(crate) async fn handle_vercel_event_drain(
    State(state): State<Arc<AppState>>,
    Path(drain): Path<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let Some(drain) = EventDrain::from_path(&drain) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if drain == EventDrain::AuditLog && state.config.stores_audit_trail() {
        return handle_vercel_audit_trail(state, headers, body).await;
    }
    handle_signal(state, headers, body, Ingress::VercelEventDrain(drain)).await
}

/// The signal an OTLP export response answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExportKind {
    Traces,
    Logs,
    Metrics,
    Profiles,
}

/// What an accepted export left out, as its response's `partial_success` reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PartialSuccess {
    pub(crate) rejected: usize,
    pub(crate) message: String,
}

impl PartialSuccess {
    /// The count as the response's int64 carries it.
    fn count(&self) -> i64 {
        i64::try_from(self.rejected).unwrap_or(i64::MAX)
    }
}

/// Items of an accepted OTLP/JSON export left out because they did not decode, counted
/// as OTLP counts them: spans, log records, data points. Never what was stored, or what
/// the org's own sampling or rules dropped.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Rejected {
    undecodable: usize,
}

impl Rejected {
    /// The `partial_success` an export response reports these as, when there are any.
    fn partial_success(self, kind: ExportKind) -> Option<PartialSuccess> {
        let (rejected, items) = (self.undecodable, kind.items());
        (rejected > 0).then(|| PartialSuccess {
            rejected,
            message: format!(
                "{rejected} of the export's {items} could not be decoded and were not stored"
            ),
        })
    }
}

/// Whether a request is OTLP/JSON, read as `detect_payload_format` reads it.
pub(crate) fn request_is_json(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("json"))
}

impl ExportKind {
    /// The `partial_success` field counting this signal's rejected items, in OTLP/JSON.
    const fn rejected_field(self) -> &'static str {
        match self {
            Self::Traces => "rejectedSpans",
            Self::Logs => "rejectedLogRecords",
            Self::Metrics => "rejectedDataPoints",
            Self::Profiles => "rejectedProfiles",
        }
    }

    /// What this signal's `partial_success` counts.
    const fn items(self) -> &'static str {
        match self {
            Self::Traces => "spans",
            Self::Logs => "log records",
            Self::Metrics => "data points",
            Self::Profiles => "profiles",
        }
    }

    /// The signal's export response as protobuf.
    fn encode_response(self, rejected: Option<(i64, String)>) -> Vec<u8> {
        match self {
            Self::Traces => ExportTraceServiceResponse {
                partial_success: rejected.map(|(rejected_spans, error_message)| {
                    ExportTracePartialSuccess {
                        rejected_spans,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
            Self::Logs => ExportLogsServiceResponse {
                partial_success: rejected.map(|(rejected_log_records, error_message)| {
                    ExportLogsPartialSuccess {
                        rejected_log_records,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
            Self::Metrics => ExportMetricsServiceResponse {
                partial_success: rejected.map(|(rejected_data_points, error_message)| {
                    ExportMetricsPartialSuccess {
                        rejected_data_points,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
            Self::Profiles => ExportProfilesServiceResponse {
                partial_success: rejected.map(|(rejected_profiles, error_message)| {
                    ExportProfilesPartialSuccess {
                        rejected_profiles,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
        }
    }
}

/// An accepted export's `Export*ServiceResponse`, in the encoding the request used:
/// empty for a full success, a `partial_success` when items were left out.
pub(crate) fn otlp_export_response(kind: ExportKind, json: bool, partial: Option<PartialSuccess>) -> Response {
    let rejected = partial.map(|partial| (partial.count(), partial.message));
    if json {
        // OTLP/JSON writes a 64-bit integer as a decimal string.
        let body = rejected.map_or_else(
            || "{}".to_owned(),
            |(count, message)| {
                let mut partial_success = JsonMap::new();
                partial_success.insert(kind.rejected_field().to_owned(), count.to_string().into());
                partial_success.insert("errorMessage".to_owned(), message.into());
                serde_json::json!({ "partialSuccess": partial_success }).to_string()
            },
        );
        (StatusCode::OK, [(CONTENT_TYPE, "application/json")], body).into_response()
    } else {
        let body = kind.encode_response(rejected);
        (StatusCode::OK, [(CONTENT_TYPE, "application/x-protobuf")], body).into_response()
    }
}

pub(crate) async fn handle_signal(
    state: Arc<AppState>,
    headers: HeaderMap,
    body: axum::body::Body,
    ingress: Ingress,
) -> Response {
    let start = Instant::now();
    let signal = ingress.signal();

    metrics::request_started();
    let _guard = InFlightGuard;

    let route = ingress.route();
    let otel_name = format!("POST {route}");
    let span = tracing::info_span!(
        "ingest",
        otel.name = %otel_name,
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = %route,
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = signal.path(),
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.key_type" = tracing::field::Empty,
        "maple.ingest.key_id" = tracing::field::Empty,
        "maple.source.id" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.payload_format" = tracing::field::Empty,
        "maple.ingest.content_encoding" = tracing::field::Empty,
        "maple.ingest.decoded_bytes" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
        "maple.sdk" = tracing::field::Empty,
        "user_agent.original" = tracing::field::Empty,
    );
    record_client_identity(&span, &headers);
    let span_handle = span.clone();

    let result = handle_signal_inner(&state, &headers, body, ingress)
        .instrument(span)
        .await;
    let duration = start.elapsed();

    match result {
        Ok((response, item_count, org_id, decoded_bytes)) => {
            let status_code = response.status().as_u16();
            span_handle.record("http.response.status_code", status_code);
            span_handle.record("otel.status_code", "Ok");
            metrics::request_completed(signal.path(), "ok", "none", duration.as_secs_f64());
            if matches!(ingress, Ingress::PrometheusRemoteWrite) {
                metrics::prometheus_request("ok", "none");
            }
            // Usage and billing are emitted together, from one value, behind one
            // guard — they must never drift. `signal.path()` is both the Autumn
            // feature id and the metric's `signal` dimension. A paused key reports 0 bytes.
            record_accepted_usage(
                &state,
                &org_id,
                signal.path(),
                decoded_bytes as u64,
                item_count as u64,
            );
            response
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed(signal.path(), "error", error_kind, duration.as_secs_f64());
            if matches!(ingress, Ingress::PrometheusRemoteWrite) {
                metrics::prometheus_request("error", error_kind);
            }
            error.into_response()
        }
    }
}

/// Returns Ok((response, item_count, org_id, decoded_bytes)) or
/// Err((ApiError, error_kind_label)).
#[expect(
    clippy::cognitive_complexity,
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
pub(crate) async fn handle_signal_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
    ingress: Ingress,
) -> Result<(Response, usize, String, usize), (ApiError, &'static str)> {
    let signal = ingress.signal();
    let ingest_key = match ingress {
        Ingress::PrometheusRemoteWrite => extract_prometheus_ingest_key(headers),
        _ => extract_ingest_key(headers),
    }
    .ok_or_else(|| {
        warn!("Missing ingest key");
        (
            ApiError::unauthorized(missing_ingest_key_message(
                headers,
                matches!(ingress, Ingress::PrometheusRemoteWrite),
            )),
            "auth",
        )
    })?;

    if is_sentinel_token(&ingest_key) {
        metrics::sentinel(signal.path());
        Span::current().record("maple.org_id", SENTINEL_ORG_ID);
        Span::current().record("maple.ingest.key_type", "sentinel");
        Span::current().record("maple.ingest.self_managed", false);
        Span::current().record("maple.ingest.clickhouse_ready", false);
        debug!("Sentinel token; skipping resolve and forward");
        return Ok((
            accepted_response(ingress, headers, Rejected::default()),
            0,
            SENTINEL_ORG_ID.to_owned(),
            0,
        ));
    }

    let key_resolve_start = Instant::now();
    // Own span so a cache miss that falls through to PSBouncer is attributable
    // per-request, not just visible in the key_resolution_duration histogram.
    // `postgres.query` (see `postgres_client_span`) nests under this on a miss.
    let auth_span = auth_internal_span();
    let auth_span_handle = auth_span.clone();
    let resolved_key = state
        .resolver
        .resolve_ingest_key(&ingest_key)
        .instrument(auth_span)
        .await
        .map_err(|error| {
            error!(error = %error, "Ingest key resolution failed");
            // The resolver being down is our fault (503), unlike a bad key.
            record_stage_error(&auth_span_handle, "auth_unavailable", &error, true);
            (
                ApiError::service_unavailable("Ingest authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!("Unknown ingest key");
            record_stage_error(&auth_span_handle, "auth", "Unknown ingest key", false);
            (
                ApiError::unauthorized(state.config.invalid_key_message),
                "auth",
            )
        })?;
    metrics::key_resolution_duration(key_resolve_start.elapsed().as_secs_f64());
    auth_span_handle.record("maple.ingest.key_type", resolved_key.key_type.as_str());
    // Truncated HMAC, not the key itself — enough to find the row in Postgres.
    auth_span_handle.record("maple.ingest.key_id", resolved_key.key_id.as_str());
    auth_span_handle.record("maple.org_id", resolved_key.org_id.as_str());
    auth_span_handle.record("maple.ingest.self_managed", resolved_key.self_managed);
    auth_span_handle.record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );

    Span::current().record("maple.org_id", resolved_key.org_id.as_str());
    Span::current().record("maple.ingest.key_type", resolved_key.key_type.as_str());
    Span::current().record("maple.ingest.key_id", resolved_key.key_id.as_str());
    Span::current().record("maple.ingest.self_managed", resolved_key.self_managed);
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    if let Some(source_id) = resolved_key.source_public_id() {
        auth_span_handle.record("maple.source.id", source_id);
        Span::current().record("maple.source.id", source_id);
    }
    debug!(
        resolve_ms = duration_millis(key_resolve_start.elapsed()),
        "Authenticated"
    );

    ingress.reject_public_key(&resolved_key)?;

    let admission = authorize_source(state, &resolved_key, &[signal.source_signal()])
        .await
        .map_err(|error| {
            let error_kind = error.error_kind();
            (error, error_kind)
        })?;
    if admission == KeyAdmission::Drop {
        return Ok((
            accepted_response(ingress, headers, Rejected::default()),
            0,
            resolved_key.org_id.clone(),
            0,
        ));
    }

    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/x-protobuf")
        .to_ascii_lowercase();

    // A drain's JSON is mapped to OTLP and sent on as protobuf, whatever
    // content type it was labelled with.
    let payload_format = match ingress {
        Ingress::Otlp(_) => detect_payload_format(&content_type).map_err(|e| {
            warn!(content_type = %content_type, "Unsupported content type");
            (e, "unsupported_media")
        })?,
        Ingress::VercelLogDrain | Ingress::VercelAiGatewayDrain | Ingress::VercelEventDrain(_) => {
            PayloadFormat::Protobuf
        }
        Ingress::PrometheusRemoteWrite => {
            if prometheus_remote_write::is_v2_content_type(&content_type) {
                warn!(content_type = %content_type, "Prometheus remote write 2.0 refused");
                return Err((
                    ApiError::unsupported_media_type(
                        "Prometheus remote write 2.0 is not supported yet; send version 1.0 \
                         (prometheus.WriteRequest)",
                    ),
                    "unsupported_media",
                ));
            }
            PayloadFormat::Protobuf
        }
    };
    Span::current().record("maple.ingest.payload_format", payload_format.label());

    let content_encoding = headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "identity");
    Span::current().record(
        "maple.ingest.content_encoding",
        content_encoding.as_deref().unwrap_or("identity"),
    );

    // A remote write body is always a snappy block, named in the header or not.
    let encoding = match (ingress, content_encoding.as_deref()) {
        (Ingress::PrometheusRemoteWrite, None | Some("snappy")) => BodyEncoding::Snappy,
        (Ingress::PrometheusRemoteWrite, Some(_)) => {
            metrics::org_data_loss(&resolved_key.org_id, signal.path(), "decode");
            return Err((
                ApiError::unsupported_media_type(
                    "Unsupported content-encoding (Prometheus remote write is snappy)",
                ),
                "decode",
            ));
        }
        (_, None) => BodyEncoding::Identity,
        (_, Some("gzip")) => BodyEncoding::Gzip,
        (_, Some(_)) => {
            metrics::org_data_loss(&resolved_key.org_id, signal.path(), "decode");
            return Err((
                ApiError::unsupported_media_type(
                    "Unsupported content-encoding (only gzip is supported for OTLP)",
                ),
                "decode",
            ));
        }
    };

    // After header-only format checks (so unsupported formats still return 415)
    // and before the body is read or decoded (so a denied org's request is never
    // buffered, gunzipped, or parsed only to be refused).
    let org_admission = admit_org_request(state, &resolved_key.org_id, Some(signal.path()))
        .await
        .map_err(|error| {
            let kind = if error.status == StatusCode::PAYMENT_REQUIRED {
                "billing_limit"
            } else {
                "throttle"
            };
            (error, kind)
        })?;

    let (body, body_reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
        &org_admission,
    )
    .await
    .map_err(|error| {
        let kind = error.error_kind();
        (error, kind)
    })?;
    let body_bytes = body.len();
    Span::current().record("http.request.body.size", body_bytes);
    metrics::request_body_bytes(signal.path(), body_bytes as u64);

    let DecodedBody {
        payload: mut decoded,
        decoded_bytes,
        memory: mut decode_memory,
        prometheus,
        undecodable,
    } = decode_otlp_body(
        state,
        body,
        body_reservation,
        encoding,
        ingress,
        payload_format,
    )
        .await
        .map_err(|DecodeRefusal { error, stage }| {
            warn!(
                format = payload_format.label(),
                signal = signal.path(),
                org_id = resolved_key.org_id.as_str(),
                key_type = resolved_key.key_type.as_str(),
                body_bytes,
                stage,
                reason = %error.message,
                "OTLP payload refused while decoding"
            );
            if matches!(stage, "decode" | "enrich") {
                metrics::org_data_loss(&resolved_key.org_id, signal.path(), stage);
            }
            (error, stage)
        })?;

    Span::current().record("maple.ingest.decoded_bytes", decoded_bytes);
    debug!(decoded_bytes, "Payload decoded");
    metrics::decoded_body_bytes(signal.path(), decoded_bytes as u64);
    if undecodable > 0 {
        // The sender is told in the reply; this is what the org's data-loss count sees.
        metrics::org_data_loss_count(
            &resolved_key.org_id,
            signal.path(),
            "decode_items",
            undecodable as u64,
        );
    }

    apply_header_source_claim(&mut decoded, headers, &resolved_key);
    let mut claims = verify_claims_and_enrich(
        state,
        &mut decoded,
        &resolved_key,
        Some(&mut decode_memory),
    )
    .await
    .map_err(|error| (error, "enrich"))?;
    if claims.all_paused {
        // Like a paused token source: nothing written or billed; decoder losses still reported.
        return Ok((
            accepted_response(ingress, headers, Rejected { undecodable }),
            0,
            resolved_key.org_id.clone(),
            0,
        ));
    }
    match ingress {
        Ingress::VercelLogDrain => stamp_drain_source(&mut decoded, vercel_logs::INGEST_SOURCE),
        Ingress::VercelAiGatewayDrain => {
            stamp_drain_source(&mut decoded, vercel_ai_gateway_drain::INGEST_SOURCE);
        }
        Ingress::VercelEventDrain(drain) => stamp_drain_source(&mut decoded, drain.ingest_source()),
        Ingress::PrometheusRemoteWrite => {
            stamp_drain_source(&mut decoded, prometheus_remote_write::INGEST_SOURCE);
        }
        Ingress::Otlp(_) => {
            if let DecodedPayload::Traces(request) = &mut decoded {
                if vercel_traces::has_runtime_resources(request) {
                    let names = state
                        .vercel_project_name_resolver
                        .resolve(&resolved_key.org_id)
                        .await;
                    vercel_traces::restate(request, &names);
                }
            }
        }
    }
    let kept_claim = claims.kept_claim;
    let item_count = decoded.item_count();

    Span::current().record("maple.ingest.item_count", item_count);
    debug!(item_count, "Payload enriched");
    metrics::items_accepted(signal.path(), item_count as u64);

    if let Some(stats) = prometheus {
        metrics::prometheus_samples(stats.samples_accepted, &stats.dropped());
        debug!(?stats, "Prometheus remote write mapped to OTLP metrics");
        if item_count == 0 {
            // Metadata only, or every sample dropped: success, nothing written or billed.
            return Ok((
                accepted_response(ingress, headers, Rejected::default()),
                0,
                resolved_key.org_id.clone(),
                0,
            ));
        }
    }
    // The collector is sent OTLP: gzip stays, a remote write's snappy does not.
    let forward_encoding = content_encoding
        .as_deref()
        .filter(|_| !matches!(ingress, Ingress::PrometheusRemoteWrite));

    let decode_heap = decode_memory.held_bytes();
    let response_result = process_decoded_payload(
        state,
        signal,
        payload_format,
        forward_encoding,
        &mut decoded,
        &resolved_key,
        &claims.named_sources,
        &mut claims.retained,
        Received {
            bytes: decoded_bytes,
            decode_heap,
        },
        Some(&mut decode_memory),
    )
    .await;
    // Only the share left after paused-source drops and ingest rules is metered.
    let decoded_bytes = claims.metered_bytes(decoded_bytes);
    let item_count = claims.retained.metered_items(item_count);

    // A refusal before anything was written keeps its own kind, unlike a forward failure.
    let processed = response_result.map_err(|error| {
        let kind = process_error_kind(&error);
        (error, kind)
    })?;
    // A collector refusal that left nothing stored is not key use, and 0 bytes to meter.
    let stored = batch_was_stored(
        processed.status().is_success(),
        state.config.write_mode,
        native_destination_for(&resolved_key),
    );
    if stored {
        state.resolver.note_source_use(&resolved_key, kept_claim);
        state
            .resolver
            .note_claimed_source_use(&claims.claimed_sources);
        // The same bytes `handle_signal` bills, split by the period each resource is kept for.
        let shares = request_stamp_shares(&resolved_key, &claims.named_sources, &decoded);
        record_stored_bytes(state, &resolved_key, signal.path(), &shares, decoded_bytes as u64);
    }

    let response = match processed {
        Processed::Stored => accepted_response(ingress, headers, Rejected { undecodable }),
        // The collector was not sent the items left out here, so its reply cannot say so.
        Processed::Relayed(response) if undecodable > 0 && response.status().is_success() => {
            accepted_response(ingress, headers, Rejected { undecodable })
        }
        Processed::Relayed(response) => response,
    };
    Ok((
        response,
        item_count,
        resolved_key.org_id.clone(),
        if stored { decoded_bytes } else { 0 },
    ))
}

/// The reply to a request the gateway took: an OTLP export gets its export response,
/// a sender with its own format a bare 200.
fn accepted_response(ingress: Ingress, headers: &HeaderMap, rejected: Rejected) -> Response {
    match ingress {
        Ingress::Otlp(signal) => {
            let kind = signal.export_kind();
            let partial = rejected.partial_success(kind);
            otlp_export_response(kind, request_is_json(headers), partial)
        }
        Ingress::VercelLogDrain
        | Ingress::VercelAiGatewayDrain
        | Ingress::VercelEventDrain(_)
        | Ingress::PrometheusRemoteWrite => StatusCode::OK.into_response(),
    }
}
