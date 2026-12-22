//! Vercel's Audit Log drain as audit trail rows, and the gate and store GCP pushes share.
use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use axum::http::header::CONTENT_ENCODING;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::audit_trail;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::decompress::{gunzip_declared, GunzipError};
use maple_ingest::metrics;
use maple_ingest::telemetry::{ExportDestination, TelemetryPipeline, TelemetrySignal};
use maple_ingest::vercel_logs;
use tracing::{error, warn, Instrument, Span};

use crate::admission::{admit_org_request, read_body_limited, ApiError, InFlightGuard};
use crate::credentials::resolve_ingest_key_from_headers;
use crate::delivery::{api_error_from_pipeline, native_rows_pipeline_for};
use crate::enrichment::SOURCE_ID_HEADER;
use crate::payload::{decode_busy, over_decode_budget};
use crate::row_ingest::AcceptedBody;
use crate::sources::{self, MAX_PUBLIC_ID_LEN};
use crate::{record_rejection_reason, AppState};

/// Vercel's Audit Log drain as rows of `audit_trail_events`.
pub(crate) async fn handle_vercel_audit_trail(
    state: Arc<AppState>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    metrics::request_started();
    let _guard = InFlightGuard;
    let span = tracing::info_span!(
        "ingest_vercel_audit_trail",
        otel.name = "POST /v1/vercel/audit-log",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/vercel/audit-log",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "audit_trail",
        "maple.org_id" = tracing::field::Empty,
        "maple.audit_trail.events" = tracing::field::Empty,
        "maple.audit_trail.skipped" = tracing::field::Empty,
    );
    let span_handle = span.clone();
    let start = Instant::now();
    let result = handle_vercel_audit_trail_inner(&state, &headers, body)
        .instrument(span)
        .await;
    let duration = start.elapsed().as_secs_f64();
    let signal = TelemetrySignal::AuditTrail.as_str();
    match result {
        Ok(count) => {
            span_handle.record("http.response.status_code", 200u16);
            span_handle.record("otel.status_code", "Ok");
            metrics::request_completed(signal, "ok", "none", duration);
            (StatusCode::OK, axum::Json(AcceptedBody { accepted: count })).into_response()
        }
        Err(error) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error.error_kind());
            // A drain Vercel keeps retrying has to move an error rate, like any other ingest route.
            metrics::request_completed(signal, "error", error.error_kind(), duration);
            record_rejection_reason(
                &span_handle,
                status,
                error.error_kind(),
                error.message.as_str(),
            );
            error.into_response()
        }
    }
}

/// Audit deliveries one org may make each second, across the fleet. Well above
/// what the people of a team or a cloud organization do; past it the sender is
/// told to retry, so a burst is delayed and not lost.
const AUDIT_TRAIL_VERCEL_ORG_RPS: u32 = 10;
pub(crate) const AUDIT_TRAIL_GCP_ORG_RPS: u32 = 100;

/// The most a Vercel audit delivery may be once inflated. A batch of audit
/// events is kilobytes; the telemetry ceiling is for bodies that are metered.
pub(crate) const AUDIT_TRAIL_MAX_DECODED_BYTES: usize = 4 * 1024 * 1024;

/// The most events one Vercel audit delivery may carry. Every event becomes a
/// row of fixed columns however short it is, so the byte ceiling alone does not
/// bound what a delivery stores or holds in memory.
pub(crate) const AUDIT_TRAIL_MAX_EVENTS: usize = 10_000;

/// Refuses an org's audit delivery past `rps`. The rows are not metered, so
/// this is what bounds how many a sender can store.
pub(crate) async fn audit_trail_rate_gate(
    state: &AppState,
    org_id: &str,
    provider: &'static str,
    rps: u32,
) -> Result<(), ApiError> {
    let key = format!("audit_trail:{provider}:{org_id}");
    if state.key_rate_limiter.try_acquire(&key, rps).await {
        return Ok(());
    }
    metrics::org_throttled(org_id, "audit_trail_rate");
    warn!(org_id, provider, "Audit event rate limit exceeded");
    Err(ApiError::too_many_requests(
        "Audit event rate limit exceeded",
    ))
}

pub(crate) async fn handle_vercel_audit_trail_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<usize, ApiError> {
    let Some(resolved_key) = resolve_ingest_key_from_headers(state, headers).await? else {
        return Ok(0);
    };
    let org_id = resolved_key.org_id.clone();
    Span::current().record("maple.org_id", org_id.as_str());

    // The drain Maple creates sends the org's private key and names the Vercel
    // connection's source. Anything else posting here could write the org an
    // audit event of its own invention: a source token, the public key (it
    // ships in browser bundles), or a private key naming no integration source.
    let unknown_sender = || {
        ApiError::unauthorized(
            "Audit events are accepted only from the drain Maple creates on the Vercel team",
        )
    };
    if !resolved_key.accepts_header_source_claims() {
        return Err(unknown_sender());
    }
    let claim = headers
        .get(SOURCE_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|claim| !claim.is_empty() && claim.len() <= MAX_PUBLIC_ID_LEN)
        .ok_or_else(unknown_sender)?;
    let verified = state
        .resolver
        .verify_source_claims(&org_id, vec![claim.to_owned()])
        .await;
    // Paused, the delivery is acked and dropped like the source's logs are.
    if verified.paused.iter().any(|paused| paused == claim) {
        metrics::source_paused_drop(&org_id, TelemetrySignal::AuditTrail.as_str());
        Span::current().record("maple.ingest.reject_reason", "source_paused");
        return Ok(0);
    }
    if !verified.active.iter().any(|active| active == claim) {
        // The store being down says nothing about the sender: Vercel retries a 503.
        if verified.unresolved {
            return Err(ApiError::service_unavailable(
                "Ingest authentication unavailable",
            ));
        }
        return Err(unknown_sender());
    }

    audit_trail_rate_gate(state, &org_id, "vercel", AUDIT_TRAIL_VERCEL_ORG_RPS).await?;
    let org_admission = admit_org_request(state, &org_id, None).await?;
    let pipeline = native_rows_pipeline_for(
        state,
        ExportDestination::Tinybird,
        "Audit event storage is not configured",
    )?;

    let gzip = match headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .as_deref()
    {
        None | Some("" | "identity") => false,
        Some("gzip") => true,
        Some(_) => {
            return Err(ApiError::unsupported_media_type(
                "Unsupported content-encoding",
            ))
        }
    };
    let max_body_bytes = state
        .config
        .max_request_body_bytes
        .min(AUDIT_TRAIL_MAX_DECODED_BYTES);
    let (body, reservation) = read_body_limited(
        body.into(),
        max_body_bytes,
        &state.decode_memory,
        &org_admission,
    )
    .await?;
    Span::current().record("http.request.body.size", body.len());
    let (rows, skipped) =
        decode_vercel_audit_drain(state, body, reservation, gzip, org_id.clone()).await?;
    Span::current().record("maple.audit_trail.events", rows.len());
    Span::current().record("maple.audit_trail.skipped", skipped);
    if skipped > 0 {
        warn!(org_id = %org_id, skipped, "Vercel audit drain events without an action were skipped");
    }
    let count = store_audit_trail_rows(pipeline, &org_id, rows).await?;
    // The delivery is the integration's, not the key's default source: its health reads this.
    let claimed: Vec<String> = sources::source_uuid_from_public_id(claim)
        .into_iter()
        .collect();
    state.resolver.note_claimed_source_use(&claimed);
    Ok(count)
}

/// A Vercel audit delivery as rows, and how many of its events were skipped.
/// Inflated and parsed on the blocking pool inside the process-wide decode
/// memory budget, like an OTLP body: a small gzip can inflate into a body that
/// parses into gigabytes.
async fn decode_vercel_audit_drain(
    state: &AppState,
    body: Bytes,
    mut reservation: DecodeReservation,
    gzip: bool,
    org_id: String,
) -> Result<(Vec<Vec<u8>>, usize), ApiError> {
    let heap_budget = state.config.max_decode_heap_bytes;
    let max_decoded = state
        .config
        .max_decoded_body_bytes
        .min(AUDIT_TRAIL_MAX_DECODED_BYTES);
    tokio::task::spawn_blocking(move || {
        let too_large = || ApiError::payload_too_large("Audit delivery too large");
        if body.len() > max_decoded {
            return Err(too_large());
        }
        if !reservation.try_reserve_to(body.len() as u64) {
            return Err(decode_busy());
        }
        let payload = if gzip {
            let invalid = || ApiError::bad_request("Invalid gzip body");
            let declared = decode_budget::gzip_declared_len(&body).ok_or_else(invalid)?;
            let declared = usize::try_from(declared).unwrap_or(usize::MAX);
            if declared > max_decoded {
                return Err(too_large());
            }
            if !reservation.try_add(declared as u64) {
                return Err(decode_busy());
            }
            let inflated = gunzip_declared(&body, declared).map_err(|error| match error {
                GunzipError::Invalid(_) => invalid(),
                GunzipError::TooLarge => too_large(),
            })?;
            drop(body);
            Bytes::from(inflated)
        } else {
            body
        };
        let estimate = decode_budget::ndjson_cost(&payload, heap_budget)
            .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))?;
        if !reservation.try_add(estimate) {
            return Err(decode_busy());
        }
        let parsed = vercel_logs::parse(&payload).map_err(|e| {
            ApiError::bad_request(format!("Invalid Vercel Audit Log drain payload: {e}"))
        })?;
        if parsed.entries.len() > AUDIT_TRAIL_MAX_EVENTS {
            return Err(too_large());
        }
        let now_ms = audit_trail::now_ms();
        let rows: Vec<Vec<u8>> = parsed
            .entries
            .iter()
            .filter_map(|event| audit_trail::vercel_event(event, now_ms))
            .map(|event| event.to_row(&org_id, now_ms))
            .collect();
        let skipped = parsed.entries.len() - rows.len() + parsed.malformed_lines;
        Ok((rows, skipped))
    })
    .await
    .unwrap_or_else(|join_error| {
        error!(error = %join_error, "Audit delivery decode task failed");
        Err(ApiError::service_unavailable(
            "Ingest gateway failed to decode the request",
        ))
    })
}

/// Audit rows to the managed warehouse: the table is pinned there, whatever
/// warehouse the org reads its telemetry from. Not metered: an audit event is
/// evidence, not usage.
pub(crate) async fn store_audit_trail_rows(
    pipeline: &TelemetryPipeline,
    org_id: &str,
    rows: Vec<Vec<u8>>,
) -> Result<usize, ApiError> {
    if rows.is_empty() {
        return Ok(0);
    }
    let count = rows.len();
    pipeline
        .accept_rows_to(
            org_id,
            audit_trail::DATASOURCE.to_owned(),
            rows,
            TelemetrySignal::AuditTrail,
            ExportDestination::Tinybird,
            // Not a table a retention policy reaches: its rows carry no stamp.
            None,
        )
        .await
        .map_err(|e| {
            warn!(org_id = %org_id, error = %e, "audit trail enqueue rejected");
            api_error_from_pipeline(&e)
        })?;
    Ok(count)
}
