//! Verifies the sources a payload claims and stamps the gateway's own attributes.
use axum::http::HeaderMap;
use maple_ingest::ai_session;
use maple_ingest::decode_budget::DecodeReservation;
use maple_ingest::metrics;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::resource::v1::Resource;
use tracing::{debug, error, Span};

use crate::admission::ApiError;
use crate::payload::DecodedPayload;
use crate::resolvers::{NamedSource, VerifiedClaims, MAX_SOURCE_CLAIMS};
use crate::sources::{self, OverrideMode, SourcePolicy, MAX_PUBLIC_ID_LEN, SOURCE_ID_ATTRIBUTE};
use crate::{AppState, ResolvedIngestKey, INGEST_SOURCE};

/// The drain's source replaces the OTLP gateway's that enrichment stamps.
pub(crate) fn stamp_drain_source(decoded: &mut DecodedPayload, source: &str) {
    let resources: Vec<&mut Option<Resource>> = match decoded {
        DecodedPayload::Logs(request) => request
            .resource_logs
            .iter_mut()
            .map(|resource_log| &mut resource_log.resource)
            .collect(),
        DecodedPayload::Traces(request) => request
            .resource_spans
            .iter_mut()
            .map(|resource_span| &mut resource_span.resource)
            .collect(),
        DecodedPayload::Metrics(request) => request
            .resource_metrics
            .iter_mut()
            .map(|resource_metric| &mut resource_metric.resource)
            .collect(),
    };
    for resource in resources.into_iter().flatten() {
        upsert_string_attribute(&mut resource.attributes, "maple_ingest_source", source);
    }
}

/// Names the sender's source for senders that cannot set resource attributes (Vercel drains).
pub(crate) const SOURCE_ID_HEADER: &str = "x-maple-source-id";

/// Copies the `x-maple-source-id` header onto every resource without a `maple_source_id`
/// of its own, so it is verified and stamped exactly like an attribute claim.
pub(crate) fn apply_header_source_claim(
    decoded: &mut DecodedPayload,
    headers: &HeaderMap,
    resolved_key: &ResolvedIngestKey,
) {
    if !resolved_key.accepts_header_source_claims() {
        return;
    }
    let Some(claim) = headers
        .get(SOURCE_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|claim| !claim.is_empty() && claim.len() <= MAX_PUBLIC_ID_LEN)
    else {
        return;
    };
    let resources: Vec<&mut Resource> = match decoded {
        DecodedPayload::Traces(request) => request
            .resource_spans
            .iter_mut()
            .map(|r| r.resource.get_or_insert_with(Resource::default))
            .collect(),
        DecodedPayload::Logs(request) => request
            .resource_logs
            .iter_mut()
            .map(|r| r.resource.get_or_insert_with(Resource::default))
            .collect(),
        DecodedPayload::Metrics(request) => request
            .resource_metrics
            .iter_mut()
            .map(|r| r.resource.get_or_insert_with(Resource::default))
            .collect(),
    };
    for resource in resources {
        if source_id_claim(&resource.attributes).is_none() {
            upsert_string_attribute(&mut resource.attributes, SOURCE_ID_ATTRIBUTE, claim);
        }
    }
}

/// What `verify_claims_and_enrich` found in a payload's `maple_source_id` claims.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ClaimOutcome {
    /// `sources.id` of each verified, unpaused claim; their resources were kept.
    pub(crate) claimed_sources: Vec<String>,
    /// A resource carried a verified claim of its own (a poller's batch), paused or
    /// not, so the batch never counts as default-source use.
    pub(crate) kept_claim: bool,
    /// Every resource named a paused source and was dropped: answer success, write nothing.
    pub(crate) all_paused: bool,
    /// What paused-source drops (and later the ingest rules) left of the payload.
    pub(crate) retained: Retained,
    /// Each verified, unpaused claim with its source's own retention overrides: its
    /// rows are stamped with that source's periods, not the default source's.
    pub(crate) named_sources: Vec<NamedSource>,
}

/// The share of a payload still stored after paused-source drops and ingest rules,
/// so only that share is metered. Never above what was received.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Retained {
    /// (kept, received) as a product of each step's encoded sizes; `None` when nothing changed.
    share: Option<(u128, u128)>,
    /// Items left after the ingest rules dropped some, recounted from the payload.
    pub(crate) kept_items: Option<usize>,
}

impl Retained {
    /// Folds in one step that took the encoded payload from `before` to `after` bytes.
    /// Capped at 1, so masking or hashing that grows a value never bills more.
    pub(crate) fn retain(&mut self, before: usize, after: usize) {
        if before == 0 {
            return;
        }
        let after = after.min(before);
        let (kept, received) = self.share.unwrap_or((1, 1));
        self.share = Some((kept * after as u128, received * before as u128));
    }

    /// `original` bytes scaled to the retained share; unchanged when nothing changed.
    pub(crate) fn metered_bytes(&self, original: usize) -> usize {
        match self.share {
            Some((kept, received)) if received > 0 => {
                let scaled = original as u128 * kept / received;
                usize::try_from(scaled).unwrap_or(original)
            }
            _ => original,
        }
    }

    /// `items` as counted before the rules, or what is left when they dropped some.
    pub(crate) fn metered_items(&self, items: usize) -> usize {
        self.kept_items.unwrap_or(items)
    }
}

impl ClaimOutcome {
    /// `original` bytes scaled to the share left after the drops; unchanged when none was.
    pub(crate) fn metered_bytes(&self, original: usize) -> usize {
        self.retained.metered_bytes(original)
    }
}

/// Checks the sender's own `maple_source_id` values against the org, drops the
/// resources of paused pull sources, then enriches what is left.
pub(crate) async fn verify_claims_and_enrich(
    state: &AppState,
    decoded: &mut DecodedPayload,
    resolved_key: &ResolvedIngestKey,
    mut decode_memory: Option<&mut DecodeReservation>,
) -> Result<ClaimOutcome, ApiError> {
    let claims = claimed_source_ids(decoded, resolved_key);
    let overflow = overflow_source_claims(decoded, &claims);
    let mut verified = if claims.is_empty() {
        VerifiedClaims::default()
    } else {
        state
            .resolver
            .verify_source_claims(&resolved_key.org_id, claims)
            .await
    };
    // Claims past the cap get no store lookup (it bounds the query), but one the
    // cache knows as paused is still dropped, so the cap is no way around a pause.
    if !overflow.is_empty() {
        let paused = state
            .resolver
            .cached_paused_claims(&resolved_key.org_id, overflow)
            .await;
        verified.paused.extend(paused);
    }
    let before = (!verified.paused.is_empty()).then(|| decoded.encoded_len());
    let dropped = drop_paused_resources(decoded, &verified.paused);
    let all_paused = dropped && decoded.resource_count() == 0;
    let mut retained = Retained::default();
    if let Some(before) = before.filter(|_| dropped) {
        retained.retain(before, decoded.encoded_len());
    }
    if dropped {
        metrics::source_paused_drop(&resolved_key.org_id, decoded.signal().path());
        if all_paused {
            Span::current().record("maple.ingest.reject_reason", "source_paused");
        }
        debug!(org_id = %resolved_key.org_id, all_paused, "Paused pull source; resources dropped");
    }
    match decoded {
        DecodedPayload::Traces(request) => {
            enrich_trace_resource_attributes(request, resolved_key, &verified.active);
            if !all_paused && !request.resource_spans.is_empty() {
                let mut owned = std::mem::take(request);
                let moved_reservation = decode_memory.as_deref_mut().map(|reservation| {
                    std::mem::replace(reservation, state.decode_memory.reservation())
                });
                let (stamped, returned_reservation) = tokio::task::spawn_blocking(move || {
                    ai_session::stamp_trace_request(&mut owned);
                    (owned, moved_reservation)
                })
                .await
                .map_err(|join_error| {
                    error!(error = %join_error, "AI session trace stamping task failed");
                    ApiError::service_unavailable("Ingest gateway failed to enrich trace batch")
                })?;
                *request = stamped;
                if let (Some(target), Some(returned)) = (decode_memory, returned_reservation) {
                    *target = returned;
                }
            }
        }
        DecodedPayload::Logs(request) => {
            enrich_logs_request(request, resolved_key, &verified.active);
        }
        DecodedPayload::Metrics(request) => {
            enrich_metrics_request(request, resolved_key, &verified.active);
        }
    }
    Ok(ClaimOutcome {
        claimed_sources: verified
            .active
            .iter()
            .filter_map(|claim| sources::source_uuid_from_public_id(claim))
            .collect(),
        kept_claim: !verified.active.is_empty() || dropped,
        all_paused,
        retained,
        named_sources: verified.retention,
    })
}

/// Removes every resource whose `maple_source_id` is one of `paused`. True when any was.
fn drop_paused_resources(decoded: &mut DecodedPayload, paused: &[String]) -> bool {
    if paused.is_empty() {
        return false;
    }
    let keep = |resource: Option<&Resource>| {
        resource
            .and_then(|resource| source_id_claim(&resource.attributes))
            .is_none_or(|claim| !paused.iter().any(|id| id == claim))
    };
    let before = decoded.resource_count();
    match decoded {
        DecodedPayload::Traces(request) => {
            request.resource_spans.retain(|r| keep(r.resource.as_ref()));
        }
        DecodedPayload::Logs(request) => {
            request.resource_logs.retain(|r| keep(r.resource.as_ref()));
        }
        DecodedPayload::Metrics(request) => {
            request
                .resource_metrics
                .retain(|r| keep(r.resource.as_ref()));
        }
    }
    decoded.resource_count() < before
}

/// Stamps the tenant and source onto a decoded payload. `verified_claims` are the
/// sender's own `maple_source_id` values `verify_source_claims` accepted.
#[cfg(test)]
pub(crate) fn enrich_decoded_payload(
    decoded: &mut DecodedPayload,
    resolved_key: &ResolvedIngestKey,
    verified_claims: &[String],
) {
    match decoded {
        DecodedPayload::Traces(request) => {
            enrich_trace_request(request, resolved_key, verified_claims)
        }
        DecodedPayload::Logs(request) => {
            enrich_logs_request(request, resolved_key, verified_claims)
        }
        DecodedPayload::Metrics(request) => {
            enrich_metrics_request(request, resolved_key, verified_claims);
        }
    }
}

fn enrich_trace_resource_attributes(
    request: &mut ExportTraceServiceRequest,
    resolved_key: &ResolvedIngestKey,
    verified_claims: &[String],
) {
    for resource_span in &mut request.resource_spans {
        let resource = resource_span.resource.get_or_insert_with(Resource::default);
        enrich_resource_attributes(&mut resource.attributes, resolved_key, verified_claims);
    }
}

#[cfg(test)]
fn enrich_trace_request(
    request: &mut ExportTraceServiceRequest,
    resolved_key: &ResolvedIngestKey,
    verified_claims: &[String],
) {
    enrich_trace_resource_attributes(request, resolved_key, verified_claims);
    ai_session::stamp_trace_request(request);
}

fn enrich_logs_request(
    request: &mut ExportLogsServiceRequest,
    resolved_key: &ResolvedIngestKey,
    verified_claims: &[String],
) {
    for resource_log in &mut request.resource_logs {
        let resource = resource_log.resource.get_or_insert_with(Resource::default);
        enrich_resource_attributes(&mut resource.attributes, resolved_key, verified_claims);
    }
}

fn enrich_metrics_request(
    request: &mut ExportMetricsServiceRequest,
    resolved_key: &ResolvedIngestKey,
    verified_claims: &[String],
) {
    for resource_metric in &mut request.resource_metrics {
        let resource = resource_metric
            .resource
            .get_or_insert_with(Resource::default);
        enrich_resource_attributes(&mut resource.attributes, resolved_key, verified_claims);
    }
}

/// A resource's `maple_source_id`, when it is a string.
pub(crate) fn source_id_claim(attributes: &[KeyValue]) -> Option<&str> {
    let value = attributes
        .iter()
        .find(|attribute| attribute.key == SOURCE_ID_ATTRIBUTE)?
        .value
        .as_ref()?;
    match value.value.as_ref()? {
        any_value::Value::StringValue(claim) => Some(claim.as_str()),
        _ => None,
    }
}

/// The first `MAX_SOURCE_CLAIMS` distinct `maple_source_id` values a default-key
/// sender put on its resources (Maple's pollers name their own source). Empty for other keys.
pub(crate) fn claimed_source_ids(decoded: &DecodedPayload, resolved_key: &ResolvedIngestKey) -> Vec<String> {
    if !resolved_key.accepts_source_claims() {
        return Vec::new();
    }
    let mut claims: Vec<String> = Vec::new();
    for claim in sized_source_claims(decoded) {
        if !claims.iter().any(|seen| seen == claim) {
            claims.push(claim.to_owned());
            // Claims past the cap are never looked up, so they stay unverified.
            if claims.len() == MAX_SOURCE_CLAIMS {
                break;
            }
        }
    }
    claims
}

/// Distinct claims past the `MAX_SOURCE_CLAIMS` cap, i.e. not in `looked_up`.
/// Empty unless the cap was reached.
fn overflow_source_claims(decoded: &DecodedPayload, looked_up: &[String]) -> Vec<String> {
    if looked_up.len() < MAX_SOURCE_CLAIMS {
        return Vec::new();
    }
    let mut seen = std::collections::HashSet::new();
    sized_source_claims(decoded)
        .filter(|claim| !looked_up.iter().any(|known| known == claim) && seen.insert(*claim))
        .map(str::to_owned)
        .collect()
}

/// Each resource's `maple_source_id`, skipping any longer than a valid id:
/// those are never decoded or cached, so they stay unverified.
fn sized_source_claims(decoded: &DecodedPayload) -> impl Iterator<Item = &str> {
    let resources: Vec<Option<&Resource>> = match decoded {
        DecodedPayload::Traces(request) => request
            .resource_spans
            .iter()
            .map(|r| r.resource.as_ref())
            .collect(),
        DecodedPayload::Logs(request) => request
            .resource_logs
            .iter()
            .map(|r| r.resource.as_ref())
            .collect(),
        DecodedPayload::Metrics(request) => request
            .resource_metrics
            .iter()
            .map(|r| r.resource.as_ref())
            .collect(),
    };
    resources
        .into_iter()
        .flatten()
        .filter_map(|resource| source_id_claim(&resource.attributes))
        .filter(|claim| claim.len() <= MAX_PUBLIC_ID_LEN)
}

pub(crate) fn enrich_resource_attributes(
    attributes: &mut Vec<KeyValue>,
    resolved_key: &ResolvedIngestKey,
    verified_claims: &[String],
) {
    // A default-key sender keeps its own source id only once verified as the org's.
    let kept_claim = source_id_claim(attributes)
        .filter(|claim| {
            resolved_key.accepts_source_claims()
                && verified_claims.iter().any(|verified| verified == claim)
        })
        .map(str::to_owned);
    attributes.retain(|attribute| {
        let key = attribute.key.as_str();
        key != "org_id" && key != "maple_org_id" && key != SOURCE_ID_ATTRIBUTE
    });

    // Overrides go first so the maple_* stamps below always win.
    if let Some(source) = &resolved_key.source {
        apply_resource_attribute_overrides(attributes, source);
    }

    upsert_string_attribute(attributes, "maple_org_id", &resolved_key.org_id);
    upsert_string_attribute(
        attributes,
        "maple_ingest_key_type",
        resolved_key.key_type.as_str(),
    );
    upsert_string_attribute(attributes, "maple_ingest_source", INGEST_SOURCE);
    if let Some(source_id) = kept_claim
        .as_deref()
        .or_else(|| resolved_key.source_public_id())
    {
        upsert_string_attribute(attributes, SOURCE_ID_ATTRIBUTE, source_id);
    }
}

fn apply_resource_attribute_overrides(attributes: &mut Vec<KeyValue>, policy: &SourcePolicy) {
    for attribute in &policy.resource_attributes {
        // Parsing already drops these; checked again since it guards tenancy.
        if sources::is_protected_attribute(&attribute.key) {
            continue;
        }
        match attribute.mode {
            OverrideMode::Set => {
                upsert_string_attribute(attributes, &attribute.key, &attribute.value);
            }
            OverrideMode::Default => {
                if !attributes
                    .iter()
                    .any(|existing| existing.key == attribute.key)
                {
                    upsert_string_attribute(attributes, &attribute.key, &attribute.value);
                }
            }
        }
    }
}

pub(crate) fn upsert_string_attribute(attributes: &mut Vec<KeyValue>, key: &str, value: &str) {
    // Drop every prior occurrence so duplicate keys sent by a client cannot win
    // in last-wins map encoders (ClickHouse `attr_map`).
    attributes.retain(|attribute| attribute.key != key);
    attributes.push(KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_owned())),
        }),
    });
}
