use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::header::RETRY_AFTER;
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use dashmap::DashMap;
use maple_ingest::decode_budget::{DecodeMemory, DecodeReservation};
use maple_ingest::metrics;
use maple_ingest::otel::entitlement_internal_span;
use maple_ingest::rpc_status::Status as RpcStatus;
use maple_ingest::usage_metrics::billable_gb;
use serde::Serialize;
use tracing::{debug, warn, Instrument, Span};

use crate::key_store::OnDenied;
use crate::payload::decode_busy;
use crate::sources::SourceSignal;
use crate::{current_time_millis, AppState, IngestKeyType, ResolvedIngestKey, SENTINEL_ORG_ID};

/// Meter `value` units of `feature_id` around a WAL enqueue: gate on the cached
/// entitlement decision, run `enqueue`, then record the quantity through the
/// retrying tracker. Usage is only ever recorded after the enqueue succeeds, so
/// a rejected payload is never billed and a provider outage never drops usage.
/// `value <= 0` gates and meters nothing.
///
/// This is the one shape every count-metered handler uses (session starts on
/// the metadata endpoint, product events on both event endpoints); keeping it in
/// one place is what stops the gate → enqueue → track ordering drifting between
/// them.
pub(crate) async fn metered_enqueue<T, F, Fut>(
    state: &AppState,
    org_id: &str,
    feature_id: &'static str,
    value: f64,
    on_denied: OnDenied,
    enqueue: F,
) -> Result<T, ApiError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<T, ApiError>>,
{
    // A request that bills nothing is not gated: a session-event batch carrying
    // no new session starts rides on the gate its metadata request already
    // passed. Callers that must gate regardless check `entitlement_rejection`
    // themselves.
    if value > 0.0 && org_id != SENTINEL_ORG_ID {
        if let Some(error) = entitlement_rejection(state, org_id, feature_id).await {
            if on_denied == OnDenied::Reject {
                return Err(error);
            }
            warn!(
                org_id,
                feature_id, value, "Autumn denied the feature; metering fail-open"
            );
        }
    }

    let accepted = enqueue().await?;

    // Usage is recorded only after the WAL commit, through the retrying tracker
    // that batches it. Nothing bills from the request path.
    if org_id != SENTINEL_ORG_ID && value > 0.0 {
        if let Some(tracker) = &state.autumn_tracker {
            tracker.track(org_id, feature_id, value);
        }
    }
    Ok(accepted)
}

/// The 402 Autumn's entitlement check produces for `feature_id`, or `None` when
/// the org may ingest it.
///
/// Rejects when the org has no active subscription or has exhausted a hard-capped
/// allotment. Fails open on any Autumn error (see `AutumnEntitlements::is_allowed`).
/// Inert unless `AUTUMN_SECRET_KEY` is set.
pub(crate) async fn entitlement_rejection(
    state: &AppState,
    org_id: &str,
    // `&'static str` because `entitlement_internal_span` records it as a span
    // field; every caller already has one (`Signal::path()`, the feature consts).
    feature_id: &'static str,
) -> Option<ApiError> {
    let entitlements = state.autumn_entitlements.as_ref()?;
    // Parent for the existing `autumn.check` client span, so a cache miss that
    // blocks on Autumn is visible even when the HTTP call itself is fast.
    let entitlement_span = entitlement_internal_span(feature_id);
    let entitlement_span_handle = entitlement_span.clone();
    let allowed = entitlements
        .is_allowed(org_id, feature_id)
        .instrument(entitlement_span)
        .await;
    entitlement_span_handle.record("maple.billing.allowed", allowed);
    if allowed {
        return None;
    }
    // `debug!`, not `warn!`: this runs once per refused request. The denial is
    // already on the span, and `AutumnEntitlements::post_check` warns with
    // Autumn's answer each time the decision is fetched.
    debug!(
        org_id,
        feature_id, "Ingestion blocked: plan limit reached or no active subscription"
    );
    Some(ApiError::new(
        StatusCode::PAYMENT_REQUIRED,
        "Plan limit reached or no active subscription",
    ))
}

pub(crate) struct InFlightGuard;

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        metrics::request_finished();
    }
}

#[derive(Clone)]
pub(crate) struct OrgInFlightLimiter {
    pub(crate) max_per_org: u64,
    pub(crate) counts: Arc<DashMap<String, Arc<AtomicU64>>>,
    /// The `org_throttled` reason.
    pub(crate) throttle_reason: &'static str,
    /// Only the org-wide limiter owns the per-org in-flight gauge; a route's
    /// limiter writing the same series would overwrite it.
    pub(crate) records_gauge: bool,
}

#[derive(Debug)]
pub(crate) struct OrgInFlightPermit {
    pub(crate) org_id: String,
    pub(crate) counts: Arc<DashMap<String, Arc<AtomicU64>>>,
    pub(crate) counter: Arc<AtomicU64>,
    pub(crate) records_gauge: bool,
}

impl OrgInFlightLimiter {
    pub(crate) fn new(max_per_org: u64) -> Self {
        Self {
            max_per_org,
            counts: Arc::new(DashMap::new()),
            throttle_reason: "in_flight",
            records_gauge: true,
        }
    }

    /// A tighter cap for one route, taken on top of the org-wide one.
    pub(crate) fn for_route(max_per_org: u64, throttle_reason: &'static str) -> Self {
        Self {
            throttle_reason,
            records_gauge: false,
            ..Self::new(max_per_org)
        }
    }

    pub(crate) fn try_acquire(&self, org_id: &str) -> Option<OrgInFlightPermit> {
        let counter = self
            .counts
            .entry(org_id.to_owned())
            .or_insert_with(|| Arc::new(AtomicU64::new(0)))
            .clone();

        loop {
            let current = counter.load(Ordering::Relaxed);
            if current >= self.max_per_org {
                metrics::org_throttled(org_id, self.throttle_reason);
                return None;
            }
            if counter
                .compare_exchange(current, current + 1, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
            {
                if self.records_gauge {
                    metrics::org_requests_in_flight(org_id, current + 1);
                }
                return Some(OrgInFlightPermit {
                    org_id: org_id.to_owned(),
                    counts: Arc::clone(&self.counts),
                    counter,
                    records_gauge: self.records_gauge,
                });
            }
        }
    }
}

impl Drop for OrgInFlightPermit {
    fn drop(&mut self) {
        let current = self.counter.fetch_sub(1, Ordering::AcqRel);
        let next = current.saturating_sub(1);
        if self.records_gauge {
            metrics::org_requests_in_flight(&self.org_id, next);
        }
        if next == 0 {
            self.counts.remove_if(&self.org_id, |_, entry| {
                Arc::ptr_eq(entry, &self.counter)
                    && entry.load(Ordering::Acquire) == 0
                    && Arc::strong_count(entry) == 2
            });
        }
    }
}

/// Public error envelope, matching the shape every other Maple HTTP surface
/// emits (`docs/api-v2.md#errors`).
///
/// The gateway used to answer with a bare `{"error": "<sentence>"}`, so a client
/// had nothing to branch on and no way to tell a retryable queue stall from a
/// permanent server bug. `_tag` is the stable semantic identity (the wire
/// counterpart of an Effect `Schema.TaggedError` tag), `type`/`code` are
/// presentation categories, `title`/`message` are safe copy, and
/// `retryable`/`recovery`/`retry_after_seconds` say what to do next without
/// parsing prose.
#[derive(Serialize)]
pub(crate) struct ErrorBody {
    pub(crate) error: PublicError,
}

#[derive(Serialize)]
pub(crate) struct PublicError {
    #[serde(rename = "_tag")]
    pub(crate) tag: &'static str,
    pub(crate) r#type: &'static str,
    pub(crate) code: &'static str,
    pub(crate) title: &'static str,
    pub(crate) message: String,
    pub(crate) retryable: bool,
    pub(crate) recovery: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) retry_after_seconds: Option<u64>,
}

/// The identity half of an `ApiError`: everything about a failure that is fixed
/// at compile time, so a tag can never drift from its code, copy, or retry
/// semantics. Internal cause strings (WAL paths, upstream bodies, driver
/// messages) are deliberately *not* here — they stay on the span and in the
/// handler's log line, per `docs/api-v2.md#errors`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct FailureKind {
    pub(crate) tag: &'static str,
    pub(crate) code: &'static str,
    pub(crate) title: &'static str,
    pub(crate) recovery: &'static str,
    pub(crate) retryable: bool,
    /// Stable `error.type` span/metric label. The status-derived kinds keep the
    /// existing vocabulary; explicitly named failures narrow it.
    pub(crate) error_kind: &'static str,
    pub(crate) retry_after_seconds: Option<u64>,
}

impl FailureKind {
    /// Generic fallback for the many call sites that only have a status and a
    /// sentence. Named failures below are preferred for anything a client or a
    /// dashboard needs to tell apart.
    pub(crate) fn for_status(status: StatusCode) -> &'static Self {
        match status {
            StatusCode::UNAUTHORIZED => &INGEST_UNAUTHORIZED,
            StatusCode::BAD_REQUEST => &INGEST_BAD_REQUEST,
            StatusCode::NOT_FOUND => &INGEST_NOT_FOUND,
            StatusCode::METHOD_NOT_ALLOWED => &INGEST_METHOD_NOT_ALLOWED,
            StatusCode::PAYMENT_REQUIRED => &INGEST_PLAN_LIMIT_REACHED,
            StatusCode::UNSUPPORTED_MEDIA_TYPE => &INGEST_UNSUPPORTED_MEDIA_TYPE,
            StatusCode::PAYLOAD_TOO_LARGE => &INGEST_PAYLOAD_TOO_LARGE,
            StatusCode::TOO_MANY_REQUESTS => &INGEST_RATE_LIMITED,
            StatusCode::SERVICE_UNAVAILABLE => &INGEST_SERVICE_UNAVAILABLE,
            _ => &INGEST_INTERNAL_ERROR,
        }
    }
}

pub(crate) static INGEST_UNAUTHORIZED: FailureKind = FailureKind {
    tag: "@maple/ingest/Unauthorized",
    code: "ingest_unauthorized",
    title: "Ingest key rejected",
    recovery: "reauthenticate",
    retryable: false,
    error_kind: "auth",
    retry_after_seconds: None,
};

pub(crate) static INGEST_BAD_REQUEST: FailureKind = FailureKind {
    tag: "@maple/ingest/BadRequest",
    code: "ingest_bad_request",
    title: "Malformed ingest request",
    recovery: "fix_request",
    retryable: false,
    error_kind: "bad_request",
    retry_after_seconds: None,
};

pub(crate) static INGEST_NOT_FOUND: FailureKind = FailureKind {
    tag: "@maple/ingest/NotFound",
    code: "ingest_not_found",
    title: "Unknown ingest endpoint",
    recovery: "fix_request",
    retryable: false,
    error_kind: "not_found",
    retry_after_seconds: None,
};

pub(crate) static INGEST_METHOD_NOT_ALLOWED: FailureKind = FailureKind {
    tag: "@maple/ingest/MethodNotAllowed",
    code: "ingest_method_not_allowed",
    title: "HTTP method not allowed",
    recovery: "fix_request",
    retryable: false,
    error_kind: "method_not_allowed",
    retry_after_seconds: None,
};

/// A replay chunk whose body was never a gzip stream. The SDK validates the
/// gzip magic before it posts, so this only ever comes from something else
/// executing the beacon — crawlers rendering the page and tearing it down
/// mid-flush account for ~10k a day. Its own `error_kind` keeps it out of
/// `rejection_loses_data`: refusing it loses no telemetry, so the span stays
/// `Ok` like every other caller-side rejection.
pub(crate) static INGEST_REPLAY_BODY_NOT_GZIP: FailureKind = FailureKind {
    tag: "@maple/ingest/ReplayBodyNotGzip",
    code: "ingest_replay_body_not_gzip",
    title: "Replay chunk is not a gzip stream",
    recovery: "fix_request",
    retryable: false,
    error_kind: "malformed_body",
    retry_after_seconds: None,
};

pub(crate) static INGEST_PLAN_LIMIT_REACHED: FailureKind = FailureKind {
    tag: "@maple/ingest/PlanLimitReached",
    code: "ingest_plan_limit_reached",
    title: "Ingestion blocked by plan limits",
    recovery: "contact_support",
    retryable: false,
    error_kind: "billing",
    retry_after_seconds: None,
};

pub(crate) static INGEST_UNSUPPORTED_MEDIA_TYPE: FailureKind = FailureKind {
    tag: "@maple/ingest/UnsupportedMediaType",
    code: "ingest_unsupported_media_type",
    title: "Unsupported content type",
    recovery: "fix_request",
    retryable: false,
    error_kind: "unsupported_media",
    retry_after_seconds: None,
};

pub(crate) static INGEST_PAYLOAD_TOO_LARGE: FailureKind = FailureKind {
    tag: "@maple/ingest/PayloadTooLarge",
    code: "ingest_payload_too_large",
    title: "Payload too large",
    recovery: "fix_request",
    retryable: false,
    error_kind: "payload_too_large",
    retry_after_seconds: None,
};

/// A request whose rows come to far more than it is metered on, because each
/// repeats a long resource, scope or metric string.
pub(crate) static INGEST_ROW_EXPANSION: FailureKind = FailureKind {
    tag: "@maple/ingest/RowExpansion",
    code: "ingest_row_expansion",
    title: "Batch repeats its shared attributes too many times",
    recovery: "fix_request",
    retryable: false,
    error_kind: "row_expansion",
    retry_after_seconds: None,
};

pub(crate) static INGEST_RATE_LIMITED: FailureKind = FailureKind {
    tag: "@maple/ingest/RateLimited",
    code: "ingest_rate_limited",
    title: "Ingest rate limit reached",
    recovery: "retry",
    retryable: true,
    error_kind: "throttle",
    retry_after_seconds: Some(1),
};

/// A source past its `expires_at`. Checked per request because the
/// positive auth cache can outlive the deadline.
pub(crate) static INGEST_KEY_EXPIRED: FailureKind = FailureKind {
    tag: "@maple/ingest/IngestKeyExpired",
    code: "ingest_key_expired",
    title: "Ingest key expired",
    recovery: "reauthenticate",
    retryable: false,
    error_kind: "auth",
    retry_after_seconds: None,
};

/// A source whose allow-list does not include this signal.
pub(crate) static INGEST_SIGNAL_NOT_ALLOWED: FailureKind = FailureKind {
    tag: "@maple/ingest/SignalNotAllowed",
    code: "ingest_signal_not_allowed",
    title: "Signal not allowed for this ingest key",
    recovery: "fix_request",
    retryable: false,
    error_kind: "forbidden",
    retry_after_seconds: None,
};

/// A source over its requests/second limit. Buckets hold one second
/// of burst, so a token is always back within a second.
pub(crate) static INGEST_KEY_RATE_LIMITED: FailureKind = FailureKind {
    tag: "@maple/ingest/IngestKeyRateLimited",
    code: "ingest_key_rate_limited",
    title: "Ingest key rate limit reached",
    recovery: "retry",
    retryable: true,
    error_kind: "throttle",
    retry_after_seconds: Some(1),
};

pub(crate) static INGEST_SERVICE_UNAVAILABLE: FailureKind = FailureKind {
    tag: "@maple/ingest/ServiceUnavailable",
    code: "ingest_unavailable",
    title: "Ingest gateway unavailable",
    recovery: "retry",
    retryable: true,
    error_kind: "unavailable",
    retry_after_seconds: Some(5),
};

/// The org's ingest rules could not be loaded and none were before. Refused rather
/// than stored unredacted; safe to resend once the rule store answers.
pub(crate) static INGEST_RULES_UNAVAILABLE: FailureKind = FailureKind {
    tag: "@maple/ingest/IngestRulesUnavailable",
    code: "ingest_rules_unavailable",
    title: "Ingest rules unavailable",
    recovery: "retry",
    retryable: true,
    error_kind: "rules_unavailable",
    retry_after_seconds: Some(5),
};

/// The org's own rules need more scanning than one payload may use. Not the sender's fault and
/// its data is lost, so the span is `Error`; smaller batches fit.
pub(crate) static INGEST_RULES_SCAN_BUDGET: FailureKind = FailureKind {
    tag: "@maple/ingest/IngestRulesScanBudget",
    code: "ingest_rules_scan_budget",
    title: "Ingest rules scan budget exceeded",
    recovery: "fix_request",
    retryable: false,
    error_kind: "rules_scan_budget",
    retry_after_seconds: None,
};

pub(crate) static INGEST_INTERNAL_ERROR: FailureKind = FailureKind {
    tag: "@maple/ingest/InternalError",
    code: "ingest_internal_error",
    title: "Ingest gateway error",
    recovery: "contact_support",
    retryable: false,
    error_kind: "error",
    retry_after_seconds: None,
};

/// The request outran `INGEST_REQUEST_TIMEOUT_SECS` and was abandoned.
///
/// 503 rather than 504: nothing upstream timed out, this gateway gave up on its
/// own work. Retryable — the batch was not acknowledged, so resending it is the
/// correct response.
pub(crate) static INGEST_REQUEST_TIMEOUT: FailureKind = FailureKind {
    tag: "@maple/ingest/RequestTimeout",
    code: "ingest_request_timeout",
    title: "Ingest request timed out",
    recovery: "retry",
    retryable: true,
    error_kind: "timeout",
    retry_after_seconds: Some(5),
};

pub(crate) static INGEST_SERVER_OVERLOADED: FailureKind = FailureKind {
    tag: "@maple/ingest/ServerOverloaded",
    code: "ingest_server_overloaded",
    title: "Ingest gateway overloaded",
    recovery: "retry",
    retryable: true,
    error_kind: "overloaded",
    retry_after_seconds: Some(1),
};

/// The per-org byte budget is full: the caller's batch was refused, nothing was
/// written, and the same batch will be accepted once the lane drains.
pub(crate) static INGEST_THROTTLED: FailureKind = FailureKind {
    tag: "@maple/ingest/OrgQueueThrottled",
    code: "ingest_queue_throttled",
    title: "Ingest queue full for this org",
    recovery: "retry",
    retryable: true,
    error_kind: "throttle",
    retry_after_seconds: Some(1),
};

/// An export lane's channel is full — usually a slow downstream target (a
/// customer's own ClickHouse) backing the lane up. Retryable, caller's data
/// untouched, and deliberately *not* an error span (`otel_status_for_rejection`).
pub(crate) static INGEST_BACKPRESSURE: FailureKind = FailureKind {
    tag: "@maple/ingest/ExportLaneBackpressure",
    code: "ingest_export_lane_full",
    title: "Ingest export lane saturated",
    recovery: "retry",
    retryable: true,
    error_kind: "backpressure",
    retry_after_seconds: Some(2),
};

/// The durable queue (WAL) could not take the batch — disk I/O, a full lane
/// file, or a closed writer. Server fault, but the batch is safe to resend.
pub(crate) static INGEST_QUEUE_UNAVAILABLE: FailureKind = FailureKind {
    tag: "@maple/ingest/QueueUnavailable",
    code: "ingest_queue_unavailable",
    title: "Ingest queue unavailable",
    recovery: "retry",
    retryable: true,
    error_kind: "queue_unavailable",
    retry_after_seconds: Some(5),
};

/// A batch whose rows are more than the org's queue (or its WAL lane or channel)
/// could ever hold at once, refused before any of it is written.
pub(crate) static INGEST_ROWS_EXCEED_QUEUE: FailureKind = FailureKind {
    tag: "@maple/ingest/RowsExceedQueue",
    code: "ingest_rows_exceed_queue",
    title: "Batch is larger than the ingest queue can hold",
    recovery: "fix_request",
    retryable: false,
    error_kind: "rows_exceed_queue",
    retry_after_seconds: None,
};

/// The decoded payload could not be encoded for the warehouse. This is a
/// gateway bug or an unrepresentable record, not a transient condition —
/// resending the identical batch fails the same way.
pub(crate) static INGEST_ENCODE_FAILED: FailureKind = FailureKind {
    tag: "@maple/ingest/PayloadEncodeFailed",
    code: "ingest_encode_failed",
    title: "Telemetry could not be encoded for storage",
    recovery: "contact_support",
    retryable: false,
    error_kind: "encode",
    retry_after_seconds: None,
};

/// The upstream collector answered with a 5xx, or its response could not be
/// read. Distinct from a queue failure: nothing about the caller's batch is
/// wrong and the forward is safe to repeat.
pub(crate) static INGEST_COLLECTOR_UNAVAILABLE: FailureKind = FailureKind {
    tag: "@maple/ingest/CollectorUnavailable",
    code: "ingest_collector_unavailable",
    title: "Upstream collector unavailable",
    recovery: "retry",
    retryable: true,
    error_kind: "collector_unavailable",
    retry_after_seconds: Some(5),
};

#[derive(Debug)]
pub(crate) struct ApiError {
    pub(crate) status: StatusCode,
    pub(crate) kind: &'static FailureKind,
    pub(crate) message: String,
    /// Internal cause, kept off the wire. Recorded as the span's reject reason
    /// so a 503 in the dashboard names the underlying I/O failure.
    pub(crate) detail: Option<String>,
}

impl ApiError {
    pub(crate) fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            kind: FailureKind::for_status(status),
            message: message.into(),
            detail: None,
        }
    }

    /// Attach an explicit failure identity, replacing the status-derived one.
    pub(crate) fn tagged(status: StatusCode, kind: &'static FailureKind, message: impl Into<String>) -> Self {
        Self {
            status,
            kind,
            message: message.into(),
            detail: None,
        }
    }

    /// Internal cause for telemetry only — never serialized.
    pub(crate) fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub(crate) fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, message)
    }

    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }

    pub(crate) fn method_not_allowed(message: impl Into<String>) -> Self {
        Self::new(StatusCode::METHOD_NOT_ALLOWED, message)
    }

    pub(crate) fn unsupported_media_type(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, message)
    }

    pub(crate) fn payload_too_large(message: impl Into<String>) -> Self {
        Self::new(StatusCode::PAYLOAD_TOO_LARGE, message)
    }

    pub(crate) fn too_many_requests(message: impl Into<String>) -> Self {
        Self::new(StatusCode::TOO_MANY_REQUESTS, message)
    }

    pub(crate) fn service_unavailable(message: impl Into<String>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, message)
    }

    /// Stable `error.type` label for this error. Reuses the same vocabulary as
    /// `handle_signal_inner` so the native replay/session handlers produce
    /// categorizable spans instead of "Unknown Error".
    pub(crate) fn error_kind(&self) -> &'static str {
        self.kind.error_kind
    }

    /// What `maple.ingest.reject_reason` records: the safe message plus the
    /// internal cause when there is one.
    pub(crate) fn reason(&self) -> String {
        match &self.detail {
            Some(detail) => format!("{}: {detail}", self.message),
            None => self.message.clone(),
        }
    }

    /// This error as the `google.rpc.Status` an OTLP/HTTP client reads, with the
    /// delay of a retryable refusal as `RetryInfo`.
    pub(crate) fn rpc_status(&self) -> RpcStatus {
        // The google.rpc.Code nearest each HTTP status. A client acts on the status.
        let code = match self.status {
            StatusCode::BAD_REQUEST => 3,
            StatusCode::UNAUTHORIZED => 16,
            StatusCode::FORBIDDEN => 7,
            StatusCode::NOT_FOUND => 5,
            StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT => 4,
            StatusCode::PAYMENT_REQUIRED
            | StatusCode::PAYLOAD_TOO_LARGE
            | StatusCode::TOO_MANY_REQUESTS => 8,
            StatusCode::METHOD_NOT_ALLOWED | StatusCode::UNSUPPORTED_MEDIA_TYPE => 12,
            StatusCode::SERVICE_UNAVAILABLE => 14,
            status if status.is_server_error() => 13,
            _ => 2,
        };
        let status = RpcStatus::new(code, self.message.clone());
        match self.kind.retry_after_seconds {
            Some(seconds) => status.with_retry_delay(seconds),
            None => status,
        }
    }

    /// v2 error `type`, the closed status-family vocabulary from
    /// `docs/api-v2.md#errors`.
    pub(crate) fn error_type(&self) -> &'static str {
        match self.status {
            StatusCode::UNAUTHORIZED => "authentication_error",
            StatusCode::PAYMENT_REQUIRED => "payment_error",
            StatusCode::FORBIDDEN => "permission_error",
            StatusCode::NOT_FOUND => "not_found_error",
            StatusCode::CONFLICT => "conflict_error",
            StatusCode::TOO_MANY_REQUESTS => "rate_limit_error",
            status if status.is_server_error() => "api_error",
            _ => "invalid_request_error",
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let retry_after = self.kind.retry_after_seconds;
        let rpc_status = self.rpc_status();
        let body = ErrorBody {
            error: PublicError {
                tag: self.kind.tag,
                r#type: self.error_type(),
                code: self.kind.code,
                title: self.kind.title,
                message: self.message,
                retryable: self.kind.retryable,
                recovery: self.kind.recovery,
                retry_after_seconds: retry_after,
            },
        };
        let mut response = (self.status, axum::Json(body)).into_response();
        // Read by the OTLP paths, which answer with it in place of this envelope.
        response.extensions_mut().insert(rpc_status);
        if let Some(seconds) = retry_after {
            if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
                response.headers_mut().insert(RETRY_AFTER, value);
            }
        }
        response
    }
}

pub(crate) async fn concurrency_limit_middleware(
    State(semaphore): State<Arc<tokio::sync::Semaphore>>,
    request: Request,
    next: Next,
) -> Response {
    if matches!(request.uri().path(), "/health" | "/ready") {
        return next.run(request).await;
    }
    let Ok(_permit) = semaphore.try_acquire_owned() else {
        warn!(
            path = request.uri().path(),
            "Process-wide HTTP concurrency limit reached; shedding request"
        );
        return ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_SERVER_OVERLOADED,
            "Ingest gateway is at capacity; retry shortly",
        )
        .into_response();
    };
    next.run(request).await
}

/// Proof that a request passed org admission, needed to read its body. Only
/// [`admit_org_request`] and its connector variant make one. Dropping it frees the
/// org's in-flight slot, so a handler holds it until it returns.
#[derive(Debug)]
pub(crate) struct OrgAdmission {
    _permit: OrgInFlightPermit,
}

#[cfg(test)]
impl OrgAdmission {
    pub(crate) fn for_test() -> Self {
        let permit = OrgInFlightLimiter::new(1).try_acquire("org_test");
        Self {
            _permit: permit.expect("a new limiter has a free slot"),
        }
    }
}

/// Streams an admitted request's body up to `max_bytes`, reserving received bytes
/// against `decode_memory` as chunks arrive so bursty uploads cannot buffer
/// unbounded heap RAM.
pub(crate) async fn read_body_limited(
    body: axum::body::Body,
    max_bytes: usize,
    decode_memory: &DecodeMemory,
    _admission: &OrgAdmission,
) -> Result<(Bytes, DecodeReservation), ApiError> {
    use http_body_util::BodyExt as _;

    let limited = http_body_util::Limited::new(body, max_bytes);
    let mut stream = std::pin::pin!(limited.into_data_stream());
    let mut reservation = decode_memory.reservation();
    let mut chunks: Vec<Bytes> = Vec::new();
    let mut total_len: usize = 0;

    while let Some(chunk) = futures_util::StreamExt::next(&mut stream).await {
        let chunk = chunk.map_err(|error| {
            if error.is::<http_body_util::LengthLimitError>() {
                ApiError::payload_too_large("Request body too large")
            } else {
                ApiError::bad_request("Failed to read request body").with_detail(error.to_string())
            }
        })?;
        if chunk.is_empty() {
            continue;
        }
        let next_len = total_len
            .checked_add(chunk.len())
            .ok_or_else(|| ApiError::payload_too_large("Request body too large"))?;
        if next_len > max_bytes {
            return Err(ApiError::payload_too_large("Request body too large"));
        }
        if !reservation.try_reserve_to(next_len as u64) {
            return Err(decode_busy());
        }
        total_len = next_len;
        chunks.push(chunk);
    }

    let bytes = match chunks.len() {
        0 => Bytes::new(),
        1 => chunks.into_iter().next().unwrap_or_default(),
        _ => {
            // Reserve the contiguous destination buffer while original chunks are
            // still live, then release the temporary overlap once chunks drop.
            let mut copy_reservation = decode_memory.reservation();
            if !copy_reservation.try_add(total_len as u64) {
                return Err(decode_busy());
            }
            let mut buf = Vec::with_capacity(total_len);
            for chunk in chunks {
                buf.extend_from_slice(&chunk);
            }
            drop(copy_reservation);
            Bytes::from(buf)
        }
    };
    Ok((bytes, reservation))
}

/// What happens to an admitted request's data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum KeyAdmission {
    Ingest,
    /// A paused source: answer with success, store and bill nothing.
    Drop,
}

/// Per-request checks for a source or default public key: expiry, signal allow-list,
/// pause and rate limit, in that order. Admits default private keys unchanged.
/// `signals` is any-of: the key must allow at least one of them.
pub(crate) async fn authorize_source(
    state: &AppState,
    resolved_key: &ResolvedIngestKey,
    signals: &[SourceSignal],
) -> Result<KeyAdmission, ApiError> {
    let Some(source) = &resolved_key.source else {
        // The `MAPLE_TEST` sentinel resolves as a public key; its exports are acked and dropped.
        if matches!(resolved_key.key_type, IngestKeyType::Public)
            && resolved_key.org_id != SENTINEL_ORG_ID
        {
            authorize_public_key(state, resolved_key).await?;
        }
        return Ok(KeyAdmission::Ingest);
    };
    let now_ms = current_time_millis();
    if source.is_expired(now_ms) {
        warn!(key_id = %source.public_id, "Source expired");
        return Err(ApiError::tagged(
            StatusCode::UNAUTHORIZED,
            &INGEST_KEY_EXPIRED,
            "Ingest key expired",
        ));
    }
    if !signals.iter().any(|signal| source.allows(*signal)) {
        let names = signals
            .iter()
            .map(|signal| signal.as_str())
            .collect::<Vec<_>>()
            .join(" or ");
        warn!(
            key_id = %source.public_id,
            signal = names.as_str(),
            "Source denied for signal"
        );
        // A paused source drops what it is sent; a refusal now would surface only after resume.
        if !source.is_paused(now_ms) {
            state.resolver.note_source_rejection(
                resolved_key,
                format!("Sent {names}, which this source does not allow"),
            );
        }
        return Err(ApiError::tagged(
            StatusCode::FORBIDDEN,
            &INGEST_SIGNAL_NOT_ALLOWED,
            format!("This ingest key is not allowed to send {names}"),
        ));
    }
    if source.is_paused(now_ms) {
        let signal = signals.first().map_or("unknown", |signal| signal.as_str());
        metrics::source_paused_drop(&resolved_key.org_id, signal);
        Span::current().record("maple.ingest.reject_reason", "source_paused");
        debug!(key_id = %source.public_id, "Source paused; dropping");
        return Ok(KeyAdmission::Drop);
    }
    if let Some(rps) = source.rate_limit_rps {
        if !state.key_rate_limiter.try_acquire(&source.id, rps).await {
            metrics::org_throttled(&resolved_key.org_id, "key_rate_limit");
            warn!(
                key_id = %source.public_id,
                rate_limit_rps = rps,
                "Source rate limit exceeded"
            );
            state.resolver.note_source_rejection(
                resolved_key,
                format!("Rate limited at {rps} requests per second"),
            );
            return Err(ApiError::tagged(
                StatusCode::TOO_MANY_REQUESTS,
                &INGEST_KEY_RATE_LIMITED,
                format!("Ingest key rate limit of {rps} requests per second exceeded"),
            ));
        }
    }
    Ok(KeyAdmission::Ingest)
}

/// Per-key RPS guard for an org's default public ingest key (`maple_pk_`). Every signal stays
/// allowed: setup snippets hand `maple_pk_` to servers when the viewer cannot read `maple_sk_`.
async fn authorize_public_key(
    state: &AppState,
    resolved_key: &ResolvedIngestKey,
) -> Result<(), ApiError> {
    let Some(rps) = state.config.public_key_rate_limit_rps else {
        return Ok(());
    };
    let bucket_key = format!("public_key:{}", resolved_key.key_id);
    if !state.key_rate_limiter.try_acquire(&bucket_key, rps).await {
        metrics::org_throttled(&resolved_key.org_id, "public_key_rate_limit");
        warn!(
            org_id = %resolved_key.org_id,
            key_id = %resolved_key.key_id,
            rate_limit_rps = rps,
            "Public ingest key rate limit exceeded"
        );
        return Err(ApiError::tagged(
            StatusCode::TOO_MANY_REQUESTS,
            &INGEST_KEY_RATE_LIMITED,
            format!("Public ingest key rate limit of {rps} requests per second exceeded"),
        ));
    }
    Ok(())
}

/// Post-authentication per-org admission shared across HTTP ingest routes:
/// acquires a per-org in-flight concurrency permit and, when `entitlement_feature`
/// is `Some` and the caller is not the public sentinel org, enforces the cached
/// Autumn entitlement check.
///
/// The in-flight permit is acquired before any entitlement lookup so a cache miss
/// cannot bypass per-org concurrency bounds, and is released immediately if the
/// entitlement check denies the request.
pub(crate) async fn admit_org_request(
    state: &AppState,
    org_id: &str,
    entitlement_feature: Option<&'static str>,
) -> Result<OrgAdmission, ApiError> {
    admit_org_request_inner(state, org_id, None, entitlement_feature).await
}

/// Connector-attributed variant of [`admit_org_request`] so per-org throttle
/// warnings retain the offending Cloudflare/GCP `connector_id` or AWS
/// `connection_id`.
pub(crate) async fn admit_org_request_for_connector(
    state: &AppState,
    org_id: &str,
    connector_id: &str,
    entitlement_feature: Option<&'static str>,
) -> Result<OrgAdmission, ApiError> {
    admit_org_request_inner(state, org_id, Some(connector_id), entitlement_feature).await
}

async fn admit_org_request_inner(
    state: &AppState,
    org_id: &str,
    connector_id: Option<&str>,
    entitlement_feature: Option<&'static str>,
) -> Result<OrgAdmission, ApiError> {
    let permit = state
        .org_inflight_limiter
        .try_acquire(org_id)
        .ok_or_else(|| {
            if let Some(connector_id) = connector_id {
                warn!(
                    org_id,
                    connector_id, "Per-org in-flight ingest limit exceeded"
                );
            } else {
                warn!(org_id, "Per-org in-flight ingest limit exceeded");
            }
            ApiError::too_many_requests("Per-org ingest limit exceeded")
        })?;
    if let Some(feature_id) = entitlement_feature {
        if org_id != SENTINEL_ORG_ID {
            if let Some(error) = entitlement_rejection(state, org_id, feature_id).await {
                return Err(error);
            }
        }
    }
    Ok(OrgAdmission { _permit: permit })
}

/// Records accepted byte-based ingest usage across both the delta OTel usage
/// metrics pipeline and the Autumn billing tracker behind a single guard so
/// metered usage and billing never drift.
///
/// Sentinel traffic (`SENTINEL_ORG_ID`) and zero-byte accepts are ignored.
pub(crate) fn record_accepted_usage(
    state: &AppState,
    org_id: &str,
    signal: &'static str,
    accepted_bytes: u64,
    accepted_items: u64,
) {
    if org_id == SENTINEL_ORG_ID || accepted_bytes == 0 {
        return;
    }
    if let Some(usage) = &state.usage_metrics {
        usage.record(org_id, signal, accepted_bytes, accepted_items);
    }
    if let Some(tracker) = &state.autumn_tracker {
        tracker.track(org_id, signal, billable_gb(accepted_bytes));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use axum::http::StatusCode;
    use maple_ingest::usage_metrics::UsageMetrics;
    use opentelemetry_sdk::metrics::SdkMeterProvider;

    use super::{admit_org_request, record_accepted_usage, OrgInFlightLimiter};
    use crate::tests::{
        test_app_state, unique_main_test_dir, with_autumn_denying, with_fake_autumn, FakeKeyStore,
    };
    use crate::SENTINEL_ORG_ID;

    #[tokio::test]
    async fn admit_org_request_enforces_in_flight_saturation_and_releases_on_drop() {
        let queue_dir = unique_main_test_dir("admit-inflight-sat");
        let store = Arc::new(FakeKeyStore::default());
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(5),
        )
        .await;
        state.org_inflight_limiter = OrgInFlightLimiter::new(1);

        let permit = admit_org_request(&state, "org_sat", None)
            .await
            .expect("first request acquires permit");
        let saturated = admit_org_request(&state, "org_sat", None)
            .await
            .expect_err("second concurrent request must be throttled");
        assert_eq!(saturated.status, StatusCode::TOO_MANY_REQUESTS);

        drop(permit);
        let after_drop = admit_org_request(&state, "org_sat", None).await;
        assert!(after_drop.is_ok(), "permit must be released on drop");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn admit_org_request_bypasses_entitlement_for_sentinel_and_rejects_denied_org() {
        let queue_dir = unique_main_test_dir("admit-entitlement");
        let store = Arc::new(FakeKeyStore::default());
        let mut state = with_autumn_denying(
            test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await,
            "org_denied",
        )
        .await;
        state.org_inflight_limiter = OrgInFlightLimiter::new(1);

        let sentinel_permit = admit_org_request(&state, SENTINEL_ORG_ID, Some("logs"))
            .await
            .expect("sentinel org must bypass entitlement gating");
        drop(sentinel_permit);

        let denied = admit_org_request(&state, "org_denied", Some("logs"))
            .await
            .expect_err("denied org must be rejected with 402");
        assert_eq!(denied.status, StatusCode::PAYMENT_REQUIRED);

        // Permit acquired prior to the entitlement check must have been released on 402.
        let retry_without_gate = admit_org_request(&state, "org_denied", None).await;
        assert!(
            retry_without_gate.is_ok(),
            "entitlement rejection must release the per-org in-flight permit"
        );
        drop(retry_without_gate);

        let allowed = admit_org_request(&state, "org_allowed", Some("logs")).await;
        assert!(allowed.is_ok(), "allowed org must be admitted");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn record_accepted_usage_tracks_nonzero_non_sentinel_and_skips_sentinel_or_zero() {
        let queue_dir = unique_main_test_dir("record-accepted-usage");
        let store = Arc::new(FakeKeyStore::default());
        let (mut state, mut autumn_rx) = with_fake_autumn(
            test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await,
        )
        .await;
        state.usage_metrics = Some(Arc::new(UsageMetrics::new(
            SdkMeterProvider::builder().build(),
        )));

        record_accepted_usage(&state, SENTINEL_ORG_ID, "logs", 1_000_000_000, 10);
        record_accepted_usage(&state, "org_zero", "logs", 0, 5);
        record_accepted_usage(&state, "org_usage_ok", "logs", 500_000_000, 42);

        state
            .autumn_tracker
            .as_ref()
            .expect("fake autumn tracker configured")
            .shutdown(Duration::from_secs(5))
            .await;

        let call = autumn_rx
            .try_recv()
            .expect("non-zero non-sentinel usage must be tracked");
        assert_eq!(call.body["customer_id"], "org_usage_ok");
        assert_eq!(call.feature_id(), "logs");
        let tracked = call.tracked_value().expect("tracked value");
        assert!(
            (tracked - 0.5).abs() < 1e-9,
            "expected 0.5 GB, got {tracked}"
        );
        assert!(
            autumn_rx.try_recv().is_err(),
            "sentinel and zero-byte calls must not be sent to Autumn"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }
}
