//! Session replay metadata: `POST /v1/sessionReplays/meta`.
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::cookieless;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::metrics;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::session_analytics::{
    derive_referrer_host, is_billable_session_start, row_session_id, sanitize_session_meta,
    BillableSessionStarts,
};
use maple_ingest::telemetry::TelemetrySignal;
use tracing::{error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request, metered_enqueue, read_body_limited, ApiError, InFlightGuard,
};
use crate::cookieless_visitors::CookielessRow;
use crate::delivery::{api_error_from_pipeline, native_destination_for, native_rows_pipeline_for};
use crate::key_store::OnDenied;
use crate::payload::{decode_busy, over_decode_budget};
use crate::row_ingest::{
    reserve_rows_and_wal_frame, resolve_replay_key, stamp_retention, AcceptedBody,
};
use crate::sources::SourceSignal;
use crate::{
    record_client_identity, record_rejection_reason, replay_header, AppState,
    BROWSER_SESSIONS_FEATURE_ID,
};

/// Two-letter ISO country for a session, derived from `Cf-IPCountry`.
///
/// Server-derived on purpose: the client never gets a say, so `Country` cannot
/// be spoofed into a competitor's dashboard. The strict shape check also bounds
/// the `LowCardinality(String)` dictionary to ~250 values no matter what
/// arrives — an unbounded dictionary on that column would degrade every query
/// on the table for that org.
///
/// Returns `""` (the column default) when geo is untrusted, absent, or
/// unrecognized. Cloudflare's `XX` (unknown) and `T1` (Tor exit) are mapped to
/// `""` as well: they are not countries, and leaving them in makes every
/// breakdown carry two junk buckets.
///
/// The client IP is deliberately never read or stored — country is all we take.
pub(crate) fn derive_country(headers: &HeaderMap, trust_proxy_geo: bool) -> String {
    if !trust_proxy_geo {
        return String::new();
    }
    let Some(raw) = replay_header(headers, "cf-ipcountry") else {
        return String::new();
    };
    if raw.len() != 2 || !raw.bytes().all(|b| b.is_ascii_alphabetic()) {
        return String::new();
    }
    let code = raw.to_ascii_uppercase();
    if code == "XX" || code == "T1" {
        return String::new();
    }
    code
}

pub(crate) async fn handle_replay_meta(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    metrics::request_started();
    let _guard = InFlightGuard;
    let span = tracing::info_span!(
        "ingest_replay_meta",
        otel.name = "POST /v1/sessionReplays/meta",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/sessionReplays/meta",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "session_replays",
        "maple.visitor.cookieless_identified" = tracing::field::Empty,
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.sdk" = tracing::field::Empty,
        "user_agent.original" = tracing::field::Empty,
    );
    record_client_identity(&span, &headers);
    let span_handle = span.clone();
    match handle_replay_meta_inner(&state, &headers, body)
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
pub(crate) async fn handle_replay_meta_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<usize, ApiError> {
    let Some(resolved_key) = resolve_replay_key(state, headers, &[SourceSignal::Sessions]).await?
    else {
        return Ok(0);
    };
    let org_id = resolved_key.org_id.clone();
    Span::current().record("maple.org_id", org_id.as_str());
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    let destination = native_destination_for(&resolved_key);
    Span::current().record("maple.ingest.destination", destination.as_str());

    // Gated on every request, not only on a billable session start: a denied org
    // must not keep storing the continuation rows and chunks of its sessions.
    let _org_inflight_permit =
        admit_org_request(state, &org_id, Some(BROWSER_SESSIONS_FEATURE_ID)).await?;

    let pipeline = native_rows_pipeline_for(
        state,
        destination,
        "Session replay storage is not configured",
    )?;

    // NDJSON: one session-metadata object per line. The org_id is always taken
    // from the authenticated key, never from the client-supplied body.
    //
    // Meter one browser session per visit to Autumn: the SDK claims a visit once
    // per visitor per 30-minute idle window across tabs and subdomains, and marks
    // the claiming session's rows `billable_start: 1`. See
    // `BillableSessionStarts` for the rule and its per-request bound.
    let country = derive_country(headers, state.config.trust_proxy_geo);
    let retention_days = resolved_key.retention.get(RetentionSignal::Sessions);
    let heap_budget = state.config.max_decode_heap_bytes;
    let (body, mut reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await?;
    Span::current().record("http.request.body.size", body.len());
    let parse_org_id = org_id.clone();

    enum ParsedReplayMeta {
        Ready {
            rows: Vec<Vec<u8>>,
            session_starts: BillableSessionStarts,
            reservation: DecodeReservation,
        },
        NeedsCookieless {
            objects: Vec<serde_json::Map<String, serde_json::Value>>,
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
        let mut has_cookieless = false;
        for line in body.split(|&b| b == b'\n') {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let value: serde_json::Value = serde_json::from_slice(line)
                .map_err(|e| ApiError::bad_request(format!("invalid session metadata JSON: {e}")))?;
            let serde_json::Value::Object(mut obj) = value else {
                return Err(ApiError::bad_request(
                    "session metadata must be a JSON object",
                ));
            };
            obj.insert(
                "org_id".to_owned(),
                serde_json::Value::String(parse_org_id.clone()),
            );
            // Server-derived fields, forced alongside org_id so the three stay
            // visibly paired: whatever the client sent is overwritten, including
            // with an empty string. Both the active and ended rows get them, which
            // matters because ReplacingMergeTree replaces the whole row — a country
            // present only on v1 would be erased by the v2 merge.
            obj.insert(
                "country".to_owned(),
                serde_json::Value::String(country.clone()),
            );
            let referrer = obj
                .get("referrer")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            let current_host = obj
                .get("host")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_owned();
            let referrer_host = derive_referrer_host(&referrer, &current_host);
            obj.insert(
                "referrer_host".to_owned(),
                serde_json::Value::String(referrer_host),
            );
            // Everything else on this row is client-supplied, including six
            // LowCardinality columns. Clamp before it reaches the warehouse — the
            // SDK's own trimming ships in customer JavaScript.
            sanitize_session_meta(&mut obj);
            // The mode marker is the gateway's to set, never the client's.
            cookieless::clear_metadata_mark(&mut obj);
            if cookieless::is_cookieless(&obj) {
                has_cookieless = true;
            }
            stamp_retention(&mut obj, retention_days);
            objects.push(obj);
        }
        drop(body);
        if has_cookieless {
            reservation.shrink_to(estimate);
            return Ok(ParsedReplayMeta::NeedsCookieless {
                objects,
                reservation,
            });
        }
        let mut session_starts = BillableSessionStarts::default();
        let mut rows = Vec::with_capacity(objects.len());
        let mut row_bytes = 0u64;
        for mut obj in objects {
            session_starts.note(&mut obj);
            let serialized = serde_json::to_vec(&obj).map_err(|e| {
                ApiError::bad_request(format!("failed to re-serialize metadata: {e}"))
            })?;
            row_bytes = row_bytes.saturating_add(serialized.len() as u64);
            rows.push(serialized);
        }
        if !reserve_rows_and_wal_frame(&mut reservation, row_bytes, rows.len()) {
            return Err(decode_busy());
        }
        Ok(ParsedReplayMeta::Ready {
            rows,
            session_starts,
            reservation,
        })
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Session replay metadata decode task failed");
        ApiError::service_unavailable("Ingest gateway failed to decode the request")
    })??;

    // A heartbeat from an open page: it keeps the visitor's visit from going idle.
    let mut cookieless_start: Option<(String, String)> = None;
    let mut cookieless_active: Option<String> = None;
    let (rows, mut session_starts, _decode_reservation) = match parsed {
        ParsedReplayMeta::Ready {
            rows,
            session_starts,
            reservation,
        } => (rows, session_starts, reservation),
        ParsedReplayMeta::NeedsCookieless {
            objects,
            mut reservation,
        } => {
            let visitor = state
                .cookieless
                .visitor_id(headers, state.config.trust_proxy_geo, &org_id)
                .await;
            Span::current().record("maple.visitor.cookieless_identified", visitor.is_some());
            let (rows, session_starts, start, active, reservation) =
                tokio::task::spawn_blocking(move || {
                    let mut session_starts = BillableSessionStarts::default();
                    let mut rows = Vec::with_capacity(objects.len());
                    let mut row_bytes = 0u64;
                    let mut cookieless_start: Option<(String, String)> = None;
                    let mut cookieless_active: Option<String> = None;
                    for mut obj in objects {
                        let row_visitor = if cookieless::is_cookieless(&obj) {
                            cookieless::apply(&mut obj, visitor.as_deref());
                            visitor
                                .clone()
                                .map_or(CookielessRow::Unidentified, CookielessRow::Visitor)
                        } else {
                            CookielessRow::NotCookieless
                        };
                        if matches!(row_visitor, CookielessRow::Visitor(_)) {
                            cookieless::mark_metadata_row(&mut obj);
                        }
                        // Cookieless starts bill through one visit claim after the loop: every
                        // row here shares the visitor, and the browser keeps no visit marker.
                        let is_start = is_billable_session_start(&obj);
                        if session_starts.note(&mut obj)
                            && row_visitor != CookielessRow::NotCookieless
                        {
                            session_starts.retract(&obj);
                        }
                        if let CookielessRow::Visitor(id) = row_visitor {
                            if is_start {
                                cookieless_start
                                    .get_or_insert((id, row_session_id(&obj).to_owned()));
                            } else {
                                cookieless_active.get_or_insert(id);
                            }
                        }
                        let serialized = serde_json::to_vec(&obj).map_err(|e| {
                            ApiError::bad_request(format!("failed to re-serialize metadata: {e}"))
                        })?;
                        row_bytes = row_bytes.saturating_add(serialized.len() as u64);
                        rows.push(serialized);
                    }
                    if !reserve_rows_and_wal_frame(&mut reservation, row_bytes, rows.len()) {
                        return Err(decode_busy());
                    }
                    Ok::<_, ApiError>((
                        rows,
                        session_starts,
                        cookieless_start,
                        cookieless_active,
                        reservation,
                    ))
                })
                .await
                .map_err(|join_error| {
                    error!(error = %join_error, "Session replay metadata encode task failed");
                    ApiError::service_unavailable("Ingest gateway failed to decode the request")
                })??;
            cookieless_start = start;
            cookieless_active = active;
            (rows, session_starts, reservation)
        }
    };

    if rows.is_empty() {
        return Ok(0);
    }
    // Claimed once the whole body parsed. A later enqueue failure leaves the visit
    // claimed and unbilled: the gateway errs toward under-billing.
    // No claim when this request could not bill it (slots full, or the session id already
    // counted): a claimed visit it did not bill would go unbilled on the next request too.
    if let Some((visitor_id, session_id)) = cookieless_start {
        if session_starts.can_add(&session_id)
            && state.cookieless.claim_visit(&org_id, &visitor_id).await
        {
            session_starts.note_session(session_id);
        }
    } else if let Some(visitor_id) = cookieless_active {
        state.cookieless.touch_visit(&org_id, &visitor_id).await;
    }
    let count = rows.len();
    #[expect(
        clippy::cast_precision_loss,
        reason = "a request bills at most a handful of session starts"
    )]
    let billable_sessions = session_starts.count() as f64;
    metered_enqueue(
        state,
        &org_id,
        BROWSER_SESSIONS_FEATURE_ID,
        billable_sessions,
        OnDenied::Reject,
        || async {
            pipeline
                .accept_rows_to(
                    &org_id,
                    state.config.tinybird.datasource_session_replays.clone(),
                    rows,
                    TelemetrySignal::SessionReplays,
                    destination,
                    Some(retention_days),
                )
                .await
                .map_err(|e| {
                    warn!(org_id = %org_id, error = %e, "session metadata enqueue rejected");
                    api_error_from_pipeline(&e)
                })
        },
    )
    .await?;

    state.resolver.note_source_use(&resolved_key, false);
    Ok(count)
}
