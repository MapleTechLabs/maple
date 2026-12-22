//! Session replay chunks: `POST /v1/sessionReplays/blob`.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::header::HeaderName;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::decode_budget;
use maple_ingest::decompress::{gunzip_bounded, gunzip_len_bounded, GunzipError};
use maple_ingest::metrics;
use maple_ingest::r2::replay_object_key;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::telemetry::{ExportDestination, TelemetrySignal};
use moka::future::Cache;
use tracing::{error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request, read_body_limited, ApiError, InFlightGuard, INGEST_REPLAY_BODY_NOT_GZIP,
};
use crate::delivery::{api_error_from_pipeline, native_destination_for, native_rows_pipeline_for};
use crate::payload::decode_busy;
use crate::row_ingest::resolve_replay_key;
use crate::sources::SourceSignal;
use crate::{
    record_client_identity, record_rejection_reason, replay_header, truncate_chars, AppState,
    BROWSER_SESSIONS_FEATURE_ID, CLIENT_IDENTITY_MAX_LEN,
};

// Session replay ingest

/// Running total of decompressed rrweb bytes per in-flight replay session, used
/// to stop a runaway recording from writing an unbounded amount into
/// `session_replay_events`.
///
/// Deliberately best-effort and process-local. Sessions are short-lived and a
/// browser holds one origin connection for their duration, so a single replica
/// normally sees every chunk of a session; across N replicas the effective
/// ceiling degrades to roughly N x the configured limit. That is fine for an
/// absurdity guard — it still turns "unbounded" into "bounded" — but it is why
/// this must not be relied on as a billing-accurate quota.
///
/// Entries expire on idle rather than at a fixed age so a genuinely long session
/// keeps its accumulated total, while abandoned ones fall out of the map.
pub(crate) struct ReplaySessionBudget {
    totals: Cache<String, Arc<AtomicU64>>,
    limit: u64,
}

impl ReplaySessionBudget {
    pub(crate) fn new(limit: u64) -> Self {
        Self {
            totals: Cache::builder()
                .time_to_idle(Duration::from_hours(2))
                .max_capacity(100_000)
                .build(),
            limit,
        }
    }

    fn key(org_id: &str, session_id: &str) -> String {
        format!("{org_id}:{session_id}")
    }

    /// True once the session has already exceeded its ceiling. Checked before
    /// gunzipping so rejected chunks cost no decompression CPU.
    pub(crate) async fn is_exhausted(&self, org_id: &str, session_id: &str) -> bool {
        if self.limit == 0 {
            return false;
        }
        match self.totals.get(&Self::key(org_id, session_id)).await {
            Some(total) => total.load(Ordering::Relaxed) >= self.limit,
            None => false,
        }
    }

    /// Add a chunk's decompressed size and return the session's new total. The
    /// chunk that crosses the limit is still accepted, so playback truncates at
    /// a chunk boundary instead of on a partial payload; every chunk after it is
    /// rejected by `is_exhausted`.
    pub(crate) async fn add(&self, org_id: &str, session_id: &str, bytes: u64) -> u64 {
        if self.limit == 0 {
            return 0;
        }
        let counter = self
            .totals
            .get_with(Self::key(org_id, session_id), async {
                Arc::new(AtomicU64::new(0))
            })
            .await;
        counter.fetch_add(bytes, Ordering::Relaxed) + bytes
    }
}

/// Turn a gunzip failure on the replay blob path into the 400 the SDK expects,
/// after recording what the body actually looked like on the current span.
///
/// The prefix and content-type go on the span, not into the message: the
/// message is the error fingerprint, and a per-body hex prefix in it would
/// split one cause into thousands of issues. `first_bytes` is what tells a
/// gzip stream (`1f8b08`) apart from JSON someone forgot to compress (`5b7b`)
/// or a stringified byte array (`33312c31...`).
pub(crate) fn replay_gunzip_rejection(headers: &HeaderMap, body: &[u8], error: &std::io::Error) -> ApiError {
    let span = Span::current();
    span.record(
        "maple.replay.body_prefix",
        hex_prefix(body, REPLAY_BODY_PREFIX_BYTES).as_str(),
    );
    if let Some(content_type) = replay_header(headers, "content-type") {
        span.record(
            "http.request.header.content-type",
            truncate_chars(&content_type, CLIENT_IDENTITY_MAX_LEN),
        );
    }
    let message = format!("failed to gunzip replay chunk: {error}");
    if looks_like_gzip_member(body) {
        ApiError::bad_request(message)
    } else {
        ApiError::tagged(
            StatusCode::BAD_REQUEST,
            &INGEST_REPLAY_BODY_NOT_GZIP,
            message,
        )
    }
}

const REPLAY_BODY_PREFIX_BYTES: usize = 16;

/// A gzip member is a 10-byte header (`1f 8b`, compression method `08`, a
/// flags byte with its three reserved high bits clear) plus an 8-byte trailer.
/// A body shorter than that, or whose header says otherwise, was never a
/// stream the SDK produced; a body that passes may still be a truncated real
/// recording, which is a lost chunk and stays an `Error`.
const GZIP_MEMBER_MIN_LEN: usize = 18;
const GZIP_METHOD_DEFLATE: u8 = 0x08;
const GZIP_RESERVED_FLAGS: u8 = 0xe0;

fn looks_like_gzip_member(body: &[u8]) -> bool {
    body.len() >= GZIP_MEMBER_MIN_LEN
        && body.starts_with(&[0x1f, 0x8b, GZIP_METHOD_DEFLATE])
        && body[3] & GZIP_RESERVED_FLAGS == 0
}

pub(crate) fn hex_prefix(body: &[u8], n: usize) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(n * 2);
    for byte in body.iter().take(n) {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    out
}

/// Storage-key-safe session id: bounded length, alphanumeric + `-`/`_` only, so
/// a malicious value can't poison the `{org_id}/{session_id}` keying in ClickHouse.
fn is_safe_replay_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Bounded gunzip of a replay chunk into text. Invalid UTF-8 reads as the
/// same error `read_to_string` raised, so the rejection fingerprint holds.
pub(crate) fn gunzip_replay_text(body: &[u8], max_decoded: usize) -> Result<String, GunzipError> {
    let bytes = gunzip_bounded(body, max_decoded)?;
    String::from_utf8(bytes).map_err(|_| {
        GunzipError::Invalid(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "stream did not contain valid UTF-8",
        ))
    })
}

// A 413 alone can also mean that only this request exceeded a wire or decode limit.
pub(crate) const REPLAY_EXHAUSTED: HeaderName = HeaderName::from_static("x-maple-replay-exhausted");

#[derive(Debug)]
pub(crate) enum ReplayBlobOutcome {
    Accepted,
    SessionExhausted,
}

pub(crate) async fn handle_replay_blob(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    metrics::request_started();
    let _guard = InFlightGuard;
    let span = tracing::info_span!(
        "ingest_replay_blob",
        otel.name = "POST /v1/sessionReplays/blob",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/sessionReplays/blob",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "session_replays",
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.replay.truncated" = tracing::field::Empty,
        "maple.replay.storage" = tracing::field::Empty,
        "maple.replay.object_key" = tracing::field::Empty,
        "maple.replay.blob_put_ms" = tracing::field::Empty,
        "maple.replay.blob_attempts" = tracing::field::Empty,
        "maple.replay.blob_status" = tracing::field::Empty,
        "maple.replay.blob_error_kind" = tracing::field::Empty,
        "maple.replay.blob_request_id" = tracing::field::Empty,
        "maple.replay.blob_cf_ray" = tracing::field::Empty,
        "maple.replay.body_prefix" = tracing::field::Empty,
        "http.request.header.content-type" = tracing::field::Empty,
        "maple.sdk" = tracing::field::Empty,
        "user_agent.original" = tracing::field::Empty,
    );
    record_client_identity(&span, &headers);
    let span_handle = span.clone();
    let (error, exhausted) = match handle_replay_blob_inner(&state, &headers, body)
        .instrument(span)
        .await
    {
        Ok(ReplayBlobOutcome::Accepted) => {
            span_handle.record("http.response.status_code", 200u16);
            span_handle.record("otel.status_code", "Ok");
            return StatusCode::OK.into_response();
        }
        Ok(ReplayBlobOutcome::SessionExhausted) => (
            ApiError::payload_too_large("session replay exceeded its maximum recorded size"),
            true,
        ),
        Err(error) => (error, false),
    };
    let status = error.status.as_u16();
    span_handle.record("http.response.status_code", status);
    span_handle.record("error.type", error.error_kind());
    record_rejection_reason(
        &span_handle,
        status,
        error.error_kind(),
        error.reason().as_str(),
    );
    let mut response = error.into_response();
    if exhausted {
        response
            .headers_mut()
            .insert(REPLAY_EXHAUSTED, HeaderValue::from_static("1"));
    }
    response
}

#[expect(
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
pub(crate) async fn handle_replay_blob_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<ReplayBlobOutcome, ApiError> {
    let Some(resolved_key) = resolve_replay_key(state, headers, &[SourceSignal::Sessions]).await?
    else {
        return Ok(ReplayBlobOutcome::Accepted);
    };
    let retention_days = resolved_key.retention.get(RetentionSignal::Sessions);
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

    let session_id = replay_header(headers, "x-maple-session-id")
        .ok_or_else(|| ApiError::bad_request("missing x-maple-session-id header"))?;
    if !is_safe_replay_id(&session_id) {
        return Err(ApiError::bad_request("invalid x-maple-session-id"));
    }
    // The org id comes from the resolved key rather than the request, so this is
    // a guard against a malformed key row, not against the caller. It matters
    // because the id is now a path segment in a signed URL, not just a quoted
    // SQL param.
    if state.replay_blob_store.is_some() && !is_safe_replay_id(&org_id) {
        return Err(ApiError::service_unavailable(
            "organization id is not storage-key safe",
        ));
    }
    let chunk_seq: u32 = replay_header(headers, "x-maple-chunk-seq")
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| ApiError::bad_request("missing or invalid x-maple-chunk-seq header"))?;
    let is_checkpoint: u8 = replay_header(headers, "x-maple-is-checkpoint")
        .map_or(0, |v| u8::from(v == "1" || v.eq_ignore_ascii_case("true")));
    let event_count: u32 = replay_header(headers, "x-maple-event-count")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let duration_ms: u32 = replay_header(headers, "x-maple-duration-ms")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    // Drop chunks for a session that already blew its byte ceiling before paying
    // to decompress them. The SDK treats a non-2xx as a dropped chunk and does
    // not retry, so this ends the recording cleanly rather than looping.
    if state
        .replay_session_budget
        .is_exhausted(&org_id, &session_id)
        .await
    {
        metrics::replay_session_chunk_dropped(&org_id);
        return Ok(ReplayBlobOutcome::SessionExhausted);
    }

    // The SDK gzips the rrweb event array (native CompressionStream).
    //
    // With a blob store configured we never need the decompressed text — the
    // gzip is stored verbatim — but we still decode it, for two reasons: this is
    // what rejects malformed gzip from a hostile client, and `byte_size` is a
    // published API field and the input to `ReplaySessionBudget`, whose ceiling
    // is denominated in *decompressed* bytes. So decode and discard, counting.
    // What that avoids is the part that actually cost: materializing a
    // multi-megabyte String, JSON-escaping it, and pushing it through the WAL.
    // Both branches stop at the same decoded ceiling as the OTLP routes.
    let (body, mut reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await?;
    Span::current().record("http.request.body.size", body.len());

    let max_decoded = state.config.max_decoded_body_bytes;
    let gunzip_rejection = |e: GunzipError| match e {
        GunzipError::Invalid(e) => replay_gunzip_rejection(headers, &body, &e),
        GunzipError::TooLarge => ApiError::payload_too_large("decompressed replay chunk too large"),
    };
    // Inflating is CPU work bounded only by that ceiling, so it runs on the
    // blocking pool: on a one-core host the async workers are a single thread.
    // It reserves what it inflates from the shared decode memory, like an OTLP
    // body, so a burst of chunks is shed and not inflated all at once.
    let stored_as_blob = state.replay_blob_store.is_some();
    let compressed = body.clone();
    let decoded = tokio::task::spawn_blocking(move || {
        // The size the chunk declares is what gets reserved, so it is also where
        // the inflate stops: a trailer that understates the stream buys nothing.
        let declared = decode_budget::gzip_declared_len(&compressed)
            .map_or(0, |declared| usize::try_from(declared).unwrap_or(usize::MAX))
            .min(max_decoded);
        if !reservation.try_reserve_to((compressed.len() + declared) as u64) {
            return Err(None);
        }
        if stored_as_blob {
            // Keep only the compressed body reserved until R2 PUT finishes.
            gunzip_len_bounded(&compressed, declared)
                .map(|byte_size| {
                    reservation.shrink_to(compressed.len() as u64);
                    (None, byte_size, Some(reservation))
                })
                .map_err(Some)
        } else {
            gunzip_replay_text(&compressed, declared)
                .map(|events_json| {
                    let byte_size = events_json.len() as u64;
                    reservation.shrink_to(byte_size);
                    (Some(events_json), byte_size, Some(reservation))
                })
                .map_err(Some)
        }
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Replay chunk decode task failed");
        ApiError::service_unavailable("Ingest gateway failed to decode the request")
    })?;
    // An inline chunk's text (or blob's compressed bytes) stays reserved until stored.
    let (events_json, byte_size, inline_text_reservation) =
        decoded.map_err(|rejection| match rejection {
            Some(error) => gunzip_rejection(error),
            None => decode_busy(),
        })?;

    // Accept the chunk that crosses the ceiling so the recording truncates on a
    // chunk boundary; `is_exhausted` rejects everything after it.
    let session_bytes = state
        .replay_session_budget
        .add(&org_id, &session_id, byte_size)
        .await;
    let limit = state.config.replay_max_session_bytes;
    if limit > 0 && session_bytes >= limit {
        warn!(
            org_id = %org_id,
            session_id = %session_id,
            session_bytes,
            limit,
            "session replay hit its byte ceiling; truncating recording"
        );
        Span::current().record("maple.replay.truncated", true);
        metrics::replay_session_truncated(&org_id);
    }

    // Store the payload before the row that indexes it. The ordering is the
    // invariant: a row must never point at an object that isn't there, and a
    // failed PUT returns non-2xx so the SDK drops the chunk (it already does not
    // retry) rather than leaving an unplayable gap in a listed session. The
    // reverse — an object with no row — is harmless and gets swept by the
    // bucket's lifecycle rule.
    let events_json = match (&state.replay_blob_store, events_json) {
        (Some(store), _) => {
            let key = replay_object_key(
                replay_key_retention_days(destination, retention_days),
                &org_id,
                &session_id,
                chunk_seq,
            );
            Span::current().record("maple.replay.storage", "r2");
            Span::current().record("maple.replay.object_key", key.as_str());
            let started = Instant::now();
            // Verbatim gzip: ~10x smaller at rest than the JSON text, no
            // recompression, and the Content-Encoding lets a reader hand the
            // bytes to a browser to inflate.
            let outcome = store
                .put_object(&key, body.to_vec(), "application/json", Some("gzip"))
                .await
                .map_err(|e| {
                    // Everything Cloudflare support asks for, on the span rather
                    // than only in the message: the request id and ray are
                    // unrecoverable once the response is gone, and the error kind
                    // separates "R2 is overloaded" from "our request is wrong"
                    // without parsing an XML body out of a log line.
                    let span = Span::current();
                    span.record("maple.replay.blob_error_kind", e.error_kind());
                    span.record("maple.replay.blob_attempts", e.attempts);
                    if let Some(status) = e.status() {
                        span.record("maple.replay.blob_status", status);
                    }
                    if let Some(request_id) = e.request_id() {
                        span.record("maple.replay.blob_request_id", request_id);
                    }
                    if let Some(cf_ray) = e.cf_ray() {
                        span.record("maple.replay.blob_cf_ray", cf_ray);
                    }
                    warn!(
                        org_id = %org_id,
                        session_id = %session_id,
                        chunk_seq,
                        error_kind = e.error_kind(),
                        request_id = e.request_id().unwrap_or_default(),
                        cf_ray = e.cf_ray().unwrap_or_default(),
                        error = %e,
                        "replay chunk blob upload failed"
                    );
                    metrics::replay_blob_put_failed(&org_id);
                    // The store error is the only thing that says *why* the PUT
                    // failed. Without it the span carries a bare 503 and the
                    // failure is undiagnosable from the dashboard.
                    ApiError::service_unavailable("failed to store replay chunk")
                        .with_detail(e.to_string())
                })?;
            let span = Span::current();
            span.record(
                "maple.replay.blob_put_ms",
                i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX),
            );
            // Recorded on success too: an attempt count above 1 is a transient
            // R2 failure this absorbed, and the only warning that the bucket is
            // degrading before it starts losing chunks outright.
            span.record("maple.replay.blob_attempts", outcome.attempts);
            span.record("maple.replay.blob_status", 200u16);
            // The index row carries the chunk's metadata; the payload lives in R2
            // under a key derived from (RetentionDays, OrgId, SessionId, ChunkSeq). An empty
            // `events` is what marks the row as blob-backed on read — the SDK
            // never posts an empty chunk, so it cannot occur otherwise.
            String::new()
        }
        (None, Some(events_json)) => {
            Span::current().record("maple.replay.storage", "inline");
            events_json
        }
        // Unreachable: `events_json` is only `None` when a store is configured.
        (None, None) => {
            return Err(ApiError::service_unavailable(
                "replay chunk was neither stored nor decoded",
            ))
        }
    };

    // Row → session_replay_events. Tinybird parses the space-separated datetime
    // into DateTime64(9); `events` is stored verbatim as a String column.
    let timestamp = chrono::Utc::now()
        .format("%Y-%m-%d %H:%M:%S%.9f")
        .to_string();
    let (serialized, _inline_text_reservation) = if events_json.is_empty() {
        let row = serde_json::json!({
            "org_id": org_id,
            "session_id": session_id,
            "chunk_seq": chunk_seq,
            "timestamp": timestamp,
            "duration_ms": duration_ms,
            "event_count": event_count,
            "byte_size": byte_size,
            "events": events_json,
            "is_checkpoint": is_checkpoint,
            "retention_days": retention_days,
        });
        let serialized = serde_json::to_vec(&row).map_err(|e| {
            ApiError::service_unavailable(format!("failed to serialize replay events: {e}"))
        })?;
        (serialized, inline_text_reservation)
    } else {
        // Offload multi-megabyte inline rrweb JSON escaping off the Tokio worker thread.
        let row_org_id = org_id.clone();
        let row_session_id = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let row = serde_json::json!({
                "org_id": row_org_id,
                "session_id": row_session_id,
                "chunk_seq": chunk_seq,
                "timestamp": timestamp,
                "duration_ms": duration_ms,
                "event_count": event_count,
                "byte_size": byte_size,
                "events": events_json,
                "is_checkpoint": is_checkpoint,
                "retention_days": retention_days,
            });
            let serialized = serde_json::to_vec(&row).map_err(|e| {
                ApiError::service_unavailable(format!("failed to serialize replay events: {e}"))
            })?;
            Ok::<_, ApiError>((serialized, inline_text_reservation))
        })
        .await
        .map_err(|join_error| {
            error!(error = %join_error, "Replay chunk serialize task failed");
            ApiError::service_unavailable("Ingest gateway failed to serialize replay events")
        })??
    };
    pipeline
        .accept_rows_to(
            &org_id,
            state
                .config
                .tinybird
                .datasource_session_replay_events
                .clone(),
            vec![serialized],
            TelemetrySignal::SessionReplays,
            destination,
            Some(retention_days),
        )
        .await
        .map_err(|e| {
            warn!(org_id = %org_id, error = %e, "session replay blob enqueue rejected");
            api_error_from_pipeline(&e)
        })?;
    state.resolver.note_source_use(&resolved_key, false);
    Ok(ReplayBlobOutcome::Accepted)
}

/// The period a replay chunk's object key carries: the one its row will read back, since the
/// reader finds the object from the row. Rows bound for an org's own ClickHouse omit
/// `RetentionDays`, so they hold the column default, not the resolved period.
pub(crate) fn replay_key_retention_days(destination: ExportDestination, resolved_days: u16) -> u16 {
    match destination {
        ExportDestination::ClickHouse => RetentionSignal::Sessions.default_stamp(),
        ExportDestination::Tinybird => resolved_days,
    }
}
