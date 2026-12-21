//! Server-side product events: `POST /v1/events`.
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::cookieless;
use maple_ingest::decode_budget;
use maple_ingest::metrics;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::session_analytics::sanitize_product_event;
use maple_ingest::telemetry::TelemetrySignal;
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
use crate::{record_rejection_reason, AppState, PRODUCT_EVENTS_FEATURE_ID};

pub(crate) async fn handle_product_events(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    metrics::request_started();
    let _guard = InFlightGuard;
    let span = tracing::info_span!(
        "ingest_product_events",
        otel.name = "POST /v1/events",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/events",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "product_events",
        "maple.visitor.cookieless_identified" = tracing::field::Empty,
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.product_events.dropped" = tracing::field::Empty,
        "maple.product_events.metered" = tracing::field::Empty,
    );
    let span_handle = span.clone();
    match handle_product_events_inner(&state, &headers, body)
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
                error.message.as_str(),
            );
            error.into_response()
        }
    }
}

/// `POST /v1/events` — product events posted directly by backends and mobile
/// apps (browser rows reach `product_events` through the `session_events`
/// materialized view instead). Same auth, NDJSON framing and per-row drop
/// policy as `/v1/sessionEvents`; the row shape is fixed by
/// `sanitize_product_event`. Entitlement-gated and metered as `product_events`,
/// one unit per row that reaches the WAL.
#[expect(
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
pub(crate) async fn handle_product_events_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<usize, ApiError> {
    let Some(resolved_key) = resolve_replay_key(state, headers, &[SourceSignal::Events]).await?
    else {
        return Ok(0);
    };
    let retention_days = resolved_key.retention.get(RetentionSignal::Events);
    let org_id = resolved_key.org_id.clone();
    Span::current().record("maple.org_id", org_id.as_str());
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    let destination = native_destination_for(&resolved_key);
    Span::current().record("maple.ingest.destination", destination.as_str());

    let _org_inflight_permit = admit_org_request(state, &org_id, None).await?;

    // Product events are their own metered feature, but they are NOT gated on
    // it — same reasoning as the `type == "custom"` rows on `/v1/sessionEvents`.
    // Autumn answers `allowed: false` for a customer that simply has no balance
    // for the feature yet (a plan item not pushed, or not granted to a live
    // subscription), which is every org until the `atmn push` in the rollout
    // checklist lands. A gate here would turn that window into a 402 on every
    // backend and mobile event — including the API's own signup/plan emits —
    // and `decide_allowed` reads a well-formed `allowed: false` as a real
    // denial, so the fail-open in `is_allowed` never rescues it. The quantity is
    // still reserved and recorded per accepted row below.
    let pipeline = native_rows_pipeline_for(
        state,
        destination,
        "Product event storage is not configured",
    )?;

    // One receipt time for the whole batch: rows without a `timestamp` all
    // land at the moment the request arrived, not spread across the parse.
    // Each line adds its index in nanoseconds, so two property writes in one
    // batch (`set` plan free, then pro) keep their order: the newest wins.
    let received_at = chrono::Utc::now();
    let heap_budget = state.config.max_decode_heap_bytes;
    let (body, mut reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await?;
    Span::current().record("http.request.body.size", body.len());
    let parse_org_id = org_id.clone();
    let (rows, dropped, _decode_reservation) = tokio::task::spawn_blocking(move || {
        let estimate = decode_budget::json_cost(&body, heap_budget)
            .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))?;
        if !reservation.try_add(estimate) {
            return Err(decode_busy());
        }
        let mut rows: Vec<Vec<u8>> = Vec::new();
        let mut row_bytes = 0u64;
        let mut dropped: u64 = 0;
        let mut line_index: i64 = 0;
        for line in body.split(|&b| b == b'\n') {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let line_received_at = received_at + chrono::TimeDelta::nanoseconds(line_index);
            line_index += 1;
            let mut value: serde_json::Value = serde_json::from_slice(line)
                .map_err(|e| ApiError::bad_request(format!("invalid product event JSON: {e}")))?;
            let obj = value
                .as_object_mut()
                .ok_or_else(|| ApiError::bad_request("product event must be a JSON object"))?;
            if !sanitize_product_event(obj, line_received_at) {
                dropped += 1;
                continue;
            }
            // Server and mobile senders only: their IP is a backend's, never a visitor's.
            if cookieless::is_cookieless(obj) {
                cookieless::apply(obj, None);
            }
            // org_id comes from the authenticated key, never the body — the
            // sanitizer already discarded whatever the client sent under that name.
            obj.insert(
                "org_id".to_owned(),
                serde_json::Value::String(parse_org_id.clone()),
            );
            stamp_retention(obj, retention_days);
            let serialized = serde_json::to_vec(&value)
                .map_err(|e| ApiError::bad_request(format!("failed to re-serialize event: {e}")))?;
            row_bytes = row_bytes.saturating_add(serialized.len() as u64);
            rows.push(serialized);
        }
        drop(body);
        if !reserve_rows_and_wal_frame(&mut reservation, row_bytes, rows.len()) {
            return Err(decode_busy());
        }
        Ok::<_, ApiError>((rows, dropped, reservation))
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Product events decode task failed");
        ApiError::service_unavailable("Ingest gateway failed to decode the request")
    })??;

    if dropped > 0 {
        Span::current().record("maple.product_events.dropped", dropped);
        warn!(
            org_id = %org_id,
            dropped,
            "dropped malformed product events (name, source or timestamp)"
        );
    }

    if rows.is_empty() {
        return Ok(0);
    }
    // Metered quantity = rows actually enqueued, i.e. after the sanitiser's
    // drops — a malformed line is neither stored nor billed.
    let count = rows.len();
    Span::current().record("maple.product_events.metered", count as u64);
    metered_enqueue(
        state,
        &org_id,
        PRODUCT_EVENTS_FEATURE_ID,
        count as f64,
        // Fail-open, matching the entitlement decision above: a denial here is
        // far more likely to mean "the feature is not provisioned yet" than
        // "this org is over its allowance", and dropping a backend's buffered
        // batch is not a recoverable outcome for the caller.
        OnDenied::MeterAnyway,
        || async {
            pipeline
                .accept_rows_to(
                    &org_id,
                    state.config.tinybird.datasource_product_events.clone(),
                    rows,
                    TelemetrySignal::ProductEvents,
                    destination,
                    Some(retention_days),
                )
                .await
                .map_err(|e| {
                    warn!(org_id = %org_id, error = %e, "product events enqueue rejected");
                    api_error_from_pipeline(&e)
                })
        },
    )
    .await?;
    state.resolver.note_source_use(&resolved_key, false);
    Ok(count)
}
