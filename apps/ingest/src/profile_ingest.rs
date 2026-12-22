//! OTLP profile admission, redaction, flattening and durable export.
use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use axum::extract::{MatchedPath, State};
use axum::http::header::{CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use maple_ingest::decode_budget::{self, DecodeReservation, OtlpSignal};
use maple_ingest::ingest_rules::{self, RuleStats};
use maple_ingest::metrics;
use maple_ingest::profiles;
use maple_ingest::retention::RetentionSignal;
use maple_ingest::telemetry::{
    ExportDestination, RowBatchesError, TelemetryPipeline, TelemetrySignal,
};
use opentelemetry_proto::tonic::collector::profiles::v1development::ExportProfilesServiceRequest;
use prost::Message;
use tracing::{error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request, read_body_limited, record_accepted_usage, ApiError, InFlightGuard,
    INGEST_ENCODE_FAILED, INGEST_ROW_EXPANSION, INGEST_RULES_SCAN_BUDGET, INGEST_RULES_UNAVAILABLE,
};
use crate::delivery::{
    api_error_from_pipeline, native_rows_pipeline_for, record_managed_stored_bytes,
};
use crate::otlp_ingest::{otlp_export_response, request_is_json, ExportKind, PartialSuccess};
use crate::payload::{
    decode_busy, detect_payload_format, gunzip_otlp_body, invalid_payload, over_decode_budget,
    too_large_decoded, PayloadFormat,
};
use crate::row_ingest::resolve_replay_key;
use crate::sources::{self, OverrideMode, SourceSignal, SOURCE_ID_ATTRIBUTE};
use crate::{
    current_time_unix_nano, record_client_identity, record_rejection_reason, rules_gateway,
    AppState, ResolvedIngestKey, INGEST_SOURCE, PROFILES_FEATURE_ID, SENTINEL_ORG_ID,
};

/// The OTLP profiles export: under `/v1development/` while the signal is in
/// development, and under `/v1/` where the spec moves it at release candidate.
pub(super) const PROFILES_ROUTES: [&str; 2] = ["/v1development/profiles", "/v1/profiles"];

pub(super) fn with_profiles_routes(router: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    PROFILES_ROUTES.into_iter().fold(router, |router, path| {
        router
            .route(path, post(handle_profiles))
            .route(&format!("{path}/"), post(handle_profiles))
    })
}

async fn handle_profiles(
    State(state): State<Arc<AppState>>,
    matched_path: MatchedPath,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();
    metrics::request_started();
    let _guard = InFlightGuard;
    // One route name with or without the trailing slash.
    let route = matched_path.as_str().trim_end_matches('/');
    let otel_name = format!("POST {route}");
    let span = tracing::info_span!(
        "ingest_profiles",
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
        "maple.signal" = "profiles",
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.payload_format" = tracing::field::Empty,
        "maple.ingest.content_encoding" = tracing::field::Empty,
        "maple.ingest.decoded_bytes" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
        "maple.ingest.native_rows" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.profiles.dropped" = tracing::field::Empty,
        "maple.sdk" = tracing::field::Empty,
        "user_agent.original" = tracing::field::Empty,
    );
    record_client_identity(&span, &headers);
    let span_handle = span.clone();
    let result = handle_profiles_inner(&state, &headers, body)
        .instrument(span)
        .await;
    let duration = start.elapsed().as_secs_f64();
    let signal = TelemetrySignal::Profiles.as_str();
    match result {
        Ok(accepted) => {
            span_handle.record("http.response.status_code", 200u16);
            span_handle.record("otel.status_code", "Ok");
            metrics::request_completed(signal, "ok", "none", duration);
            profiles_export_response(&headers, accepted)
        }
        Err(error) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error.error_kind());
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

/// What an accepted export stored, and what it left out: rows past the row
/// ceiling, and the profiles they belonged to, which OTLP counts.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) struct ProfilesAccepted {
    pub(super) stored_rows: usize,
    pub(super) dropped_rows: usize,
    pub(super) rejected_profiles: usize,
}

/// The `ExportProfilesServiceResponse`: empty for a full success, a partial success
/// when rows were left out.
pub(super) fn profiles_export_response(
    headers: &HeaderMap,
    accepted: ProfilesAccepted,
) -> Response {
    let partial = (accepted.rejected_profiles > 0).then(|| PartialSuccess {
        rejected: accepted.rejected_profiles,
        message: format!(
            "{} profile rows were larger than one export batch and were not stored",
            accepted.dropped_rows
        ),
    });
    otlp_export_response(ExportKind::Profiles, request_is_json(headers), partial)
}

/// What the gateway stamps on a profile's resource: the same attributes
/// `enrich_resource_attributes` gives a log's, less a sender's own source claim.
/// The source's resource overrides, applied to the export before the org's rules run, and
/// the gateway's own stamps, applied by the flatten after them.
fn profile_resource_stamps(
    resolved_key: &ResolvedIngestKey,
) -> (profiles::ResourceOverrides, profiles::ResourceStamps) {
    let mut overrides = profiles::ResourceOverrides::default();
    let mut stamps = profiles::ResourceStamps {
        reserved: &["org_id", "maple_org_id", SOURCE_ID_ATTRIBUTE],
        ..Default::default()
    };
    let attributes = resolved_key
        .source
        .iter()
        .flat_map(|source| &source.resource_attributes)
        .filter(|attribute| !sources::is_protected_attribute(&attribute.key));
    for attribute in attributes {
        let pair = (attribute.key.clone(), attribute.value.clone());
        match attribute.mode {
            OverrideMode::Set => overrides.set.push(pair),
            OverrideMode::Default => overrides.defaults.push(pair),
        }
    }
    // Last, so the maple_* stamps win over any override.
    let mut stamp = |key: &str, value: &str| stamps.set.push((key.to_owned(), value.to_owned()));
    stamp("maple_org_id", &resolved_key.org_id);
    stamp("maple_ingest_key_type", resolved_key.key_type.as_str());
    stamp("maple_ingest_source", INGEST_SOURCE);
    if let Some(source_id) = resolved_key.source_public_id() {
        stamp(SOURCE_ID_ATTRIBUTE, source_id);
    }
    stamps.retention_days = Some(resolved_key.retention.get(RetentionSignal::Profiles));
    (overrides, stamps)
}

/// Why a refused profiles export counts as data the org lost, if it does. An encode failure is
/// a 400 too, so it is named before the 400 that means the body did not decode.
pub(super) fn profiles_loss_kind(error: &ApiError) -> Option<&'static str> {
    let kind = error.error_kind();
    if kind == INGEST_ENCODE_FAILED.error_kind {
        Some(INGEST_ENCODE_FAILED.error_kind)
    } else if error.status == StatusCode::BAD_REQUEST {
        Some("decode")
    } else if kind == INGEST_ROW_EXPANSION.error_kind {
        Some(INGEST_ROW_EXPANSION.error_kind)
    } else if kind == INGEST_RULES_SCAN_BUDGET.error_kind {
        Some(INGEST_RULES_SCAN_BUDGET.error_kind)
    } else {
        None
    }
}

/// `POST /v1development/profiles`, and `/v1/profiles` where the spec moves it: an
/// OTLP profiles export, flattened to rows of `profiles` by `maple_ingest::profiles`.
/// Gated on the org's `profiles` plan feature and billed per GB decoded, like the byte signals.
pub(super) async fn handle_profiles_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<ProfilesAccepted, ApiError> {
    let Some(resolved_key) = resolve_replay_key(state, headers, &[SourceSignal::Profiles]).await?
    else {
        return Ok(ProfilesAccepted::default());
    };
    let org_id = resolved_key.org_id.clone();
    Span::current().record("maple.org_id", org_id.as_str());
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    // Pinned to managed storage, like the audit trail: an org's own ClickHouse is
    // not required to have the table, so its rows are never sent there.
    let destination = ExportDestination::Tinybird;
    Span::current().record("maple.ingest.destination", destination.as_str());

    // A sender on another wire layout would decode into the wrong fields.
    let version = headers
        .get(profiles::VERSION_HEADER)
        .map(|value| value.to_str().unwrap_or_default());
    if !profiles::is_supported_version(version) {
        return Err(ApiError::bad_request(
            "Unsupported OTLP profiles development version; this gateway reads version 1",
        ));
    }

    // Before the body is read: an org without the feature, or past its cap, gets a 402.
    let org_admission = admit_org_request(state, &org_id, Some(PROFILES_FEATURE_ID)).await?;
    let pipeline =
        native_rows_pipeline_for(state, destination, "Profile storage is not configured")?;

    let (payload_format, gzip) = profiles_body_encoding(headers)?;
    let rules = profile_redaction_rules(state, &org_id).await?;
    Span::current().record("maple.ingest.payload_format", payload_format.label());
    Span::current().record(
        "maple.ingest.content_encoding",
        if gzip { "gzip" } else { "identity" },
    );

    let (body, reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
        &org_admission,
    )
    .await?;
    Span::current().record("http.request.body.size", body.len());

    let FlattenedProfiles {
        rows,
        profile_count,
        dropped_rows,
        rejected_profiles,
        decoded_bytes,
        memory: _decode_memory,
    } = decode_profiles(
        state,
        body,
        reservation,
        gzip,
        payload_format,
        profile_resource_stamps(&resolved_key),
        rules,
    )
    .await
    .inspect_err(|error| {
        warn!(
            org_id = %org_id,
            format = payload_format.label(),
            reason = %error.message,
            "Profiles export refused while decoding"
        );
        // A body that does not decode, or would store too much, is an export the org lost.
        if let Some(kind) = profiles_loss_kind(error) {
            metrics::org_data_loss(&org_id, TelemetrySignal::Profiles.as_str(), kind);
        }
    })?;
    let count = rows.len();
    Span::current().record("maple.ingest.decoded_bytes", decoded_bytes);
    Span::current().record("maple.ingest.item_count", profile_count);
    Span::current().record("maple.ingest.native_rows", count);
    if dropped_rows > 0 {
        Span::current().record("maple.profiles.dropped", dropped_rows);
        warn!(
            org_id = %org_id,
            dropped = dropped_rows,
            "dropped profile rows larger than one export batch"
        );
    }
    let accepted = ProfilesAccepted {
        stored_rows: count,
        dropped_rows,
        rejected_profiles,
    };
    if rows.is_empty() {
        return Ok(accepted);
    }

    let retention_days = resolved_key.retention.get(RetentionSignal::Profiles);
    commit_profile_rows(
        state,
        pipeline,
        &org_id,
        rows,
        (destination, retention_days),
    )
    .await?;
    // Recorded once the rows are durable, as the byte signals are. An export refused part way
    // (only a WAL write failing, since the whole export is reserved first) bills nothing: its
    // resend bills the whole export, so billing the stored part too would count it twice.
    record_accepted_usage(
        state,
        &org_id,
        PROFILES_FEATURE_ID,
        decoded_bytes as u64,
        count as u64,
    );
    if org_id != SENTINEL_ORG_ID && decoded_bytes > 0 {
        let shares = [(retention_days, 1_usize)];
        // Pinned to Maple's storage above, so recorded even for an org on its own ClickHouse.
        record_managed_stored_bytes(
            state,
            &resolved_key,
            PROFILES_FEATURE_ID,
            &shares,
            decoded_bytes as u64,
        );
    }
    state.resolver.note_source_use(&resolved_key, false);
    Ok(accepted)
}

/// Commits `rows` as one frame per export batch, not per request: the rows repeat
/// every stack in full, so an export is many times its wire size. The whole export
/// is reserved before its first frame, so a full queue refuses it with nothing stored.
async fn commit_profile_rows(
    state: &AppState,
    pipeline: &TelemetryPipeline,
    org_id: &str,
    rows: Vec<Vec<u8>>,
    (destination, retention_days): (ExportDestination, u16),
) -> Result<(), ApiError> {
    let signal = TelemetrySignal::Profiles;
    let count = rows.len();
    let batches = chunk_rows(rows, state.config.tinybird.batch_max_bytes);
    let datasource = &state.config.tinybird.datasource_profiles;
    let committed = pipeline
        .accept_row_batches_to(
            org_id,
            datasource,
            batches,
            signal,
            destination,
            Some(retention_days),
        )
        .await;
    let stored = committed
        .as_ref()
        .map_or_else(|refused| refused.committed_rows, |_| count);
    metrics::native_rows(signal.as_str(), stored as u64);
    committed.map(drop).map_err(|refused| {
        warn!(
            org_id = %org_id,
            error = %refused.error,
            committed_rows = refused.committed_rows,
            "profiles enqueue rejected"
        );
        profiles_commit_error(&refused, count)
    })
}

/// How a profiles export's body is encoded, and whether it is gzipped. Protobuf
/// unless the content type says JSON, as on the other OTLP routes.
fn profiles_body_encoding(headers: &HeaderMap) -> Result<(PayloadFormat, bool), ApiError> {
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/x-protobuf")
        .to_ascii_lowercase();
    let payload_format = detect_payload_format(&content_type)?;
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
    Ok((payload_format, gzip))
}

/// A refused commit as the sender is told of it. The pipeline's own text says
/// nothing was written, which is only so when the first frame was the one refused.
fn profiles_commit_error(refused: &RowBatchesError, rows: usize) -> ApiError {
    let error = api_error_from_pipeline(&refused.error);
    if refused.committed_rows == 0 {
        return error;
    }
    ApiError {
        message: format!(
            "Maple stored {} of this export's {rows} profile rows before its ingest queue \
             refused the rest. Resending the export stores those rows a second time.",
            refused.committed_rows
        ),
        ..error
    }
}

/// The most one profile row may serialize to: an export batch less its newline,
/// so every frame `chunk_rows` makes fits a batch. Never past `MAX_ROW_BYTES`.
pub(super) fn profile_row_max_bytes(batch_max_bytes: usize) -> usize {
    profiles::MAX_ROW_BYTES
        .min(batch_max_bytes)
        .saturating_sub(1)
}

/// `rows` in runs of at most `max_bytes`, in order. A longer row would be a run of
/// its own, but `profile_row_max_bytes` drops those before they get here.
pub(super) fn chunk_rows(rows: Vec<Vec<u8>>, max_bytes: usize) -> Vec<Vec<Vec<u8>>> {
    let mut chunks: Vec<Vec<Vec<u8>>> = Vec::new();
    let mut chunk_bytes = 0_usize;
    for row in rows {
        let row_bytes = row.len() + 1;
        match chunks.last_mut() {
            Some(chunk) if chunk_bytes + row_bytes <= max_bytes => {
                chunk_bytes += row_bytes;
                chunk.push(row);
            }
            _ => {
                chunk_bytes = row_bytes;
                chunks.push(vec![row]);
            }
        }
    }
    chunks
}

/// A profiles export as rows, and the decode memory they hold until dropped.
struct FlattenedProfiles {
    rows: Vec<Vec<u8>>,
    profile_count: usize,
    /// Rows left out for being larger than one export batch.
    pub(super) dropped_rows: usize,
    /// Profiles that lost a row that way.
    pub(super) rejected_profiles: usize,
    decoded_bytes: usize,
    memory: DecodeReservation,
}

/// Inflates, decodes and flattens a profiles export on the blocking pool, inside
/// the decode memory budget like an OTLP body. The flatten reserves too: its rows
/// repeat per sample what the export's dictionary holds once. The decoded export
/// and its rows share one decode heap ceiling, so a request under every ceiling
/// always fits an idle gateway: a 503 here is contention, never the request's size.
async fn decode_profiles(
    state: &AppState,
    body: Bytes,
    mut reservation: DecodeReservation,
    gzip: bool,
    payload_format: PayloadFormat,
    (overrides, stamps): (profiles::ResourceOverrides, profiles::ResourceStamps),
    rules: Option<Arc<rules_gateway::OrgRules>>,
) -> Result<FlattenedProfiles, ApiError> {
    let span = Span::current();
    let (max_decoded, heap_budget) = (
        state.config.max_decoded_body_bytes,
        state.config.max_decode_heap_bytes,
    );
    let max_row_bytes = profile_row_max_bytes(state.config.tinybird.batch_max_bytes);
    let max_row_expansion = state.config.max_row_expansion;
    tokio::task::spawn_blocking(move || {
        if !reservation.try_reserve_to(body.len() as u64) {
            return Err(decode_busy());
        }
        let payload = if gzip {
            let invalid = || ApiError::bad_request("Invalid gzip body");
            let declared = decode_budget::gzip_declared_len(&body).ok_or_else(invalid)?;
            let declared = usize::try_from(declared).unwrap_or(usize::MAX);
            if declared > max_decoded {
                return Err(too_large_decoded());
            }
            if !reservation.try_add(declared as u64) {
                return Err(decode_busy());
            }
            let inflated = gunzip_otlp_body(&body, declared, max_decoded, &mut reservation)
                .map_err(|(error, _)| error)?;
            drop(body);
            Bytes::from(inflated)
        } else {
            body
        };
        let estimate = match payload_format {
            PayloadFormat::Protobuf => {
                decode_budget::protobuf_cost(OtlpSignal::Profiles, &payload, heap_budget)
            }
            PayloadFormat::Json => decode_budget::json_cost(&payload, heap_budget),
        }
        .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))?;
        if !reservation.try_add(estimate) {
            return Err(decode_busy());
        }
        let mut request = match payload_format {
            PayloadFormat::Protobuf => ExportProfilesServiceRequest::decode(payload.as_ref())
                .map_err(|e| invalid_payload("profiles", "protobuf", e))?,
            PayloadFormat::Json => profiles::decode_json(&payload)
                .map_err(|e| invalid_payload("profiles", "JSON", e))?,
        };
        // What the source's overrides add and the rules inline from the string table: under the
        // decode heap ceiling with the decoded export, and held with it until the rows are built.
        let mut grown = ExportGrowth::new(estimate, heap_budget);
        if !profiles::apply_resource_overrides(&mut request, &overrides, |bytes| {
            grown.charge(bytes, &mut reservation)
        }) {
            return Err(grown.refusal());
        }
        if let Some(rules) = &rules {
            redact_profile_export(&span, rules, &mut request, |bytes| {
                grown.charge(bytes, &mut reservation)
            })
            .map_err(|error| match error {
                ingest_rules::ProfileRedactError::OverMemoryBudget => grown.refusal(),
                ingest_rules::ProfileRedactError::ScanBudgetExceeded => ApiError::tagged(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    &INGEST_RULES_SCAN_BUDGET,
                    "This export needs more ingest rule scanning than one request may use; send smaller exports",
                ),
            })?;
        }
        // Only the decoded form is left; the buffers went with the payload.
        let decoded_bytes = payload.len();
        drop(payload);
        let decoded_heap = estimate.saturating_add(grown.bytes);
        reservation.shrink_to(decoded_heap);
        let limits = ProfileLimits {
            decoded_heap,
            heap_ceiling: heap_budget,
            max_row_bytes,
            row_expansion: max_row_expansion,
            max_stored_bytes: (max_row_expansion > 0)
                .then(|| (decoded_bytes as u64).saturating_mul(max_row_expansion)),
        };
        let flattened =
            flatten_profiles(&request, &stamps, limits, payload_format, &mut reservation)?;
        drop(request);
        // The rows, and the copy of them the WAL frame is built from.
        let row_bytes: usize = flattened.rows.iter().map(Vec::len).sum();
        if limits
            .max_stored_bytes
            .is_some_and(|allowed| row_bytes as u64 > allowed)
        {
            return Err(profiles_row_expansion(max_row_expansion));
        }
        reservation.shrink_to(2 * row_bytes as u64);
        Ok(FlattenedProfiles {
            rows: flattened.rows,
            profile_count: flattened.profile_count,
            dropped_rows: flattened.dropped_rows,
            rejected_profiles: flattened.rejected_profiles,
            decoded_bytes,
            memory: reservation,
        })
    })
    .await
    .unwrap_or_else(|join_error| {
        error!(error = %join_error, "Profiles decode task failed");
        Err(ApiError::service_unavailable(
            "Ingest gateway failed to decode the request",
        ))
    })
}

/// The org's ingest rules when one of them redacts: a profile gets every redact rule (see
/// `ingest_rules::redact_profiles`). A lookup with nothing to fall back on refuses the export
/// rather than storing it unredacted, as on the OTLP paths.
async fn profile_redaction_rules(
    state: &AppState,
    org_id: &str,
) -> Result<Option<Arc<rules_gateway::OrgRules>>, ApiError> {
    let resolver = &state.ingest_rule_resolver;
    if !resolver.enabled() || org_id == SENTINEL_ORG_ID {
        return Ok(None);
    }
    let rules = resolver.resolve_rules(org_id).await.map_err(|unavailable| {
        let message = match unavailable {
            rules_gateway::RulesUnavailable::Store => "Ingest rules could not be loaded; retry shortly",
            rules_gateway::RulesUnavailable::RegexBudget => {
                "This organization's ingest rule regexes are too large to compile together; simplify or remove some"
            }
        };
        ApiError::tagged(StatusCode::SERVICE_UNAVAILABLE, &INGEST_RULES_UNAVAILABLE, message)
    })?;
    if rules.compiled.has_blocked_signals() {
        return Err(ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_RULES_UNAVAILABLE,
            "One or more redact ingest rules are invalid and cannot be applied; fix or remove them",
        ));
    }
    Ok(rules.compiled.redacts().then_some(rules))
}

/// Redacts a decoded export with the org's rules, before anything of it is flattened or stored.
/// `charge` is asked for each copy of string-table text the pass makes.
fn redact_profile_export(
    span: &Span,
    rules: &rules_gateway::OrgRules,
    request: &mut ExportProfilesServiceRequest,
    charge: impl FnMut(u64) -> bool,
) -> Result<(), ingest_rules::ProfileRedactError> {
    let mut stats = RuleStats::default();
    ingest_rules::redact_profiles(&rules.compiled, request, &mut stats, charge)?;
    span.record("maple.ingest.rules.count", rules.compiled.len());
    span.record(
        "maple.ingest.rules.redacted_values",
        stats.total.redacted_values,
    );
    span.record("maple.ingest.rules.parse_failed", stats.total.parse_failed);
    Ok(())
}

/// Memory a decoded export grows by before it is flattened: the source's overrides and the text
/// the org's rules inline. Counted exactly against the decode heap ceiling, and reserved from the
/// process-wide budget in steps, so many small copies are not each rounded up to a KiB there.
struct ExportGrowth {
    estimate: u64,
    heap_ceiling: u64,
    bytes: u64,
    reserved: u64,
    over_ceiling: bool,
}

impl ExportGrowth {
    const STEP: u64 = 64 * 1024;

    const fn new(estimate: u64, heap_ceiling: u64) -> Self {
        Self {
            estimate,
            heap_ceiling,
            bytes: 0,
            reserved: 0,
            over_ceiling: false,
        }
    }

    fn charge(&mut self, bytes: u64, reservation: &mut DecodeReservation) -> bool {
        self.bytes = self.bytes.saturating_add(bytes);
        self.over_ceiling = self.estimate.saturating_add(self.bytes) > self.heap_ceiling;
        if self.over_ceiling {
            return false;
        }
        if self.bytes > self.reserved {
            let ask = (self.bytes - self.reserved).max(Self::STEP);
            if !reservation.try_add(ask) {
                return false;
            }
            self.reserved = self.reserved.saturating_add(ask);
        }
        true
    }

    /// Past the ceiling no retry fits: 413. Refused by the process-wide budget: the retryable 503.
    fn refusal(&self) -> ApiError {
        if self.over_ceiling {
            over_decode_budget(self.heap_ceiling)
        } else {
            decode_busy()
        }
    }
}

/// Refuses an export whose rows would store more than `INGEST_MAX_ROW_EXPANSION`
/// times its decoded size: each row repeats a whole stack, so a few KiB of
/// dictionary could otherwise store hundreds of MiB.
pub(super) fn profiles_row_expansion(ceiling: u64) -> ApiError {
    ApiError::tagged(
        StatusCode::PAYLOAD_TOO_LARGE,
        &INGEST_ROW_EXPANSION,
        format!(
            "This export would be stored as more than {ceiling} times its size, because every \
             row repeats its whole stack; send fewer distinct stacks, links or attributes per \
             export"
        ),
    )
}

/// What bounds one export's flatten: the decode heap its decoded form was
/// estimated to take, the ceiling that and its rows share, the row ceiling, and
/// the most its rows may store (`None` when `INGEST_MAX_ROW_EXPANSION` is 0).
#[derive(Clone, Copy)]
struct ProfileLimits {
    decoded_heap: u64,
    heap_ceiling: u64,
    max_row_bytes: usize,
    row_expansion: u64,
    max_stored_bytes: Option<u64>,
}

/// The least a profiles flatten may charge before the stored-bytes ceiling stops it
/// early, so a tiny export is not refused for the meter's step size.
const PROFILES_MIN_CHARGE_BYTES: u64 = 1024 * 1024;

/// Flattens a decoded export, reserving its rows' memory first against the request's
/// own ceiling and then the process-wide budget. Past the ceiling is a 413, since
/// no retry fits it; refused by the process-wide budget is the retryable 503.
fn flatten_profiles(
    request: &ExportProfilesServiceRequest,
    stamps: &profiles::ResourceStamps,
    limits: ProfileLimits,
    payload_format: PayloadFormat,
    reservation: &mut DecodeReservation,
) -> Result<profiles::Flattened, ApiError> {
    // In whole KiB, as the reservation counts them.
    let kib = |bytes: u64| bytes.div_ceil(1024).saturating_mul(1024);
    let mut heap_bytes = kib(limits.decoded_heap);
    let mut over_ceiling = false;
    // The flatten charges each row twice (the row and its frame copy) plus what builds
    // it, in steps, so it stops once well past the stored-bytes ceiling; the exact
    // check after it decides.
    let charge_limit = limits
        .max_stored_bytes
        .map(|stored| stored.saturating_mul(4).max(PROFILES_MIN_CHARGE_BYTES));
    let mut charged = 0u64;
    let mut over_expansion = false;
    let mut reserve = |bytes: u64| {
        charged = charged.saturating_add(bytes);
        over_expansion = charge_limit.is_some_and(|limit| charged > limit);
        heap_bytes = heap_bytes.saturating_add(kib(bytes));
        over_ceiling = heap_bytes > limits.heap_ceiling;
        !over_expansion && !over_ceiling && reservation.try_add(bytes)
    };
    let now_nano = current_time_unix_nano();
    profiles::flatten(
        request,
        stamps,
        now_nano,
        &mut profiles::random_profile_id,
        limits.max_row_bytes,
        &mut reserve,
    )
    .map_err(|error| match error {
        profiles::FlattenError::OverBudget if over_expansion => {
            profiles_row_expansion(limits.row_expansion)
        }
        profiles::FlattenError::OverBudget if over_ceiling => {
            over_decode_budget(limits.heap_ceiling)
        }
        profiles::FlattenError::OverBudget => decode_busy(),
        profiles::FlattenError::InvalidId { .. } => {
            invalid_payload("profiles", payload_format.label(), error)
        }
        profiles::FlattenError::Encode(detail) => ApiError::tagged(
            StatusCode::BAD_REQUEST,
            &INGEST_ENCODE_FAILED,
            "Maple could not encode these profiles for storage.",
        )
        .with_detail(detail),
    })
}
