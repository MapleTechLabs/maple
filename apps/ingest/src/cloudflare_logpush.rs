//! Cloudflare Logpush HTTP request logs, mapped onto OTLP logs.
use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use chrono::DateTime;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::decompress::{gunzip_declared, GunzipError};
use maple_ingest::metrics;
use maple_ingest::retention::RetentionSignal;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
use opentelemetry_proto::tonic::resource::v1::Resource;
use serde_json::{Map as JsonMap, Value as JsonValue};
use tracing::{debug, error, info, warn, Instrument, Span};

use crate::admission::{
    admit_org_request_for_connector, read_body_limited, record_accepted_usage, ApiError,
    InFlightGuard,
};
use crate::config::{batch_was_stored, duration_millis};
use crate::credentials::{is_connector_id, LogpushQuery, MAX_CONNECTOR_SECRET_LEN};
use crate::delivery::{
    delivery_error_kind, native_destination_for, process_decoded_payload, record_stored_bytes,
    Received,
};
use crate::enrichment::Retained;
use crate::payload::{
    count_log_items, decode_busy, over_decode_budget, too_large_decoded, DecodedPayload,
    PayloadFormat,
};
use crate::sources::SOURCE_ID_ATTRIBUTE;
use crate::{
    current_time_millis, current_time_unix_nano, record_rejection_reason, AppState, IngestKeyType,
    ResolvedCloudflareConnector, ResolvedIngestKey, Signal, SENTINEL_ORG_ID,
};

pub(crate) const CLOUDFLARE_LOGPUSH_SOURCE: &str = "cloudflare-logpush";

/// What an accepted Cloudflare Logpush request did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LogpushOutcome {
    Accepted,
    /// Cloudflare's destination-validation ping when the job is created.
    Validation,
    /// The connector's source is paused: acked, nothing stored or billed.
    SourcePaused,
    /// The downstream collector refused the batch with a 4xx in forward-only mode:
    /// relayed without marking the connector healthy or billing.
    Rejected,
}

/// Header carrying a Cloudflare Logpush connector secret, avoiding query-string
/// secrets in access logs while remaining backwards-compatible with `?secret=...`.
pub(crate) const CONNECTOR_SECRET_HEADER: &str = "x-maple-connector-secret";

fn extract_cloudflare_secret<'a>(
    headers: &'a HeaderMap,
    query_secret: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(secret) = headers
        .get(CONNECTOR_SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return (secret.len() <= MAX_CONNECTOR_SECRET_LEN).then_some(secret);
    }
    if let Some(token) = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            value
                .get(..7)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Bearer "))
        })
        .and_then(|value| value.get(7..))
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        return (token.len() <= MAX_CONNECTOR_SECRET_LEN).then_some(token);
    }
    query_secret
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_CONNECTOR_SECRET_LEN)
}

pub(crate) async fn handle_cloudflare_logpush_http_requests(
    State(state): State<Arc<AppState>>,
    Path(connector_id): Path<String>,
    Query(query): Query<LogpushQuery>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_cloudflare_logpush(state, connector_id, query.secret, headers, body).await
}

async fn handle_cloudflare_logpush(
    state: Arc<AppState>,
    connector_id: String,
    secret: Option<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();

    metrics::request_started();
    let _guard = InFlightGuard;

    let span = tracing::info_span!(
        "cloudflare_logpush",
        otel.name = "POST /v1/logpush/cloudflare/http_requests/{connector_id}",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/logpush/cloudflare/http_requests/{connector_id}",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "logs",
        "maple.org_id" = tracing::field::Empty,
        "maple.cloudflare.connector_id" = tracing::field::Empty,
        "maple.cloudflare.dataset" = "http_requests",
        "maple.cloudflare.is_validation" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
    );
    let span_handle = span.clone();

    let result =
        handle_cloudflare_logpush_inner(&state, &connector_id, secret.as_deref(), &headers, body)
            .instrument(span)
            .await;
    let duration = start.elapsed();

    match result {
        Ok((response, item_count, org_id, outcome)) => {
            let status_code = response.status().as_u16();
            let is_validation = outcome == LogpushOutcome::Validation;
            span_handle.record("http.response.status_code", status_code);
            span_handle.record("maple.ingest.item_count", item_count);
            span_handle.record("maple.cloudflare.is_validation", is_validation);
            if outcome == LogpushOutcome::Rejected {
                span_handle.record("error.type", "forward");
                record_rejection_reason(
                    &span_handle,
                    status_code,
                    "forward",
                    "Upstream collector rejected batch",
                );
                metrics::request_completed("logs", "error", "forward", duration.as_secs_f64());
            } else {
                span_handle.record("otel.status_code", "Ok");
                if outcome == LogpushOutcome::SourcePaused {
                    span_handle.record("maple.ingest.reject_reason", "source_paused");
                }
                metrics::request_completed("logs", "ok", "none", duration.as_secs_f64());
                if outcome != LogpushOutcome::SourcePaused {
                    metrics::cloudflare_batch("http_requests", is_validation);
                }
            }
            debug!(
                status = status_code,
                duration_ms = duration_millis(duration),
                item_count,
                org_id = %org_id,
                "Cloudflare Logpush request processed"
            );
            response
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed("logs", "error", error_kind, duration.as_secs_f64());
            if error_kind == "auth" {
                metrics::cloudflare_auth_failure("http_requests");
            }
            if error_kind == "parse" {
                metrics::cloudflare_parse_failure("http_requests");
            }
            error.into_response()
        }
    }
}

#[expect(
    clippy::cognitive_complexity,
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
pub(crate) async fn handle_cloudflare_logpush_inner(
    state: &AppState,
    connector_id: &str,
    secret: Option<&str>,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<(Response, usize, String, LogpushOutcome), (ApiError, &'static str)> {
    let secret = extract_cloudflare_secret(headers, secret);
    let (Some(secret), true) = (secret, is_connector_id(connector_id)) else {
        warn!("Missing Cloudflare connector secret or malformed connector id");
        return Err((
            ApiError::unauthorized("Invalid connector credentials"),
            "auth",
        ));
    };
    Span::current().record("maple.cloudflare.connector_id", connector_id);

    let resolved = state
        .cloudflare_resolver
        .resolve_connector(connector_id, secret)
        .await
        .map_err(|error| {
            error!(error = %error, connector_id, "Cloudflare connector resolution failed");
            (
                ApiError::service_unavailable("Connector authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!(connector_id, "Invalid Cloudflare connector credentials");
            (
                ApiError::unauthorized("Invalid connector credentials"),
                "auth",
            )
        })?;

    Span::current().record("maple.org_id", resolved.org_id.as_str());
    Span::current().record("maple.ingest.self_managed", resolved.self_managed);
    Span::current().record("maple.ingest.clickhouse_ready", resolved.clickhouse_ready);

    debug!(
        connector_id = %resolved.connector_id,
        org_id = %resolved.org_id,
        key_id = %resolved.secret_key_id,
        "Authenticated Cloudflare Logpush connector"
    );
    // A paused source: acked like a paused GCP connector, nothing stored or billed.
    if resolved.source_pause.is_paused(current_time_millis()) {
        metrics::source_paused_drop(&resolved.org_id, Signal::Logs.path());
        debug!(
            org_id = %resolved.org_id,
            connector_id = %resolved.connector_id,
            "Cloudflare Logpush source paused; batch acked and dropped"
        );
        return Ok((
            StatusCode::OK.into_response(),
            0,
            resolved.org_id.clone(),
            LogpushOutcome::SourcePaused,
        ));
    }
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/x-ndjson")
        .to_ascii_lowercase();

    if !is_supported_cloudflare_content_type(&content_type) {
        state
            .cloudflare_resolver
            .record_failure(&resolved.connector_id, "Unsupported content type")
            .await;
        return Err((
            ApiError::unsupported_media_type(
                "Unsupported content type for Cloudflare Logpush payload",
            ),
            "unsupported_media",
        ));
    }

    let content_encoding = headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "identity");

    let gzip = match content_encoding.as_deref() {
        None => false,
        Some("gzip") => true,
        Some(_) => {
            let error = ApiError::unsupported_media_type("Unsupported content-encoding");
            state
                .cloudflare_resolver
                .record_failure(&resolved.connector_id, &error.message)
                .await;
            return Err((error, "decode"));
        }
    };

    // After header-only format checks and before the body is read or decoded,
    // as in `handle_signal_inner`. Cloudflare's destination-validation ping is
    // gated with everything else: it can only be told apart from a log batch
    // by decoding it.
    let org_admission = admit_org_request_for_connector(
        state,
        &resolved.org_id,
        &resolved.connector_id,
        Some(Signal::Logs.path()),
    )
    .await
    .map_err(|error| {
            let kind = if error.status == StatusCode::PAYMENT_REQUIRED {
                "billing_limit"
            } else {
                "throttle"
            };
            (error, kind)
        })?;

    let (body, mut reservation) = match read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
        &org_admission,
    )
    .await
    {
        Ok(result) => result,
        Err(error) => {
            let kind = error.error_kind();
            if error.status == StatusCode::PAYLOAD_TOO_LARGE {
                state
                    .cloudflare_resolver
                    .record_failure(&resolved.connector_id, "Request body too large")
                    .await;
            }
            return Err((error, kind));
        }
    };
    Span::current().record("http.request.body.size", body.len());

    enum DecodedCloudflare {
        Validation,
        Records {
            request: ExportLogsServiceRequest,
            decoded_bytes: usize,
            memory: DecodeReservation,
        },
    }

    let max_decoded = state.config.max_decoded_body_bytes;
    let heap_budget = state.config.max_decode_heap_bytes;
    let busy = || (decode_busy(), "decode_busy");
    let resolved_for_build = resolved.clone();
    let decoded_cf = tokio::task::spawn_blocking(move || {
        let payload = if gzip {
            let invalid = || (ApiError::bad_request("Invalid gzip body"), "decode");
            let declared = decode_budget::gzip_declared_len(&body).ok_or_else(invalid)?;
            let declared = usize::try_from(declared).unwrap_or(usize::MAX);
            if declared > max_decoded {
                return Err((too_large_decoded(), "payload_too_large"));
            }
            if !reservation.try_add(declared as u64) {
                return Err(busy());
            }
            let inflated = gunzip_declared(&body, declared).map_err(|error| match error {
                GunzipError::Invalid(_) => invalid(),
                GunzipError::TooLarge => (too_large_decoded(), "payload_too_large"),
            })?;
            drop(body);
            Bytes::from(inflated)
        } else {
            body
        };
        let estimate = decode_budget::json_cost(&payload, heap_budget).map_err(
            |decode_budget::OverBudget| (over_decode_budget(heap_budget), "payload_too_large"),
        )?;
        if !reservation.try_add(estimate) {
            return Err(busy());
        }
        let decoded_bytes = payload.len();
        let parsed = parse_cloudflare_payload(&payload).map_err(|error| (error, "parse"))?;
        drop(payload);
        match parsed {
            ParsedCloudflarePayload::Validation => Ok(DecodedCloudflare::Validation),
            ParsedCloudflarePayload::Records(records) => {
                let request = build_cloudflare_logs_request(&resolved_for_build, records);
                reservation.shrink_to(estimate);
                Ok(DecodedCloudflare::Records {
                    request,
                    decoded_bytes,
                    memory: reservation,
                })
            }
        }
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Cloudflare Logpush decode task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })?;

    let decoded_cf = match decoded_cf {
        Ok(decoded_cf) => decoded_cf,
        Err((error, reason)) => {
            if reason != "decode_busy" && reason != "decode_panic" {
                state
                    .cloudflare_resolver
                    .record_failure(&resolved.connector_id, &error.message)
                    .await;
            }
            return Err((error, reason));
        }
    };

    match decoded_cf {
        DecodedCloudflare::Validation => {
            info!(connector_id = %resolved.connector_id, "Cloudflare validation ping accepted");
            Ok((
                StatusCode::OK.into_response(),
                0,
                resolved.org_id.clone(),
                LogpushOutcome::Validation,
            ))
        }
        DecodedCloudflare::Records {
            request,
            decoded_bytes,
            memory: mut decode_memory,
        } => {
            let item_count = count_log_items(&request);
            metrics::cloudflare_records(&resolved.dataset, item_count as u64);

            let resolved_key = ResolvedIngestKey {
                org_id: resolved.org_id.clone(),
                key_type: IngestKeyType::Connector,
                key_id: resolved.secret_key_id.clone(),
                self_managed: resolved.self_managed,
                clickhouse_ready: resolved.clickhouse_ready,
                source: None,
                default_source: resolved.source.clone(),
                org_retention: resolved.retention.org,
                retention: resolved.retention.stamps(),
            };
            let mut decoded = DecodedPayload::Logs(request);
            let mut retained = Retained::default();
            let decode_heap = decode_memory.held_bytes();
            let response = match process_decoded_payload(
                state,
                Signal::Logs,
                PayloadFormat::Protobuf,
                None,
                &mut decoded,
                &resolved_key,
                &[],
                &mut retained,
                Received {
                    bytes: decoded_bytes,
                    decode_heap,
                },
                Some(&mut decode_memory),
            )
            .await
            {
                Ok(response) => response,
                Err(error) => {
                    state
                        .cloudflare_resolver
                        .record_failure(&resolved.connector_id, &error.message)
                        .await;
                    let kind = delivery_error_kind(&error);
                    return Err((error, kind));
                }
            };

            let stored = batch_was_stored(
                response.status().is_success(),
                state.config.write_mode,
                native_destination_for(&resolved_key),
            );
            if !stored {
                let detail = format!(
                    "Upstream collector rejected batch (HTTP {})",
                    response.status().as_u16()
                );
                state
                    .cloudflare_resolver
                    .record_failure(&resolved.connector_id, &detail)
                    .await;
                return Ok((
                    response.into_response(),
                    0,
                    resolved.org_id.clone(),
                    LogpushOutcome::Rejected,
                ));
            }

            state
                .cloudflare_resolver
                .record_success(&resolved.connector_id)
                .await;
            state.resolver.note_source_use(&resolved_key, false);

            // Only the share the ingest rules left is metered.
            let metered_bytes = retained.metered_bytes(decoded_bytes);
            if resolved.org_id != SENTINEL_ORG_ID && metered_bytes > 0 {
                record_accepted_usage(
                    state,
                    &resolved.org_id,
                    Signal::Logs.path(),
                    metered_bytes as u64,
                    retained.metered_items(item_count) as u64,
                );
                let shares = [(resolved_key.retention.get(RetentionSignal::Logs), 1_usize)];
                record_stored_bytes(
                    state,
                    &resolved_key,
                    Signal::Logs.path(),
                    &shares,
                    metered_bytes as u64,
                );
            }

            Ok((
                response.into_response(),
                item_count,
                resolved.org_id.clone(),
                LogpushOutcome::Accepted,
            ))
        }
    }
}

pub(crate) enum ParsedCloudflarePayload {
    Validation,
    Records(Vec<JsonMap<String, JsonValue>>),
}

fn is_supported_cloudflare_content_type(content_type: &str) -> bool {
    content_type.contains("json")
        || content_type.contains("ndjson")
        || content_type.contains("text/plain")
        || content_type == "application/octet-stream"
}

pub(crate) fn parse_cloudflare_payload(payload: &[u8]) -> Result<ParsedCloudflarePayload, ApiError> {
    let text = std::str::from_utf8(payload)
        .map_err(|_| ApiError::bad_request("Cloudflare Logpush payload must be UTF-8 JSON"))?;
    let trimmed = text.trim();

    if trimmed.is_empty() {
        return Err(ApiError::bad_request(
            "Cloudflare Logpush payload was empty",
        ));
    }

    if trimmed.contains('\n') && !trimmed.starts_with('[') {
        let mut records = Vec::new();
        for line in trimmed.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let value: JsonValue = serde_json::from_str(line)
                .map_err(|_| ApiError::bad_request("Invalid Cloudflare NDJSON payload"))?;
            match value {
                JsonValue::Object(object) => records.push(object),
                _ => {
                    return Err(ApiError::bad_request(
                        "Cloudflare NDJSON payload must contain JSON objects",
                    ))
                }
            }
        }

        if records.is_empty() {
            return Err(ApiError::bad_request(
                "Cloudflare Logpush payload was empty",
            ));
        }

        return Ok(ParsedCloudflarePayload::Records(records));
    }

    if trimmed.starts_with('[') {
        let value: JsonValue = serde_json::from_str(trimmed)
            .map_err(|_| ApiError::bad_request("Invalid Cloudflare JSON array payload"))?;
        return extract_cloudflare_records(value);
    }

    if trimmed.starts_with('{') {
        let value: JsonValue = serde_json::from_str(trimmed)
            .map_err(|_| ApiError::bad_request("Invalid Cloudflare JSON payload"))?;
        return extract_cloudflare_records(value);
    }

    Err(ApiError::bad_request(
        "Cloudflare Logpush payload must be a JSON object, JSON array, or NDJSON",
    ))
}

fn extract_cloudflare_records(value: JsonValue) -> Result<ParsedCloudflarePayload, ApiError> {
    match value {
        JsonValue::Object(object) => {
            if object.len() == 1
                && object
                    .get("content")
                    .and_then(JsonValue::as_str)
                    .is_some_and(|value| value == "tests")
            {
                return Ok(ParsedCloudflarePayload::Validation);
            }

            Ok(ParsedCloudflarePayload::Records(vec![object]))
        }
        JsonValue::Array(values) => {
            let mut records = Vec::with_capacity(values.len());
            for value in values {
                match value {
                    JsonValue::Object(object) => records.push(object),
                    _ => {
                        return Err(ApiError::bad_request(
                            "Cloudflare JSON array payload must contain JSON objects",
                        ))
                    }
                }
            }

            if records.is_empty() {
                return Err(ApiError::bad_request(
                    "Cloudflare Logpush payload was empty",
                ));
            }

            Ok(ParsedCloudflarePayload::Records(records))
        }
        _ => Err(ApiError::bad_request(
            "Cloudflare Logpush payload must be a JSON object, JSON array, or NDJSON",
        )),
    }
}

pub(crate) fn build_cloudflare_logs_request(
    resolved: &ResolvedCloudflareConnector,
    records: Vec<JsonMap<String, JsonValue>>,
) -> ExportLogsServiceRequest {
    let log_records = records
        .into_iter()
        .map(|record| build_cloudflare_log_record(resolved, &record))
        .collect();

    ExportLogsServiceRequest {
        resource_logs: vec![ResourceLogs {
            resource: Some(Resource {
                attributes: build_cloudflare_resource_attributes(resolved),
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            schema_url: String::new(),
            scope_logs: vec![ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "cloudflare.logpush".to_owned(),
                    version: "http_requests".to_owned(),
                    attributes: Vec::new(),
                    dropped_attributes_count: 0,
                }),
                schema_url: String::new(),
                log_records,
            }],
        }],
    }
}

fn build_cloudflare_resource_attributes(resolved: &ResolvedCloudflareConnector) -> Vec<KeyValue> {
    let mut attributes = vec![
        string_attribute("maple_org_id", &resolved.org_id),
        string_attribute("maple_ingest_source", CLOUDFLARE_LOGPUSH_SOURCE),
        string_attribute("maple_ingest_key_type", IngestKeyType::Connector.as_str()),
        string_attribute("cloud.provider", "cloudflare"),
        string_attribute("cloudflare.dataset", &resolved.dataset),
        string_attribute("cloudflare.zone_name", &resolved.zone_name),
        string_attribute("maple_cloudflare_connector_id", &resolved.connector_id),
        string_attribute("service.name", &resolved.service_name),
    ];
    if let Some(source) = &resolved.source {
        attributes.push(string_attribute(SOURCE_ID_ATTRIBUTE, &source.public_id));
    }
    attributes
}

fn build_cloudflare_log_record(
    _resolved: &ResolvedCloudflareConnector,
    record: &JsonMap<String, JsonValue>,
) -> LogRecord {
    let timestamp = record
        .get("EdgeStartTimestamp")
        .and_then(parse_cloudflare_timestamp)
        .or_else(|| {
            record
                .get("EdgeEndTimestamp")
                .and_then(parse_cloudflare_timestamp)
        })
        .unwrap_or_else(current_time_unix_nano);

    let status_code = record
        .get("EdgeResponseStatus")
        .and_then(parse_status_code)
        .unwrap_or(0);
    let (severity_text, severity_number) = severity_from_status(status_code);
    let body = build_cloudflare_body(record, status_code);
    let attributes = record
        .iter()
        .filter_map(|(key, value)| json_value_to_attribute(key, value))
        .collect();

    LogRecord {
        time_unix_nano: timestamp,
        observed_time_unix_nano: timestamp,
        severity_number,
        severity_text: severity_text.to_owned(),
        body: Some(AnyValue {
            value: Some(any_value::Value::StringValue(body)),
        }),
        attributes,
        dropped_attributes_count: 0,
        flags: 0,
        trace_id: Vec::new(),
        span_id: Vec::new(),
        event_name: String::new(),
    }
}

fn build_cloudflare_body(record: &JsonMap<String, JsonValue>, status_code: u16) -> String {
    let method = record
        .get("ClientRequestMethod")
        .and_then(JsonValue::as_str)
        .unwrap_or("UNKNOWN");
    let host = record
        .get("ClientRequestHost")
        .and_then(JsonValue::as_str)
        .unwrap_or("-");
    let uri = record
        .get("ClientRequestURI")
        .and_then(JsonValue::as_str)
        .unwrap_or("");

    format!("{method} {host}{uri} -> {status_code}")
}

fn parse_status_code(value: &JsonValue) -> Option<u16> {
    value
        .as_u64()
        .and_then(|value| u16::try_from(value).ok())
        .or_else(|| value.as_str().and_then(|value| value.parse::<u16>().ok()))
}

fn severity_from_status(status_code: u16) -> (&'static str, i32) {
    if status_code >= 500 {
        return ("ERROR", 17);
    }
    if status_code >= 400 {
        return ("WARN", 13);
    }

    ("INFO", 9)
}

pub(crate) fn parse_cloudflare_timestamp(value: &JsonValue) -> Option<u64> {
    match value {
        JsonValue::Number(number) => number.as_u64().map(normalize_numeric_timestamp),
        JsonValue::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Ok(value) = trimmed.parse::<u64>() {
                return Some(normalize_numeric_timestamp(value));
            }
            DateTime::parse_from_rfc3339(trimmed)
                .ok()
                .and_then(|value| value.timestamp_nanos_opt())
                .and_then(|value| u64::try_from(value).ok())
        }
        _ => None,
    }
}

fn normalize_numeric_timestamp(value: u64) -> u64 {
    if value >= 1_000_000_000_000_000 {
        return value;
    }

    value.saturating_mul(1_000_000_000)
}

fn string_attribute(key: &str, value: &str) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_owned())),
        }),
    }
}

fn json_value_to_attribute(key: &str, value: &JsonValue) -> Option<KeyValue> {
    let string_value = match value {
        JsonValue::Null => return None,
        JsonValue::String(value) => value.clone(),
        JsonValue::Bool(value) => value.to_string(),
        JsonValue::Number(value) => value.to_string(),
        JsonValue::Array(_) | JsonValue::Object(_) => serde_json::to_string(value).ok()?,
    };

    Some(string_attribute(key, &string_value))
}
