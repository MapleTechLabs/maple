//! What the routes that take JSON rows (replays, session events, product events) share.
use axum::http::HeaderMap;
use maple_ingest::decode_budget::DecodeReservation;
use serde::Serialize;
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::admission::{authorize_source, ApiError, KeyAdmission};
use crate::credentials::resolve_ingest_key_from_headers;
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
