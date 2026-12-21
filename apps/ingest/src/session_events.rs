//! Browser session events: `POST /v1/sessionEvents`.
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::cookieless;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::metrics;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::session_analytics::sanitize_session_event;
use maple_ingest::telemetry::TelemetrySignal;
use serde_json::{Map as JsonMap, Value as JsonValue};
use tracing::{error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request, metered_enqueue, read_body_limited, ApiError, InFlightGuard,
};
use crate::delivery::{api_error_from_pipeline, native_destination_for, native_rows_pipeline_for};
use crate::key_store::OnDenied;
use crate::payload::{decode_busy, over_decode_budget};
use crate::row_ingest::{
    reserve_rows_and_wal_frame, resolve_replay_key, stamp_retention, AcceptedBody,
};
use crate::sources::SourceSignal;
use crate::{
    record_client_identity, record_rejection_reason, AppState, BROWSER_SESSIONS_FEATURE_ID,
    PRODUCT_EVENTS_FEATURE_ID,
};

/// Sets a session event's `events_retention_days`, the period the `product_events` row a
/// view derives from it is kept for. The gateway's too: a sender's value is overwritten.
fn stamp_events_retention(row: &mut JsonMap<String, JsonValue>, events_retention_days: u16) {
    row.insert(
        "events_retention_days".to_owned(),
        JsonValue::from(events_retention_days),
    );
}

pub(crate) async fn handle_session_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    metrics::request_started();
    let _guard = InFlightGuard;
    let span = tracing::info_span!(
        "ingest_session_events",
        otel.name = "POST /v1/sessionEvents",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/sessionEvents",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "session_events",
        "maple.visitor.cookieless_identified" = tracing::field::Empty,
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.session_events.dropped" = tracing::field::Empty,
        "maple.session_events.denied" = tracing::field::Empty,
        "maple.product_events.metered" = tracing::field::Empty,
        "maple.sdk" = tracing::field::Empty,
        "user_agent.original" = tracing::field::Empty,
    );
    record_client_identity(&span, &headers);
    let span_handle = span.clone();
    match handle_session_events_inner(&state, &headers, body)
        .instrument(span)
        .await
    {
        Ok(count) => {
            span_handle.record("http.response.status_code", 200u16);
            span_handle.record("otel.status_code", "Ok");
            (StatusCode::OK, axum::Json(AcceptedBody { accepted: count })).into_response()
        }
        Err(error) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error.error_kind());
            record_rejection_reason(
                &span_handle,
                status,
                error.error_kind(),
                error.reason().as_str(),
            );
            error.into_response()
        }
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
pub(crate) async fn handle_session_events_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<usize, ApiError> {
    // `custom` rows are browser `track()` product events, so a source token needs
    // `events` for those and `sessions` for the rest; disallowed rows are dropped.
    let Some(resolved_key) = resolve_replay_key(
        state,
        headers,
        &[SourceSignal::Sessions, SourceSignal::Events],
    )
    .await?
    else {
        return Ok(0);
    };
    let allows = |signal| {
        resolved_key
            .source
            .as_ref()
            .is_none_or(|source| source.allows(signal))
    };
    let (allow_sessions, allow_events) =
        (allows(SourceSignal::Sessions), allows(SourceSignal::Events));
    // Every row of this table is kept as a session row, `custom` ones included; the
    // `product_events` row a `custom` one becomes keeps the events period.
    let retention_days = resolved_key.retention.get(RetentionSignal::Sessions);
    let events_retention_days = resolved_key.retention.get(RetentionSignal::Events);
    let org_id = resolved_key.org_id.clone();
    Span::current().record("maple.org_id", org_id.as_str());
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    let destination = native_destination_for(&resolved_key);
    Span::current().record("maple.ingest.destination", destination.as_str());

    // Same Autumn gate as the metadata endpoint. Automatic session events
    // (clicks, navigations, errors, ...) are not separately metered —
    // `browser_sessions` remains their billed unit — but they must still be
    // entitlement-gated: an out-of-quota org whose metadata rows are rejected
    // while its event stream keeps writing is the incoherent half of the old
    // design. `type == "custom"` rows are different: a browser `track()` call is
    // a product event, and it is metered as `product_events` below (same unit as
    // `/v1/events`). The REJECTION here deliberately stays on `browser_sessions`:
    // an exhausted product-events allowance is billed as usage_based overage and
    // must not 402 a whole session transcript.
    let _org_inflight_permit =
        admit_org_request(state, &org_id, Some(BROWSER_SESSIONS_FEATURE_ID)).await?;

    let pipeline = native_rows_pipeline_for(
        state,
        destination,
        "Session event storage is not configured",
    )?;

    // NDJSON: one distilled session-event object per line. As with replay
    // metadata, org_id is taken from the authenticated key, never the body.
    let heap_budget = state.config.max_decode_heap_bytes;
    let (body, mut reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await?;
    Span::current().record("http.request.body.size", body.len());
    let parse_org_id = org_id.clone();

    enum ParsedSessionEvents {
        Ready {
            rows: Vec<Vec<u8>>,
            dropped: u64,
            custom_events: u64,
            denied: u64,
            reservation: DecodeReservation,
        },
        NeedsCookieless {
            objects: Vec<serde_json::Map<String, serde_json::Value>>,
            dropped: u64,
            custom_events: u64,
            denied: u64,
            reservation: DecodeReservation,
        },
    }

    let parsed = tokio::task::spawn_blocking(move || {
        let estimate = decode_budget::json_cost(&body, heap_budget)
            .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))?;
        if !reservation.try_add(estimate) {
            return Err(decode_busy());
        }
        let mut objects: Vec<serde_json::Map<String, serde_json::Value>> = Vec::new();
        let mut dropped: u64 = 0;
        let mut custom_events: u64 = 0;
        let mut denied: u64 = 0;
        let mut has_cookieless = false;
        for line in body.split(|&b| b == b'\n') {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let value: serde_json::Value = serde_json::from_slice(line)
                .map_err(|e| ApiError::bad_request(format!("invalid session event JSON: {e}")))?;
            let serde_json::Value::Object(mut obj) = value else {
                return Err(ApiError::bad_request("session event must be a JSON object"));
            };
            // Unknown `Type` values and oversized message/attribute payloads would
            // bloat this table's LowCardinality dictionaries, which degrades every
            // query on it for that org. Drop or clamp the row rather than failing
            // the batch — see `sanitize_session_event`.
            if !sanitize_session_event(&mut obj) {
                dropped += 1;
                continue;
            }
            let is_custom = obj.get("type").and_then(|v| v.as_str()) == Some("custom");
            if !(if is_custom {
                allow_events
            } else {
                allow_sessions
            }) {
                denied += 1;
                continue;
            }
            if cookieless::is_cookieless(&obj) {
                has_cookieless = true;
            }
            if is_custom {
                custom_events += 1;
            }
            obj.insert(
                "org_id".to_owned(),
                serde_json::Value::String(parse_org_id.clone()),
            );
            stamp_retention(&mut obj, retention_days);
            stamp_events_retention(&mut obj, events_retention_days);
            objects.push(obj);
        }
        drop(body);
        if has_cookieless {
            reservation.shrink_to(estimate);
            return Ok(ParsedSessionEvents::NeedsCookieless {
                objects,
                dropped,
                custom_events,
                denied,
                reservation,
            });
        }
        let mut rows = Vec::with_capacity(objects.len());
        let mut row_bytes = 0u64;
        for obj in objects {
            let serialized = serde_json::to_vec(&obj)
                .map_err(|e| ApiError::bad_request(format!("failed to re-serialize event: {e}")))?;
            row_bytes = row_bytes.saturating_add(serialized.len() as u64);
            rows.push(serialized);
        }
        if !reserve_rows_and_wal_frame(&mut reservation, row_bytes, rows.len()) {
            return Err(decode_busy());
        }
        Ok(ParsedSessionEvents::Ready {
            rows,
            dropped,
            custom_events,
            denied,
            reservation,
        })
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Session events decode task failed");
        ApiError::service_unavailable("Ingest gateway failed to decode the request")
    })??;

    let (rows, dropped, custom_events, denied, _decode_reservation) = match parsed {
        ParsedSessionEvents::Ready {
            rows,
            dropped,
            custom_events,
            denied,
            reservation,
        } => (rows, dropped, custom_events, denied, reservation),
        ParsedSessionEvents::NeedsCookieless {
            objects,
            dropped,
            custom_events,
            denied,
            mut reservation,
        } => {
            let visitor = state
                .cookieless
                .visitor_id(headers, state.config.trust_proxy_geo, &org_id)
                .await;
            Span::current().record("maple.visitor.cookieless_identified", visitor.is_some());
            let (rows, reservation) = tokio::task::spawn_blocking(move || {
                let mut rows = Vec::with_capacity(objects.len());
                let mut row_bytes = 0u64;
                for mut obj in objects {
                    if cookieless::is_cookieless(&obj) {
                        cookieless::apply(&mut obj, visitor.as_deref());
                    }
                    let serialized = serde_json::to_vec(&obj).map_err(|e| {
                        ApiError::bad_request(format!("failed to re-serialize event: {e}"))
                    })?;
                    row_bytes = row_bytes.saturating_add(serialized.len() as u64);
                    rows.push(serialized);
                }
                if !reserve_rows_and_wal_frame(&mut reservation, row_bytes, rows.len()) {
                    return Err(decode_busy());
                }
                Ok::<_, ApiError>((rows, reservation))
            })
            .await
            .map_err(|join_error| {
                error!(error = %join_error, "Session events encode task failed");
                ApiError::service_unavailable("Ingest gateway failed to decode the request")
            })??;
            (rows, dropped, custom_events, denied, reservation)
        }
    };

    if denied > 0 {
        Span::current().record("maple.session_events.denied", denied);
    }
    if dropped > 0 {
        Span::current().record("maple.session_events.dropped", dropped);
        warn!(
            org_id = %org_id,
            dropped,
            "dropped session events with an unrecognized type"
        );
    }

    if rows.is_empty() {
        return Ok(0);
    }
    let count = rows.len();
    Span::current().record("maple.product_events.metered", custom_events);
    // Only the custom rows are metered; the automatic ones ride on the
    // session's `browser_sessions` unit. A batch with no custom rows reserves
    // nothing (`metered_enqueue` skips zero) and just enqueues.
    metered_enqueue(
        state,
        &org_id,
        PRODUCT_EVENTS_FEATURE_ID,
        custom_events as f64,
        OnDenied::MeterAnyway,
        || async {
            pipeline
                .accept_rows_to(
                    &org_id,
                    state.config.tinybird.datasource_session_events.clone(),
                    rows,
                    TelemetrySignal::SessionEvents,
                    destination,
                    Some(retention_days),
                )
                .await
                .map_err(|e| {
                    warn!(org_id = %org_id, error = %e, "session events enqueue rejected");
                    api_error_from_pipeline(&e)
                })
        },
    )
    .await?;
    state.resolver.note_source_use(&resolved_key, false);
    Ok(count)
}
