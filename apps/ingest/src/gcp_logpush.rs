//! Google Cloud log entries, pushed by Pub/Sub.
use std::sync::Arc;
use std::time::Instant;

use axum::extract::{Path, Query, State};
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::audit_trail;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::gcp_logging;
use maple_ingest::metrics;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::telemetry::{ExportDestination, TelemetrySignal};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use tracing::{debug, error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request_for_connector, entitlement_rejection, read_body_limited,
    record_accepted_usage, ApiError, InFlightGuard, INGEST_RULES_SCAN_BUDGET,
};
use crate::audit_trail_ingest::{
    audit_trail_rate_gate, store_audit_trail_rows, AUDIT_TRAIL_GCP_ORG_RPS,
};
use crate::config::batch_was_stored;
use crate::credentials::{is_connector_id, LogpushQuery, MAX_CONNECTOR_SECRET_LEN};
use crate::delivery::{
    delivery_error_kind, native_destination_for, native_rows_pipeline_for, process_decoded_payload,
    record_stored_bytes, Received,
};
use crate::enrichment::Retained;
use crate::payload::{decode_busy, over_decode_budget, DecodedPayload, PayloadFormat};
use crate::{current_time_millis, current_time_unix_nano, record_rejection_reason, AppState, Signal};

/// What an acked GCP push did.
enum GcpPushOutcome {
    Accepted,
    /// The body can never parse, so redelivering it is pointless.
    NotALogEntry,
    /// The connector has log forwarding turned off.
    LogsDisabled,
    /// A setup script run saying what it applied: recorded on the connector,
    /// not a log.
    SetupReport,
    /// The connector's integration source is paused.
    SourcePaused,
    /// The org's ingest rules need more scanning than one entry may use; redelivery would too.
    RulesScanBudget,
    /// An audit log entry, stored in the audit trail instead of the logs.
    AuditEvent,
}

/// Upper bound on an OIDC JWT sent by GCP Pub/Sub push auth. Real Google RS256
/// tokens are ~1–2 KiB; anything past this is rejected before base64/JSON/RSA work.
pub(crate) const MAX_GCP_OIDC_TOKEN_LEN: usize = 8 * 1024;

/// Receives a Cloud Logging sink's Pub/Sub push subscription: one `LogEntry`
/// per request, unwrapped. Pub/Sub acks on 102/200/201/202/204 and redelivers
/// on anything else until the message's retention expires.
pub(crate) async fn handle_gcp_logpush(
    State(state): State<Arc<AppState>>,
    Path(connector_id): Path<String>,
    Query(query): Query<LogpushQuery>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();

    metrics::request_started();
    let _guard = InFlightGuard;

    let span = tracing::info_span!(
        "gcp_logpush",
        otel.name = "POST /v1/logpush/gcp/{connector_id}",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/logpush/gcp/{connector_id}",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "logs",
        "maple.org_id" = tracing::field::Empty,
        "maple.gcp.connector_id" = tracing::field::Empty,
        "maple.gcp.setup_report" = tracing::field::Empty,
        "maple.gcp.push_auth" = tracing::field::Empty,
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

    // Set up by the current script or Terraform: a token Pub/Sub signed.
    // Earlier subscriptions carry the secret in the URL.
    let token = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let credential = match (token, query.secret.as_deref()) {
        (Some(token), _) => Some(GcpPushCredential::Token(token)),
        (None, Some(secret)) => Some(GcpPushCredential::Secret(secret)),
        (None, None) => None,
    };
    let result = handle_gcp_logpush_inner(&state, &connector_id, credential, body)
        .instrument(span)
        .await;
    let duration = start.elapsed().as_secs_f64();

    match result {
        Ok((response, outcome)) => {
            span_handle.record("http.response.status_code", response.status().as_u16());
            match outcome {
                GcpPushOutcome::Accepted => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.item_count", 1);
                    metrics::request_completed("logs", "ok", "none", duration);
                    metrics::gcp_entry();
                }
                GcpPushOutcome::NotALogEntry => {
                    // Acked, but the entry is gone: an `Error` like every other
                    // rejection that loses the sender's data.
                    span_handle.record("error.type", "decode");
                    record_rejection_reason(
                        &span_handle,
                        200,
                        "decode",
                        "Push payload is not a LogEntry",
                    );
                    metrics::request_completed("logs", "error", "decode", duration);
                    metrics::gcp_parse_failure();
                }
                GcpPushOutcome::LogsDisabled => {
                    // The org asked for this, so it is neither an error nor
                    // data loss: `Ok`, told apart by the reject reason.
                    record_rejection_reason(
                        &span_handle,
                        200,
                        "logs_disabled",
                        "Log forwarding is turned off for this connector",
                    );
                    metrics::request_completed("logs", "ok", "none", duration);
                    metrics::gcp_disabled_drop();
                }
                GcpPushOutcome::SetupReport => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.gcp.setup_report", true);
                    metrics::request_completed("logs", "ok", "none", duration);
                }
                GcpPushOutcome::SourcePaused => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.reject_reason", "source_paused");
                    metrics::request_completed("logs", "ok", "none", duration);
                }
                GcpPushOutcome::AuditEvent => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.item_count", 1);
                    span_handle.record("maple.signal", TelemetrySignal::AuditTrail.as_str());
                    metrics::request_completed(
                        TelemetrySignal::AuditTrail.as_str(),
                        "ok",
                        "none",
                        duration,
                    );
                    metrics::gcp_entry();
                }
                GcpPushOutcome::RulesScanBudget => {
                    // Acked, but the entry is gone: an `Error`, like a decode failure.
                    let kind = INGEST_RULES_SCAN_BUDGET.error_kind;
                    span_handle.record("error.type", kind);
                    record_rejection_reason(&span_handle, 200, kind, "Ingest rules scan budget exceeded");
                    metrics::request_completed("logs", "error", kind, duration);
                }
            }
            response
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed("logs", "error", error_kind, duration);
            if error_kind == "auth" {
                metrics::gcp_auth_failure();
            }
            error.into_response()
        }
    }
}

enum GcpPushCredential<'a> {
    Token(&'a str),
    Secret(&'a str),
}

/// Returns Ok((ack response, what the ack means)) or
/// Err((ApiError, error_kind_label)).
#[expect(
    clippy::too_many_lines,
    reason = "one linear request pass with early returns for each GCP push outcome"
)]
async fn handle_gcp_logpush_inner(
    state: &AppState,
    connector_id: &str,
    credential: Option<GcpPushCredential<'_>>,
    body: impl Into<axum::body::Body>,
) -> Result<(Response, GcpPushOutcome), (ApiError, &'static str)> {
    let unauthorized = || {
        (
            ApiError::unauthorized("Invalid connector credentials"),
            "auth",
        )
    };
    let credential = credential.filter(|credential| match credential {
        GcpPushCredential::Token(value) => {
            let trimmed = value.trim();
            !trimmed.is_empty() && trimmed.len() <= MAX_GCP_OIDC_TOKEN_LEN
        }
        GcpPushCredential::Secret(value) => {
            let trimmed = value.trim();
            !trimmed.is_empty() && trimmed.len() <= MAX_CONNECTOR_SECRET_LEN
        }
    });
    let (Some(credential), true) = (credential, is_connector_id(connector_id)) else {
        warn!("Missing GCP connector credentials or malformed connector id");
        return Err(unauthorized());
    };
    Span::current().record("maple.gcp.connector_id", connector_id);

    let lookup = match credential {
        GcpPushCredential::Token(token) => {
            Span::current().record("maple.gcp.push_auth", "oidc");
            state
                .gcp_resolver
                .resolve_connector_by_token(connector_id, token.trim())
                .await
        }
        GcpPushCredential::Secret(secret) => {
            Span::current().record("maple.gcp.push_auth", "secret");
            state
                .gcp_resolver
                .resolve_connector(connector_id, secret.trim())
                .await
        }
    };
    let resolved = lookup
        .map_err(|error| {
            error!(error = %error, connector_id, "GCP connector resolution failed");
            (
                ApiError::service_unavailable("Connector authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!(connector_id, "Invalid GCP connector credentials");
            unauthorized()
        })?;
    let org_id = resolved.key.org_id.as_str();

    Span::current().record("maple.org_id", org_id);
    if resolved.confirms_log_forwarding {
        state
            .gcp_resolver
            .confirm_log_forwarding(connector_id)
            .await;
    }
    Span::current().record("maple.ingest.self_managed", resolved.key.self_managed);
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved.key.clickhouse_ready,
    );

    let _gcp_inflight_permit = state
        .gcp_inflight_limiter
        .try_acquire(org_id)
        .ok_or_else(|| {
            // Not `warn!`: a busy sink meets this cap by design, once per
            // refused log line. `org_throttled` counts it.
            debug!(
                org_id,
                connector_id, "Per-org in-flight GCP push limit exceeded"
            );
            (
                ApiError::too_many_requests("Per-org ingest limit exceeded"),
                "throttle",
            )
        })?;

    let org_admission =
        admit_org_request_for_connector(state, org_id, connector_id, None)
            .await
            .map_err(|error| (error, "throttle"))?;

    let (body, mut reservation) = read_body_limited(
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
    let body_len = body.len();
    Span::current().record("http.request.body.size", body_len);

    enum GcpParsed {
        SetupReport(gcp_logging::SetupReport),
        LogsDisabled,
        SourcePaused,
        NotALogEntry,
        AuditEvent {
            row: Vec<u8>,
            reservation: DecodeReservation,
        },
        Log {
            request: ExportLogsServiceRequest,
            reservation: DecodeReservation,
        },
    }

    let heap_budget = state.config.max_decode_heap_bytes;
    let logs_enabled = resolved.logs_enabled;
    let source_paused = resolved.source_pause.is_paused(current_time_millis());
    let stores_audit_trail = state.config.stores_audit_trail();
    let parse_connector_id = connector_id.to_owned();
    let parse_org_id = org_id.to_owned();
    let parse_source_id = resolved.key.source_public_id().map(str::to_owned);

    let parsed = tokio::task::spawn_blocking(move || {
        let estimate = decode_budget::json_cost(&body, heap_budget).map_err(
            |decode_budget::OverBudget| (over_decode_budget(heap_budget), "payload_too_large"),
        )?;
        if !reservation.try_add(estimate) {
            return Err((decode_busy(), "decode_busy"));
        }
        // A setup script run reporting what it applied. Ahead of everything a log
        // goes through: it is told to a connector whose log forwarding is off as
        // well, and it is neither stored nor metered.
        if let Some(report) = gcp_logging::parse_setup_report(&body) {
            return Ok(GcpParsed::SetupReport(report));
        }
        if !logs_enabled {
            return Ok(GcpParsed::LogsDisabled);
        }
        if source_paused {
            return Ok(GcpParsed::SourcePaused);
        }
        let Some(entry) = gcp_logging::parse_log_entry(&body) else {
            return Ok(GcpParsed::NotALogEntry);
        };
        if stores_audit_trail {
            let now_ms = audit_trail::now_ms();
            if let Some(event) = audit_trail::gcp_entry(&entry, now_ms) {
                let row = event.to_row(&parse_org_id, now_ms);
                drop(entry);
                drop(body);
                reservation.shrink_to(row.len() as u64);
                return Ok(GcpParsed::AuditEvent { row, reservation });
            }
        }
        let request = gcp_logging::build_logs_request(
            &entry,
            &gcp_logging::Connector {
                id: &parse_connector_id,
                org_id: &parse_org_id,
                source_id: parse_source_id.as_deref(),
            },
            current_time_unix_nano(),
        );
        drop(entry);
        drop(body);
        reservation.shrink_to(estimate);
        Ok(GcpParsed::Log {
            request,
            reservation,
        })
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "GCP Logpush decode task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })??;

    let (request, mut decode_memory) = match parsed {
        GcpParsed::SetupReport(report) => {
            if !state
                .gcp_resolver
                .take_setup_report_slot(connector_id)
                .await
            {
                warn!(org_id, connector_id, "GCP setup report rate limit exceeded");
                return Err((
                    ApiError::too_many_requests("Too many setup reports"),
                    "throttle",
                ));
            }
            state
                .gcp_resolver
                .store
                .record_gcp_setup_report(connector_id, report, current_time_millis())
                .await
                .map_err(|error| {
                    error!(error = %error, connector_id, "Failed to record GCP setup report");
                    (
                        ApiError::service_unavailable("Setup report could not be recorded"),
                        "setup_report",
                    )
                })?;
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::SetupReport));
        }
        GcpParsed::LogsDisabled => {
            // Acked, not rejected: the sink keeps pushing until the customer removes
            // it, and Pub/Sub would redeliver every refused entry for its retention.
            debug!(
                org_id,
                connector_id, "GCP log forwarding is off; entry acked and dropped"
            );
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::LogsDisabled));
        }
        GcpParsed::SourcePaused => {
            metrics::source_paused_drop(org_id, Signal::Logs.path());
            debug!(
                org_id,
                connector_id, "GCP integration source paused; entry acked and dropped"
            );
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::SourcePaused));
        }
        GcpParsed::NotALogEntry => {
            // Not `warn!`: a wrapped subscription fails this way on every log line.
            debug!(
                org_id,
                connector_id,
                body_bytes = body_len,
                "GCP push payload is not a LogEntry; acked and dropped"
            );
            metrics::org_data_loss(org_id, Signal::Logs.path(), "decode");
            state
                .gcp_resolver
                .record_health(connector_id, Some(gcp_logging::NOT_A_LOG_ENTRY))
                .await;
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::NotALogEntry));
        }
        GcpParsed::AuditEvent {
            row,
            reservation: _reservation,
        } => {
            // Refused, Pub/Sub redelivers with backoff: delayed, not lost.
            audit_trail_rate_gate(state, org_id, "gcp", AUDIT_TRAIL_GCP_ORG_RPS)
                .await
                .map_err(|error| (error, "throttle"))?;
            let pipeline = native_rows_pipeline_for(
                state,
                ExportDestination::Tinybird,
                "Audit event storage is not configured",
            )
            .map_err(|error| (error, "forward"))?;
            if let Err(error) = store_audit_trail_rows(pipeline, org_id, vec![row]).await {
                state
                    .gcp_resolver
                    .record_health(connector_id, Some(gcp_logging::ENTRY_NOT_STORED))
                    .await;
                return Err((error, "forward"));
            }
            state.gcp_resolver.record_health(connector_id, None).await;
            state.resolver.note_source_use(&resolved.key, false);
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::AuditEvent));
        }
        GcpParsed::Log {
            request,
            reservation,
        } => (request, reservation),
    };

    if let Some(error) = entitlement_rejection(state, org_id, Signal::Logs.path()).await {
        state
            .gcp_resolver
            .record_health(connector_id, Some(gcp_logging::OVER_PLAN_LIMIT))
            .await;
        return Err((error, "billing_limit"));
    }
    let mut retained = Retained::default();
    let decode_heap = decode_memory.held_bytes();
    let response = match process_decoded_payload(
        state,
        Signal::Logs,
        PayloadFormat::Protobuf,
        None,
        &mut DecodedPayload::Logs(request),
        &resolved.key,
        &[],
        &mut retained,
        Received {
            bytes: body_len,
            decode_heap,
        },
        Some(&mut decode_memory),
    )
    .await
    {
        Ok(response) => response,
        // The same entry and rules are refused on every redelivery: ack it instead.
        Err(error) if error.error_kind() == INGEST_RULES_SCAN_BUDGET.error_kind => {
            state
                .gcp_resolver
                .record_health(connector_id, Some(gcp_logging::RULES_SCAN_BUDGET))
                .await;
            return Ok((
                StatusCode::OK.into_response(),
                GcpPushOutcome::RulesScanBudget,
            ));
        }
        Err(error) => {
            state
                .gcp_resolver
                .record_health(connector_id, Some(gcp_logging::ENTRY_NOT_STORED))
                .await;
            let kind = delivery_error_kind(&error);
            return Err((error, kind));
        }
    };
    if !batch_was_stored(
        response.status().is_success(),
        state.config.write_mode,
        native_destination_for(&resolved.key),
    ) {
        state
            .gcp_resolver
            .record_health(connector_id, Some(gcp_logging::ENTRY_NOT_STORED))
            .await;
        return Err((
            ApiError::new(
                response.status(),
                format!(
                    "Upstream collector rejected batch (HTTP {})",
                    response.status().as_u16()
                ),
            ),
            "forward",
        ));
    }
    state.gcp_resolver.record_health(connector_id, None).await;
    state.resolver.note_source_use(&resolved.key, false);

    // Metered on the push body, scaled to what the ingest rules left; nothing when they dropped it.
    let metered_bytes = retained.metered_bytes(body_len);
    if metered_bytes > 0 {
        record_accepted_usage(
            state,
            org_id,
            Signal::Logs.path(),
            metered_bytes as u64,
            retained.metered_items(1) as u64,
        );
        let shares = [(resolved.key.retention.get(RetentionSignal::Logs), 1_usize)];
        record_stored_bytes(state, &resolved.key, Signal::Logs.path(), &shares, metered_bytes as u64);
    }

    Ok((response.into_response(), GcpPushOutcome::Accepted))
}

/// Connector ids are generated by the API; anything outside this alphabet is
/// refused before it reaches this handler's span, its logs, or Postgres.
/// The push service account a connector's setup creates in its host project,
/// named as `gcpConnectorResourceNames` in `@maple/domain/gcp` names it.
pub(crate) fn gcp_push_service_account(connector_id: &str, project_id: &str) -> String {
    let hex: String = connector_id
        .chars()
        .filter(|c| *c != '-')
        .take(19)
        .collect();
    format!("maple-push-{hex}@{project_id}.iam.gserviceaccount.com")
}
