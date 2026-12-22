//! What the routes that take JSON rows (replays, session events, product events) share.
use axum::body::Bytes;
use axum::http::HeaderMap;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::telemetry::{ExportDestination, TelemetryPipeline};
use serde::Serialize;
use serde_json::{Map as JsonMap, Value as JsonValue};
use tracing::{error, Span};

use crate::admission::{
    admit_org_request, authorize_source, read_body_limited, ApiError, KeyAdmission, OrgAdmission,
};
use crate::credentials::resolve_ingest_key_from_headers;
use crate::delivery::{native_destination_for, native_rows_pipeline_for};
use crate::payload::{decode_busy, over_decode_budget};
use crate::sources::SourceSignal;
use crate::{AppState, ResolvedIngestKey};

/// Sets a client-built row's `retention_days` to the period resolved for its source,
/// over whatever the sender put under that name: like `org_id`, it is the gateway's.
pub(crate) fn stamp_retention(row: &mut JsonMap<String, JsonValue>, retention_days: u16) {
    row.insert("retention_days".to_owned(), JsonValue::from(retention_days));
}

/// Auth shared by the replay and session endpoints. `Ok(None)` is the sentinel
/// token or a paused key: silently dropped like the OTLP path.
pub(crate) async fn resolve_replay_key(
    state: &AppState,
    headers: &HeaderMap,
    signals: &[SourceSignal],
) -> Result<Option<ResolvedIngestKey>, ApiError> {
    let Some(resolved) = resolve_ingest_key_from_headers(state, headers).await? else {
        return Ok(None);
    };
    match authorize_source(state, &resolved, signals).await? {
        KeyAdmission::Ingest => Ok(Some(resolved)),
        KeyAdmission::Drop => Ok(None),
    }
}

/// A row request whose key is resolved, whose org is admitted and whose warehouse is
/// chosen. Its body is read only through [`Self::read_body`]. Holds the org's in-flight
/// slot, so a handler keeps it until it returns.
pub(crate) struct AdmittedRows<'a> {
    admission: OrgAdmission,
    pub(crate) resolved_key: ResolvedIngestKey,
    pub(crate) destination: ExportDestination,
    pub(crate) pipeline: &'a TelemetryPipeline,
}

/// Everything a row route does before it reads the body. `Ok(None)` as in
/// [`resolve_replay_key`]. `entitlement_feature` is the plan feature that gates the
/// request, or `None` for a route that must not answer 402.
pub(crate) async fn admit_rows<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
    signals: &[SourceSignal],
    entitlement_feature: Option<&'static str>,
    storage_unavailable: &'static str,
) -> Result<Option<AdmittedRows<'a>>, ApiError> {
    let Some(resolved_key) = resolve_replay_key(state, headers, signals).await? else {
        return Ok(None);
    };
    Span::current().record("maple.org_id", resolved_key.org_id.as_str());
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    let destination = native_destination_for(&resolved_key);
    Span::current().record("maple.ingest.destination", destination.as_str());

    let admission = admit_org_request(state, &resolved_key.org_id, entitlement_feature).await?;
    let pipeline = native_rows_pipeline_for(state, destination, storage_unavailable)?;
    Ok(Some(AdmittedRows {
        admission,
        resolved_key,
        destination,
        pipeline,
    }))
}

impl AdmittedRows<'_> {
    pub(crate) async fn read_body(
        &self,
        state: &AppState,
        body: axum::body::Body,
    ) -> Result<ReservedBody, ApiError> {
        let (bytes, reservation) = read_body_limited(
            body,
            state.config.max_request_body_bytes,
            &state.decode_memory,
            &self.admission,
        )
        .await?;
        Span::current().record("http.request.body.size", bytes.len());
        Ok(ReservedBody { bytes, reservation })
    }
}

/// A request body and the decode memory it holds.
#[must_use]
pub(crate) struct ReservedBody {
    bytes: Bytes,
    reservation: DecodeReservation,
}

impl ReservedBody {
    /// For a body that is not JSON: the caller reserves what it decodes.
    pub(crate) fn into_parts(self) -> (Bytes, DecodeReservation) {
        (self.bytes, self.reservation)
    }

    /// Runs `parse` on the blocking pool once the body's estimated JSON heap is reserved.
    /// `parse` gets the reservation, that estimate and the body, in the order that frees
    /// the body before its memory is given back. `label` names the route in the log.
    pub(crate) async fn decode_json<T, F>(
        self,
        state: &AppState,
        label: &'static str,
        parse: F,
    ) -> Result<T, ApiError>
    where
        T: Send + 'static,
        F: FnOnce(DecodeReservation, u64, Bytes) -> Result<T, ApiError> + Send + 'static,
    {
        let heap_budget = state.config.max_decode_heap_bytes;
        let (body, mut reservation) = self.into_parts();
        tokio::task::spawn_blocking(move || {
            let estimate = decode_budget::json_cost(&body, heap_budget)
                .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))?;
            if !reservation.try_add(estimate) {
                return Err(decode_busy());
            }
            parse(reservation, estimate, body)
        })
        .await
        .map_err(|join_error| {
            error!(error = %join_error, "{label} decode task failed");
            ApiError::service_unavailable("Ingest gateway failed to decode the request")
        })?
    }
}

#[derive(Serialize)]
pub(crate) struct AcceptedBody {
    pub(crate) accepted: usize,
}

/// Adjusts `reservation` to cover both the serialized `rows` buffer and the
/// second newline-delimited WAL frame copy that `accept_rows_to` builds while
/// `rows` is still live. Returns `false` if additional capacity is needed and
/// the process-wide decode budget is exhausted.
pub(crate) fn reserve_rows_and_wal_frame(
    reservation: &mut DecodeReservation,
    row_bytes: u64,
    row_count: usize,
) -> bool {
    let wal_peak = row_bytes
        .saturating_mul(2)
        .saturating_add(row_count as u64);
    let held = reservation.held_bytes();
    if wal_peak > held {
        reservation.try_add(wal_peak - held)
    } else {
        reservation.shrink_to(wal_peak);
        true
    }
}
