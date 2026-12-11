// The tonic `#[async_trait]` export handlers nest deep enough that, with the
// `#[hotpath::measure]` futures layered inside them under `--features hotpath`,
// rustc's layout query overflows the default limit of 128.
#![recursion_limit = "256"]

// Under `--features hotpath-alloc`, `#[hotpath::main(allocator = ...)]` installs
// its own counting allocator wrapped around jemalloc, so this static must step
// aside or the two `#[global_allocator]`s collide at link time.
#[cfg(not(feature = "hotpath-alloc"))]
#[global_allocator]
static GLOBAL: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

mod admission;
mod autumn;
mod config;
mod grpc;
mod key_store;
mod resolvers;
mod rules_gateway;
mod self_telemetry;
mod sources;
mod storage_ledger;
mod task_protection;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use admission::{
    admit_org_request, admit_org_request_for_connector, authorize_source,
    concurrency_limit_middleware, entitlement_rejection,
    metered_enqueue, read_body_limited, record_accepted_usage, ApiError, FailureKind,
    InFlightGuard, KeyAdmission, OrgInFlightLimiter, INGEST_BACKPRESSURE,
    INGEST_COLLECTOR_UNAVAILABLE, INGEST_ENCODE_FAILED, INGEST_PAYLOAD_TOO_LARGE,
    INGEST_QUEUE_UNAVAILABLE, INGEST_REPLAY_BODY_NOT_GZIP, INGEST_REQUEST_TIMEOUT,
    INGEST_ROWS_EXCEED_QUEUE, INGEST_ROW_EXPANSION, INGEST_RULES_SCAN_BUDGET,
    INGEST_RULES_UNAVAILABLE, INGEST_SIGNAL_NOT_ALLOWED, INGEST_THROTTLED,
};
use autumn::{AutumnEntitlements, AutumnTracker, BillingOrgResolver};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, MatchedPath, Path, Query, Request, State};
use axum::http::header::{
    HeaderName, AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::DateTime;
use config::{
    batch_was_stored, duration_millis, hash_ingest_key, uses_forward_path_for,
    uses_native_pipeline_for, AppConfig, KeyStoreBackend,
};
use dashmap::DashMap;
use grpc::run_grpc_server;
use key_store::{build_key_store, KeyStore, KeyStoreBillingLookup, OnDenied, RetentionRow};
use maple_ingest::ai_session;
use maple_ingest::audit_trail;
use maple_ingest::aws::CredentialsProvider as AwsCredentialsProvider;
use maple_ingest::aws_metric_stream;
use maple_ingest::cookieless;
use maple_ingest::decode_budget::{self, DecodeMemory, DecodeReservation, OtlpSignal};
use maple_ingest::decompress::{
    gunzip_bounded, gunzip_declared, gunzip_len_bounded, gunzip_members_declared,
    gunzip_members_len_bounded, snappy_declared_len, unsnap_declared,
    GunzipError, SnappyError,
};
use maple_ingest::gcp_logging;
use maple_ingest::gcp_push_auth::GooglePushAuth;
use maple_ingest::host_identity;
use maple_ingest::ingest_rules::{self, IngestSignal, RuleStats};
use maple_ingest::metrics;
use maple_ingest::otel::{
    accept_internal_span, auth_internal_span, decode_internal_span, forward_client_span,
    parse_internal_span, record_stage_error, rejection_loses_data, resolve_config_internal_span,
};
use maple_ingest::otlp_json;
use maple_ingest::profiles;
use maple_ingest::prometheus_remote_write;
use maple_ingest::r2::{replay_object_key, ReplayBlobStore};
use maple_ingest::rpc_status::Status as RpcStatus;
use maple_ingest::retention::{self, RetentionOverrides, RetentionSignal, RetentionStamps};
use maple_ingest::row_budget::{self, ForwardBody, RowEstimate};
use maple_ingest::session_analytics::{
    derive_referrer_host, is_billable_session_start, row_session_id, sanitize_product_event,
    sanitize_session_event, sanitize_session_meta, BillableSessionStarts,
};
use maple_ingest::telemetry::{
    AcceptStats, ClickHouseTargetProvider, EventsStamps, ExportDestination, HttpClient,
    PipelineError, PlannedFailure, RowBatchesError, RowSource, SamplingPolicy, SourceStamps,
    TelemetryPipeline, TelemetrySignal,
};
use maple_ingest::usage_metrics::UsageMetrics;
use maple_ingest::vercel_ai_gateway_drain;
use maple_ingest::vercel_event_drains::{self, EventDrain};
use maple_ingest::vercel_logs;
use maple_ingest::vercel_traces;
use maple_ingest::wal_store::WalSegmentStore;
use moka::future::Cache;
use opentelemetry_proto::tonic::collector::logs::v1::{
    ExportLogsPartialSuccess, ExportLogsServiceRequest, ExportLogsServiceResponse,
};
use opentelemetry_proto::tonic::collector::metrics::v1::{
    ExportMetricsPartialSuccess, ExportMetricsServiceRequest, ExportMetricsServiceResponse,
};
use opentelemetry_proto::tonic::collector::profiles::v1development::{
    ExportProfilesPartialSuccess, ExportProfilesServiceRequest, ExportProfilesServiceResponse,
};
use opentelemetry_proto::tonic::collector::trace::v1::{
    ExportTracePartialSuccess, ExportTraceServiceRequest, ExportTraceServiceResponse,
};
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
use opentelemetry_proto::tonic::resource::v1::Resource;
use prost::Message;
use reqwest::Client;
use resolvers::{
    ingest_key_last_known_cache, ingest_key_refresh_backoff_cache, key_lookup_semaphore,
    key_refresh_semaphore, org_routing_last_known_cache, org_routing_refresh_backoff_cache,
    recent_key_rejections_cache,
    recent_key_uses_cache, source_claims_cache, AttributeMappingResolver, AwsConnectionResolver,
    ClickHouseTargetResolver, CloudflareConnectorResolver, GcpConnectorResolver,
    IngestKeyResolver, NamedSource, OrgRoutingResolver, SamplingPolicyResolver,
    VercelProjectNameResolver, VerifiedClaims, INGEST_KEY_REFRESH_BACKOFF, INGEST_KEY_STALE_GRACE,
    MAX_SOURCE_CLAIMS, ORG_ROUTING_READ_TIMEOUT, VERCEL_PROJECT_NAMES_TTL,
};
use rules_gateway::{IngestRuleResolver, IngestRuleStatsSink};
use self_telemetry::{
    await_shutdown_task, init_metrics, init_org_metrics, init_tracing, init_usage_metrics,
    remaining_shutdown_budget, resolve_deployment_env, shutdown_blocking_with_timeout,
    wait_for_shutdown, BACKGROUND_TASK_SHUTDOWN_TIMEOUT, FINAL_DB_FLUSH_TIMEOUT,
    FINAL_FLUSH_RESERVE, OTEL_SHUTDOWN_TIMEOUT, POST_SHIP_FLUSH_RESERVE, POST_WAL_FLUSH_RESERVE,
    WAL_DRAIN_RESERVE, WAL_SHIP_SHUTDOWN_TIMEOUT,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use sources::{
    OverrideMode, PauseWindow, SourcePolicy, SourceRateLimiter, SourceRef, SourceSignal,
    MAX_PUBLIC_ID_LEN, SOURCE_ID_ATTRIBUTE,
};
use storage_ledger::StorageLedgerSink;
use tower_http::cors::{Any, CorsLayer};
use tracing::{debug, error, info, warn, Instrument, Span};

const INGEST_SOURCE: &str = "maple-ingest-gateway";
const CLOUDFLARE_LOGPUSH_SOURCE: &str = "cloudflare-logpush";

/// Bearer token literal that the maple-onboard skill (and our docs) inline as a
/// placeholder while the user hasn't created a real ingest key yet. The
/// gateway accepts it from anyone, returns 200, and discards the body — so the
/// instrumented app's full bootstrap path can run end-to-end before the user
/// has signed up. See `skills/maple-onboard/SKILL.md`.
const SENTINEL_TOKEN: &str = "MAPLE_TEST";
const SENTINEL_ORG_ID: &str = "sentinel";

/// Fixed input for the startup HMAC fingerprint. Hashing this with the
/// configured `MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY` yields a value that operators
/// can diff against the API's fingerprint to detect env-var drift between the
/// two services. The sentinel must stay byte-identical with the API
/// (`packages/backend/src/platform/credential-tokens.ts`); changing it on one side without the
/// other defeats the comparison.
const HMAC_FINGERPRINT_SENTINEL: &str = "MAPLE_HMAC_FINGERPRINT_V1";

fn is_sentinel_token(token: &str) -> bool {
    token == SENTINEL_TOKEN
}

/// How often per-rule ingest stats are written to `org_ingest_rule_stats`.
const INGEST_RULE_STATS_FLUSH_INTERVAL: Duration = Duration::from_mins(1);

/// How often the bytes each day keeps are written to `ingest_storage_ledger`.
const STORAGE_LEDGER_FLUSH_INTERVAL: Duration = Duration::from_mins(1);

/// The Autumn feature ID that session replay meters as. A `&'static str` for the same
/// reason `Signal::path()` is: it is simultaneously the billing feature, the
/// spend-cap key, and the usage metric's `signal` dimension, and those three must
/// never drift apart.
const BROWSER_SESSIONS_FEATURE_ID: &str = "browser_sessions";

/// The Autumn feature ID product events meter as — one unit per event, whether
/// it arrived on `/v1/events` or as a `type == "custom"` row on
/// `/v1/sessionEvents` (a browser `track()` call is the same product event as a
/// server-side one; only the transport differs).
const PRODUCT_EVENTS_FEATURE_ID: &str = "product_events";

/// The Autumn feature profiles bill as, in GB of decoded OTLP profiles like the byte signals.
const PROFILES_FEATURE_ID: &str = "profiles";

struct AppState {
    config: AppConfig,
    /// The raw `reqwest::Client` in normal builds; the hotpath-instrumented
    /// wrapper (same request API) under `--features hotpath`.
    http_client: HttpClient,
    telemetry_pipeline: Option<TelemetryPipeline>,
    /// Set once the key store has answered a probe. Drives `/ready`; never
    /// `/health` — see the comment on `health()`.
    key_store_ready: Arc<AtomicBool>,
    resolver: IngestKeyResolver,
    org_inflight_limiter: OrgInFlightLimiter,
    /// Memory every request's body is decoded inside; see `decode_otlp_body`.
    decode_memory: DecodeMemory,
    key_rate_limiter: SourceRateLimiter,
    /// GCP pushes only, taken before `org_inflight_limiter`.
    gcp_inflight_limiter: OrgInFlightLimiter,
    sampling_resolver: SamplingPolicyResolver,
    attribute_mapping_resolver: AttributeMappingResolver,
    vercel_project_name_resolver: VercelProjectNameResolver,
    /// Each org's compiled ingest rules; inert unless `INGEST_RULES_ENABLED`.
    ingest_rule_resolver: IngestRuleResolver,
    /// Per-rule counts awaiting the next flush to `org_ingest_rule_stats`.
    ingest_rule_stats: Arc<IngestRuleStatsSink>,
    /// Billed bytes per retention stamp awaiting the next flush to `ingest_storage_ledger`.
    storage_ledger: Arc<StorageLedgerSink>,
    cloudflare_resolver: CloudflareConnectorResolver,
    gcp_resolver: GcpConnectorResolver,
    aws_resolver: AwsConnectionResolver,
    autumn_tracker: Option<AutumnTracker>,
    autumn_entitlements: Option<AutumnEntitlements>,
    /// Per-org ingest volume, on its own delta-temporality provider. Recorded
    /// from the same accepted quantity as the Autumn reservation/fallback so the
    /// warehouse is ground truth for what the gateway metered. `None` when metric
    /// export is skipped (local dev, or a loopback endpoint).
    usage_metrics: Option<Arc<UsageMetrics>>,
    replay_session_budget: ReplaySessionBudget,
    /// `Some` when replay payloads go to R2; `None` keeps them inline in the
    /// `session_replay_events` row. See `AppConfig::replay_blob_store`.
    replay_blob_store: Option<ReplayBlobStore>,
    cookieless: CookielessVisitors,
}

#[derive(Clone)]
struct ResolvedIngestKey {
    org_id: String,
    key_type: IngestKeyType,
    key_id: String,
    // When true, the org has an active BYO Tinybird configuration and its OTLP
    // payloads must be routed to the self-managed collector pool rather than the
    // shared pool. Computed from a LEFT JOIN with `org_clickhouse_settings` at
    // resolve time; cached alongside the rest of the key so the hot path stays
    // branch-free beyond a single boolean check.
    self_managed: bool,
    // Native direct ClickHouse ingest is stricter: the connection is healthy
    // and the applied schema version equals this binary's ClickHouse migration
    // version (SCHEMA_VERSION) — NOT the Tinybird-coupled PROJECT_REVISION, so a
    // Tinybird-only schema change can't silently un-ready a BYO-CH org.
    clickhouse_ready: bool,
    /// Policy of a `maple_src_` key; `None` for default keys and the static store.
    source: Option<Arc<SourcePolicy>>,
    /// Stamped when no token source applies: the org's default source for its
    /// public/private keys, or a connector's integration source.
    default_source: Option<SourceRef>,
    /// The org's retention overrides, for a source a request names on a resource.
    org_retention: RetentionOverrides,
    /// What rows of this key's own source are stamped with, per signal.
    retention: RetentionStamps,
}

impl ResolvedIngestKey {
    /// The `sources.id` this request counts against: its token source, else the default.
    fn source_row_id(&self) -> Option<&str> {
        self.source
            .as_ref()
            .map(|source| source.id.as_str())
            .or_else(|| {
                self.default_source
                    .as_ref()
                    .map(|source| source.id.as_str())
            })
    }

    /// The `src_` id stamped when the sender names no verified source of its own.
    fn source_public_id(&self) -> Option<&str> {
        self.source
            .as_ref()
            .map(|source| source.public_id.as_str())
            .or_else(|| {
                self.default_source
                    .as_ref()
                    .map(|source| source.public_id.as_str())
            })
    }

    /// Default public/private key traffic may name its own source on OTLP resource
    /// attributes; a token never can. Public keys remain allowed here while Maple's
    /// internal pollers and scrapers still authenticate with `keys.publicKey`.
    fn accepts_source_claims(&self) -> bool {
        self.source.is_none()
            && matches!(
                self.key_type,
                IngestKeyType::Public | IngestKeyType::Private
            )
    }

    /// Only default private keys may claim a source via the `x-maple-source-id`
    /// header (used exclusively by Maple-provisioned Vercel drains).
    fn accepts_header_source_claims(&self) -> bool {
        self.source.is_none() && matches!(self.key_type, IngestKeyType::Private)
    }
}

#[derive(Clone)]
struct ResolvedCloudflareConnector {
    connector_id: String,
    org_id: String,
    service_name: String,
    zone_name: String,
    dataset: String,
    secret_key_id: String,
    // Mirrors ResolvedIngestKey.self_managed so Cloudflare Logpush payloads route
    // to the self-managed pool when the owning org has BYO Tinybird active.
    self_managed: bool,
    clickhouse_ready: bool,
    source: Option<SourceRef>,
    /// A paused source's batches are acked and dropped.
    source_pause: PauseWindow,
    retention: RetentionRow,
}

struct ResolvedGcpConnector {
    /// False once the org turns log forwarding off; the sink may still push.
    logs_enabled: bool,
    /// A signed push to a connector no setup run has reported on: one set up
    /// with Terraform, which sends no report. The push itself proves the sink,
    /// topic and subscription are in place.
    confirms_log_forwarding: bool,
    /// The integration source's pause window: a paused source's entries are acked and dropped.
    source_pause: PauseWindow,
    key: ResolvedIngestKey,
}

struct ResolvedAwsConnection {
    /// The integration source's pause window: a paused source's deliveries are acked and dropped.
    source_pause: PauseWindow,
    key: ResolvedIngestKey,
}

/// What an acked Firehose delivery did.
enum AwsStreamOutcome {
    Accepted {
        item_count: usize,
    },
    /// The body or a record can never decode, so a retry is pointless.
    Undecodable,
    /// The connection's integration source is paused.
    SourcePaused,
}

/// What an accepted Cloudflare Logpush request did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LogpushOutcome {
    Accepted,
    /// Cloudflare's destination-validation ping when the job is created.
    Validation,
    /// The connector's source is paused: acked, nothing stored or billed.
    SourcePaused,
    /// The downstream collector refused the batch with a 4xx in forward-only mode:
    /// relayed without marking the connector healthy or billing.
    Rejected,
}

/// What an acked GCP push did.
enum GcpPushOutcome {
    Accepted,
    /// The body can never parse, so redelivering it is pointless.
    NotALogEntry,
    /// The connector has log forwarding turned off.
    LogsDisabled,
    /// A setup script run saying what it applied: recorded on the connector,
    /// not a log.
    SetupReport,
    /// The connector's integration source is paused.
    SourcePaused,
    /// The org's ingest rules need more scanning than one entry may use; redelivery would too.
    RulesScanBudget,
    /// An audit log entry, stored in the audit trail instead of the logs.
    AuditEvent,
}

#[derive(Clone, Copy)]
enum IngestKeyType {
    Public,
    Private,
    Connector,
    Source,
}

impl IngestKeyType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Private => "private",
            Self::Connector => "connector",
            Self::Source => "source",
        }
    }
}

#[derive(Clone, Copy)]
enum Signal {
    Traces,
    Logs,
    Metrics,
}

impl Signal {
    fn path(self) -> &'static str {
        match self {
            Self::Traces => "traces",
            Self::Logs => "logs",
            Self::Metrics => "metrics",
        }
    }

    fn source_signal(self) -> SourceSignal {
        match self {
            Self::Traces => SourceSignal::Traces,
            Self::Logs => SourceSignal::Logs,
            Self::Metrics => SourceSignal::Metrics,
        }
    }

    fn ingest_signal(self) -> IngestSignal {
        match self {
            Self::Traces => IngestSignal::Traces,
            Self::Logs => IngestSignal::Logs,
            Self::Metrics => IngestSignal::Metrics,
        }
    }

    fn export_kind(self) -> ExportKind {
        match self {
            Self::Traces => ExportKind::Traces,
            Self::Logs => ExportKind::Logs,
            Self::Metrics => ExportKind::Metrics,
        }
    }

    fn otlp_signal(self) -> OtlpSignal {
        match self {
            Self::Traces => OtlpSignal::Traces,
            Self::Logs => OtlpSignal::Logs,
            Self::Metrics => OtlpSignal::Metrics,
        }
    }
}

/// What a request body holds: an OTLP export, or a sender's own format that is
/// mapped onto OTLP.
#[derive(Clone, Copy)]
enum Ingress {
    Otlp(Signal),
    VercelLogDrain,
    VercelAiGatewayDrain,
    VercelEventDrain(EventDrain),
    /// Prometheus remote write 1.0, mapped to OTLP metrics.
    PrometheusRemoteWrite,
}

impl Ingress {
    fn signal(self) -> Signal {
        match self {
            Self::Otlp(signal) => signal,
            Self::PrometheusRemoteWrite => Signal::Metrics,
            Self::VercelLogDrain | Self::VercelEventDrain(_) => Signal::Logs,
            Self::VercelAiGatewayDrain => Signal::Traces,
        }
    }

    fn route(self) -> String {
        match self {
            Self::Otlp(signal) => format!("/v1/{}", signal.path()),
            Self::VercelLogDrain => "/v1/logpush/vercel".to_owned(),
            Self::VercelAiGatewayDrain => "/v1/vercel/ai-gateway".to_owned(),
            Self::VercelEventDrain(drain) => drain.route().to_owned(),
            Self::PrometheusRemoteWrite => prometheus_remote_write::ROUTE.to_owned(),
        }
    }

    /// Server-only push endpoints (Prometheus remote write and Maple-provisioned Vercel
    /// drains) refuse `maple_pk_` keys so a key copied from a browser bundle cannot
    /// impersonate server infrastructure or drains.
    fn reject_public_key(self, resolved_key: &ResolvedIngestKey) -> Result<(), (ApiError, &'static str)> {
        if !matches!(resolved_key.key_type, IngestKeyType::Public) {
            return Ok(());
        }
        let message = match self {
            Self::Otlp(_) => return Ok(()),
            Self::PrometheusRemoteWrite => {
                "Public ingest keys are not allowed on Prometheus remote write; use a private ingest key or source token"
            }
            Self::VercelLogDrain | Self::VercelAiGatewayDrain | Self::VercelEventDrain(_) => {
                "Public ingest keys are not allowed on Vercel drain endpoints; use a private ingest key"
            }
        };
        warn!(
            org_id = resolved_key.org_id.as_str(),
            route = %self.route(),
            "Public ingest key rejected on server-only endpoint"
        );
        let error = ApiError::tagged(StatusCode::FORBIDDEN, &INGEST_SIGNAL_NOT_ALLOWED, message);
        let error_kind = error.error_kind();
        Err((error, error_kind))
    }
}

enum DecodedPayload {
    Traces(ExportTraceServiceRequest),
    Logs(ExportLogsServiceRequest),
    Metrics(ExportMetricsServiceRequest),
}

impl DecodedPayload {
    fn signal(&self) -> Signal {
        match self {
            Self::Traces(_) => Signal::Traces,
            Self::Logs(_) => Signal::Logs,
            Self::Metrics(_) => Signal::Metrics,
        }
    }

    fn encoded_len(&self) -> usize {
        match self {
            Self::Traces(request) => request.encoded_len(),
            Self::Logs(request) => request.encoded_len(),
            Self::Metrics(request) => request.encoded_len(),
        }
    }

    fn resource_count(&self) -> usize {
        match self {
            Self::Traces(request) => request.resource_spans.len(),
            Self::Logs(request) => request.resource_logs.len(),
            Self::Metrics(request) => request.resource_metrics.len(),
        }
    }

    /// The retention policy the payload's rows are kept under.
    const fn retention_signal(&self) -> RetentionSignal {
        match self {
            Self::Traces(_) => RetentionSignal::Traces,
            Self::Logs(_) => RetentionSignal::Logs,
            Self::Metrics(_) => RetentionSignal::Metrics,
        }
    }

    /// Orders the resources by the period their rows are stored for, each period's
    /// in the order they came, so one period's rows are planned as one run.
    fn group_by_stamp(&mut self, stamps: SourceStamps<'_>) {
        match self {
            Self::Traces(request) => request
                .resource_spans
                .sort_by_key(|resource| stamps.of(resource.resource.as_ref())),
            Self::Logs(request) => request
                .resource_logs
                .sort_by_key(|resource| stamps.of(resource.resource.as_ref())),
            Self::Metrics(request) => request
                .resource_metrics
                .sort_by_key(|resource| stamps.of(resource.resource.as_ref())),
        }
    }

    /// The items of each resource with the period they are stored for, to split billed bytes by.
    fn stamp_shares(&self, stamps: SourceStamps<'_>) -> Vec<(u16, usize)> {
        if stamps.is_uniform() {
            return vec![(stamps.of(None), 1)];
        }
        match self {
            Self::Traces(request) => request
                .resource_spans
                .iter()
                .map(|resource| {
                    let items: usize = resource.scope_spans.iter().map(|scope| scope.spans.len()).sum();
                    (stamps.of(resource.resource.as_ref()), items)
                })
                .collect(),
            Self::Logs(request) => request
                .resource_logs
                .iter()
                .map(|resource| {
                    let items: usize = resource.scope_logs.iter().map(|scope| scope.log_records.len()).sum();
                    (stamps.of(resource.resource.as_ref()), items)
                })
                .collect(),
            Self::Metrics(request) => request
                .resource_metrics
                .iter()
                .map(|resource| {
                    let items: usize = resource.scope_metrics.iter().map(|scope| scope.metrics.len()).sum();
                    (stamps.of(resource.resource.as_ref()), items)
                })
                .collect(),
        }
    }

    fn item_count(&self) -> usize {
        match self {
            Self::Traces(request) => count_trace_items(request),
            Self::Logs(request) => count_log_items(request),
            Self::Metrics(request) => count_metric_items(request),
        }
    }

    /// The rows this payload would be stored as, unsampled: what a collector it is
    /// forwarded to writes.
    fn rows(&self, org_id: &str) -> RowEstimate {
        match self {
            Self::Traces(request) => {
                row_budget::trace_rows(org_id, request, &SamplingPolicy::default(), &[])
            }
            Self::Logs(request) => row_budget::log_rows(request),
            Self::Metrics(request) => row_budget::metric_rows(request),
        }
    }

    /// The body this payload is forwarded as, costed so it is reserved before it is built.
    fn forward_body(
        &self,
        payload_format: PayloadFormat,
        gzip: bool,
    ) -> Result<ForwardBody, ApiError> {
        let json = matches!(payload_format, PayloadFormat::Json);
        match self {
            Self::Traces(request) => ForwardBody::of(request, json, gzip),
            Self::Logs(request) => ForwardBody::of(request, json, gzip),
            Self::Metrics(request) => ForwardBody::of(request, json, gzip),
        }
        .map_err(|_| self.serialize_failed())
    }

    fn encode(&self, body: &ForwardBody) -> Result<Vec<u8>, ApiError> {
        match self {
            Self::Traces(request) => body.build(request),
            Self::Logs(request) => body.build(request),
            Self::Metrics(request) => body.build(request),
        }
        .map_err(|_| self.serialize_failed())
    }

    fn serialize_failed(&self) -> ApiError {
        ApiError::service_unavailable(format!(
            "Failed to serialize {} payload",
            self.signal().path()
        ))
    }
}

/// Abandon a request that has outrun `timeout` and answer 503.
///
/// Without this the gateway had no deadline anywhere on the accept path, so
/// saturation did not surface as errors at all: requests queued on the WAL
/// append and sat there. p95 went to tens of seconds while every per-route error
/// rate stayed flat near zero, because a hung request is not a failed one. The
/// per-org in-flight cap, the only limiter that fires under this, is a
/// concurrency bound with no time bound, so its permits were held for the whole
/// stall rather than turning anything away.
///
/// Dropping the handler future is what makes this shed rather than merely
/// report: the WAL append it was waiting on is abandoned and
/// `OrgBytesReservation` returns the bytes it had reserved. The `spawn_blocking`
/// already in flight is not cancellable and still completes its write; that
/// frame is simply never sent to its lane, and the lane's cursor passes over it.

async fn request_timeout_middleware(
    State(timeout): State<Duration>,
    request: Request,
    next: Next,
) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    // The metric gets the matched route pattern, not the raw path: the logpush
    // routes carry a path parameter (`/v1/logpush/gcp/{connector_id}`), and
    // labelling by raw path would add a metric series per connector. This
    // layer sits on the `Router`, so routing has already run and the extension is
    // populated; "unknown" only appears if that ever stops being true.
    let matched_path = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("unknown", MatchedPath::as_str)
        .to_owned();
    let Ok(response) = tokio::time::timeout(timeout, next.run(request)).await else {
        metrics::request_timed_out(&matched_path);
        warn!(
            %method,
            path,
            timeout_secs = timeout.as_secs(),
            "Abandoning ingest request that exceeded the gateway timeout"
        );
        return ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_REQUEST_TIMEOUT,
            "Ingest gateway timed out while accepting this request",
        )
        .into_response();
    };
    response
}

/// OTEL span status (`otel.status_code`) for a rejected request.
///
/// 5xx is always `Error` (server fault). Below that, see `rejection_loses_data`:
/// a rejection that drops the caller's telemetry is an `Error`, a rejection of
/// the caller itself is not.
fn otel_status_for_rejection(status: u16, error_kind: &str) -> &'static str {
    if status >= 500 || rejection_loses_data(error_kind) {
        "Error"
    } else {
        "Ok"
    }
}

/// Record why a request was rejected, on the server span.
///
/// `otel.status_description` cannot be the sole carrier: it resolves to
/// `Status::error(reason)`, and the SDK keeps only the winner of `Ok > Error >
/// Unset` — so on a rejection left deliberately `Ok`, the description is dropped
/// and the span records *that* a request was refused but never *why*. The reason
/// therefore always gets its own attribute, and the description is additionally
/// written where an `Error` status will keep it. Counterpart of
/// `record_stage_error` for the stage spans.
fn record_rejection_reason(span: &Span, status: u16, error_kind: &str, reason: &str) {
    span.record("maple.ingest.reject_reason", reason);
    if otel_status_for_rejection(status, error_kind) == "Error" {
        span.record("otel.status_description", reason);
    } else {
        span.record("otel.status_code", "Ok");
    }
}

/// Map a telemetry pipeline rejection to the client-facing HTTP error.
///
/// Transient queue conditions (`Throttled` = per-org byte cap, `Backpressure` =
/// lane channel full) are retryable and surface as **429** — via
/// `otel_status_for_rejection` these become `Ok` spans, so a customer's slow
/// BYO-ClickHouse target (which backs the lane up) does not flood our error
/// dashboards as "Unknown Error" 503s. A backend failure worth resending
/// (`QueueUnavailable` = WAL I/O) stays **503**. `Encode` is permanent, so it is a
/// **400** an exporter does not retry, and still an `Error` span.
///
/// Single source of truth for both the OTLP signal path and the session-replay
/// handlers, which previously diverged (the replay paths blanket-mapped every
/// variant to 503).
fn api_error_from_pipeline(error: &PipelineError) -> ApiError {
    match error {
        PipelineError::Throttled(detail) => ApiError::tagged(
            StatusCode::TOO_MANY_REQUESTS,
            &INGEST_THROTTLED,
            "This org's ingest queue is at capacity. No data was written; resend this batch after the suggested delay.",
        )
        .with_detail(*detail),
        PipelineError::Backpressure(detail) => ApiError::tagged(
            StatusCode::TOO_MANY_REQUESTS,
            &INGEST_BACKPRESSURE,
            "The export lane for this org is saturated. No data was written; resend this batch after the suggested delay.",
        )
        .with_detail(*detail),
        PipelineError::QueueUnavailable(detail) => ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_QUEUE_UNAVAILABLE,
            "Maple could not durably queue this batch. No data was written; resend it after the suggested delay.",
        )
        .with_detail(detail.clone()),
        // 400, not 503: an exporter resends a 503, and the part already written is stored again.
        PipelineError::Encode(detail) => ApiError::tagged(
            StatusCode::BAD_REQUEST,
            &INGEST_ENCODE_FAILED,
            "Maple could not encode this batch for storage. Resending the same payload will fail again. Contact support with this request's trace id.",
        )
        .with_detail(detail.clone()),
        PipelineError::TooLarge(detail) => ApiError::tagged(
            StatusCode::PAYLOAD_TOO_LARGE,
            &INGEST_ROWS_EXCEED_QUEUE,
            "This batch's stored rows are larger than the ingest queue can hold at once. No data was written; send it in smaller batches.",
        )
        .with_detail(detail.clone()),
    }
}

/// A forward to the upstream collector could not be completed. `message` is the
/// safe, caller-facing sentence; `detail` is the internal cause, which stays on
/// the span and out of the response body.
fn collector_unavailable(message: &'static str, detail: impl Into<String>) -> ApiError {
    ApiError::tagged(
        StatusCode::SERVICE_UNAVAILABLE,
        &INGEST_COLLECTOR_UNAVAILABLE,
        message,
    )
    .with_detail(detail)
}

#[tokio::main]
#[hotpath::main(allocator = tikv_jemallocator::Jemalloc)]
#[expect(
    clippy::too_many_lines,
    reason = "process wiring, in start-up order: config, telemetry, state, router, serve, shutdown"
)]
async fn main() {
    drop(dotenvy::dotenv());
    // No-op unless `--features hotpath`: exports tokio runtime metrics (workers,
    // park/unpark, queue depth) into the profiler report alongside function timings.
    hotpath::tokio_runtime!();

    let config = match AppConfig::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("Configuration error: {error}");
            std::process::exit(1);
        }
    };

    // One UUID per process, shared by the trace and metric resources so both
    // signals attribute to the same `service.instance.id`.
    let service_instance_id = uuid::Uuid::new_v4().to_string();
    let host_attributes = host_identity::detect(&config.tinybird.queue_dir).await;
    let telemetry_providers = init_tracing(&config, &service_instance_id, &host_attributes);
    let meter_provider = init_metrics(&config, &service_instance_id, &host_attributes);
    let org_meter_provider = init_org_metrics(&config, &service_instance_id, &host_attributes);
    let usage_metrics =
        init_usage_metrics(&config, &service_instance_id, &host_attributes).map(Arc::new);

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let shutdown_started: Arc<std::sync::Mutex<Option<Instant>>> =
        Arc::new(std::sync::Mutex::new(None));
    {
        let shutdown_tx = shutdown_tx.clone();
        let shutdown_started = Arc::clone(&shutdown_started);
        tokio::spawn(async move {
            shutdown_signal().await;
            if let Ok(mut guard) = shutdown_started.lock() {
                guard.get_or_insert_with(Instant::now);
            }
            drop(shutdown_tx.send(true));
        });
    }

    let http_client = match Client::builder()
        .timeout(config.forward_timeout)
        .pool_max_idle_per_host(256)
        .pool_idle_timeout(Duration::from_secs(30))
        .http2_keep_alive_interval(Duration::from_secs(20))
        .http2_keep_alive_timeout(Duration::from_secs(5))
        .build()
    {
        // `http!` is identity unless `--features hotpath`, where it reports
        // per-endpoint request counts/latency/errors (Tinybird, ClickHouse,
        // the forward collector, Autumn, R2 — all outbound calls share this pool).
        Ok(client) => hotpath::http!(client, label = "outbound"),
        Err(error) => {
            eprintln!("HTTP client init error: {error}");
            std::process::exit(1);
        }
    };

    // The API service writes ingest-key rows to PlanetScale Postgres, so ingest
    // reads them from the same place. We probe at boot, but only config errors
    // (a malformed URL) are fatal — an unreachable database boots DEGRADED and
    // retries in the background. Deploy-time validation lives on `/ready`, not on
    // process exit, so a bad deploy never goes ready while a transient database
    // fault can no longer kill a healthy running fleet.
    let key_store_ready = Arc::new(AtomicBool::new(false));
    let (store, key_store_reprobe) = match build_key_store(
        &config,
        Arc::clone(&key_store_ready),
        shutdown_rx.clone(),
    )
    .await
    {
        Ok(built) => built,
        Err(error) => {
            eprintln!("Key store init error: {error}");
            std::process::exit(1);
        }
    };

    // The Postgres key store resolves BYO-ClickHouse export targets from
    // org_clickhouse_settings (the Static backend has no DB to resolve from).
    // This must stay in lockstep with routing: `fetch_org_routing` marks orgs
    // clickhouse_ready and sends frames down the ClickHouse path, so the export
    // worker needs a target provider for the same backend or it would drop every
    // batch with "no ready target resolved".
    let direct_clickhouse_possible =
        matches!(config.key_store_backend, KeyStoreBackend::Postgres { .. });
    let clickhouse_target_provider: Option<Arc<dyn ClickHouseTargetProvider>> =
        if direct_clickhouse_possible {
            Some(Arc::new(ClickHouseTargetResolver::new(
                Arc::clone(&store),
                config.clickhouse_secret_keyring.clone(),
                10_000,
            )) as Arc<dyn ClickHouseTargetProvider>)
        } else {
            None
        };

    // Credentials come from the ECS task role unless the deployment supplies a
    // key pair — the same choice the replay bucket makes, except that on ECS the
    // role is the default rather than the exception.
    let wal_segment_store = config.wal_store.as_ref().and_then(|settings| {
        let credentials = match (&settings.access_key_id, &settings.secret_access_key) {
            (Some(key), Some(secret)) => Some(AwsCredentialsProvider::from_static(
                key.clone(),
                secret.clone(),
            )),
            _ => AwsCredentialsProvider::from_ecs_environment(http_client.clone()),
        };
        let Some(credentials) = credentials else {
            warn!(
                bucket = settings.store.bucket,
                "INGEST_WAL_S3_BUCKET is set but no credentials are available; the WAL stays local-only"
            );
            return None;
        };
        info!(
            bucket = settings.store.bucket,
            prefix = settings.store.prefix,
            "WAL segments will be shipped to the durability object store"
        );
        Some(Arc::new(WalSegmentStore::new(
            http_client.clone(),
            &settings.store,
            Arc::new(credentials),
        )))
    });

    let telemetry_pipeline = if config.write_mode.uses_tinybird() || direct_clickhouse_possible {
        match TelemetryPipeline::new_with_object_store(
            config.tinybird.clone(),
            http_client.clone(),
            clickhouse_target_provider,
            config.write_mode.uses_tinybird(),
            wal_segment_store,
        )
        .await
        {
            Ok(pipeline) => Some(pipeline),
            Err(error) => {
                eprintln!("Telemetry pipeline init error: {error}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    // Handle kept out of AppState for the post-shutdown WAL drain, plus the
    // scale-in protection loop (a no-op off ECS — see `task_protection`).
    let drain_pipeline = telemetry_pipeline.clone();
    let drain_deadline = Duration::from_secs(config.shutdown_drain_secs);
    if let Some(pipeline) = telemetry_pipeline.clone() {
        task_protection::spawn(pipeline);
    }

    // Every Autumn call bills the org's billing parent when it has one.
    let billing_orgs = BillingOrgResolver::new(
        Arc::new(KeyStoreBillingLookup(Arc::clone(&store))),
        BILLING_ORG_CACHE_TTL,
    );

    let autumn_tracker = config.autumn_secret_key.as_ref().map(|key| {
        AutumnTracker::spawn(
            key.clone(),
            &config.autumn_api_url,
            config.autumn_flush_interval_secs,
            billing_orgs.clone(),
        )
    });

    let shutdown_tracker = autumn_tracker.clone();

    // A configured Autumn account is the billing authority. Native balance
    // checks and customer controls must not be bypassable by a second flag.
    let autumn_entitlements = config.autumn_secret_key.as_ref().map(|key| {
        AutumnEntitlements::new(
            http_client.clone(),
            key.clone(),
            &config.autumn_api_url,
            config.autumn_allow_ttl_secs,
            config.autumn_deny_ttl_secs,
            billing_orgs.clone(),
        )
    });

    let ingest_key_cache_ttl = Duration::from_secs(config.ingest_key_cache_ttl_secs);
    let ingest_key_cache = Cache::builder()
        .time_to_live(ingest_key_cache_ttl)
        .max_capacity(10_000)
        .build();
    let ingest_key_last_known =
        ingest_key_last_known_cache(ingest_key_cache_ttl.saturating_add(INGEST_KEY_STALE_GRACE));
    let ingest_key_refresh_backoff = ingest_key_refresh_backoff_cache(INGEST_KEY_REFRESH_BACKOFF);
    // Short TTL so a freshly created key starts working within seconds even
    // after the SDK raced ahead of provisioning.
    let ingest_key_negative_cache = Cache::builder()
        .time_to_live(Duration::from_secs(30))
        .max_capacity(10_000)
        .build();

    let org_routing_cache = Cache::builder()
        .time_to_live(Duration::from_secs(config.org_routing_cache_ttl_secs))
        .max_capacity(10_000)
        .build();
    let sampling_policy_cache = Cache::builder()
        .time_to_live(Duration::from_secs(30))
        .max_capacity(10_000)
        .build();
    let attribute_mapping_cache = Cache::builder()
        .time_to_live(Duration::from_secs(30))
        .max_capacity(10_000)
        .build();

    let org_routing_resolver = Arc::new(OrgRoutingResolver {
        store: Arc::clone(&store),
        cache: org_routing_cache,
        last_known: org_routing_last_known_cache(),
        refresh_backoff: org_routing_refresh_backoff_cache(),
        read_timeout: ORG_ROUTING_READ_TIMEOUT,
    });

    // Rule stats go to Postgres every minute; the static store's write is a no-op.
    let ingest_rule_stats = Arc::new(IngestRuleStatsSink::default());
    let ingest_rules_enabled = config.ingest_rules_enabled;
    let rules_flusher = ingest_rules_enabled.then(|| {
        let mut stop = shutdown_rx.clone();
        let stats = Arc::clone(&ingest_rule_stats);
        let stats_store = Arc::clone(&store);
        tokio::spawn(async move {
            tokio::select! {
                () = wait_for_shutdown(&mut stop) => {}
                () = rules_gateway::run_stats_flusher(
                    stats,
                    stats_store,
                    INGEST_RULE_STATS_FLUSH_INTERVAL,
                ) => {}
            }
        })
    });
    let stats_store = Arc::clone(&store);

    // Storage is billed from the ledger, so it is written only where ingest is billed.
    let storage_ledger = Arc::new(StorageLedgerSink::default());
    let storage_ledger_enabled = autumn_tracker.is_some();
    let ledger_flusher = storage_ledger_enabled.then(|| {
        tokio::spawn(storage_ledger::run_ledger_flusher(
            Arc::clone(&storage_ledger),
            Arc::clone(&store),
            STORAGE_LEDGER_FLUSH_INTERVAL,
            shutdown_rx.clone(),
        ))
    });

    // Same pooled client as every other outbound call; `http_client` itself is
    // moved into the state below.
    let http_client_for_blobs = http_client.clone();
    let require_https_audience = resolve_deployment_env() != "development";

    let state = Arc::new(AppState {
        key_store_ready: Arc::clone(&key_store_ready),
        resolver: IngestKeyResolver {
            store: Arc::clone(&store),
            lookup_hmac_key: config.lookup_hmac_key.clone(),
            cache: ingest_key_cache,
            last_known: ingest_key_last_known,
            refresh_backoff: ingest_key_refresh_backoff,
            negative_cache: ingest_key_negative_cache,
            routing: Arc::clone(&org_routing_resolver),
            recent_key_uses: recent_key_uses_cache(),
            recent_key_rejections: recent_key_rejections_cache(),
            in_flight_key_uses: Arc::new(DashMap::new()),
            in_flight_key_rejections: Arc::new(DashMap::new()),
            lookup_semaphore: key_lookup_semaphore(),
            refresh_lookup_semaphore: key_refresh_semaphore(),
            source_claims: source_claims_cache(Duration::from_secs(
                config.ingest_key_cache_ttl_secs,
            )),
            blocked_keys: Arc::clone(&config.blocked_ingest_keys),
        },
        org_inflight_limiter: OrgInFlightLimiter::new(config.org_max_in_flight),
        decode_memory: DecodeMemory::new(config.decode_memory_bytes),
        key_rate_limiter: SourceRateLimiter::new(config.rate_limit_fleet_size),
        gcp_inflight_limiter: OrgInFlightLimiter::for_route(
            config.gcp_org_max_in_flight,
            "gcp_in_flight",
        ),
        sampling_resolver: SamplingPolicyResolver {
            store: Arc::clone(&store),
            cache: sampling_policy_cache,
        },
        attribute_mapping_resolver: AttributeMappingResolver {
            store: Arc::clone(&store),
            cache: attribute_mapping_cache,
        },
        vercel_project_name_resolver: VercelProjectNameResolver {
            store: Arc::clone(&store),
            cache: Cache::builder()
                .time_to_live(VERCEL_PROJECT_NAMES_TTL)
                .max_capacity(10_000)
                .build(),
        },
        ingest_rule_resolver: IngestRuleResolver::new(
            Arc::clone(&store),
            config.ingest_rules_enabled,
            Duration::from_secs(config.ingest_rules_cache_ttl_secs),
            10_000,
        ),
        ingest_rule_stats: Arc::clone(&ingest_rule_stats),
        storage_ledger: Arc::clone(&storage_ledger),
        cloudflare_resolver: CloudflareConnectorResolver::new(
            Arc::clone(&store),
            config.lookup_hmac_key.clone(),
            Arc::clone(&org_routing_resolver),
            Duration::from_secs(config.ingest_key_cache_ttl_secs),
        ),
        gcp_resolver: GcpConnectorResolver::new(
            Arc::clone(&store),
            config.lookup_hmac_key.clone(),
            Arc::clone(&org_routing_resolver),
            Duration::from_secs(config.ingest_key_cache_ttl_secs),
            GooglePushAuth::new(http_client.clone()),
        )
        .with_audience_policy(config.public_origin.clone(), require_https_audience),
        aws_resolver: AwsConnectionResolver::new(
            Arc::clone(&store),
            config.lookup_hmac_key.clone(),
            org_routing_resolver,
            Duration::from_secs(config.ingest_key_cache_ttl_secs),
        ),
        telemetry_pipeline,
        http_client,
        config: config.clone(),
        autumn_tracker,
        autumn_entitlements,
        usage_metrics: usage_metrics.clone(),
        replay_session_budget: ReplaySessionBudget::new(config.replay_max_session_bytes),
        replay_blob_store: config.replay_blob_store.as_ref().map(|blob| {
            ReplayBlobStore::new(
                http_client_for_blobs,
                &blob.endpoint,
                blob.bucket.clone(),
                blob.access_key_id.clone(),
                blob.secret_access_key.clone(),
                blob.region.clone(),
                blob.timeout,
            )
        }),
        cookieless: CookielessVisitors::new(Arc::clone(&store)),
    });
    let cookieless_pruner = state.cookieless.spawn_pruner(shutdown_rx.clone());

    let grpc_state = Arc::clone(&state);
    let app = build_http_app(state);

    let listener = match tokio::net::TcpListener::bind(("0.0.0.0", config.port)).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("Failed to bind ingest server: {error}");
            std::process::exit(1);
        }
    };
    let grpc_listener = match config.otlp_grpc_port {
        Some(grpc_port) => match tokio::net::TcpListener::bind(("0.0.0.0", grpc_port)).await {
            Ok(listener) => Some(listener),
            Err(error) => {
                eprintln!("Failed to bind OTLP/gRPC server on port {grpc_port}: {error}");
                std::process::exit(1);
            }
        },
        None => None,
    };

    // First 8 chars of HMAC(lookup_hmac_key, fixed sentinel). One-way, so safe
    // to log — operators can diff this against the API's fingerprint to detect
    // env-var drift between the two services without ever printing the secret.
    let hmac_fingerprint = hash_ingest_key(HMAC_FINGERPRINT_SENTINEL, &config.lookup_hmac_key)
        .map_or_else(
            |_| "<error>".to_owned(),
            |h| h.chars().take(8).collect::<String>(),
        );

    {
        // Emit a single startup span so the dashboard has an authoritative
        // "ingest is alive" signal independent of customer traffic. Lives only
        // for the duration of this block, then gets exported by the batch
        // processor.
        let span = tracing::info_span!(
            "startup",
            otel.kind = "internal",
            "maple.ingest.port" = config.port,
            "maple.ingest.forward_endpoint" = %config.forward_endpoint,
            "maple.ingest.require_tls" = config.require_tls,
            "maple.ingest.hmac_fingerprint" = %hmac_fingerprint,
        );
        let _enter = span.enter();
        info!(
            port = config.port,
            otlp_grpc_port = config.otlp_grpc_port,
            forward_endpoint = %config.forward_endpoint,
            require_tls = config.require_tls,
            max_body_bytes = config.max_request_body_bytes,
            hmac_fingerprint = %hmac_fingerprint,
            "Maple ingest server listening"
        );
    }

    let mut http_shutdown_rx = shutdown_rx.clone();
    let grpc_server = grpc_listener.map(|grpc_listener| {
        let mut grpc_shutdown_rx = shutdown_rx.clone();
        let grpc_shutdown_tx = shutdown_tx.clone();
        tokio::spawn(async move {
            let result = run_grpc_server(grpc_state, grpc_listener, async move {
                wait_for_shutdown(&mut grpc_shutdown_rx).await;
            })
            .await;
            if result.is_err() {
                // Propagate gRPC serve failure so HTTP stops and the process exits non-zero.
                drop(grpc_shutdown_tx.send(true));
            }
            result
        })
    });

    let mut http_shutdown_rx = shutdown_rx.clone();
    let http_server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                wait_for_shutdown(&mut http_shutdown_rx).await;
            })
            .await
    });
    let http_abort = http_server.abort_handle();
    tokio::pin!(http_server);

    let mut main_shutdown_rx = shutdown_rx.clone();
    let serve_result = tokio::select! {
        res = &mut http_server => match res {
            Ok(inner) => inner,
            Err(join_err) => Err(std::io::Error::other(format!(
                "HTTP server task panicked: {join_err}"
            ))),
        },
        () = wait_for_shutdown(&mut main_shutdown_rx) => {
            let origin = shutdown_started
                .lock()
                .ok()
                .map_or_else(Instant::now, |mut guard| {
                    *guard.get_or_insert_with(Instant::now)
                });
            let http_budget = remaining_shutdown_budget(origin, drain_deadline)
                .saturating_sub(WAL_DRAIN_RESERVE + POST_WAL_FLUSH_RESERVE);
            match tokio::time::timeout(http_budget, &mut http_server).await {
                Ok(Ok(inner)) => inner,
                Ok(Err(join_err)) => Err(std::io::Error::other(format!(
                    "HTTP server task panicked: {join_err}"
                ))),
                Err(_) => {
                    http_abort.abort();
                    warn!(
                        timeout_secs = http_budget.as_secs(),
                        "Timed out waiting for HTTP server graceful drain; aborted"
                    );
                    Ok(())
                }
            }
        }
    };

    // Anchor the shared shutdown deadline to the signal timestamp (or now if a
    // server exited early) and broadcast shutdown to every background loop.
    let shutdown_origin = shutdown_started
        .lock()
        .ok()
        .map_or_else(Instant::now, |mut guard| {
            *guard.get_or_insert_with(Instant::now)
        });
    drop(shutdown_tx.send(true));

    // Its exports must land in the WAL before the drain below reads it, while
    // preserving the WAL drain and post-WAL flush reserves.
    let mut grpc_error: Option<String> = None;
    if let Some(grpc_server) = grpc_server {
        let abort_handle = grpc_server.abort_handle();
        let grpc_budget = remaining_shutdown_budget(shutdown_origin, drain_deadline)
            .saturating_sub(WAL_DRAIN_RESERVE + POST_WAL_FLUSH_RESERVE);
        match tokio::time::timeout(grpc_budget, grpc_server).await {
            Ok(Ok(Ok(()))) => {}
            Ok(Ok(Err(error))) => {
                grpc_error = Some(format!("OTLP/gRPC server failed: {error}"));
            }
            Ok(Err(join_error)) => {
                grpc_error = Some(format!("OTLP/gRPC server task panicked: {join_error}"));
            }
            Err(_) => {
                abort_handle.abort();
                warn!("Timed out waiting for OTLP/gRPC server graceful shutdown; aborted");
            }
        }
    }

    // Intake has stopped (graceful shutdown drained in-flight requests), but
    // the WAL sits on ephemeral storage that dies with the task — export what
    // it still holds before exiting, reserving headroom for post-WAL flushes.
    if let Some(pipeline) = drain_pipeline {
        let wal_budget = remaining_shutdown_budget(shutdown_origin, drain_deadline)
            .saturating_sub(POST_WAL_FLUSH_RESERVE);
        let remaining = pipeline.drain_wal(wal_budget).await;
        if remaining == 0 {
            info!("WAL drained clean on shutdown");
        } else {
            warn!(
                remaining_bytes = remaining,
                deadline_secs = wal_budget.as_secs(),
                "Shutdown drain deadline hit with WAL backlog remaining"
            );
        }
        // Even a clean drain runs this: it marks the owner retired, so a
        // successor claims anything left instead of waiting out the staleness
        // window. With a backlog it also seals and ships the tail, which is the
        // difference between "replays if this task's storage survives" (the
        // instance store under `/mnt/wal` is wiped when the host is stopped or
        // replaced) and "replays".
        let ship_budget = remaining_shutdown_budget(shutdown_origin, drain_deadline)
            .saturating_sub(POST_SHIP_FLUSH_RESERVE)
            .min(WAL_SHIP_SHUTDOWN_TIMEOUT);
        match tokio::time::timeout(ship_budget, pipeline.flush_wal_to_object_store()).await {
            Ok(shipped) if shipped > 0 => {
                info!(
                    shipped_bytes = shipped,
                    "Shipped the undrained WAL tail to the object store"
                );
            }
            Ok(_) => {}
            Err(_) => {
                warn!("Timed out shipping WAL tail to object store during shutdown");
            }
        }
    }

    // Before telemetry shuts down, so a "dropped at shutdown" line still ships.
    if let Some(tracker) = &shutdown_tracker {
        let autumn_budget = remaining_shutdown_budget(shutdown_origin, drain_deadline)
            .saturating_sub(FINAL_FLUSH_RESERVE)
            .min(AUTUMN_SHUTDOWN_DEADLINE);
        tracker.shutdown(autumn_budget).await;
    }

    // Wait for background tasks wired to `shutdown_rx` to exit before running
    // the final best-effort flushes so no concurrent flush races with shutdown.
    let task_budget = remaining_shutdown_budget(shutdown_origin, drain_deadline)
        .saturating_sub(FINAL_DB_FLUSH_TIMEOUT + OTEL_SHUTDOWN_TIMEOUT)
        .min(BACKGROUND_TASK_SHUTDOWN_TIMEOUT);
    tokio::join!(
        async {
            if let Some(handle) = rules_flusher {
                await_shutdown_task("ingest_rule_stats_flusher", handle, task_budget).await;
            }
        },
        async {
            if let Some(handle) = ledger_flusher {
                await_shutdown_task("storage_ledger_flusher", handle, task_budget).await;
            }
        },
        await_shutdown_task("cookieless_pruner", cookieless_pruner, task_budget),
        async {
            if let Some(handle) = key_store_reprobe {
                await_shutdown_task("key_store_reprobe", handle, task_budget).await;
            }
        },
    );

    // Run final rule-stats and storage-ledger flushes concurrently so neither
    // can starve the other inside the reserved post-WAL budget.
    let flush_budget = remaining_shutdown_budget(shutdown_origin, drain_deadline)
        .saturating_sub(OTEL_SHUTDOWN_TIMEOUT)
        .min(FINAL_DB_FLUSH_TIMEOUT);
    tokio::join!(
        async {
            if ingest_rules_enabled
                && tokio::time::timeout(flush_budget, ingest_rule_stats.flush(stats_store.as_ref()))
                    .await
                    .is_err()
            {
                warn!("Timed out flushing final ingest rule stats on shutdown");
            }
        },
        async {
            if storage_ledger_enabled
                && tokio::time::timeout(
                    flush_budget,
                    storage_ledger.flush_final(stats_store.as_ref()),
                )
                .await
                .is_err()
            {
                warn!("Timed out flushing final storage ledger on shutdown");
            }
        },
    );

    // OTel SDK `shutdown()` performs synchronous blocking flush/joins, so run
    // all providers concurrently inside `spawn_blocking` with a bounded timeout.
    let otel_budget =
        remaining_shutdown_budget(shutdown_origin, drain_deadline).min(OTEL_SHUTDOWN_TIMEOUT);
    if !otel_budget.is_zero() {
        let (tracer_provider, logger_provider) = match telemetry_providers {
            Some(providers) => (Some(providers.tracer), Some(providers.logger)),
            None => (None, None),
        };
        tokio::join!(
            async {
                if let Some(tracer) = tracer_provider {
                    shutdown_blocking_with_timeout("otel_tracer", otel_budget, move || {
                        drop(tracer.shutdown());
                    })
                    .await;
                }
            },
            async {
                if let Some(logger) = logger_provider {
                    shutdown_blocking_with_timeout("otel_logger", otel_budget, move || {
                        drop(logger.shutdown());
                    })
                    .await;
                }
            },
            async {
                if let Some(provider) = meter_provider {
                    shutdown_blocking_with_timeout("otel_metrics", otel_budget, move || {
                        drop(provider.shutdown());
                    })
                    .await;
                }
            },
            async {
                if let Some(provider) = org_meter_provider {
                    shutdown_blocking_with_timeout("otel_org_metrics", otel_budget, move || {
                        drop(provider.shutdown());
                    })
                    .await;
                }
            },
            async {
                if let Some(usage) = usage_metrics {
                    // Load-bearing, unlike the cumulative provider above: a delta interval
                    // that is never collected is lost outright rather than folded into the
                    // next export, so skipping this silently under-reports billable volume.
                    shutdown_blocking_with_timeout("otel_usage_metrics", otel_budget, move || {
                        usage.shutdown();
                    })
                    .await;
                }
            },
        );
    }

    if let Err(error) = serve_result {
        eprintln!("Ingest server failed: {error}");
        std::process::exit(1);
    }
    if let Some(error) = grpc_error {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        drop(tokio::signal::ctrl_c().await);
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}

/// Liveness only — deliberately independent of Postgres.
///
/// If this ever starts reporting database health, a database outage becomes a
/// platform-driven restart loop, which is the exact failure this endpoint's
/// separation from `/ready` exists to prevent.
async fn health() -> &'static str {
    "OK"
}

/// Readiness — false until the key store has answered at least once.
///
/// This is the deploy gate that `std::process::exit(1)` used to be: a genuinely
/// broken deploy (bad credentials, missing schema) never goes ready and the
/// platform can roll it back, without a transient fault killing live tasks.
async fn ready(State(state): State<Arc<AppState>>) -> Response {
    if state.key_store_ready.load(Ordering::Acquire) {
        (StatusCode::OK, "READY").into_response()
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            "DEGRADED: key store unavailable",
        )
            .into_response()
    }
}

/// Full HTTP router with body limit, timeout, process-wide concurrency cap, and
/// CORS (outermost so timeout/overload 503s still carry CORS headers).
fn build_http_app(state: Arc<AppState>) -> Router {
    let max_body_bytes = state.config.max_request_body_bytes;
    let request_timeout = state.config.request_timeout;
    let max_concurrent = state.config.max_concurrent_requests;

    let app = ingest_routes()
        .layer(DefaultBodyLimit::max(max_body_bytes))
        .with_state(state);

    let app = if request_timeout.is_zero() {
        warn!("INGEST_REQUEST_TIMEOUT_SECS=0: serving without a request deadline");
        app
    } else {
        app.layer(axum::middleware::from_fn_with_state(
            request_timeout,
            request_timeout_middleware,
        ))
    };

    let http_concurrency = Arc::new(tokio::sync::Semaphore::new(max_concurrent));
    app.layer(axum::middleware::from_fn_with_state(
        http_concurrency,
        concurrency_limit_middleware,
    ))
    // Outside the timeout and the concurrency cap, whose 503s it rewrites too.
    .layer(axum::middleware::from_fn(otlp_error_status_middleware))
    .layer(cors_layer())
}

/// Whether a request to an OTLP export path is answered in protobuf. `None` for
/// every other path, whose errors keep the gateway's envelope as it is.
fn otlp_error_is_protobuf(request: &Request) -> Option<bool> {
    let path = request.uri().path();
    let path = path.strip_suffix('/').unwrap_or(path);
    if !matches!(path, "/v1/traces" | "/v1/logs" | "/v1/metrics") && !PROFILES_ROUTES.contains(&path) {
        return None;
    }
    // No content type is read as protobuf, as the handlers read it.
    let content_type = request.headers().get(CONTENT_TYPE);
    let content_type = content_type.and_then(|value| value.to_str().ok());
    let content_type = content_type.unwrap_or("application/x-protobuf");
    let format = detect_payload_format(&content_type.to_ascii_lowercase());
    Some(matches!(format, Ok(PayloadFormat::Protobuf)))
}

/// A gateway error body is small; a relayed collector's is not read here at all.
const MAX_ERROR_ENVELOPE_BYTES: usize = 64 * 1024;

/// Answers the gateway's own errors on the OTLP export paths with the
/// `google.rpc.Status` OTLP/HTTP asks for, in the request's encoding. A JSON
/// request, or one of an encoding it does not take, keeps the envelope beside it.
async fn otlp_error_status_middleware(request: Request, next: Next) -> Response {
    let Some(protobuf) = otlp_error_is_protobuf(&request) else {
        return next.run(request).await;
    };
    let mut response = next.run(request).await;
    let Some(status) = response.extensions_mut().remove::<RpcStatus>() else {
        return response;
    };
    let (mut parts, body) = response.into_parts();
    parts.headers.remove(CONTENT_LENGTH);
    let body = if protobuf {
        let protobuf = HeaderValue::from_static("application/x-protobuf");
        parts.headers.insert(CONTENT_TYPE, protobuf);
        status.encode_to_vec()
    } else {
        let envelope = axum::body::to_bytes(body, MAX_ERROR_ENVELOPE_BYTES).await;
        rpc_status_json(&status, &envelope.unwrap_or_default())
    };
    Response::from_parts(parts, axum::body::Body::from(body))
}

/// `status` as OTLP/JSON, with the fields of the gateway's `envelope` kept beside it.
fn rpc_status_json(status: &RpcStatus, envelope: &[u8]) -> Vec<u8> {
    let mut body: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(envelope).unwrap_or_default();
    body.insert("code".to_owned(), status.code.into());
    body.insert("message".to_owned(), status.message.clone().into());
    let details = status.details_json();
    if !details.is_empty() {
        body.insert("details".to_owned(), details.into());
    }
    serde_json::Value::Object(body).to_string().into_bytes()
}

/// Every HTTP route the gateway serves, before its layers and state.
fn ingest_routes() -> Router<Arc<AppState>> {
    with_profiles_routes(Router::new())
        .route("/health", get(health))
        .route("/ready", get(ready))
        .route("/v1/traces", post(handle_traces))
        .route("/v1/logs", post(handle_logs))
        .route("/v1/metrics", post(handle_metrics))
        // An endpoint configured with a trailing slash: a 404 here is not retried.
        .route("/v1/traces/", post(handle_traces))
        .route("/v1/logs/", post(handle_logs))
        .route("/v1/metrics/", post(handle_metrics))
        .route(
            prometheus_remote_write::ROUTE,
            post(handle_prometheus_write),
        )
        .route("/v1/sessionReplays/meta", post(handle_replay_meta))
        .route("/v1/sessionReplays/blob", post(handle_replay_blob))
        .route("/v1/sessionEvents", post(handle_session_events))
        .route("/v1/events", post(handle_product_events))
        .route(
            "/v1/logpush/cloudflare/http_requests/{connector_id}",
            post(handle_cloudflare_logpush_http_requests),
        )
        .route("/v1/logpush/gcp/{connector_id}", post(handle_gcp_logpush))
        .route("/v1/logpush/vercel", post(handle_vercel_logpush))
        .route("/v1/vercel/ai-gateway", post(handle_vercel_ai_gateway))
        .route("/v1/vercel/{drain}", post(handle_vercel_event_drain))
        .route(
            "/v1/firehose/aws/{connection_id}",
            post(handle_aws_firehose),
        )
        .fallback(handle_not_found)
        .method_not_allowed_fallback(handle_method_not_allowed)
}

async fn handle_not_found(uri: axum::http::Uri, headers: HeaderMap) -> ApiError {
    let path = uri.path();
    let is_grpc = path.starts_with("/opentelemetry.proto.collector.")
        || headers
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("application/grpc"));
    if is_grpc {
        return ApiError::not_found(
            "OTLP/gRPC requests are not served on this HTTP port. Use OTLP/HTTP on /v1/{traces,logs,metrics} or send gRPC over TLS to the gRPC endpoint.",
        );
    }
    if path == "/" || path == "/v1/trace" || path == "/v1/log" || path == "/v1/metric" {
        return ApiError::not_found(format!(
            "Unknown ingest path '{path}'. Send OTLP/HTTP POST requests to /v1/traces, /v1/logs, /v1/metrics, or /v1/profiles."
        ));
    }
    ApiError::not_found(format!(
        "Unknown ingest path '{path}'. Expected POST /v1/{{traces,logs,metrics,profiles}}."
    ))
}

async fn handle_method_not_allowed(method: Method, uri: axum::http::Uri) -> ApiError {
    let path = uri.path();
    if path == "/health" || path == "/ready" {
        return ApiError::method_not_allowed(format!(
            "HTTP method {method} is not allowed for {path}. Use GET."
        ));
    }
    if path.starts_with("/v1/") {
        return ApiError::method_not_allowed(format!(
            "HTTP method {method} is not allowed for {path}. OTLP ingest endpoints accept POST."
        ));
    }
    ApiError::method_not_allowed(format!(
        "HTTP method {method} is not allowed for {path}."
    ))
}

// The request entry points (`handle_*`, `handle_*_inner`, `accept_grpc_decoded`)
// are deliberately not `#[hotpath::measure]`d: wrapping their futures pushed the
// fully-inlined request state machine over the 2 MB tokio worker stack
// (release overflowed at the axum handlers, debug one level down). The stages
// underneath (`resolve_ingest_key`, `decode_otlp_payload`,
// `process_decoded_payload`, `forward_to_collector`, and the pipeline in
// `telemetry.rs`) are measured and add up to the same work.
async fn handle_traces(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::Otlp(Signal::Traces)).await
}

async fn handle_logs(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::Otlp(Signal::Logs)).await
}

async fn handle_metrics(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::Otlp(Signal::Metrics)).await
}

/// Prometheus remote write, authenticated by the org's ingest key like OTLP,
/// which Prometheus sends as a bearer token or as the basic-auth password.
async fn handle_prometheus_write(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::PrometheusRemoteWrite).await
}

/// A Vercel log drain, authenticated by the org's ingest key like OTLP.
async fn handle_vercel_logpush(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::VercelLogDrain).await
}

/// A Vercel AI Gateway drain, authenticated by the org's ingest key like OTLP.
async fn handle_vercel_ai_gateway(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_signal(state, headers, body, Ingress::VercelAiGatewayDrain).await
}

/// A Vercel Speed Insights, Web Analytics or Audit Log drain, authenticated by
/// the org's ingest key like OTLP.
async fn handle_vercel_event_drain(
    State(state): State<Arc<AppState>>,
    Path(drain): Path<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let Some(drain) = EventDrain::from_path(&drain) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if drain == EventDrain::AuditLog && state.config.stores_audit_trail() {
        return handle_vercel_audit_trail(state, headers, body).await;
    }
    handle_signal(state, headers, body, Ingress::VercelEventDrain(drain)).await
}

/// Vercel's Audit Log drain as rows of `audit_trail_events`.
async fn handle_vercel_audit_trail(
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
const AUDIT_TRAIL_GCP_ORG_RPS: u32 = 100;

/// The most a Vercel audit delivery may be once inflated. A batch of audit
/// events is kilobytes; the telemetry ceiling is for bodies that are metered.
const AUDIT_TRAIL_MAX_DECODED_BYTES: usize = 4 * 1024 * 1024;

/// The most events one Vercel audit delivery may carry. Every event becomes a
/// row of fixed columns however short it is, so the byte ceiling alone does not
/// bound what a delivery stores or holds in memory.
const AUDIT_TRAIL_MAX_EVENTS: usize = 10_000;

/// Refuses an org's audit delivery past `rps`. The rows are not metered, so
/// this is what bounds how many a sender can store.
async fn audit_trail_rate_gate(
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

async fn handle_vercel_audit_trail_inner(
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
    let _org_inflight_permit = admit_org_request(state, &org_id, None).await?;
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
    let (body, reservation) =
        read_body_limited(body.into(), max_body_bytes, &state.decode_memory).await?;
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
async fn store_audit_trail_rows(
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
struct ReplaySessionBudget {
    totals: Cache<String, Arc<AtomicU64>>,
    limit: u64,
}

impl ReplaySessionBudget {
    fn new(limit: u64) -> Self {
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
    async fn is_exhausted(&self, org_id: &str, session_id: &str) -> bool {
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
    async fn add(&self, org_id: &str, session_id: &str, bytes: u64) -> u64 {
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

/// Browsers call ingest cross-origin: every header a browser SDK or a page's own
/// instrumentation sends must be allowed here, or the preflight fails the request.
fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers([
            AUTHORIZATION,
            CONTENT_TYPE,
            CONTENT_ENCODING,
            HeaderName::from_static("x-maple-ingest-key"),
            // SDK identity hint, sent by every browser SDK on every request. Not
            // allowing it fails preflight for the whole SDK, not just this header.
            HeaderName::from_static(SDK_HINT_HEADER),
            // Session-replay chunk metadata headers (POST /v1/sessionReplays/blob).
            // Without these the browser preflight blocks the cross-origin blob upload.
            HeaderName::from_static("x-maple-session-id"),
            HeaderName::from_static("x-maple-chunk-seq"),
            HeaderName::from_static("x-maple-is-checkpoint"),
            HeaderName::from_static("x-maple-event-count"),
            HeaderName::from_static("x-maple-duration-ms"),
            // W3C trace context and baggage: a page whose fetch instrumentation propagates to every
            // URL sends these to ingest too, and a preflight without them fails the upload.
            HeaderName::from_static("traceparent"),
            HeaderName::from_static("tracestate"),
            HeaderName::from_static("baggage"),
        ])
        // A browser hides `Retry-After` from the page unless it is exposed, so an SDK
        // there could not honour the delay a throttle or a shed asks for.
        .expose_headers([RETRY_AFTER])
}

/// Header every Maple SDK stamps on every ingest request: `<sdk-name>/<version>`,
/// e.g. `maple-browser/0.3.0` or `maple-effect-sdk-client/0.7.0`.
///
/// Browsers do not let a page set `user-agent`, and until this existed a
/// rejected request from a browser SDK carried NOTHING that said which SDK or
/// version produced it — a malformed replay chunk could not be traced back to a
/// release. Recorded as `maple.sdk` on every request span. Must stay in the CORS
/// allow-list: an SDK that sends it against a gateway that doesn't allow it
/// fails preflight, and with it every browser request.
const SDK_HINT_HEADER: &str = "x-maple-sdk";
/// Longest `x-maple-sdk` / `user-agent` value recorded; longer ones are cut so
/// a hostile client cannot bloat span attributes.
const CLIENT_IDENTITY_MAX_LEN: usize = 128;

/// Record who sent this request on the current handler span: `maple.sdk` from
/// `SDK_HINT_HEADER`, `user_agent.original` from `user-agent`. Both fields must
/// be declared `Empty` on the span. Missing headers record nothing, so an
/// absent value reads as absent rather than as an empty string.
fn record_client_identity(span: &Span, headers: &HeaderMap) {
    if let Some(sdk) = replay_header(headers, SDK_HINT_HEADER) {
        span.record("maple.sdk", truncate_chars(&sdk, CLIENT_IDENTITY_MAX_LEN));
    }
    if let Some(ua) = replay_header(headers, "user-agent") {
        span.record(
            "user_agent.original",
            truncate_chars(&ua, CLIENT_IDENTITY_MAX_LEN),
        );
    }
}

fn truncate_chars(value: &str, max: usize) -> &str {
    match value.char_indices().nth(max) {
        Some((idx, _)) => &value[..idx],
        None => value,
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
fn replay_gunzip_rejection(headers: &HeaderMap, body: &[u8], error: &std::io::Error) -> ApiError {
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

fn hex_prefix(body: &[u8], n: usize) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(n * 2);
    for byte in body.iter().take(n) {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    out
}

fn replay_header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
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
fn derive_country(headers: &HeaderMap, trust_proxy_geo: bool) -> String {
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

/// Cookieless visitor ids (`maple_ingest::cookieless`): the day's salt, shared through the
/// key store, and the visit claims that bill one browser session per cookieless visit.
struct CookielessVisitors {
    store: Arc<dyn KeyStore>,
    /// Behind an async lock so a new day's salt is read once per task, not once per request.
    salt: tokio::sync::Mutex<CookielessSaltCache>,
    local_visits: std::sync::Mutex<cookieless::LocalVisits>,
    touch_throttle: std::sync::Mutex<cookieless::TouchThrottle>,
}

#[derive(Default)]
struct CookielessSaltCache {
    day: String,
    salt: Option<Arc<[u8]>>,
    /// After a failed read, no retry before this, so an outage costs one query per window.
    retry_at_ms: i64,
}

const COOKIELESS_SALT_RETRY_MS: i64 = 30_000;
/// A slow Postgres sends rows unidentified and unbilled rather than stalling the request.
const COOKIELESS_STORE_TIMEOUT: Duration = Duration::from_millis(500);
/// How often each task deletes stale salts and visit claims, so deletion never waits on traffic.
const COOKIELESS_PRUNE_INTERVAL: Duration = Duration::from_hours(1);
const DAY_MS: i64 = 86_400_000;

/// What a row's `visitor_id` turned out to be.
#[derive(Debug, PartialEq, Eq)]
enum CookielessRow {
    NotCookieless,
    /// Cookieless, but no trusted client IP or no salt: sent with no visitor id.
    Unidentified,
    Visitor(String),
}

impl CookielessVisitors {
    fn new(store: Arc<dyn KeyStore>) -> Self {
        Self {
            store,
            salt: tokio::sync::Mutex::new(CookielessSaltCache::default()),
            local_visits: std::sync::Mutex::new(cookieless::LocalVisits::default()),
            touch_throttle: std::sync::Mutex::new(cookieless::TouchThrottle::default()),
        }
    }

    async fn salt(&self, now_ms: i64) -> Option<Arc<[u8]>> {
        let day = cookieless::utc_day(now_ms);
        let mut cache = self.salt.lock().await;
        if cache.day == day && (cache.salt.is_some() || now_ms < cache.retry_at_ms) {
            return cache.salt.clone();
        }
        // Recorded before awaiting, so a request cancelled mid-fetch still leaves the backoff.
        *cache = CookielessSaltCache {
            day: day.clone(),
            salt: None,
            retry_at_ms: now_ms + COOKIELESS_SALT_RETRY_MS,
        };
        let mut candidate = [0u8; 32];
        let minted =
            ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut candidate);
        let stored = match minted {
            Ok(()) => tokio::time::timeout(
                COOKIELESS_STORE_TIMEOUT,
                self.store
                    .cookieless_salt(&day, &STANDARD.encode(candidate)),
            )
            .await
            .unwrap_or_else(|_| Err("cookieless salt read timed out".to_owned())),
            Err(_) => Err("no system randomness for a cookieless salt".to_owned()),
        };
        let salt = match stored {
            Ok(Some(encoded)) => STANDARD
                .decode(encoded)
                .map_err(|error| format!("stored cookieless salt is not base64: {error}")),
            Ok(None) => Ok(candidate.to_vec()),
            Err(error) => Err(error),
        };
        match salt {
            Ok(bytes) => {
                let salt: Arc<[u8]> = bytes.into();
                *cache = CookielessSaltCache {
                    day,
                    salt: Some(Arc::clone(&salt)),
                    retry_at_ms: 0,
                };
                Some(salt)
            }
            Err(error) => {
                warn!(error = %error, "cookieless salt unavailable");
                metrics::cookieless_failed("salt");
                None
            }
        }
    }

    /// Deletes salts older than yesterday and day-old visit claims, every hour for the process.
    fn spawn_pruner(
        &self,
        mut stop: tokio::sync::watch::Receiver<bool>,
    ) -> tokio::task::JoinHandle<()> {
        let store = Arc::clone(&self.store);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(COOKIELESS_PRUNE_INTERVAL);
            loop {
                tokio::select! {
                    () = wait_for_shutdown(&mut stop) => return,
                    _ = interval.tick() => {
                        let keep_from_day = cookieless::utc_day(current_time_millis() - DAY_MS);
                        if let Err(error) = store.prune_cookieless(&keep_from_day).await {
                            warn!(error = %error, "cookieless prune failed");
                        }
                    }
                }
            }
        })
    }

    /// The visitor id for a request's cookieless rows. Needs the client IP from the trusted
    /// proxy (the same trust `derive_country` needs); the IP is hashed, never kept.
    async fn visitor_id(
        &self,
        headers: &HeaderMap,
        trust_proxy: bool,
        org_id: &str,
    ) -> Option<String> {
        if !trust_proxy {
            return None;
        }
        let ip = cookieless::client_ip(|name| replay_header(headers, name))?;
        let user_agent = headers
            .get("user-agent")
            .map(|value| String::from_utf8_lossy(value.as_bytes()).trim().to_owned())
            .unwrap_or_default();
        let salt = self.salt(current_time_millis()).await?;
        Some(cookieless::visitor_id(&salt, org_id, &ip, &user_agent))
    }

    /// Extends the visitor's open visit from a heartbeat, at most once per interval per task.
    /// Heartbeats stop 30 idle minutes after the last input, which bounds how far this
    /// stretches a visit, and only ever toward billing less.
    async fn touch_visit(&self, org_id: &str, visitor_id: &str) {
        let now_ms = current_time_millis();
        let due = self
            .touch_throttle
            .lock()
            .is_ok_and(|mut throttle| throttle.due(org_id, visitor_id, now_ms));
        if !due {
            return;
        }
        let touched = tokio::time::timeout(
            COOKIELESS_STORE_TIMEOUT,
            self.store
                .touch_cookieless_visit(org_id, visitor_id, cookieless::VISIT_WINDOW_MS),
        )
        .await
        .unwrap_or_else(|_| Err("cookieless visit touch timed out".to_owned()));
        match touched {
            Ok(true) => {}
            Ok(false) => {
                if let Ok(mut visits) = self.local_visits.lock() {
                    visits.touch(org_id, visitor_id, now_ms);
                }
            }
            Err(error) => {
                warn!(error = %error, "cookieless visit touch failed");
                metrics::cookieless_failed("touch");
            }
        }
    }

    /// Whether a cookieless session start bills: only a visit's first does. A failed claim
    /// does not bill, so a customer never pays for the gateway's own outage.
    async fn claim_visit(&self, org_id: &str, visitor_id: &str) -> bool {
        let claim = tokio::time::timeout(
            COOKIELESS_STORE_TIMEOUT,
            self.store
                .claim_cookieless_visit(org_id, visitor_id, cookieless::VISIT_WINDOW_MS),
        )
        .await
        .unwrap_or_else(|_| Err("cookieless visit claim timed out".to_owned()));
        match claim {
            Ok(Some(new_visit)) => new_visit,
            Ok(None) => self
                .local_visits
                .lock()
                .is_ok_and(|mut visits| visits.claim(org_id, visitor_id, current_time_millis())),
            Err(error) => {
                warn!(error = %error, "cookieless visit claim failed; not billed");
                metrics::cookieless_failed("claim");
                false
            }
        }
    }
}

/// Sets a client-built row's `retention_days` to the period resolved for its source,
/// over whatever the sender put under that name: like `org_id`, it is the gateway's.
fn stamp_retention(row: &mut JsonMap<String, JsonValue>, retention_days: u16) {
    row.insert("retention_days".to_owned(), JsonValue::from(retention_days));
}

/// Sets a session event's `events_retention_days`, the period the `product_events` row a
/// view derives from it is kept for. The gateway's too: a sender's value is overwritten.
fn stamp_events_retention(row: &mut JsonMap<String, JsonValue>, events_retention_days: u16) {
    row.insert(
        "events_retention_days".to_owned(),
        JsonValue::from(events_retention_days),
    );
}

/// Extracts and resolves the ingest key from HTTP headers without source policy
/// checks. `Ok(None)` is the sentinel token.
async fn resolve_ingest_key_from_headers(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<ResolvedIngestKey>, ApiError> {
    let ingest_key = extract_ingest_key(headers)
        .ok_or_else(|| ApiError::unauthorized(missing_ingest_key_message(headers, false)))?;
    if is_sentinel_token(&ingest_key) {
        return Ok(None);
    }
    state
        .resolver
        .resolve_ingest_key(&ingest_key)
        .await
        .map_err(|_| ApiError::service_unavailable("Ingest authentication unavailable"))?
        .ok_or_else(|| ApiError::unauthorized(state.config.invalid_key_message))
        .map(Some)
}

/// Auth shared by the replay and session endpoints. `Ok(None)` is the sentinel
/// token or a paused key: silently dropped like the OTLP path.
async fn resolve_replay_key(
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

async fn handle_replay_meta(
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
async fn handle_replay_meta_inner(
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

async fn handle_session_events(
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
async fn handle_session_events_inner(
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

async fn handle_product_events(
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
async fn handle_product_events_inner(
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

/// The OTLP profiles export: under `/v1development/` while the signal is in
/// development, and under `/v1/` where the spec moves it at release candidate.
const PROFILES_ROUTES: [&str; 2] = ["/v1development/profiles", "/v1/profiles"];

fn with_profiles_routes(router: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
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
struct ProfilesAccepted {
    stored_rows: usize,
    dropped_rows: usize,
    rejected_profiles: usize,
}

/// The `ExportProfilesServiceResponse`: empty for a full success, a partial success
/// when rows were left out.
fn profiles_export_response(headers: &HeaderMap, accepted: ProfilesAccepted) -> Response {
    let partial = (accepted.rejected_profiles > 0).then(|| PartialSuccess {
        rejected: accepted.rejected_profiles,
        message: format!(
            "{} profile rows were larger than one export batch and were not stored",
            accepted.dropped_rows
        ),
    });
    otlp_export_response(ExportKind::Profiles, request_is_json(headers), partial)
}

/// The signal an OTLP export response answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExportKind {
    Traces,
    Logs,
    Metrics,
    Profiles,
}

/// What an accepted export left out, as its response's `partial_success` reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct PartialSuccess {
    rejected: usize,
    message: String,
}

impl PartialSuccess {
    /// The count as the response's int64 carries it.
    fn count(&self) -> i64 {
        i64::try_from(self.rejected).unwrap_or(i64::MAX)
    }
}

/// Items of an accepted OTLP/JSON export left out because they did not decode, counted
/// as OTLP counts them: spans, log records, data points. Never what was stored, or what
/// the org's own sampling or rules dropped.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Rejected {
    undecodable: usize,
}

impl Rejected {
    /// The `partial_success` an export response reports these as, when there are any.
    fn partial_success(self, kind: ExportKind) -> Option<PartialSuccess> {
        let (rejected, items) = (self.undecodable, kind.items());
        (rejected > 0).then(|| PartialSuccess {
            rejected,
            message: format!(
                "{rejected} of the export's {items} could not be decoded and were not stored"
            ),
        })
    }
}

/// Whether a request is OTLP/JSON, read as `detect_payload_format` reads it.
fn request_is_json(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("json"))
}

impl ExportKind {
    /// The `partial_success` field counting this signal's rejected items, in OTLP/JSON.
    const fn rejected_field(self) -> &'static str {
        match self {
            Self::Traces => "rejectedSpans",
            Self::Logs => "rejectedLogRecords",
            Self::Metrics => "rejectedDataPoints",
            Self::Profiles => "rejectedProfiles",
        }
    }

    /// What this signal's `partial_success` counts.
    const fn items(self) -> &'static str {
        match self {
            Self::Traces => "spans",
            Self::Logs => "log records",
            Self::Metrics => "data points",
            Self::Profiles => "profiles",
        }
    }

    /// The signal's export response as protobuf.
    fn encode_response(self, rejected: Option<(i64, String)>) -> Vec<u8> {
        match self {
            Self::Traces => ExportTraceServiceResponse {
                partial_success: rejected.map(|(rejected_spans, error_message)| {
                    ExportTracePartialSuccess {
                        rejected_spans,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
            Self::Logs => ExportLogsServiceResponse {
                partial_success: rejected.map(|(rejected_log_records, error_message)| {
                    ExportLogsPartialSuccess {
                        rejected_log_records,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
            Self::Metrics => ExportMetricsServiceResponse {
                partial_success: rejected.map(|(rejected_data_points, error_message)| {
                    ExportMetricsPartialSuccess {
                        rejected_data_points,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
            Self::Profiles => ExportProfilesServiceResponse {
                partial_success: rejected.map(|(rejected_profiles, error_message)| {
                    ExportProfilesPartialSuccess {
                        rejected_profiles,
                        error_message,
                    }
                }),
            }
            .encode_to_vec(),
        }
    }
}

/// An accepted export's `Export*ServiceResponse`, in the encoding the request used:
/// empty for a full success, a `partial_success` when items were left out.
fn otlp_export_response(kind: ExportKind, json: bool, partial: Option<PartialSuccess>) -> Response {
    let rejected = partial.map(|partial| (partial.count(), partial.message));
    if json {
        // OTLP/JSON writes a 64-bit integer as a decimal string.
        let body = rejected.map_or_else(
            || "{}".to_owned(),
            |(count, message)| {
                let mut partial_success = JsonMap::new();
                partial_success.insert(kind.rejected_field().to_owned(), count.to_string().into());
                partial_success.insert("errorMessage".to_owned(), message.into());
                serde_json::json!({ "partialSuccess": partial_success }).to_string()
            },
        );
        (StatusCode::OK, [(CONTENT_TYPE, "application/json")], body).into_response()
    } else {
        let body = kind.encode_response(rejected);
        (StatusCode::OK, [(CONTENT_TYPE, "application/x-protobuf")], body).into_response()
    }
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
fn profiles_loss_kind(error: &ApiError) -> Option<&'static str> {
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
async fn handle_profiles_inner(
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
    let _org_inflight_permit = admit_org_request(state, &org_id, Some(PROFILES_FEATURE_ID)).await?;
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
    commit_profile_rows(state, pipeline, &org_id, rows, (destination, retention_days)).await?;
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
fn profile_row_max_bytes(batch_max_bytes: usize) -> usize {
    profiles::MAX_ROW_BYTES
        .min(batch_max_bytes)
        .saturating_sub(1)
}

/// `rows` in runs of at most `max_bytes`, in order. A longer row would be a run of
/// its own, but `profile_row_max_bytes` drops those before they get here.
fn chunk_rows(rows: Vec<Vec<u8>>, max_bytes: usize) -> Vec<Vec<Vec<u8>>> {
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
    dropped_rows: usize,
    /// Profiles that lost a row that way.
    rejected_profiles: usize,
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
    span.record("maple.ingest.rules.redacted_values", stats.total.redacted_values);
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
fn profiles_row_expansion(ceiling: u64) -> ApiError {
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

/// Bounded gunzip of a replay chunk into text. Invalid UTF-8 reads as the
/// same error `read_to_string` raised, so the rejection fingerprint holds.
fn gunzip_replay_text(body: &[u8], max_decoded: usize) -> Result<String, GunzipError> {
    let bytes = gunzip_bounded(body, max_decoded)?;
    String::from_utf8(bytes).map_err(|_| {
        GunzipError::Invalid(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "stream did not contain valid UTF-8",
        ))
    })
}

async fn handle_replay_blob(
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
    match handle_replay_blob_inner(&state, &headers, body)
        .instrument(span)
        .await
    {
        Ok(()) => {
            span_handle.record("http.response.status_code", 200u16);
            span_handle.record("otel.status_code", "Ok");
            StatusCode::OK.into_response()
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
async fn handle_replay_blob_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<(), ApiError> {
    let Some(resolved_key) = resolve_replay_key(state, headers, &[SourceSignal::Sessions]).await?
    else {
        return Ok(());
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
        return Err(ApiError::payload_too_large(
            "session replay exceeded its maximum recorded size",
        ));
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
    Ok(())
}

#[derive(Serialize)]
struct AcceptedBody {
    accepted: usize,
}

#[derive(Deserialize)]
struct LogpushQuery {
    secret: Option<String>,
}

/// Longer than any connector secret Maple issues. Longer values are rejected
/// before hashing, lookup, or negative caching.
const MAX_CONNECTOR_SECRET_LEN: usize = 256;

/// Upper bound on an OIDC JWT sent by GCP Pub/Sub push auth. Real Google RS256
/// tokens are ~1–2 KiB; anything past this is rejected before base64/JSON/RSA work.
const MAX_GCP_OIDC_TOKEN_LEN: usize = 8 * 1024;

/// Header carrying a Cloudflare Logpush connector secret, avoiding query-string
/// secrets in access logs while remaining backwards-compatible with `?secret=...`.
const CONNECTOR_SECRET_HEADER: &str = "x-maple-connector-secret";

fn extract_cloudflare_secret<'a>(
    headers: &'a HeaderMap,
    query_secret: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(secret) = headers
        .get(CONNECTOR_SECRET_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return (secret.len() <= MAX_CONNECTOR_SECRET_LEN).then_some(secret);
    }
    if let Some(token) = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            value
                .get(..7)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Bearer "))
        })
        .and_then(|value| value.get(7..))
        .map(str::trim)
        .filter(|token| !token.is_empty())
    {
        return (token.len() <= MAX_CONNECTOR_SECRET_LEN).then_some(token);
    }
    query_secret
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_CONNECTOR_SECRET_LEN)
}

async fn handle_cloudflare_logpush_http_requests(
    State(state): State<Arc<AppState>>,
    Path(connector_id): Path<String>,
    Query(query): Query<LogpushQuery>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    handle_cloudflare_logpush(state, connector_id, query.secret, headers, body).await
}

async fn handle_signal(
    state: Arc<AppState>,
    headers: HeaderMap,
    body: axum::body::Body,
    ingress: Ingress,
) -> Response {
    let start = Instant::now();
    let signal = ingress.signal();

    metrics::request_started();
    let _guard = InFlightGuard;

    let route = ingress.route();
    let otel_name = format!("POST {route}");
    let span = tracing::info_span!(
        "ingest",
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
        "maple.signal" = signal.path(),
        "maple.org_id" = tracing::field::Empty,
        "maple.ingest.key_type" = tracing::field::Empty,
        "maple.source.id" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.payload_format" = tracing::field::Empty,
        "maple.ingest.content_encoding" = tracing::field::Empty,
        "maple.ingest.decoded_bytes" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
        "maple.sdk" = tracing::field::Empty,
        "user_agent.original" = tracing::field::Empty,
    );
    record_client_identity(&span, &headers);
    let span_handle = span.clone();

    let result = handle_signal_inner(&state, &headers, body, ingress)
        .instrument(span)
        .await;
    let duration = start.elapsed();

    match result {
        Ok((response, item_count, org_id, decoded_bytes)) => {
            let status_code = response.status().as_u16();
            span_handle.record("http.response.status_code", status_code);
            span_handle.record("otel.status_code", "Ok");
            metrics::request_completed(signal.path(), "ok", "none", duration.as_secs_f64());
            if matches!(ingress, Ingress::PrometheusRemoteWrite) {
                metrics::prometheus_request("ok", "none");
            }
            // Usage and billing are emitted together, from one value, behind one
            // guard — they must never drift. `signal.path()` is both the Autumn
            // feature id and the metric's `signal` dimension. A paused key reports 0 bytes.
            record_accepted_usage(
                &state,
                &org_id,
                signal.path(),
                decoded_bytes as u64,
                item_count as u64,
            );
            response
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed(signal.path(), "error", error_kind, duration.as_secs_f64());
            if matches!(ingress, Ingress::PrometheusRemoteWrite) {
                metrics::prometheus_request("error", error_kind);
            }
            error.into_response()
        }
    }
}

async fn handle_cloudflare_logpush(
    state: Arc<AppState>,
    connector_id: String,
    secret: Option<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();

    metrics::request_started();
    let _guard = InFlightGuard;

    let span = tracing::info_span!(
        "cloudflare_logpush",
        otel.name = "POST /v1/logpush/cloudflare/http_requests/{connector_id}",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/logpush/cloudflare/http_requests/{connector_id}",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "logs",
        "maple.org_id" = tracing::field::Empty,
        "maple.cloudflare.connector_id" = tracing::field::Empty,
        "maple.cloudflare.dataset" = "http_requests",
        "maple.cloudflare.is_validation" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
    );
    let span_handle = span.clone();

    let result =
        handle_cloudflare_logpush_inner(&state, &connector_id, secret.as_deref(), &headers, body)
            .instrument(span)
            .await;
    let duration = start.elapsed();

    match result {
        Ok((response, item_count, org_id, outcome)) => {
            let status_code = response.status().as_u16();
            let is_validation = outcome == LogpushOutcome::Validation;
            span_handle.record("http.response.status_code", status_code);
            span_handle.record("maple.ingest.item_count", item_count);
            span_handle.record("maple.cloudflare.is_validation", is_validation);
            if outcome == LogpushOutcome::Rejected {
                span_handle.record("error.type", "forward");
                record_rejection_reason(
                    &span_handle,
                    status_code,
                    "forward",
                    "Upstream collector rejected batch",
                );
                metrics::request_completed("logs", "error", "forward", duration.as_secs_f64());
            } else {
                span_handle.record("otel.status_code", "Ok");
                if outcome == LogpushOutcome::SourcePaused {
                    span_handle.record("maple.ingest.reject_reason", "source_paused");
                }
                metrics::request_completed("logs", "ok", "none", duration.as_secs_f64());
                if outcome != LogpushOutcome::SourcePaused {
                    metrics::cloudflare_batch("http_requests", is_validation);
                }
            }
            debug!(
                status = status_code,
                duration_ms = duration_millis(duration),
                item_count,
                org_id = %org_id,
                "Cloudflare Logpush request processed"
            );
            response
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed("logs", "error", error_kind, duration.as_secs_f64());
            if error_kind == "auth" {
                metrics::cloudflare_auth_failure("http_requests");
            }
            if error_kind == "parse" {
                metrics::cloudflare_parse_failure("http_requests");
            }
            error.into_response()
        }
    }
}

/// Returns Ok((response, item_count, org_id, decoded_bytes)) or
/// Err((ApiError, error_kind_label)).
#[expect(
    clippy::cognitive_complexity,
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
async fn handle_signal_inner(
    state: &AppState,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
    ingress: Ingress,
) -> Result<(Response, usize, String, usize), (ApiError, &'static str)> {
    let signal = ingress.signal();
    let ingest_key = match ingress {
        Ingress::PrometheusRemoteWrite => extract_prometheus_ingest_key(headers),
        _ => extract_ingest_key(headers),
    }
    .ok_or_else(|| {
        warn!("Missing ingest key");
        (
            ApiError::unauthorized(missing_ingest_key_message(
                headers,
                matches!(ingress, Ingress::PrometheusRemoteWrite),
            )),
            "auth",
        )
    })?;

    if is_sentinel_token(&ingest_key) {
        metrics::sentinel(signal.path());
        Span::current().record("maple.org_id", SENTINEL_ORG_ID);
        Span::current().record("maple.ingest.key_type", "sentinel");
        Span::current().record("maple.ingest.self_managed", false);
        Span::current().record("maple.ingest.clickhouse_ready", false);
        debug!("Sentinel token; skipping resolve and forward");
        return Ok((
            accepted_response(ingress, headers, Rejected::default()),
            0,
            SENTINEL_ORG_ID.to_owned(),
            0,
        ));
    }

    let key_resolve_start = Instant::now();
    // Own span so a cache miss that falls through to PSBouncer is attributable
    // per-request, not just visible in the key_resolution_duration histogram.
    // `postgres.query` (see `postgres_client_span`) nests under this on a miss.
    let auth_span = auth_internal_span();
    let auth_span_handle = auth_span.clone();
    let resolved_key = state
        .resolver
        .resolve_ingest_key(&ingest_key)
        .instrument(auth_span)
        .await
        .map_err(|error| {
            error!(error = %error, "Ingest key resolution failed");
            // The resolver being down is our fault (503), unlike a bad key.
            record_stage_error(&auth_span_handle, "auth_unavailable", &error, true);
            (
                ApiError::service_unavailable("Ingest authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!("Unknown ingest key");
            record_stage_error(&auth_span_handle, "auth", "Unknown ingest key", false);
            (
                ApiError::unauthorized(state.config.invalid_key_message),
                "auth",
            )
        })?;
    metrics::key_resolution_duration(key_resolve_start.elapsed().as_secs_f64());
    auth_span_handle.record("maple.ingest.key_type", resolved_key.key_type.as_str());
    // Truncated HMAC, not the key itself — enough to find the row in Postgres.
    auth_span_handle.record("maple.ingest.key_id", resolved_key.key_id.as_str());
    auth_span_handle.record("maple.org_id", resolved_key.org_id.as_str());
    auth_span_handle.record("maple.ingest.self_managed", resolved_key.self_managed);
    auth_span_handle.record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );

    Span::current().record("maple.org_id", resolved_key.org_id.as_str());
    Span::current().record("maple.ingest.key_type", resolved_key.key_type.as_str());
    Span::current().record("maple.ingest.self_managed", resolved_key.self_managed);
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved_key.clickhouse_ready,
    );
    if let Some(source_id) = resolved_key.source_public_id() {
        auth_span_handle.record("maple.source.id", source_id);
        Span::current().record("maple.source.id", source_id);
    }
    debug!(
        resolve_ms = duration_millis(key_resolve_start.elapsed()),
        "Authenticated"
    );

    ingress.reject_public_key(&resolved_key)?;

    let admission = authorize_source(state, &resolved_key, &[signal.source_signal()])
        .await
        .map_err(|error| {
            let error_kind = error.error_kind();
            (error, error_kind)
        })?;
    if admission == KeyAdmission::Drop {
        return Ok((
            accepted_response(ingress, headers, Rejected::default()),
            0,
            resolved_key.org_id.clone(),
            0,
        ));
    }

    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/x-protobuf")
        .to_ascii_lowercase();

    // A drain's JSON is mapped to OTLP and sent on as protobuf, whatever
    // content type it was labelled with.
    let payload_format = match ingress {
        Ingress::Otlp(_) => detect_payload_format(&content_type).map_err(|e| {
            warn!(content_type = %content_type, "Unsupported content type");
            (e, "unsupported_media")
        })?,
        Ingress::VercelLogDrain | Ingress::VercelAiGatewayDrain | Ingress::VercelEventDrain(_) => {
            PayloadFormat::Protobuf
        }
        Ingress::PrometheusRemoteWrite => {
            if prometheus_remote_write::is_v2_content_type(&content_type) {
                warn!(content_type = %content_type, "Prometheus remote write 2.0 refused");
                return Err((
                    ApiError::unsupported_media_type(
                        "Prometheus remote write 2.0 is not supported yet; send version 1.0 \
                         (prometheus.WriteRequest)",
                    ),
                    "unsupported_media",
                ));
            }
            PayloadFormat::Protobuf
        }
    };
    Span::current().record("maple.ingest.payload_format", payload_format.label());

    let content_encoding = headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "identity");
    Span::current().record(
        "maple.ingest.content_encoding",
        content_encoding.as_deref().unwrap_or("identity"),
    );

    // A remote write body is always a snappy block, named in the header or not.
    let encoding = match (ingress, content_encoding.as_deref()) {
        (Ingress::PrometheusRemoteWrite, None | Some("snappy")) => BodyEncoding::Snappy,
        (Ingress::PrometheusRemoteWrite, Some(_)) => {
            metrics::org_data_loss(&resolved_key.org_id, signal.path(), "decode");
            return Err((
                ApiError::unsupported_media_type(
                    "Unsupported content-encoding (Prometheus remote write is snappy)",
                ),
                "decode",
            ));
        }
        (_, None) => BodyEncoding::Identity,
        (_, Some("gzip")) => BodyEncoding::Gzip,
        (_, Some(_)) => {
            metrics::org_data_loss(&resolved_key.org_id, signal.path(), "decode");
            return Err((
                ApiError::unsupported_media_type(
                    "Unsupported content-encoding (only gzip is supported for OTLP)",
                ),
                "decode",
            ));
        }
    };

    // After header-only format checks (so unsupported formats still return 415)
    // and before the body is read or decoded (so a denied org's request is never
    // buffered, gunzipped, or parsed only to be refused).
    let _org_inflight_permit = admit_org_request(state, &resolved_key.org_id, Some(signal.path()))
        .await
        .map_err(|error| {
            let kind = if error.status == StatusCode::PAYMENT_REQUIRED {
                "billing_limit"
            } else {
                "throttle"
            };
            (error, kind)
        })?;

    let (body, body_reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await
    .map_err(|error| {
        let kind = error.error_kind();
        (error, kind)
    })?;
    let body_bytes = body.len();
    Span::current().record("http.request.body.size", body_bytes);
    metrics::request_body_bytes(signal.path(), body_bytes as u64);

    let DecodedBody {
        payload: mut decoded,
        decoded_bytes,
        memory: mut decode_memory,
        prometheus,
        undecodable,
    } = decode_otlp_body(
        state,
        body,
        body_reservation,
        encoding,
        ingress,
        payload_format,
    )
        .await
        .map_err(|DecodeRefusal { error, stage }| {
            warn!(
                format = payload_format.label(),
                signal = signal.path(),
                org_id = resolved_key.org_id.as_str(),
                key_type = resolved_key.key_type.as_str(),
                body_bytes,
                stage,
                reason = %error.message,
                "OTLP payload refused while decoding"
            );
            if matches!(stage, "decode" | "enrich") {
                metrics::org_data_loss(&resolved_key.org_id, signal.path(), stage);
            }
            (error, stage)
        })?;

    Span::current().record("maple.ingest.decoded_bytes", decoded_bytes);
    debug!(decoded_bytes, "Payload decoded");
    metrics::decoded_body_bytes(signal.path(), decoded_bytes as u64);
    if undecodable > 0 {
        // The sender is told in the reply; this is what the org's data-loss count sees.
        metrics::org_data_loss_count(
            &resolved_key.org_id,
            signal.path(),
            "decode_items",
            undecodable as u64,
        );
    }

    apply_header_source_claim(&mut decoded, headers, &resolved_key);
    let mut claims = verify_claims_and_enrich(
        state,
        &mut decoded,
        &resolved_key,
        Some(&mut decode_memory),
    )
    .await
    .map_err(|error| (error, "enrich"))?;
    if claims.all_paused {
        // Like a paused token source: nothing written or billed; decoder losses still reported.
        return Ok((
            accepted_response(ingress, headers, Rejected { undecodable }),
            0,
            resolved_key.org_id.clone(),
            0,
        ));
    }
    match ingress {
        Ingress::VercelLogDrain => stamp_drain_source(&mut decoded, vercel_logs::INGEST_SOURCE),
        Ingress::VercelAiGatewayDrain => {
            stamp_drain_source(&mut decoded, vercel_ai_gateway_drain::INGEST_SOURCE);
        }
        Ingress::VercelEventDrain(drain) => stamp_drain_source(&mut decoded, drain.ingest_source()),
        Ingress::PrometheusRemoteWrite => {
            stamp_drain_source(&mut decoded, prometheus_remote_write::INGEST_SOURCE);
        }
        Ingress::Otlp(_) => {
            if let DecodedPayload::Traces(request) = &mut decoded {
                if vercel_traces::has_runtime_resources(request) {
                    let names = state
                        .vercel_project_name_resolver
                        .resolve(&resolved_key.org_id)
                        .await;
                    vercel_traces::restate(request, &names);
                }
            }
        }
    }
    let kept_claim = claims.kept_claim;
    let item_count = decoded.item_count();

    Span::current().record("maple.ingest.item_count", item_count);
    debug!(item_count, "Payload enriched");
    metrics::items_accepted(signal.path(), item_count as u64);

    if let Some(stats) = prometheus {
        metrics::prometheus_samples(stats.samples_accepted, &stats.dropped());
        debug!(?stats, "Prometheus remote write mapped to OTLP metrics");
        if item_count == 0 {
            // Metadata only, or every sample dropped: success, nothing written or billed.
            return Ok((
                accepted_response(ingress, headers, Rejected::default()),
                0,
                resolved_key.org_id.clone(),
                0,
            ));
        }
    }
    // The collector is sent OTLP: gzip stays, a remote write's snappy does not.
    let forward_encoding = content_encoding
        .as_deref()
        .filter(|_| !matches!(ingress, Ingress::PrometheusRemoteWrite));

    let decode_heap = decode_memory.held_bytes();
    let response_result = process_decoded_payload(
        state,
        signal,
        payload_format,
        forward_encoding,
        &mut decoded,
        &resolved_key,
        &claims.named_sources,
        &mut claims.retained,
        Received {
            bytes: decoded_bytes,
            decode_heap,
        },
        Some(&mut decode_memory),
    )
    .await;
    // Only the share left after paused-source drops and ingest rules is metered.
    let decoded_bytes = claims.metered_bytes(decoded_bytes);
    let item_count = claims.retained.metered_items(item_count);

    // A refusal before anything was written keeps its own kind, unlike a forward failure.
    let processed = response_result.map_err(|error| {
        let kind = process_error_kind(&error);
        (error, kind)
    })?;
    // A collector refusal that left nothing stored is not key use, and 0 bytes to meter.
    let stored = batch_was_stored(
        processed.status().is_success(),
        state.config.write_mode,
        native_destination_for(&resolved_key),
    );
    if stored {
        state.resolver.note_source_use(&resolved_key, kept_claim);
        state
            .resolver
            .note_claimed_source_use(&claims.claimed_sources);
        // The same bytes `handle_signal` bills, split by the period each resource is kept for.
        let shares = request_stamp_shares(&resolved_key, &claims.named_sources, &decoded);
        record_stored_bytes(state, &resolved_key, signal.path(), &shares, decoded_bytes as u64);
    }

    let response = match processed {
        Processed::Stored => accepted_response(ingress, headers, Rejected { undecodable }),
        // The collector was not sent the items left out here, so its reply cannot say so.
        Processed::Relayed(response) if undecodable > 0 && response.status().is_success() => {
            accepted_response(ingress, headers, Rejected { undecodable })
        }
        Processed::Relayed(response) => response,
    };
    Ok((
        response,
        item_count,
        resolved_key.org_id.clone(),
        if stored { decoded_bytes } else { 0 },
    ))
}

#[expect(
    clippy::cognitive_complexity,
    clippy::too_many_lines,
    reason = "one linear request pass with an early return at each rejection; helpers would thread \
              a dozen locals back and forth"
)]
async fn handle_cloudflare_logpush_inner(
    state: &AppState,
    connector_id: &str,
    secret: Option<&str>,
    headers: &HeaderMap,
    body: impl Into<axum::body::Body>,
) -> Result<(Response, usize, String, LogpushOutcome), (ApiError, &'static str)> {
    let secret = extract_cloudflare_secret(headers, secret);
    let (Some(secret), true) = (secret, is_connector_id(connector_id)) else {
        warn!("Missing Cloudflare connector secret or malformed connector id");
        return Err((
            ApiError::unauthorized("Invalid connector credentials"),
            "auth",
        ));
    };
    Span::current().record("maple.cloudflare.connector_id", connector_id);

    let resolved = state
        .cloudflare_resolver
        .resolve_connector(connector_id, secret)
        .await
        .map_err(|error| {
            error!(error = %error, connector_id, "Cloudflare connector resolution failed");
            (
                ApiError::service_unavailable("Connector authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!(connector_id, "Invalid Cloudflare connector credentials");
            (
                ApiError::unauthorized("Invalid connector credentials"),
                "auth",
            )
        })?;

    Span::current().record("maple.org_id", resolved.org_id.as_str());
    Span::current().record("maple.ingest.self_managed", resolved.self_managed);
    Span::current().record("maple.ingest.clickhouse_ready", resolved.clickhouse_ready);

    debug!(
        connector_id = %resolved.connector_id,
        org_id = %resolved.org_id,
        key_id = %resolved.secret_key_id,
        "Authenticated Cloudflare Logpush connector"
    );
    // A paused source: acked like a paused GCP connector, nothing stored or billed.
    if resolved.source_pause.is_paused(current_time_millis()) {
        metrics::source_paused_drop(&resolved.org_id, Signal::Logs.path());
        debug!(
            org_id = %resolved.org_id,
            connector_id = %resolved.connector_id,
            "Cloudflare Logpush source paused; batch acked and dropped"
        );
        return Ok((
            StatusCode::OK.into_response(),
            0,
            resolved.org_id.clone(),
            LogpushOutcome::SourcePaused,
        ));
    }
    let content_type = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/x-ndjson")
        .to_ascii_lowercase();

    if !is_supported_cloudflare_content_type(&content_type) {
        state
            .cloudflare_resolver
            .record_failure(&resolved.connector_id, "Unsupported content type")
            .await;
        return Err((
            ApiError::unsupported_media_type(
                "Unsupported content type for Cloudflare Logpush payload",
            ),
            "unsupported_media",
        ));
    }

    let content_encoding = headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "identity");

    let gzip = match content_encoding.as_deref() {
        None => false,
        Some("gzip") => true,
        Some(_) => {
            let error = ApiError::unsupported_media_type("Unsupported content-encoding");
            state
                .cloudflare_resolver
                .record_failure(&resolved.connector_id, &error.message)
                .await;
            return Err((error, "decode"));
        }
    };

    // After header-only format checks and before the body is read or decoded,
    // as in `handle_signal_inner`. Cloudflare's destination-validation ping is
    // gated with everything else: it can only be told apart from a log batch
    // by decoding it.
    let _org_inflight_permit = admit_org_request_for_connector(
        state,
        &resolved.org_id,
        &resolved.connector_id,
        Some(Signal::Logs.path()),
    )
    .await
    .map_err(|error| {
            let kind = if error.status == StatusCode::PAYMENT_REQUIRED {
                "billing_limit"
            } else {
                "throttle"
            };
            (error, kind)
        })?;

    let (body, mut reservation) = match read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await
    {
        Ok(result) => result,
        Err(error) => {
            let kind = error.error_kind();
            if error.status == StatusCode::PAYLOAD_TOO_LARGE {
                state
                    .cloudflare_resolver
                    .record_failure(&resolved.connector_id, "Request body too large")
                    .await;
            }
            return Err((error, kind));
        }
    };
    Span::current().record("http.request.body.size", body.len());

    enum DecodedCloudflare {
        Validation,
        Records {
            request: ExportLogsServiceRequest,
            decoded_bytes: usize,
            memory: DecodeReservation,
        },
    }

    let max_decoded = state.config.max_decoded_body_bytes;
    let heap_budget = state.config.max_decode_heap_bytes;
    let busy = || (decode_busy(), "decode_busy");
    let resolved_for_build = resolved.clone();
    let decoded_cf = tokio::task::spawn_blocking(move || {
        let payload = if gzip {
            let invalid = || (ApiError::bad_request("Invalid gzip body"), "decode");
            let declared = decode_budget::gzip_declared_len(&body).ok_or_else(invalid)?;
            let declared = usize::try_from(declared).unwrap_or(usize::MAX);
            if declared > max_decoded {
                return Err((too_large_decoded(), "payload_too_large"));
            }
            if !reservation.try_add(declared as u64) {
                return Err(busy());
            }
            let inflated = gunzip_declared(&body, declared).map_err(|error| match error {
                GunzipError::Invalid(_) => invalid(),
                GunzipError::TooLarge => (too_large_decoded(), "payload_too_large"),
            })?;
            drop(body);
            Bytes::from(inflated)
        } else {
            body
        };
        let estimate = decode_budget::json_cost(&payload, heap_budget).map_err(
            |decode_budget::OverBudget| (over_decode_budget(heap_budget), "payload_too_large"),
        )?;
        if !reservation.try_add(estimate) {
            return Err(busy());
        }
        let decoded_bytes = payload.len();
        let parsed = parse_cloudflare_payload(&payload).map_err(|error| (error, "parse"))?;
        drop(payload);
        match parsed {
            ParsedCloudflarePayload::Validation => Ok(DecodedCloudflare::Validation),
            ParsedCloudflarePayload::Records(records) => {
                let request = build_cloudflare_logs_request(&resolved_for_build, records);
                reservation.shrink_to(estimate);
                Ok(DecodedCloudflare::Records {
                    request,
                    decoded_bytes,
                    memory: reservation,
                })
            }
        }
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Cloudflare Logpush decode task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })?;

    let decoded_cf = match decoded_cf {
        Ok(decoded_cf) => decoded_cf,
        Err((error, reason)) => {
            if reason != "decode_busy" && reason != "decode_panic" {
                state
                    .cloudflare_resolver
                    .record_failure(&resolved.connector_id, &error.message)
                    .await;
            }
            return Err((error, reason));
        }
    };

    match decoded_cf {
        DecodedCloudflare::Validation => {
            info!(connector_id = %resolved.connector_id, "Cloudflare validation ping accepted");
            Ok((
                StatusCode::OK.into_response(),
                0,
                resolved.org_id.clone(),
                LogpushOutcome::Validation,
            ))
        }
        DecodedCloudflare::Records {
            request,
            decoded_bytes,
            memory: mut decode_memory,
        } => {
            let item_count = count_log_items(&request);
            metrics::cloudflare_records(&resolved.dataset, item_count as u64);

            let resolved_key = ResolvedIngestKey {
                org_id: resolved.org_id.clone(),
                key_type: IngestKeyType::Connector,
                key_id: resolved.secret_key_id.clone(),
                self_managed: resolved.self_managed,
                clickhouse_ready: resolved.clickhouse_ready,
                source: None,
                default_source: resolved.source.clone(),
                org_retention: resolved.retention.org,
                retention: resolved.retention.stamps(),
            };
            let mut decoded = DecodedPayload::Logs(request);
            let mut retained = Retained::default();
            let decode_heap = decode_memory.held_bytes();
            let response = match process_decoded_payload(
                state,
                Signal::Logs,
                PayloadFormat::Protobuf,
                None,
                &mut decoded,
                &resolved_key,
                &[],
                &mut retained,
                Received {
                    bytes: decoded_bytes,
                    decode_heap,
                },
                Some(&mut decode_memory),
            )
            .await
            {
                Ok(response) => response,
                Err(error) => {
                    state
                        .cloudflare_resolver
                        .record_failure(&resolved.connector_id, &error.message)
                        .await;
                    let kind = delivery_error_kind(&error);
                    return Err((error, kind));
                }
            };

            let stored = batch_was_stored(
                response.status().is_success(),
                state.config.write_mode,
                native_destination_for(&resolved_key),
            );
            if !stored {
                let detail = format!(
                    "Upstream collector rejected batch (HTTP {})",
                    response.status().as_u16()
                );
                state
                    .cloudflare_resolver
                    .record_failure(&resolved.connector_id, &detail)
                    .await;
                return Ok((
                    response.into_response(),
                    0,
                    resolved.org_id.clone(),
                    LogpushOutcome::Rejected,
                ));
            }

            state
                .cloudflare_resolver
                .record_success(&resolved.connector_id)
                .await;
            state.resolver.note_source_use(&resolved_key, false);

            // Only the share the ingest rules left is metered.
            let metered_bytes = retained.metered_bytes(decoded_bytes);
            if resolved.org_id != SENTINEL_ORG_ID && metered_bytes > 0 {
                record_accepted_usage(
                    state,
                    &resolved.org_id,
                    Signal::Logs.path(),
                    metered_bytes as u64,
                    retained.metered_items(item_count) as u64,
                );
                let shares = [(resolved_key.retention.get(RetentionSignal::Logs), 1_usize)];
                record_stored_bytes(
                    state,
                    &resolved_key,
                    Signal::Logs.path(),
                    &shares,
                    metered_bytes as u64,
                );
            }

            Ok((
                response.into_response(),
                item_count,
                resolved.org_id.clone(),
                LogpushOutcome::Accepted,
            ))
        }
    }
}

/// Receives a Cloud Logging sink's Pub/Sub push subscription: one `LogEntry`
/// per request, unwrapped. Pub/Sub acks on 102/200/201/202/204 and redelivers
/// on anything else until the message's retention expires.
async fn handle_gcp_logpush(
    State(state): State<Arc<AppState>>,
    Path(connector_id): Path<String>,
    Query(query): Query<LogpushQuery>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();

    metrics::request_started();
    let _guard = InFlightGuard;

    let span = tracing::info_span!(
        "gcp_logpush",
        otel.name = "POST /v1/logpush/gcp/{connector_id}",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/logpush/gcp/{connector_id}",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "logs",
        "maple.org_id" = tracing::field::Empty,
        "maple.gcp.connector_id" = tracing::field::Empty,
        "maple.gcp.setup_report" = tracing::field::Empty,
        "maple.gcp.push_auth" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
    );
    let span_handle = span.clone();

    // Set up by the current script or Terraform: a token Pub/Sub signed.
    // Earlier subscriptions carry the secret in the URL.
    let token = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let credential = match (token, query.secret.as_deref()) {
        (Some(token), _) => Some(GcpPushCredential::Token(token)),
        (None, Some(secret)) => Some(GcpPushCredential::Secret(secret)),
        (None, None) => None,
    };
    let result = handle_gcp_logpush_inner(&state, &connector_id, credential, body)
        .instrument(span)
        .await;
    let duration = start.elapsed().as_secs_f64();

    match result {
        Ok((response, outcome)) => {
            span_handle.record("http.response.status_code", response.status().as_u16());
            match outcome {
                GcpPushOutcome::Accepted => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.item_count", 1);
                    metrics::request_completed("logs", "ok", "none", duration);
                    metrics::gcp_entry();
                }
                GcpPushOutcome::NotALogEntry => {
                    // Acked, but the entry is gone: an `Error` like every other
                    // rejection that loses the sender's data.
                    span_handle.record("error.type", "decode");
                    record_rejection_reason(
                        &span_handle,
                        200,
                        "decode",
                        "Push payload is not a LogEntry",
                    );
                    metrics::request_completed("logs", "error", "decode", duration);
                    metrics::gcp_parse_failure();
                }
                GcpPushOutcome::LogsDisabled => {
                    // The org asked for this, so it is neither an error nor
                    // data loss: `Ok`, told apart by the reject reason.
                    record_rejection_reason(
                        &span_handle,
                        200,
                        "logs_disabled",
                        "Log forwarding is turned off for this connector",
                    );
                    metrics::request_completed("logs", "ok", "none", duration);
                    metrics::gcp_disabled_drop();
                }
                GcpPushOutcome::SetupReport => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.gcp.setup_report", true);
                    metrics::request_completed("logs", "ok", "none", duration);
                }
                GcpPushOutcome::SourcePaused => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.reject_reason", "source_paused");
                    metrics::request_completed("logs", "ok", "none", duration);
                }
                GcpPushOutcome::AuditEvent => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.item_count", 1);
                    span_handle.record("maple.signal", TelemetrySignal::AuditTrail.as_str());
                    metrics::request_completed(
                        TelemetrySignal::AuditTrail.as_str(),
                        "ok",
                        "none",
                        duration,
                    );
                    metrics::gcp_entry();
                }
                GcpPushOutcome::RulesScanBudget => {
                    // Acked, but the entry is gone: an `Error`, like a decode failure.
                    let kind = INGEST_RULES_SCAN_BUDGET.error_kind;
                    span_handle.record("error.type", kind);
                    record_rejection_reason(&span_handle, 200, kind, "Ingest rules scan budget exceeded");
                    metrics::request_completed("logs", "error", kind, duration);
                }
            }
            response
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed("logs", "error", error_kind, duration);
            if error_kind == "auth" {
                metrics::gcp_auth_failure();
            }
            error.into_response()
        }
    }
}

enum GcpPushCredential<'a> {
    Token(&'a str),
    Secret(&'a str),
}

/// Returns Ok((ack response, what the ack means)) or
/// Err((ApiError, error_kind_label)).
#[expect(
    clippy::too_many_lines,
    reason = "one linear request pass with early returns for each GCP push outcome"
)]
async fn handle_gcp_logpush_inner(
    state: &AppState,
    connector_id: &str,
    credential: Option<GcpPushCredential<'_>>,
    body: impl Into<axum::body::Body>,
) -> Result<(Response, GcpPushOutcome), (ApiError, &'static str)> {
    let unauthorized = || {
        (
            ApiError::unauthorized("Invalid connector credentials"),
            "auth",
        )
    };
    let credential = credential.filter(|credential| match credential {
        GcpPushCredential::Token(value) => {
            let trimmed = value.trim();
            !trimmed.is_empty() && trimmed.len() <= MAX_GCP_OIDC_TOKEN_LEN
        }
        GcpPushCredential::Secret(value) => {
            let trimmed = value.trim();
            !trimmed.is_empty() && trimmed.len() <= MAX_CONNECTOR_SECRET_LEN
        }
    });
    let (Some(credential), true) = (credential, is_connector_id(connector_id)) else {
        warn!("Missing GCP connector credentials or malformed connector id");
        return Err(unauthorized());
    };
    Span::current().record("maple.gcp.connector_id", connector_id);

    let lookup = match credential {
        GcpPushCredential::Token(token) => {
            Span::current().record("maple.gcp.push_auth", "oidc");
            state
                .gcp_resolver
                .resolve_connector_by_token(connector_id, token.trim())
                .await
        }
        GcpPushCredential::Secret(secret) => {
            Span::current().record("maple.gcp.push_auth", "secret");
            state
                .gcp_resolver
                .resolve_connector(connector_id, secret.trim())
                .await
        }
    };
    let resolved = lookup
        .map_err(|error| {
            error!(error = %error, connector_id, "GCP connector resolution failed");
            (
                ApiError::service_unavailable("Connector authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!(connector_id, "Invalid GCP connector credentials");
            unauthorized()
        })?;
    let org_id = resolved.key.org_id.as_str();

    Span::current().record("maple.org_id", org_id);
    if resolved.confirms_log_forwarding {
        state
            .gcp_resolver
            .confirm_log_forwarding(connector_id)
            .await;
    }
    Span::current().record("maple.ingest.self_managed", resolved.key.self_managed);
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved.key.clickhouse_ready,
    );

    let _gcp_inflight_permit = state
        .gcp_inflight_limiter
        .try_acquire(org_id)
        .ok_or_else(|| {
            // Not `warn!`: a busy sink meets this cap by design, once per
            // refused log line. `org_throttled` counts it.
            debug!(
                org_id,
                connector_id, "Per-org in-flight GCP push limit exceeded"
            );
            (
                ApiError::too_many_requests("Per-org ingest limit exceeded"),
                "throttle",
            )
        })?;

    let _org_inflight_permit =
        admit_org_request_for_connector(state, org_id, connector_id, None)
            .await
            .map_err(|error| (error, "throttle"))?;

    let (body, mut reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await
    .map_err(|error| {
        let kind = error.error_kind();
        (error, kind)
    })?;
    let body_len = body.len();
    Span::current().record("http.request.body.size", body_len);

    enum GcpParsed {
        SetupReport(gcp_logging::SetupReport),
        LogsDisabled,
        SourcePaused,
        NotALogEntry,
        AuditEvent {
            row: Vec<u8>,
            reservation: DecodeReservation,
        },
        Log {
            request: ExportLogsServiceRequest,
            reservation: DecodeReservation,
        },
    }

    let heap_budget = state.config.max_decode_heap_bytes;
    let logs_enabled = resolved.logs_enabled;
    let source_paused = resolved.source_pause.is_paused(current_time_millis());
    let stores_audit_trail = state.config.stores_audit_trail();
    let parse_connector_id = connector_id.to_owned();
    let parse_org_id = org_id.to_owned();
    let parse_source_id = resolved.key.source_public_id().map(str::to_owned);

    let parsed = tokio::task::spawn_blocking(move || {
        let estimate = decode_budget::json_cost(&body, heap_budget).map_err(
            |decode_budget::OverBudget| (over_decode_budget(heap_budget), "payload_too_large"),
        )?;
        if !reservation.try_add(estimate) {
            return Err((decode_busy(), "decode_busy"));
        }
        // A setup script run reporting what it applied. Ahead of everything a log
        // goes through: it is told to a connector whose log forwarding is off as
        // well, and it is neither stored nor metered.
        if let Some(report) = gcp_logging::parse_setup_report(&body) {
            return Ok(GcpParsed::SetupReport(report));
        }
        if !logs_enabled {
            return Ok(GcpParsed::LogsDisabled);
        }
        if source_paused {
            return Ok(GcpParsed::SourcePaused);
        }
        let Some(entry) = gcp_logging::parse_log_entry(&body) else {
            return Ok(GcpParsed::NotALogEntry);
        };
        if stores_audit_trail {
            let now_ms = audit_trail::now_ms();
            if let Some(event) = audit_trail::gcp_entry(&entry, now_ms) {
                let row = event.to_row(&parse_org_id, now_ms);
                drop(entry);
                drop(body);
                reservation.shrink_to(row.len() as u64);
                return Ok(GcpParsed::AuditEvent { row, reservation });
            }
        }
        let request = gcp_logging::build_logs_request(
            &entry,
            &gcp_logging::Connector {
                id: &parse_connector_id,
                org_id: &parse_org_id,
                source_id: parse_source_id.as_deref(),
            },
            current_time_unix_nano(),
        );
        drop(entry);
        drop(body);
        reservation.shrink_to(estimate);
        Ok(GcpParsed::Log {
            request,
            reservation,
        })
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "GCP Logpush decode task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })??;

    let (request, mut decode_memory) = match parsed {
        GcpParsed::SetupReport(report) => {
            if !state
                .gcp_resolver
                .take_setup_report_slot(connector_id)
                .await
            {
                warn!(org_id, connector_id, "GCP setup report rate limit exceeded");
                return Err((
                    ApiError::too_many_requests("Too many setup reports"),
                    "throttle",
                ));
            }
            state
                .gcp_resolver
                .store
                .record_gcp_setup_report(connector_id, report, current_time_millis())
                .await
                .map_err(|error| {
                    error!(error = %error, connector_id, "Failed to record GCP setup report");
                    (
                        ApiError::service_unavailable("Setup report could not be recorded"),
                        "setup_report",
                    )
                })?;
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::SetupReport));
        }
        GcpParsed::LogsDisabled => {
            // Acked, not rejected: the sink keeps pushing until the customer removes
            // it, and Pub/Sub would redeliver every refused entry for its retention.
            debug!(
                org_id,
                connector_id, "GCP log forwarding is off; entry acked and dropped"
            );
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::LogsDisabled));
        }
        GcpParsed::SourcePaused => {
            metrics::source_paused_drop(org_id, Signal::Logs.path());
            debug!(
                org_id,
                connector_id, "GCP integration source paused; entry acked and dropped"
            );
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::SourcePaused));
        }
        GcpParsed::NotALogEntry => {
            // Not `warn!`: a wrapped subscription fails this way on every log line.
            debug!(
                org_id,
                connector_id,
                body_bytes = body_len,
                "GCP push payload is not a LogEntry; acked and dropped"
            );
            metrics::org_data_loss(org_id, Signal::Logs.path(), "decode");
            state
                .gcp_resolver
                .record_health(connector_id, Some(gcp_logging::NOT_A_LOG_ENTRY))
                .await;
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::NotALogEntry));
        }
        GcpParsed::AuditEvent {
            row,
            reservation: _reservation,
        } => {
            // Refused, Pub/Sub redelivers with backoff: delayed, not lost.
            audit_trail_rate_gate(state, org_id, "gcp", AUDIT_TRAIL_GCP_ORG_RPS)
                .await
                .map_err(|error| (error, "throttle"))?;
            let pipeline = native_rows_pipeline_for(
                state,
                ExportDestination::Tinybird,
                "Audit event storage is not configured",
            )
            .map_err(|error| (error, "forward"))?;
            if let Err(error) = store_audit_trail_rows(pipeline, org_id, vec![row]).await {
                state
                    .gcp_resolver
                    .record_health(connector_id, Some(gcp_logging::ENTRY_NOT_STORED))
                    .await;
                return Err((error, "forward"));
            }
            state.gcp_resolver.record_health(connector_id, None).await;
            state.resolver.note_source_use(&resolved.key, false);
            return Ok((StatusCode::OK.into_response(), GcpPushOutcome::AuditEvent));
        }
        GcpParsed::Log {
            request,
            reservation,
        } => (request, reservation),
    };

    if let Some(error) = entitlement_rejection(state, org_id, Signal::Logs.path()).await {
        state
            .gcp_resolver
            .record_health(connector_id, Some(gcp_logging::OVER_PLAN_LIMIT))
            .await;
        return Err((error, "billing_limit"));
    }
    let mut retained = Retained::default();
    let decode_heap = decode_memory.held_bytes();
    let response = match process_decoded_payload(
        state,
        Signal::Logs,
        PayloadFormat::Protobuf,
        None,
        &mut DecodedPayload::Logs(request),
        &resolved.key,
        &[],
        &mut retained,
        Received {
            bytes: body_len,
            decode_heap,
        },
        Some(&mut decode_memory),
    )
    .await
    {
        Ok(response) => response,
        // The same entry and rules are refused on every redelivery: ack it instead.
        Err(error) if error.error_kind() == INGEST_RULES_SCAN_BUDGET.error_kind => {
            state
                .gcp_resolver
                .record_health(connector_id, Some(gcp_logging::RULES_SCAN_BUDGET))
                .await;
            return Ok((
                StatusCode::OK.into_response(),
                GcpPushOutcome::RulesScanBudget,
            ));
        }
        Err(error) => {
            state
                .gcp_resolver
                .record_health(connector_id, Some(gcp_logging::ENTRY_NOT_STORED))
                .await;
            let kind = delivery_error_kind(&error);
            return Err((error, kind));
        }
    };
    if !batch_was_stored(
        response.status().is_success(),
        state.config.write_mode,
        native_destination_for(&resolved.key),
    ) {
        state
            .gcp_resolver
            .record_health(connector_id, Some(gcp_logging::ENTRY_NOT_STORED))
            .await;
        return Err((
            ApiError::new(
                response.status(),
                format!(
                    "Upstream collector rejected batch (HTTP {})",
                    response.status().as_u16()
                ),
            ),
            "forward",
        ));
    }
    state.gcp_resolver.record_health(connector_id, None).await;
    state.resolver.note_source_use(&resolved.key, false);

    // Metered on the push body, scaled to what the ingest rules left; nothing when they dropped it.
    let metered_bytes = retained.metered_bytes(body_len);
    if metered_bytes > 0 {
        record_accepted_usage(
            state,
            org_id,
            Signal::Logs.path(),
            metered_bytes as u64,
            retained.metered_items(1) as u64,
        );
        let shares = [(resolved.key.retention.get(RetentionSignal::Logs), 1_usize)];
        record_stored_bytes(state, &resolved.key, Signal::Logs.path(), &shares, metered_bytes as u64);
    }

    Ok((response.into_response(), GcpPushOutcome::Accepted))
}

/// Connector ids are generated by the API; anything outside this alphabet is
/// refused before it reaches this handler's span, its logs, or Postgres.
/// The push service account a connector's setup creates in its host project,
/// named as `gcpConnectorResourceNames` in `@maple/domain/gcp` names it.
fn gcp_push_service_account(connector_id: &str, project_id: &str) -> String {
    let hex: String = connector_id
        .chars()
        .filter(|c| *c != '-')
        .take(19)
        .collect();
    format!("maple-push-{hex}@{project_id}.iam.gserviceaccount.com")
}

fn is_connector_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// The plaintext stream secret Firehose sends with every delivery.
const FIREHOSE_ACCESS_KEY_HEADER: &str = "x-amz-firehose-access-key";
const FIREHOSE_REQUEST_ID_HEADER: &str = "x-amz-firehose-request-id";

/// What Firehose's HTTP endpoint destination expects back.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FirehoseResponseBody<'a> {
    request_id: &'a str,
    timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<&'a str>,
}

fn firehose_response(status: StatusCode, request_id: &str, error: Option<&ApiError>) -> Response {
    let body = FirehoseResponseBody {
        request_id,
        timestamp: current_time_millis(),
        error_message: error.map(|error| error.message.as_str()),
    };
    let mut response = (status, axum::Json(body)).into_response();
    let retry_after = error.and_then(|error| error.kind.retry_after_seconds);
    if let Some(value) =
        retry_after.and_then(|seconds| HeaderValue::from_str(&seconds.to_string()).ok())
    {
        response.headers_mut().insert(RETRY_AFTER, value);
    }
    response
}

/// Receives a CloudWatch metric stream through Amazon Data Firehose's HTTP
/// endpoint destination. Firehose retries anything but a 200 until its retry
/// window ends, so a delivery that can never decode is acked.
async fn handle_aws_firehose(
    State(state): State<Arc<AppState>>,
    Path(connection_id): Path<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();

    metrics::request_started();
    let _guard = InFlightGuard;

    let span = tracing::info_span!(
        "aws_firehose",
        otel.name = "POST /v1/firehose/aws/{connection_id}",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/firehose/aws/{connection_id}",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "metrics",
        "maple.org_id" = tracing::field::Empty,
        "maple.aws.connection_id" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.decoded_bytes" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
    );
    let span_handle = span.clone();

    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    // The body's `requestId` replaces this once the body is read.
    let mut request_id = header(FIREHOSE_REQUEST_ID_HEADER)
        .unwrap_or_default()
        .to_owned();
    let content_encoding = header(CONTENT_ENCODING.as_str())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "identity");
    let result = handle_aws_firehose_inner(
        &state,
        &connection_id,
        header(FIREHOSE_ACCESS_KEY_HEADER),
        content_encoding.as_deref(),
        body,
        &mut request_id,
    )
    .instrument(span)
    .await;
    let duration = start.elapsed().as_secs_f64();
    let signal = Signal::Metrics.path();

    match result {
        Ok(outcome) => {
            span_handle.record("http.response.status_code", StatusCode::OK.as_u16());
            match outcome {
                AwsStreamOutcome::Accepted { item_count } => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.item_count", item_count);
                    metrics::request_completed(signal, "ok", "none", duration);
                }
                AwsStreamOutcome::Undecodable => {
                    // Acked, but the metrics are gone: an `Error` like every
                    // other rejection that loses the sender's data.
                    span_handle.record("error.type", "decode");
                    record_rejection_reason(
                        &span_handle,
                        200,
                        "decode",
                        "Firehose delivery is not OpenTelemetry 1.0 metric stream records",
                    );
                    metrics::request_completed(signal, "error", "decode", duration);
                }
                AwsStreamOutcome::SourcePaused => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.reject_reason", "source_paused");
                    metrics::request_completed(signal, "ok", "none", duration);
                }
            }
            firehose_response(StatusCode::OK, &request_id, None)
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed(signal, "error", error_kind, duration);
            firehose_response(error.status, &request_id, Some(&error))
        }
    }
}

/// Returns what the ack means, or Err((ApiError, error_kind_label)).
/// `request_id` takes the body's `requestId` once the body is read.
async fn handle_aws_firehose_inner(
    state: &AppState,
    connection_id: &str,
    access_key: Option<&str>,
    content_encoding: Option<&str>,
    body: impl Into<axum::body::Body>,
    request_id: &mut String,
) -> Result<AwsStreamOutcome, (ApiError, &'static str)> {
    let unauthorized = || {
        (
            ApiError::unauthorized("Invalid connection credentials"),
            "auth",
        )
    };
    let access_key = access_key
        .map(str::trim)
        .filter(|key| !key.is_empty() && key.len() <= MAX_CONNECTOR_SECRET_LEN);
    let (Some(access_key), true) = (access_key, is_aws_connection_id(connection_id)) else {
        warn!("Missing Firehose access key or malformed AWS connection id");
        return Err(unauthorized());
    };
    Span::current().record("maple.aws.connection_id", connection_id);

    let resolved = state
        .aws_resolver
        .resolve_connection(connection_id, access_key)
        .await
        .map_err(|error| {
            error!(error = %error, connection_id, "AWS connection resolution failed");
            (
                ApiError::service_unavailable("Connection authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!(connection_id, "Invalid AWS metric stream credentials");
            unauthorized()
        })?;
    let org_id = resolved.key.org_id.as_str();
    let signal = Signal::Metrics.path();

    Span::current().record("maple.org_id", org_id);
    Span::current().record("maple.ingest.self_managed", resolved.key.self_managed);
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved.key.clickhouse_ready,
    );

    // A paused integration source: acked like a paused token source, nothing stored or billed.
    if resolved.source_pause.is_paused(current_time_millis()) {
        metrics::source_paused_drop(org_id, signal);
        debug!(
            org_id,
            connection_id, "AWS integration source paused; delivery acked and dropped"
        );
        return Ok(AwsStreamOutcome::SourcePaused);
    }

    // Before the body is decoded, so a denied org's delivery is not gunzipped.
    let _org_inflight_permit =
        match admit_org_request_for_connector(state, org_id, connection_id, Some(signal)).await {
        Ok(permit) => permit,
        Err(error) if error.status == StatusCode::PAYMENT_REQUIRED => {
            state
                .aws_resolver
                .record_health(connection_id, Some(aws_metric_stream::OVER_PLAN_LIMIT))
                .await;
            return Err((error, "billing_limit"));
        }
        Err(error) => return Err((error, "throttle")),
    };

    let (body, reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
    )
    .await
    .map_err(|error| {
        let kind = error.error_kind();
        (error, kind)
    })?;
    Span::current().record("http.request.body.size", body.len());

    let Some((requests, decoded_heap, decode_memory)) = read_delivery(
        state,
        connection_id,
        org_id,
        content_encoding,
        body,
        reservation,
        request_id,
    )
    .await?
    else {
        return Ok(AwsStreamOutcome::Undecodable);
    };
    let item_count = store_delivery(
        state,
        connection_id,
        &resolved.key,
        requests,
        decoded_heap,
        decode_memory,
    )
    .await?;
    Ok(AwsStreamOutcome::Accepted { item_count })
}

/// The delivery's metric requests, 1x decoded heap estimate, and held decode
/// reservation, or `None` for one that can never decode (already acked and
/// recorded as lost). Sets `request_id` from the body.
async fn read_delivery(
    state: &AppState,
    connection_id: &str,
    org_id: &str,
    content_encoding: Option<&str>,
    body: Bytes,
    mut reservation: DecodeReservation,
    request_id: &mut String,
) -> Result<Option<(Vec<ExportMetricsServiceRequest>, u64, DecodeReservation)>, (ApiError, &'static str)>
{
    let gzip = match content_encoding {
        None => false,
        Some("gzip") => true,
        Some(_) => {
            ack_undecodable_delivery(state, connection_id, org_id).await;
            return Ok(None);
        }
    };
    let max_decoded = state.config.max_decoded_body_bytes;
    let heap_budget = state.config.max_decode_heap_bytes;
    if !reservation.try_reserve_to(body.len() as u64) {
        return Err((decode_busy(), "decode_busy"));
    }

    enum DeliveryDecode {
        Ok(Vec<ExportMetricsServiceRequest>, u64, DecodeReservation),
        Busy,
        TooLarge,
        Unreadable,
    }

    let (body_request_id, outcome) = tokio::task::spawn_blocking(move || {
        let payload = if gzip {
            let Some(declared) = decode_budget::gzip_declared_len(&body) else {
                return (None, DeliveryDecode::Unreadable);
            };
            let declared = usize::try_from(declared).unwrap_or(usize::MAX);
            if declared > max_decoded {
                return (None, DeliveryDecode::TooLarge);
            }
            if !reservation.try_add(declared as u64) {
                return (None, DeliveryDecode::Busy);
            }
            let inflated = match gunzip_declared(&body, declared) {
                Ok(inflated) => inflated,
                Err(GunzipError::TooLarge) => return (None, DeliveryDecode::TooLarge),
                Err(GunzipError::Invalid(_)) => return (None, DeliveryDecode::Unreadable),
            };
            drop(body);
            reservation.shrink_to(inflated.len() as u64);
            Bytes::from(inflated)
        } else {
            body
        };
        let Ok(estimate) = decode_budget::json_cost(&payload, heap_budget) else {
            return (None, DeliveryDecode::TooLarge);
        };
        if !reservation.try_add(estimate) {
            return (None, DeliveryDecode::Busy);
        }
        let Some(delivery) = aws_metric_stream::parse_delivery(&payload) else {
            return (None, DeliveryDecode::Unreadable);
        };
        drop(payload);
        // Raw/inflated bytes are gone; only the parsed delivery envelope remains alive.
        let envelope_bytes = delivery.retained_bytes().min(estimate);
        reservation.shrink_to(envelope_bytes);
        let body_request_id = delivery.request_id.clone();
        match delivery.metric_requests_budgeted(max_decoded, heap_budget, &mut reservation) {
            Ok((requests, decoded_heap)) => {
                drop(delivery);
                // Hold 2x the decoded protobuf heap across `build_metrics_request` where
                // the decoded requests and mapped output coexist, then shrink back to 1x
                // once `requests` is dropped in `store_delivery`.
                let peak_2x = decoded_heap.saturating_mul(2);
                if reservation.held_bytes() > peak_2x {
                    reservation.shrink_to(peak_2x);
                } else if !reservation.try_reserve_to(peak_2x) {
                    return (body_request_id, DeliveryDecode::Busy);
                }
                (
                    body_request_id,
                    DeliveryDecode::Ok(requests, decoded_heap, reservation),
                )
            }
            Err(aws_metric_stream::RecordError::Busy) => (body_request_id, DeliveryDecode::Busy),
            Err(aws_metric_stream::RecordError::TooLarge) => {
                (body_request_id, DeliveryDecode::TooLarge)
            }
            Err(aws_metric_stream::RecordError::Unreadable) => {
                (body_request_id, DeliveryDecode::Unreadable)
            }
        }
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "AWS Firehose decode task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })?;

    if let Some(body_request_id) = body_request_id {
        *request_id = body_request_id;
    }
    match outcome {
        DeliveryDecode::Ok(requests, decoded_heap, reservation) => {
            Ok(Some((requests, decoded_heap, reservation)))
        }
        DeliveryDecode::Busy => Err((decode_busy(), "decode_busy")),
        DeliveryDecode::TooLarge => {
            Err(refuse_oversized_delivery(state, connection_id, org_id).await)
        }
        DeliveryDecode::Unreadable => {
            ack_undecodable_delivery(state, connection_id, org_id).await;
            Ok(None)
        }
    }
}

/// Converts, stores and meters a delivery's metrics; returns the points stored.
async fn store_delivery(
    state: &AppState,
    connection_id: &str,
    key: &ResolvedIngestKey,
    requests: Vec<ExportMetricsServiceRequest>,
    decoded_heap: u64,
    mut decode_memory: DecodeReservation,
) -> Result<usize, (ApiError, &'static str)> {
    let org_id = key.org_id.as_str();
    let signal = Signal::Metrics.path();
    let build_connection_id = connection_id.to_owned();
    let build_org_id = org_id.to_owned();
    let build_source_id = key.source_public_id().map(str::to_owned);
    // Metered as CloudWatch sent it, not as the larger expansion Maple stores.
    let (received_bytes, build_result) = tokio::task::spawn_blocking(move || {
        let received_bytes: usize = requests.iter().map(Message::encoded_len).sum();
        let built = aws_metric_stream::build_metrics_request(
            &requests,
            &aws_metric_stream::Connection {
                id: &build_connection_id,
                org_id: &build_org_id,
                source_id: build_source_id.as_deref(),
            },
        );
        drop(requests);
        let build_result = built.map(|built| {
            decode_memory.shrink_to(decoded_heap);
            (DecodedPayload::Metrics(built), decode_memory)
        });
        (received_bytes, build_result)
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "AWS Firehose metrics build task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })?;
    Span::current().record("maple.ingest.decoded_bytes", received_bytes);

    let Ok((mut decoded, mut decode_memory)) = build_result else {
        return Err(refuse_oversized_delivery(state, connection_id, org_id).await);
    };
    let item_count = decoded.item_count();
    let mut retained = Retained::default();
    if item_count > 0 {
        let decode_heap = decode_memory.held_bytes();
        let response = match process_decoded_payload(
            state,
            Signal::Metrics,
            PayloadFormat::Protobuf,
            None,
            &mut decoded,
            key,
            &[],
            &mut retained,
            Received {
                bytes: received_bytes,
                decode_heap,
            },
            Some(&mut decode_memory),
        )
        .await
        {
            Ok(response) => response,
            Err(error) => {
                state
                    .aws_resolver
                    .record_health(connection_id, Some(aws_metric_stream::DELIVERY_NOT_STORED))
                    .await;
                let kind = delivery_error_kind(&error);
                return Err((error, kind));
            }
        };
        if !batch_was_stored(
            response.status().is_success(),
            state.config.write_mode,
            native_destination_for(key),
        ) {
            state
                .aws_resolver
                .record_health(connection_id, Some(aws_metric_stream::DELIVERY_NOT_STORED))
                .await;
            return Err((
                ApiError::new(
                    response.status(),
                    format!(
                        "Upstream collector rejected delivery (HTTP {})",
                        response.status().as_u16()
                    ),
                ),
                "forward",
            ));
        }
    }
    state.aws_resolver.record_health(connection_id, None).await;
    state.resolver.note_source_use(key, false);

    // Only the share the ingest rules left is metered.
    let metered_bytes = retained.metered_bytes(received_bytes);
    let stored = retained.metered_items(item_count);
    if stored > 0 && metered_bytes > 0 {
        record_accepted_usage(state, org_id, signal, metered_bytes as u64, stored as u64);
        let shares = [(key.retention.get(RetentionSignal::Metrics), 1_usize)];
        record_stored_bytes(state, key, signal, &shares, metered_bytes as u64);
    }
    Ok(stored)
}

/// A delivery that can never decode: acked so Firehose does not retry it, and
/// counted as lost.
async fn ack_undecodable_delivery(state: &AppState, connection_id: &str, org_id: &str) {
    // Not `warn!`: a stream in the wrong output format fails this way on every delivery.
    debug!(
        org_id,
        connection_id, "AWS metric stream delivery cannot be decoded; acked and dropped"
    );
    metrics::org_data_loss(org_id, Signal::Metrics.path(), "decode");
    state
        .aws_resolver
        .record_health(connection_id, Some(aws_metric_stream::UNREADABLE_DELIVERY))
        .await;
}

/// Firehose does not retry a 413, so the delivery is lost.
async fn refuse_oversized_delivery(
    state: &AppState,
    connection_id: &str,
    org_id: &str,
) -> (ApiError, &'static str) {
    warn!(
        org_id,
        connection_id, "AWS metric stream delivery decodes past the size limit"
    );
    metrics::org_data_loss(org_id, Signal::Metrics.path(), "payload_too_large");
    state
        .aws_resolver
        .record_health(connection_id, Some(aws_metric_stream::DELIVERY_TOO_LARGE))
        .await;
    (
        ApiError::payload_too_large("Decoded delivery too large"),
        "payload_too_large",
    )
}

/// `aws_connections.id` is a lowercase UUID; anything else is refused before
/// it reaches Postgres.
fn is_aws_connection_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}

enum ParsedCloudflarePayload {
    Validation,
    Records(Vec<JsonMap<String, JsonValue>>),
}

fn is_supported_cloudflare_content_type(content_type: &str) -> bool {
    content_type.contains("json")
        || content_type.contains("ndjson")
        || content_type.contains("text/plain")
        || content_type == "application/octet-stream"
}

fn parse_cloudflare_payload(payload: &[u8]) -> Result<ParsedCloudflarePayload, ApiError> {
    let text = std::str::from_utf8(payload)
        .map_err(|_| ApiError::bad_request("Cloudflare Logpush payload must be UTF-8 JSON"))?;
    let trimmed = text.trim();

    if trimmed.is_empty() {
        return Err(ApiError::bad_request(
            "Cloudflare Logpush payload was empty",
        ));
    }

    if trimmed.contains('\n') && !trimmed.starts_with('[') {
        let mut records = Vec::new();
        for line in trimmed.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let value: JsonValue = serde_json::from_str(line)
                .map_err(|_| ApiError::bad_request("Invalid Cloudflare NDJSON payload"))?;
            match value {
                JsonValue::Object(object) => records.push(object),
                _ => {
                    return Err(ApiError::bad_request(
                        "Cloudflare NDJSON payload must contain JSON objects",
                    ))
                }
            }
        }

        if records.is_empty() {
            return Err(ApiError::bad_request(
                "Cloudflare Logpush payload was empty",
            ));
        }

        return Ok(ParsedCloudflarePayload::Records(records));
    }

    if trimmed.starts_with('[') {
        let value: JsonValue = serde_json::from_str(trimmed)
            .map_err(|_| ApiError::bad_request("Invalid Cloudflare JSON array payload"))?;
        return extract_cloudflare_records(value);
    }

    if trimmed.starts_with('{') {
        let value: JsonValue = serde_json::from_str(trimmed)
            .map_err(|_| ApiError::bad_request("Invalid Cloudflare JSON payload"))?;
        return extract_cloudflare_records(value);
    }

    Err(ApiError::bad_request(
        "Cloudflare Logpush payload must be a JSON object, JSON array, or NDJSON",
    ))
}

fn extract_cloudflare_records(value: JsonValue) -> Result<ParsedCloudflarePayload, ApiError> {
    match value {
        JsonValue::Object(object) => {
            if object.len() == 1
                && object
                    .get("content")
                    .and_then(JsonValue::as_str)
                    .is_some_and(|value| value == "tests")
            {
                return Ok(ParsedCloudflarePayload::Validation);
            }

            Ok(ParsedCloudflarePayload::Records(vec![object]))
        }
        JsonValue::Array(values) => {
            let mut records = Vec::with_capacity(values.len());
            for value in values {
                match value {
                    JsonValue::Object(object) => records.push(object),
                    _ => {
                        return Err(ApiError::bad_request(
                            "Cloudflare JSON array payload must contain JSON objects",
                        ))
                    }
                }
            }

            if records.is_empty() {
                return Err(ApiError::bad_request(
                    "Cloudflare Logpush payload was empty",
                ));
            }

            Ok(ParsedCloudflarePayload::Records(records))
        }
        _ => Err(ApiError::bad_request(
            "Cloudflare Logpush payload must be a JSON object, JSON array, or NDJSON",
        )),
    }
}

fn build_cloudflare_logs_request(
    resolved: &ResolvedCloudflareConnector,
    records: Vec<JsonMap<String, JsonValue>>,
) -> ExportLogsServiceRequest {
    let log_records = records
        .into_iter()
        .map(|record| build_cloudflare_log_record(resolved, &record))
        .collect();

    ExportLogsServiceRequest {
        resource_logs: vec![ResourceLogs {
            resource: Some(Resource {
                attributes: build_cloudflare_resource_attributes(resolved),
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            }),
            schema_url: String::new(),
            scope_logs: vec![ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "cloudflare.logpush".to_owned(),
                    version: "http_requests".to_owned(),
                    attributes: Vec::new(),
                    dropped_attributes_count: 0,
                }),
                schema_url: String::new(),
                log_records,
            }],
        }],
    }
}

fn build_cloudflare_resource_attributes(resolved: &ResolvedCloudflareConnector) -> Vec<KeyValue> {
    let mut attributes = vec![
        string_attribute("maple_org_id", &resolved.org_id),
        string_attribute("maple_ingest_source", CLOUDFLARE_LOGPUSH_SOURCE),
        string_attribute("maple_ingest_key_type", IngestKeyType::Connector.as_str()),
        string_attribute("cloud.provider", "cloudflare"),
        string_attribute("cloudflare.dataset", &resolved.dataset),
        string_attribute("cloudflare.zone_name", &resolved.zone_name),
        string_attribute("maple_cloudflare_connector_id", &resolved.connector_id),
        string_attribute("service.name", &resolved.service_name),
    ];
    if let Some(source) = &resolved.source {
        attributes.push(string_attribute(SOURCE_ID_ATTRIBUTE, &source.public_id));
    }
    attributes
}

fn build_cloudflare_log_record(
    _resolved: &ResolvedCloudflareConnector,
    record: &JsonMap<String, JsonValue>,
) -> LogRecord {
    let timestamp = record
        .get("EdgeStartTimestamp")
        .and_then(parse_cloudflare_timestamp)
        .or_else(|| {
            record
                .get("EdgeEndTimestamp")
                .and_then(parse_cloudflare_timestamp)
        })
        .unwrap_or_else(current_time_unix_nano);

    let status_code = record
        .get("EdgeResponseStatus")
        .and_then(parse_status_code)
        .unwrap_or(0);
    let (severity_text, severity_number) = severity_from_status(status_code);
    let body = build_cloudflare_body(record, status_code);
    let attributes = record
        .iter()
        .filter_map(|(key, value)| json_value_to_attribute(key, value))
        .collect();

    LogRecord {
        time_unix_nano: timestamp,
        observed_time_unix_nano: timestamp,
        severity_number,
        severity_text: severity_text.to_owned(),
        body: Some(AnyValue {
            value: Some(any_value::Value::StringValue(body)),
        }),
        attributes,
        dropped_attributes_count: 0,
        flags: 0,
        trace_id: Vec::new(),
        span_id: Vec::new(),
        event_name: String::new(),
    }
}

fn build_cloudflare_body(record: &JsonMap<String, JsonValue>, status_code: u16) -> String {
    let method = record
        .get("ClientRequestMethod")
        .and_then(JsonValue::as_str)
        .unwrap_or("UNKNOWN");
    let host = record
        .get("ClientRequestHost")
        .and_then(JsonValue::as_str)
        .unwrap_or("-");
    let uri = record
        .get("ClientRequestURI")
        .and_then(JsonValue::as_str)
        .unwrap_or("");

    format!("{method} {host}{uri} -> {status_code}")
}

fn parse_status_code(value: &JsonValue) -> Option<u16> {
    value
        .as_u64()
        .and_then(|value| u16::try_from(value).ok())
        .or_else(|| value.as_str().and_then(|value| value.parse::<u16>().ok()))
}

fn severity_from_status(status_code: u16) -> (&'static str, i32) {
    if status_code >= 500 {
        return ("ERROR", 17);
    }
    if status_code >= 400 {
        return ("WARN", 13);
    }

    ("INFO", 9)
}

fn parse_cloudflare_timestamp(value: &JsonValue) -> Option<u64> {
    match value {
        JsonValue::Number(number) => number.as_u64().map(normalize_numeric_timestamp),
        JsonValue::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Ok(value) = trimmed.parse::<u64>() {
                return Some(normalize_numeric_timestamp(value));
            }
            DateTime::parse_from_rfc3339(trimmed)
                .ok()
                .and_then(|value| value.timestamp_nanos_opt())
                .and_then(|value| u64::try_from(value).ok())
        }
        _ => None,
    }
}

fn normalize_numeric_timestamp(value: u64) -> u64 {
    if value >= 1_000_000_000_000_000 {
        return value;
    }

    value.saturating_mul(1_000_000_000)
}

fn current_time_unix_nano() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_nanos()).unwrap_or(u64::MAX)
        })
}

fn string_attribute(key: &str, value: &str) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_owned())),
        }),
    }
}

fn json_value_to_attribute(key: &str, value: &JsonValue) -> Option<KeyValue> {
    let string_value = match value {
        JsonValue::Null => return None,
        JsonValue::String(value) => value.clone(),
        JsonValue::Bool(value) => value.to_string(),
        JsonValue::Number(value) => value.to_string(),
        JsonValue::Array(_) | JsonValue::Object(_) => serde_json::to_string(value).ok()?,
    };

    Some(string_attribute(key, &string_value))
}

/// Longer than any key Maple issues. A longer value is not a key, and is
/// refused here so it is never hashed, looked up or held in the unknown-key cache.
pub(crate) const MAX_INGEST_KEY_LEN: usize = 256;

fn extract_ingest_key(headers: &HeaderMap) -> Option<String> {
    if let Some(value) = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    {
        if value.len() > 7 && value[..7].eq_ignore_ascii_case("Bearer ") {
            let token = value[7..].trim();
            if !token.is_empty() {
                return (token.len() <= MAX_INGEST_KEY_LEN).then(|| token.to_owned());
            }
        }
    }

    headers
        .get("x-maple-ingest-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_INGEST_KEY_LEN)
        .map(str::to_owned)
}

fn missing_ingest_key_message(headers: &HeaderMap, allows_basic_auth: bool) -> &'static str {
    if headers.contains_key(AUTHORIZATION) {
        if allows_basic_auth {
            "Missing ingest key: Authorization header must use 'Bearer <key>' or 'Basic' with the key as password (or pass 'x-maple-ingest-key: <key>')."
        } else {
            "Missing ingest key: Authorization header must use 'Bearer <key>' (or pass 'x-maple-ingest-key: <key>')."
        }
    } else if allows_basic_auth {
        "Missing ingest key: pass 'x-maple-ingest-key: <key>', 'Authorization: Bearer <key>', or 'Authorization: Basic' with the key as password."
    } else {
        "Missing ingest key: pass 'x-maple-ingest-key: <key>' or 'Authorization: Bearer <key>'."
    }
}

/// A basic-auth header this long is not a username and an ingest key.
const MAX_BASIC_AUTH_LEN: usize = 1024;

/// The ingest key of a Prometheus remote write: a bearer token or the
/// `x-maple-ingest-key` header like OTLP, or the basic-auth password, for a
/// `remote_write` configured with `basic_auth`. The username is ignored.
fn extract_prometheus_ingest_key(headers: &HeaderMap) -> Option<String> {
    if let Some(key) = extract_ingest_key(headers) {
        return Some(key);
    }
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    if value.len() > MAX_BASIC_AUTH_LEN || !value.get(..6)?.eq_ignore_ascii_case("Basic ") {
        return None;
    }
    let decoded = STANDARD.decode(value[6..].trim()).ok()?;
    let (_username, password) = std::str::from_utf8(&decoded).ok()?.split_once(':')?;
    let password = password.trim();
    (!password.is_empty() && password.len() <= MAX_INGEST_KEY_LEN).then(|| password.to_owned())
}

#[derive(Clone, Copy)]
enum PayloadFormat {
    Protobuf,
    Json,
}

impl PayloadFormat {
    fn content_type(self) -> &'static str {
        match self {
            Self::Protobuf => "application/x-protobuf",
            Self::Json => "application/json",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Protobuf => "protobuf",
            Self::Json => "json",
        }
    }
}

fn detect_payload_format(content_type: &str) -> Result<PayloadFormat, ApiError> {
    if content_type.contains("json") {
        return Ok(PayloadFormat::Json);
    }

    if content_type.contains("protobuf") || content_type == "application/octet-stream" {
        return Ok(PayloadFormat::Protobuf);
    }

    Err(ApiError::unsupported_media_type(
        "Unsupported content type (expected OTLP protobuf/json)",
    ))
}

/// What decoding `payload` would allocate, refused past `heap_budget` before any
/// of it is allocated.
fn otlp_decode_cost(
    signal: Signal,
    payload_format: PayloadFormat,
    payload: &[u8],
    heap_budget: u64,
) -> Result<u64, ApiError> {
    match payload_format {
        PayloadFormat::Protobuf => {
            decode_budget::protobuf_cost(signal.otlp_signal(), payload, heap_budget)
        }
        PayloadFormat::Json => decode_budget::json_cost(payload, heap_budget),
    }
    .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))
}

fn over_decode_budget(heap_budget: u64) -> ApiError {
    ApiError::payload_too_large(format!(
        "Request decodes past the {} MiB the gateway allows one request; send smaller batches",
        heap_budget / (1024 * 1024)
    ))
}

/// Why `decode_otlp_body` refused a body, and the stage that refused it, named as
/// the ingest spans' `error.type`.
struct DecodeRefusal {
    error: ApiError,
    stage: &'static str,
}

/// An OTLP body inflated and decoded, and the decode memory it holds until dropped.
struct DecodedBody {
    payload: DecodedPayload,
    decoded_bytes: usize,
    memory: DecodeReservation,
    /// What a Prometheus remote write body held, for that ingress only.
    prometheus: Option<prometheus_remote_write::Stats>,
    /// Items an OTLP/JSON body carried that did not decode and were left out.
    undecodable: usize,
}

/// How a request body is compressed.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BodyEncoding {
    Identity,
    Gzip,
    /// A snappy block, as Prometheus remote write sends.
    Snappy,
}

impl BodyEncoding {
    fn label(self) -> &'static str {
        match self {
            Self::Identity => "identity",
            Self::Gzip => "gzip",
            Self::Snappy => "snappy",
        }
    }
}

static INGEST_DECODE_BUSY: FailureKind = FailureKind {
    tag: "@maple/ingest/DecodeBusy",
    code: "ingest_decode_busy",
    title: "Ingest gateway busy",
    recovery: "retry",
    retryable: true,
    error_kind: "decode_busy",
    retry_after_seconds: Some(1),
};

fn decode_busy() -> ApiError {
    ApiError::tagged(
        StatusCode::SERVICE_UNAVAILABLE,
        &INGEST_DECODE_BUSY,
        "Ingest gateway is busy decoding other requests; retry shortly",
    )
}

/// Inflates and decodes an OTLP body on the blocking pool, inside the process-wide
/// decode memory budget: the inflated size and the decode estimate are reserved
/// before they are allocated, and a request that does not fit is shed with a 503.
async fn decode_otlp_body(
    state: &AppState,
    body: Bytes,
    mut reservation: DecodeReservation,
    encoding: BodyEncoding,
    ingress: Ingress,
    payload_format: PayloadFormat,
) -> Result<DecodedBody, DecodeRefusal> {
    let signal = ingress.signal();
    let (max_decoded, heap_budget) = (
        state.config.max_decoded_body_bytes,
        state.config.max_decode_heap_bytes,
    );
    let parent = Span::current();
    tokio::task::spawn_blocking(move || {
        let refuse = |span: &Span, error: ApiError, stage: &'static str| {
            record_stage_error(span, stage, &error.message, error.status.is_server_error());
            DecodeRefusal { error, stage }
        };
        let decode_span = parent.in_scope(|| decode_internal_span(encoding.label(), body.len()));
        let payload = {
            let _guard = decode_span.enter();
            // Ensure the raw body is accounted for (a no-op when already reserved by `read_body_limited`).
            if !reservation.try_reserve_to(body.len() as u64) {
                return Err(refuse(&decode_span, decode_busy(), "decode_busy"));
            }
            let payload = if encoding == BodyEncoding::Identity {
                body
            } else {
                let invalid =
                    || ApiError::bad_request(format!("Invalid {} body", encoding.label()));
                // The size the body declares, checked and reserved before it is inflated.
                let declared = if encoding == BodyEncoding::Gzip {
                    decode_budget::gzip_declared_len(&body)
                } else {
                    snappy_declared_len(&body)
                }
                .ok_or_else(|| refuse(&decode_span, invalid(), "decode"))?;
                let declared = usize::try_from(declared).unwrap_or(usize::MAX);
                if declared > max_decoded {
                    return Err(refuse(&decode_span, too_large_decoded(), "payload_too_large"));
                }
                if !reservation.try_add(declared as u64) {
                    return Err(refuse(&decode_span, decode_busy(), "decode_busy"));
                }
                let inflated = if encoding == BodyEncoding::Gzip {
                    gunzip_otlp_body(&body, declared, max_decoded, &mut reservation)
                        .map_err(|(error, stage)| refuse(&decode_span, error, stage))
                } else {
                    unsnap_declared(&body, declared).map_err(|error| match error {
                        SnappyError::Invalid => refuse(&decode_span, invalid(), "decode"),
                        SnappyError::TooLarge => {
                            refuse(&decode_span, too_large_decoded(), "payload_too_large")
                        }
                    })
                }?;
                drop(body);
                Bytes::from(inflated)
            };
            decode_span.record("maple.ingest.decoded_bytes", payload.len());
            payload
        };
        let parse_span =
            parent.in_scope(|| parse_internal_span(payload_format.label(), signal.path()));
        let _guard = parse_span.enter();
        let mut retained = None;
        // A drain's body is JSON whatever `payload_format` it is forwarded as.
        let estimate = match ingress {
            Ingress::Otlp(_) => otlp_decode_cost(signal, payload_format, &payload, heap_budget),
            Ingress::VercelLogDrain
            | Ingress::VercelAiGatewayDrain
            | Ingress::VercelEventDrain(_) => decode_budget::ndjson_cost(&payload, heap_budget)
                .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget)),
            Ingress::PrometheusRemoteWrite => {
                prometheus_remote_write::decode_cost(&payload, heap_budget)
                    .map(|cost| {
                        // Less than the peak: the decoded request is gone once mapped.
                        retained = Some(cost.retained);
                        cost.peak
                    })
                    .map_err(|decode_budget::OverBudget| over_decode_budget(heap_budget))
            }
        }
        .map_err(|error| refuse(&parse_span, error, "payload_too_large"))?;
        parse_span.record("maple.ingest.decode_heap_estimate", estimate);
        if !reservation.try_add(estimate) {
            return Err(refuse(&parse_span, decode_busy(), "decode_busy"));
        }
        let mut prometheus = None;
        let mut undecodable = Undecodable::default();
        let decoded = match ingress {
            Ingress::Otlp(_) => {
                decode_otlp_payload(signal, payload_format, &payload).map(|(decoded, lost)| {
                    undecodable = lost;
                    decoded
                })
            }
            Ingress::VercelLogDrain => decode_vercel_logs(&payload),
            Ingress::VercelAiGatewayDrain => decode_vercel_ai_gateway(&payload),
            Ingress::VercelEventDrain(drain) => decode_vercel_event_drain(drain, &payload),
            Ingress::PrometheusRemoteWrite => {
                decode_prometheus_remote_write(&payload).map(|(decoded, stats)| {
                    prometheus = Some(stats);
                    decoded
                })
            }
        }
        .map_err(|error| refuse(&parse_span, error, "enrich"))?;
        parse_span.record("maple.ingest.item_count", decoded.item_count());
        parse_span.record("maple.ingest.undecodable_items", undecodable.items);
        // A remote write is metered as the OTLP it becomes. On the wire a series carries
        // its labels once and every stored point carries them, so the wire size would
        // let a series with many samples store far more than it is billed for.
        let decoded_bytes = match (&decoded, ingress) {
            (DecodedPayload::Metrics(request), Ingress::PrometheusRemoteWrite) => {
                request.encoded_len()
            }
            // Items taken out of the request as undecodable are not metered.
            _ => payload
                .len()
                .saturating_sub(undecodable.bytes)
                .max(undecodable.kept_bytes),
        };
        // Everything after decoding is sized for a body of at most `max_decoded` bytes,
        // so a write may not fan out into more OTLP than an OTLP request may carry.
        if matches!(ingress, Ingress::PrometheusRemoteWrite) && decoded_bytes > max_decoded {
            return Err(refuse(&parse_span, too_large_mapped(), "payload_too_large"));
        }
        // Only the decoded form outlives this closure; the buffers go with it.
        drop(payload);
        reservation.shrink_to(retained.unwrap_or(estimate));
        Ok(DecodedBody {
            payload: decoded,
            decoded_bytes,
            memory: reservation,
            prometheus,
            undecodable: undecodable.items,
        })
    })
    .await
    .unwrap_or_else(|join_error| {
        error!(error = %join_error, "OTLP decode task failed");
        Err(DecodeRefusal {
            error: ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            stage: "decode_panic",
        })
    })
}

/// Inflates a gzip body whose trailer declares `declared` bytes, already reserved.
/// The trailer covers the last member only, so a body the one-member read refuses is
/// measured whole under the ceiling and, when it is several members, read as one.
fn gunzip_otlp_body(
    body: &[u8],
    declared: usize,
    max_decoded: usize,
    reservation: &mut DecodeReservation,
) -> Result<Vec<u8>, (ApiError, &'static str)> {
    let refusal = |error: GunzipError| match error {
        GunzipError::Invalid(_) => (ApiError::bad_request("Invalid gzip body"), "decode"),
        GunzipError::TooLarge => (too_large_decoded(), "payload_too_large"),
    };
    if let Ok(inflated) = gunzip_declared(body, declared) {
        return Ok(inflated);
    }
    let total = gunzip_members_len_bounded(body, max_decoded).map_err(refusal)?;
    let total = usize::try_from(total).unwrap_or(usize::MAX);
    if total > declared && !reservation.try_add((total - declared) as u64) {
        return Err((decode_busy(), "decode_busy"));
    }
    gunzip_members_declared(body, total).map_err(refusal)
}

fn too_large_decoded() -> ApiError {
    ApiError::payload_too_large("Decompressed request body too large")
}

fn too_large_mapped() -> ApiError {
    ApiError::payload_too_large(
        "This remote write holds more metric data than one request may carry; send fewer \
         samples per request",
    )
}

#[hotpath::measure]
fn decode_otlp_payload(
    signal: Signal,
    payload_format: PayloadFormat,
    payload: &[u8],
) -> Result<(DecodedPayload, Undecodable), ApiError> {
    use opentelemetry_proto::tonic::logs::v1::LogRecord;
    use opentelemetry_proto::tonic::metrics::v1::Metric;
    use opentelemetry_proto::tonic::trace::v1::Span as OtlpSpan;

    // Protobuf decodes whole or not at all.
    let whole = |decoded| Ok((decoded, Undecodable::default()));
    match (signal, payload_format) {
        (Signal::Traces, PayloadFormat::Protobuf) => {
            let request = ExportTraceServiceRequest::decode(payload)
                .map_err(|e| invalid_payload("traces", "protobuf", e))?;
            whole(DecodedPayload::Traces(request))
        }
        (Signal::Logs, PayloadFormat::Protobuf) => {
            let request = ExportLogsServiceRequest::decode(payload)
                .map_err(|e| invalid_payload("logs", "protobuf", e))?;
            whole(DecodedPayload::Logs(request))
        }
        (Signal::Metrics, PayloadFormat::Protobuf) => {
            let request = ExportMetricsServiceRequest::decode(payload)
                .map_err(|e| invalid_payload("metrics", "protobuf", e))?;
            whole(DecodedPayload::Metrics(request))
        }
        (Signal::Traces, PayloadFormat::Json) => {
            let (request, lost) = decode_otlp_json::<_, OtlpSpan>(
                payload,
                "traces",
                &otlp_json::SPANS,
                count_trace_items,
            )?;
            Ok((DecodedPayload::Traces(request), lost))
        }
        (Signal::Logs, PayloadFormat::Json) => {
            let (request, lost) = decode_otlp_json::<_, LogRecord>(
                payload,
                "logs",
                &otlp_json::LOG_RECORDS,
                count_log_items,
            )?;
            Ok((DecodedPayload::Logs(request), lost))
        }
        (Signal::Metrics, PayloadFormat::Json) => {
            let (request, lost) = decode_otlp_json::<_, Metric>(
                payload,
                "metrics",
                &otlp_json::METRICS,
                count_metric_points,
            )?;
            Ok((DecodedPayload::Metrics(request), lost))
        }
    }
}

fn decode_prometheus_remote_write(
    payload: &[u8],
) -> Result<(DecodedPayload, prometheus_remote_write::Stats), ApiError> {
    let (request, stats) = prometheus_remote_write::decode(payload).map_err(|_| {
        ApiError::bad_request(
            "Invalid Prometheus remote write payload (expected a prometheus.WriteRequest)",
        )
    })?;
    Ok((DecodedPayload::Metrics(request), stats))
}

fn decode_vercel_logs(payload: &[u8]) -> Result<DecodedPayload, ApiError> {
    let parsed = vercel_logs::parse(payload)
        .map_err(|e| ApiError::bad_request(format!("Invalid Vercel log drain payload: {e}")))?;
    if parsed.malformed_lines > 0 {
        warn!(
            malformed_lines = parsed.malformed_lines,
            "Vercel log drain delivery had lines that are not JSON; skipped them"
        );
    }
    Ok(DecodedPayload::Logs(vercel_logs::build_logs_request(
        &parsed.entries,
        current_time_unix_nano(),
    )))
}

fn decode_vercel_ai_gateway(payload: &[u8]) -> Result<DecodedPayload, ApiError> {
    let parsed = vercel_logs::parse(payload).map_err(|e| {
        ApiError::bad_request(format!("Invalid Vercel AI Gateway drain payload: {e}"))
    })?;
    if parsed.malformed_lines > 0 {
        warn!(
            malformed_lines = parsed.malformed_lines,
            "Vercel AI Gateway drain delivery had lines that are not JSON; skipped them"
        );
    }
    Ok(DecodedPayload::Traces(
        vercel_ai_gateway_drain::build_traces_request(&parsed.entries),
    ))
}

fn decode_vercel_event_drain(
    drain: EventDrain,
    payload: &[u8],
) -> Result<DecodedPayload, ApiError> {
    let label = drain.label();
    let parsed = vercel_logs::parse(payload)
        .map_err(|e| ApiError::bad_request(format!("Invalid Vercel {label} drain payload: {e}")))?;
    if parsed.malformed_lines > 0 {
        warn!(
            malformed_lines = parsed.malformed_lines,
            drain = label,
            "Vercel drain delivery had lines that are not JSON; skipped them"
        );
    }
    Ok(DecodedPayload::Logs(
        vercel_event_drains::build_logs_request(drain, &parsed.entries, current_time_unix_nano()),
    ))
}

/// The drain's source replaces the OTLP gateway's that enrichment stamps.
fn stamp_drain_source(decoded: &mut DecodedPayload, source: &str) {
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
const SOURCE_ID_HEADER: &str = "x-maple-source-id";

/// Copies the `x-maple-source-id` header onto every resource without a `maple_source_id`
/// of its own, so it is verified and stamped exactly like an attribute claim.
fn apply_header_source_claim(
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
struct ClaimOutcome {
    /// `sources.id` of each verified, unpaused claim; their resources were kept.
    claimed_sources: Vec<String>,
    /// A resource carried a verified claim of its own (a poller's batch), paused or
    /// not, so the batch never counts as default-source use.
    kept_claim: bool,
    /// Every resource named a paused source and was dropped: answer success, write nothing.
    all_paused: bool,
    /// What paused-source drops (and later the ingest rules) left of the payload.
    retained: Retained,
    /// Each verified, unpaused claim with its source's own retention overrides: its
    /// rows are stamped with that source's periods, not the default source's.
    named_sources: Vec<NamedSource>,
}

/// The share of a payload still stored after paused-source drops and ingest rules,
/// so only that share is metered. Never above what was received.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Retained {
    /// (kept, received) as a product of each step's encoded sizes; `None` when nothing changed.
    share: Option<(u128, u128)>,
    /// Items left after the ingest rules dropped some, recounted from the payload.
    kept_items: Option<usize>,
}

impl Retained {
    /// Folds in one step that took the encoded payload from `before` to `after` bytes.
    /// Capped at 1, so masking or hashing that grows a value never bills more.
    fn retain(&mut self, before: usize, after: usize) {
        if before == 0 {
            return;
        }
        let after = after.min(before);
        let (kept, received) = self.share.unwrap_or((1, 1));
        self.share = Some((kept * after as u128, received * before as u128));
    }

    /// `original` bytes scaled to the retained share; unchanged when nothing changed.
    fn metered_bytes(&self, original: usize) -> usize {
        match self.share {
            Some((kept, received)) if received > 0 => {
                let scaled = original as u128 * kept / received;
                usize::try_from(scaled).unwrap_or(original)
            }
            _ => original,
        }
    }

    /// `items` as counted before the rules, or what is left when they dropped some.
    fn metered_items(&self, items: usize) -> usize {
        self.kept_items.unwrap_or(items)
    }
}

impl ClaimOutcome {
    /// `original` bytes scaled to the share left after the drops; unchanged when none was.
    fn metered_bytes(&self, original: usize) -> usize {
        self.retained.metered_bytes(original)
    }
}

/// Checks the sender's own `maple_source_id` values against the org, drops the
/// resources of paused pull sources, then enriches what is left.
async fn verify_claims_and_enrich(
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
fn enrich_decoded_payload(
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

/// OTLP/JSON decode, via the leniency pass in `otlp_json`.
///
/// Deserializing straight into the generated types rejects encodings the spec
/// says a receiver must accept (a `time_unix_nano` sent as a JSON number) and,
/// for metrics, silently discards the data points instead of failing. So the
/// payload goes through `serde_json::Value` first and is normalized onto the
/// encoding the derives handle. See `otlp_json` for the full list.
///
/// One item that does not decode is left out and counted, and the rest is taken.
/// `Item` is the type at `path`, and `count` what the decoded request holds of it.
fn decode_otlp_json<T, Item>(
    payload: &[u8],
    signal: &str,
    path: &otlp_json::ItemPath,
    count: fn(&T) -> usize,
) -> Result<(T, Undecodable), ApiError>
where
    T: serde::de::DeserializeOwned,
    Item: serde::de::DeserializeOwned,
{
    let root_field = path.root;
    let mut json: serde_json::Value =
        serde_json::from_slice(payload).map_err(|e| invalid_payload(signal, "JSON", e))?;
    if let Some(found) = otlp_json::snake_case_root(&json, root_field) {
        return Err(ApiError::bad_request(format!(
            "Invalid OTLP {signal} JSON payload: found the key `{found}`, but OTLP/JSON keys are \
             lowerCamelCase (`{root_field}`). Send lowerCamelCase keys, or protobuf."
        )));
    }
    otlp_json::normalize(&mut json, root_field);
    let sent = path.count(&json);
    let (request, sent, dropped, kept_bytes) = match serde_json::from_value::<T>(json) {
        Ok(request) => (request, sent, otlp_json::Dropped::default(), 0),
        Err(error) => {
            let refused = || invalid_payload(signal, "JSON", &error);
            // The tree went into the failed decode: read it again and leave out the
            // items that do not decode on their own.
            let mut json: serde_json::Value =
                serde_json::from_slice(payload).map_err(|_| refused())?;
            otlp_json::normalize(&mut json, root_field);
            let dropped =
                path.drop_undecodable(&mut json, |item| Item::deserialize(item).is_ok());
            let sent = path.count(&json);
            if dropped.removed == 0 || sent == 0 {
                return Err(refused());
            }
            let kept_bytes = json.to_string().len();
            let request = serde_json::from_value::<T>(json).map_err(|_| refused())?;
            (request, sent, dropped, kept_bytes)
        }
    };
    // A metric whose data does not decode still decodes, as a metric with no data.
    let decoded = count(&request);
    if decoded == 0 && sent > 0 {
        return Err(ApiError::bad_request(format!(
            "Invalid OTLP {signal} JSON payload: none of its {sent} {} could be decoded",
            if path.in_points { "data points" } else { "items" },
        )));
    }
    let undecodable = Undecodable {
        items: dropped.count + sent.saturating_sub(decoded),
        bytes: dropped.bytes,
        kept_bytes,
    };
    Ok((request, undecodable))
}

/// What an OTLP/JSON body carried that did not decode: the items, counted as a
/// partial success counts them, and the bytes of those left out of the request.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Undecodable {
    items: usize,
    bytes: usize,
    /// Compact size of what was kept: compact refused items can outgrow their raw text.
    kept_bytes: usize,
}

/// The parser's own complaint is the only thing that says *which* field a
/// customer's SDK got wrong, so it goes in the response body (and from there
/// onto the span) rather than being flattened into "Invalid OTLP payload".
/// Bounded because it is attacker-influenced and lands on a span attribute.
fn invalid_payload(signal: &str, format: &str, error: impl std::fmt::Display) -> ApiError {
    let mut detail = error.to_string();
    if detail.len() > MAX_PAYLOAD_ERROR_DETAIL {
        detail.truncate(
            (0..=MAX_PAYLOAD_ERROR_DETAIL)
                .rev()
                .find(|i| detail.is_char_boundary(*i))
                .unwrap_or(0),
        );
        detail.push('…');
    }
    ApiError::bad_request(format!("Invalid OTLP {signal} {format} payload: {detail}"))
}

const MAX_PAYLOAD_ERROR_DETAIL: usize = 200;

fn count_trace_items(request: &ExportTraceServiceRequest) -> usize {
    request
        .resource_spans
        .iter()
        .flat_map(|rs| &rs.scope_spans)
        .map(|ss| ss.spans.len())
        .sum()
}

fn count_log_items(request: &ExportLogsServiceRequest) -> usize {
    request
        .resource_logs
        .iter()
        .flat_map(|rl| &rl.scope_logs)
        .map(|sl| sl.log_records.len())
        .sum()
}

fn count_metric_items(request: &ExportMetricsServiceRequest) -> usize {
    request
        .resource_metrics
        .iter()
        .flat_map(|rm| &rm.scope_metrics)
        .map(|sm| sm.metrics.len())
        .sum()
}

/// Every data point of a metrics export, of every type, stored or not.
fn count_metric_points(request: &ExportMetricsServiceRequest) -> usize {
    use opentelemetry_proto::tonic::metrics::v1::metric::Data;

    request
        .resource_metrics
        .iter()
        .flat_map(|resource| &resource.scope_metrics)
        .flat_map(|scope| &scope.metrics)
        .map(|metric| match metric.data.as_ref() {
            Some(Data::Gauge(gauge)) => gauge.data_points.len(),
            Some(Data::Sum(sum)) => sum.data_points.len(),
            Some(Data::Histogram(histogram)) => histogram.data_points.len(),
            Some(Data::ExponentialHistogram(histogram)) => histogram.data_points.len(),
            Some(Data::Summary(summary)) => summary.data_points.len(),
            None => 0,
        })
        .sum()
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
fn source_id_claim(attributes: &[KeyValue]) -> Option<&str> {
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
fn claimed_source_ids(decoded: &DecodedPayload, resolved_key: &ResolvedIngestKey) -> Vec<String> {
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

fn enrich_resource_attributes(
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

fn upsert_string_attribute(attributes: &mut Vec<KeyValue>, key: &str, value: &str) {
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

/// The period a replay chunk's object key carries: the one its row will read back, since the
/// reader finds the object from the row. Rows bound for an org's own ClickHouse omit
/// `RetentionDays`, so they hold the column default, not the resolved period.
fn replay_key_retention_days(destination: ExportDestination, resolved_days: u16) -> u16 {
    match destination {
        ExportDestination::ClickHouse => RetentionSignal::Sessions.default_stamp(),
        ExportDestination::Tinybird => resolved_days,
    }
}

fn native_destination_for(resolved_key: &ResolvedIngestKey) -> ExportDestination {
    if resolved_key.clickhouse_ready {
        ExportDestination::ClickHouse
    } else {
        ExportDestination::Tinybird
    }
}

fn native_rows_pipeline_for<'a>(
    state: &'a AppState,
    destination: ExportDestination,
    unavailable_message: &'static str,
) -> Result<&'a TelemetryPipeline, ApiError> {
    if destination == ExportDestination::Tinybird && !state.config.write_mode.uses_tinybird() {
        return Err(ApiError::service_unavailable(unavailable_message));
    }
    state
        .telemetry_pipeline
        .as_ref()
        .ok_or_else(|| ApiError::service_unavailable(unavailable_message))
}

#[hotpath::measure]
#[expect(
    clippy::cognitive_complexity,
    reason = "a retry loop whose branches are the retry policy"
)]
async fn forward_to_collector(
    state: &AppState,
    signal: Signal,
    content_type: &str,
    content_encoding: Option<&str>,
    body: Vec<u8>,
    resolved_key: &ResolvedIngestKey,
    already_stored_natively: bool,
) -> Result<Response, ApiError> {
    let endpoint = state.config.forward_endpoint.as_str();
    let upstream_pool = "shared";

    let url = format!("{endpoint}/v1/{}", signal.path());
    let outbound_bytes = body.len();
    Span::current().record("maple.ingest.upstream_pool", upstream_pool);
    Span::current().record("url.full", url.as_str());
    if let Ok(parsed) = url::Url::parse(&url) {
        if let Some(host) = parsed.host_str() {
            Span::current().record("server.address", host);
        }
    }

    debug!(url = %url, upstream_pool, outbound_bytes, "Forwarding to collector");

    let mut request_builder = state
        .http_client
        .request(Method::POST, &url)
        .header(CONTENT_TYPE, content_type)
        .body(body);

    if let Some(content_encoding) = content_encoding {
        request_builder = request_builder.header(CONTENT_ENCODING, content_encoding);
    }

    let forward_start = Instant::now();
    let response = request_builder.send().await.map_err(|error| {
        let forward_duration = forward_start.elapsed();
        Span::current().record("error.type", "transport");
        Span::current().record("otel.status_code", "Error");
        metrics::forward_duration(signal.path(), upstream_pool, forward_duration.as_secs_f64());
        metrics::forward_response(signal.path(), "error", upstream_pool);
        error!(
            error = %error,
            signal = signal.path(),
            org_id = %resolved_key.org_id,
            key_id = %resolved_key.key_id,
            upstream_pool,
            url = %url,
            "Collector forwarding failed"
        );
        let message = if already_stored_natively {
            "Maple stored this batch in the native pipeline, but could not reach the upstream collector; resending may duplicate data."
        } else {
            "Maple could not reach the upstream collector. No data was stored; resend this batch after the suggested delay."
        };
        collector_unavailable(message, error.to_string())
    })?;

    let forward_duration = forward_start.elapsed();
    metrics::forward_duration(signal.path(), upstream_pool, forward_duration.as_secs_f64());

    let upstream_status_code = response.status().as_u16();
    Span::current().record("http.response.status_code", upstream_status_code);
    Span::current().record(
        "otel.status_code",
        if response.status().is_success() {
            "Ok"
        } else {
            "Error"
        },
    );
    let status_bucket = match upstream_status_code {
        200..=299 => "2xx",
        400..=499 => "4xx",
        500..=599 => "5xx",
        _ => "other",
    };
    metrics::forward_response(signal.path(), status_bucket, upstream_pool);

    debug!(
        upstream_status = upstream_status_code,
        forward_ms = duration_millis(forward_duration),
        "Collector response"
    );

    if response.status().is_server_error() {
        error!(
            upstream_status = upstream_status_code,
            signal = signal.path(),
            org_id = %resolved_key.org_id,
            "Collector returned error"
        );
        let message = if already_stored_natively {
            "Maple stored this batch in the native pipeline, but the upstream collector rejected it with a server error; resending may duplicate data."
        } else {
            "The upstream collector rejected this batch with a server error. No data was stored; resend it after the suggested delay."
        };
        return Err(collector_unavailable(
            message,
            format!("collector responded {upstream_status_code}"),
        ));
    }

    relay_collector_response(
        response,
        upstream_status_code,
        signal,
        resolved_key,
        already_stored_natively,
    )
    .await
}

/// Copy the collector's own (non-5xx) answer back to the caller verbatim, so an
/// OTLP partial-success body reaches the SDK unchanged.
async fn relay_collector_response(
    response: reqwest::Response,
    upstream_status_code: u16,
    signal: Signal,
    resolved_key: &ResolvedIngestKey,
    already_stored_natively: bool,
) -> Result<Response, ApiError> {
    let status = StatusCode::from_u16(upstream_status_code).unwrap_or(StatusCode::BAD_GATEWAY);

    let upstream_content_type = response.headers().get(CONTENT_TYPE).cloned();
    let upstream_body = response.bytes().await.map_err(|error| {
        error!(
            error = %error,
            signal = signal.path(),
            org_id = %resolved_key.org_id,
            key_id = %resolved_key.key_id,
            "Failed reading collector response"
        );
        let message = if already_stored_natively {
            "Maple stored this batch in the native pipeline, but could not read the upstream collector's response."
        } else {
            "Maple could not read the upstream collector's response. The batch may or may not have been stored; resend it after the suggested delay."
        };
        collector_unavailable(message, error.to_string())
    })?;

    let mut response = Response::builder().status(status);
    if let Some(content_type) = upstream_content_type {
        response = response.header(CONTENT_TYPE, content_type);
    }

    response
        .body(axum::body::Body::from(upstream_body))
        .map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Maple could not relay the upstream collector's response.",
            )
            .with_detail(error.to_string())
        })
}

/// What one payload's rule pass did, recorded once the payload is written.
struct RulesApplied {
    rules: Arc<rules_gateway::OrgRules>,
    stats: RuleStats,
}

/// Adjusts `reservation` to cover both the serialized `rows` buffer and the
/// second newline-delimited WAL frame copy that `accept_rows_to` builds while
/// `rows` is still live. Returns `false` if additional capacity is needed and
/// the process-wide decode budget is exhausted.
fn reserve_rows_and_wal_frame(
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

/// Applies the org's ingest rules in place and folds what they removed into `retained`.
/// `None` when the feature is off or no rule reads the signal, at no cost. A rule lookup
/// with nothing to fall back on refuses the payload rather than storing it unredacted.
async fn apply_ingest_rules(
    state: &AppState,
    decoded: &mut DecodedPayload,
    org_id: &str,
    retained: &mut Retained,
    mut decode_memory: Option<&mut DecodeReservation>,
) -> Result<Option<RulesApplied>, ApiError> {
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
    let signal = decoded.signal();
    if rules.compiled.is_signal_blocked(signal.ingest_signal()) {
        return Err(ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_RULES_UNAVAILABLE,
            "One or more redact ingest rules for this signal are invalid and cannot be applied; fix or remove them",
        ));
    }
    if !rules.compiled.covers(signal.ingest_signal()) {
        return Ok(None);
    }
    let rules_for_blocking = Arc::clone(&rules);
    let mut owned = std::mem::replace(
        decoded,
        DecodedPayload::Logs(ExportLogsServiceRequest::default()),
    );
    // Move the caller's decode reservation into the blocking worker alongside `owned` so that if
    // the request deadline expires mid-scan, the permits stay held until the worker drops `owned`.
    let moved_reservation = decode_memory
        .as_deref_mut()
        .map(|reservation| std::mem::replace(reservation, state.decode_memory.reservation()));
    let (owned, moved_reservation, applied_result) = tokio::task::spawn_blocking(move || {
        let mut stats = RuleStats::default();
        let outcome = match &mut owned {
            DecodedPayload::Traces(request) => {
                ingest_rules::apply_traces(&rules_for_blocking.compiled, request, &mut stats)
            }
            DecodedPayload::Logs(request) => {
                ingest_rules::apply_logs(&rules_for_blocking.compiled, request, &mut stats)
            }
            DecodedPayload::Metrics(request) => {
                ingest_rules::apply_metrics(&rules_for_blocking.compiled, request, &mut stats)
            }
        };
        let result = outcome.map(|()| {
            let changed_metrics = if stats.total.dropped > 0 || stats.total.redacted_values > 0 {
                let encoded = i64::try_from(owned.encoded_len()).unwrap_or(i64::MAX);
                let kept_items = (stats.total.dropped > 0).then(|| owned.item_count());
                Some((encoded, kept_items))
            } else {
                None
            };
            (stats, changed_metrics)
        });
        (owned, moved_reservation, result)
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "Ingest rules task failed");
        ApiError::service_unavailable("Ingest gateway failed to apply ingest rules")
    })?;
    if let (Some(target), Some(returned)) = (decode_memory, moved_reservation) {
        *target = returned;
    }
    *decoded = owned;
    let (stats, changed_metrics) = applied_result.map_err(|ingest_rules::ScanBudgetExceeded| {
        warn!(
            org_id,
            signal = signal.path(),
            "Payload exceeds the ingest rule scan budget; refused"
        );
        // Counted per refusal; a transport that retries a 413 counts each attempt.
        metrics::org_data_loss(org_id, signal.path(), INGEST_RULES_SCAN_BUDGET.error_kind);
        ApiError::tagged(
            StatusCode::PAYLOAD_TOO_LARGE,
            &INGEST_RULES_SCAN_BUDGET,
            "This payload needs more ingest rule scanning than one request may use; send smaller batches",
        )
    })?;
    let span = Span::current();
    span.record("maple.ingest.rules.count", rules.compiled.len());
    span.record("maple.ingest.rules.dropped_items", stats.total.dropped);
    span.record("maple.ingest.rules.redacted_values", stats.total.redacted_values);
    span.record("maple.ingest.rules.parse_failed", stats.total.parse_failed);
    if let Some((encoded, kept_items)) = changed_metrics {
        // One walk, only when something changed. Redaction's size change is not tracked, so
        // `before` is after plus the dropped bytes: drops are discounted, redaction never bills more.
        // Parsing's net size change and the `maple.redacted.keys` notes are taken back out, so
        // neither moves the bill.
        let after = usize::try_from(encoded.saturating_sub(stats.parse_size_change)).unwrap_or(0);
        let dropped_bytes = usize::try_from(stats.total.dropped_bytes).unwrap_or(usize::MAX);
        retained.retain(after.saturating_add(dropped_bytes), after);
        if let Some(kept) = kept_items {
            retained.kept_items = Some(kept);
            metrics::ingest_rules_dropped_bytes(org_id, signal.path(), stats.total.dropped_bytes);
        }
    }
    Ok(Some(RulesApplied { rules, stats }))
}

/// Adds a written payload's rule counts to the stats sink.
fn record_rule_stats(state: &AppState, signal: Signal, applied: Option<&RulesApplied>) {
    if let Some(applied) = applied {
        state.ingest_rule_stats.record(
            signal.path(),
            &applied.rules,
            &applied.stats,
            current_time_millis(),
        );
    }
}

/// What a request cost before its rows are built: the bytes it is metered on and
/// the decode memory it still holds.
#[derive(Clone, Copy)]
struct Received {
    bytes: usize,
    decode_heap: u64,
}

impl Received {
    /// A connector's batch, built by the gateway outside the decode budget.
    const fn unbudgeted(bytes: usize) -> Self {
        Self {
            bytes,
            decode_heap: 0,
        }
    }
}

/// What the stage after decoding is admitted on.
#[derive(Clone, Copy)]
struct RowStage {
    /// The bytes the request is billed for, after drops.
    metered_bytes: usize,
    decode_heap: u64,
    /// Whether the rows are built here; a forward-only request only encodes a body.
    native: bool,
    /// What building the body forwarded to a collector allocates.
    forward_bytes: u64,
    /// What the attributes parse rules wrote hold; they were allocated after the decode
    /// reservation, so they are reserved here with the rows.
    parse_heap: u64,
}

/// Admits the stage after decoding, before any of it runs: refuses a request whose
/// rows come to far more than it is metered on, then reserves the largest piece its
/// rows are built in (`piece_heap`, held while every piece is written in turn) and
/// its forward body. Nothing is written yet, so a refusal leaves nothing.
fn admit_rows(
    state: &AppState,
    signal: Signal,
    org_id: &str,
    rows: &RowEstimate,
    piece_heap: u64,
    stage: RowStage,
    memory: &mut DecodeReservation,
) -> Result<(), ApiError> {
    let refuse = |error: ApiError| {
        warn!(
            signal = signal.path(),
            org_id,
            rows = rows.rows,
            row_bytes = rows.row_bytes(),
            metered_bytes = stage.metered_bytes,
            reason = %error.message,
            "Payload refused before its rows were built"
        );
        record_stage_error(
            &Span::current(),
            error.error_kind(),
            &error.message,
            error.status.is_server_error(),
        );
        error
    };
    let ceiling = state.config.max_row_expansion;
    let allowed = (stage.metered_bytes as u64).saturating_mul(ceiling);
    if ceiling > 0 && rows.row_bytes() > allowed {
        // Counted per refusal, as a scan-budget refusal is: the batch is not stored.
        metrics::org_data_loss(org_id, signal.path(), INGEST_ROW_EXPANSION.error_kind);
        return Err(refuse(ApiError::tagged(
            StatusCode::PAYLOAD_TOO_LARGE,
            &INGEST_ROW_EXPANSION,
            format!(
                "This batch would be stored as more than {ceiling} times its size, because every \
                 row repeats its resource, scope and metric attributes; shorten them or send \
                 fewer items per resource"
            ),
        )));
    }
    let rows_heap = if stage.native { piece_heap } else { 0 };
    let room = state
        .decode_memory
        .total_bytes()
        .saturating_sub(stage.decode_heap);
    // Only a single row larger than the whole budget gets here: pieces are small.
    if rows_heap > room {
        metrics::org_data_loss(org_id, signal.path(), INGEST_PAYLOAD_TOO_LARGE.error_kind);
        return Err(refuse(ApiError::payload_too_large(format!(
            "One item needs {} MiB to store, more than the gateway allows one request; send \
             smaller items",
            rows_heap / (1024 * 1024)
        ))));
    }
    // The forward body is reserved whole. Within the decode limits it always fits an
    // otherwise idle budget, so this refusal is for a gateway configured too small.
    let needed = rows_heap
        .saturating_add(stage.forward_bytes)
        .saturating_add(stage.parse_heap);
    if needed > room {
        metrics::org_data_loss(org_id, signal.path(), INGEST_PAYLOAD_TOO_LARGE.error_kind);
        return Err(refuse(ApiError::payload_too_large(format!(
            "This batch needs {} MiB to forward and store, more than the gateway allows one \
             request; send smaller batches",
            needed / (1024 * 1024)
        ))));
    }
    if !memory.try_add(needed) {
        return Err(refuse(ApiError::tagged(
            StatusCode::SERVICE_UNAVAILABLE,
            &INGEST_DECODE_BUSY,
            "Ingest gateway is busy storing other requests; retry shortly",
        )));
    }
    Ok(())
}

/// The `error.type` of a `process_decoded_payload` refusal: its own kind where the
/// refusal has one, `forward` for the rest.
/// The `error.type` of a connector delivery `process_decoded_payload` refused. A
/// permanent encode failure keeps its kind, so its 400 still reads as a gateway error.
fn delivery_error_kind(error: &ApiError) -> &'static str {
    if error.error_kind() == INGEST_ENCODE_FAILED.error_kind {
        INGEST_ENCODE_FAILED.error_kind
    } else {
        "forward"
    }
}

fn process_error_kind(error: &ApiError) -> &'static str {
    let kind = error.error_kind();
    let own = [
        &INGEST_RULES_SCAN_BUDGET,
        &INGEST_ROW_EXPANSION,
        &INGEST_PAYLOAD_TOO_LARGE,
        &INGEST_DECODE_BUSY,
        &INGEST_ROWS_EXCEED_QUEUE,
        &INGEST_ENCODE_FAILED,
    ];
    if own.iter().any(|failure| failure.error_kind == kind) {
        kind
    } else {
        "forward"
    }
}

/// How a payload `process_decoded_payload` took is answered.
enum Processed {
    /// Stored by the gateway, or dropped whole by the org's own rules: the gateway's reply.
    Stored,
    /// The collector's answer, relayed as it came.
    Relayed(Response),
}

impl Processed {
    fn status(&self) -> StatusCode {
        match self {
            Self::Stored => StatusCode::OK,
            Self::Relayed(response) => response.status(),
        }
    }
}

/// The reply to a sender with its own format, which reads the status only.
impl IntoResponse for Processed {
    fn into_response(self) -> Response {
        match self {
            Self::Stored => StatusCode::OK.into_response(),
            Self::Relayed(response) => response,
        }
    }
}

/// The reply to a request the gateway took: an OTLP export gets its export response,
/// a sender with its own format a bare 200.
fn accepted_response(ingress: Ingress, headers: &HeaderMap, rejected: Rejected) -> Response {
    match ingress {
        Ingress::Otlp(signal) => {
            let kind = signal.export_kind();
            let partial = rejected.partial_success(kind);
            otlp_export_response(kind, request_is_json(headers), partial)
        }
        Ingress::VercelLogDrain
        | Ingress::VercelAiGatewayDrain
        | Ingress::VercelEventDrain(_)
        | Ingress::PrometheusRemoteWrite => StatusCode::OK.into_response(),
    }
}

#[hotpath::measure]
#[expect(
    clippy::too_many_arguments,
    reason = "one request's signal, wire format, payload, key, named sources and what it is \
              metered on; a struct would only be built and taken apart again at each of five \
              call sites"
)]
async fn process_decoded_payload(
    state: &AppState,
    signal: Signal,
    payload_format: PayloadFormat,
    content_encoding: Option<&str>,
    decoded: &mut DecodedPayload,
    resolved_key: &ResolvedIngestKey,
    named_sources: &[NamedSource],
    retained: &mut Retained,
    received: Received,
    decode_memory: Option<&mut DecodeReservation>,
) -> Result<Processed, ApiError> {
    // Before the native/forward split: the WAL, S3 shipping and the collector never see raw values.
    let applied =
        apply_ingest_rules(state, decoded, &resolved_key.org_id, retained, decode_memory).await?;
    if applied.is_some() && decoded.resource_count() == 0 {
        // Every record was dropped by a rule: success to the sender, nothing written.
        record_rule_stats(state, signal, applied.as_ref());
        return Ok(Processed::Stored);
    }
    let destination = native_destination_for(resolved_key);
    Span::current().record("maple.ingest.destination", destination.as_str());

    let native = uses_native_pipeline_for(state.config.write_mode, destination);
    let forward = uses_forward_path_for(state.config.write_mode, destination);
    let forward_gzip = match content_encoding {
        Some("gzip") => true,
        Some(_) if forward => {
            return Err(ApiError::unsupported_media_type(
                "Unsupported content-encoding (only gzip is supported for OTLP)",
            ));
        }
        _ => false,
    };
    let forward_body = if forward {
        Some(decoded.forward_body(payload_format, forward_gzip)?)
    } else {
        None
    };
    let stage = RowStage {
        metered_bytes: retained.metered_bytes(received.bytes),
        decode_heap: received.decode_heap,
        parse_heap: applied.as_ref().map_or(0, |applied| applied.stats.parse_heap_added),
        native,
        forward_bytes: forward_body.map_or(0, |body| body.heap_bytes()),
    };
    // Held until the rows are in the WAL and the forward body is sent.
    let mut memory = state.decode_memory.reservation();

    if native {
        let named = named_source_stamps(resolved_key, named_sources, decoded.retention_signal());
        let stamps = SourceStamps::new(
            resolved_key.retention.get(decoded.retention_signal()),
            &named,
        );
        // A frame holds one period, so resources of one period are stored together:
        // a request naming several sources is then at most a frame per period more.
        if !stamps.is_uniform() {
            decoded.group_by_stamp(stamps);
        }
        // Only trace rows carry the events period.
        let events = match &*decoded {
            DecodedPayload::Traces(_) => events_stamps(resolved_key, named_sources),
            DecodedPayload::Logs(_) | DecodedPayload::Metrics(_) => EventsStamps::default(),
        };
        accept_native_decoded_payload(
            state,
            signal,
            decoded,
            NativeTarget {
                org_id: &resolved_key.org_id,
                destination,
                stamps,
                events: &events,
            },
            stage,
            &mut memory,
        )
        .instrument(accept_internal_span(signal.path(), destination.as_str()))
        .await?;
        if destination == ExportDestination::ClickHouse {
            record_rule_stats(state, signal, applied.as_ref());
            return Ok(Processed::Stored);
        }
    } else if forward {
        // The collector builds the same rows, so the same ceiling applies.
        let rows = decoded.rows(&resolved_key.org_id);
        admit_rows(
            state,
            signal,
            &resolved_key.org_id,
            &rows,
            0,
            stage,
            &mut memory,
        )?;
    }

    if let Some(forward_body) = forward_body {
        let outbound_body = decoded.encode(&forward_body)?;
        let outbound_bytes = outbound_body.len();
        let forward_span = forward_client_span("collector", outbound_bytes, signal.path());
        let response = forward_to_collector(
            state,
            signal,
            payload_format.content_type(),
            content_encoding,
            outbound_body,
            resolved_key,
            native,
        )
        .instrument(forward_span)
        .await?;
        // Counted once the batch was stored (collector 2xx, or native in dual mode).
        if batch_was_stored(
            response.status().is_success(),
            state.config.write_mode,
            destination,
        ) {
            record_rule_stats(state, signal, applied.as_ref());
        }
        return Ok(Processed::Relayed(response));
    }

    record_rule_stats(state, signal, applied.as_ref());
    Ok(Processed::Stored)
}

/// What each resource a request names is stamped with for `signal`: that source's
/// own override, else the org's, as for any source.
fn named_source_stamps(
    resolved_key: &ResolvedIngestKey,
    named_sources: &[NamedSource],
    signal: RetentionSignal,
) -> Vec<(String, u16)> {
    named_sources
        .iter()
        .map(|(source_id, overrides)| {
            let stamp = retention::stamp_days(&resolved_key.org_retention, overrides, signal);
            (source_id.clone(), stamp)
        })
        .collect()
}

/// A request's items per storage period, as its resources are stamped.
fn request_stamp_shares(
    resolved_key: &ResolvedIngestKey,
    named_sources: &[NamedSource],
    decoded: &DecodedPayload,
) -> Vec<(u16, usize)> {
    let signal = decoded.retention_signal();
    let named = named_source_stamps(resolved_key, named_sources, signal);
    decoded.stamp_shares(SourceStamps::new(resolved_key.retention.get(signal), &named))
}

/// Adds billed bytes to the storage ledger, split over the periods they are kept for.
/// Only billed ingest is recorded, and nothing an org's own ClickHouse stores.
fn record_stored_bytes(
    state: &AppState,
    resolved_key: &ResolvedIngestKey,
    feature_id: &'static str,
    shares: &[(u16, usize)],
    bytes: u64,
) {
    if native_destination_for(resolved_key) == ExportDestination::ClickHouse {
        return;
    }
    record_managed_stored_bytes(state, resolved_key, feature_id, shares, bytes);
}

/// `record_stored_bytes` for a signal Maple stores whatever the org's routing, as profiles are.
fn record_managed_stored_bytes(
    state: &AppState,
    resolved_key: &ResolvedIngestKey,
    feature_id: &'static str,
    shares: &[(u16, usize)],
    bytes: u64,
) {
    if state.autumn_tracker.is_none() || resolved_key.org_id == SENTINEL_ORG_ID {
        return;
    }
    state.storage_ledger.record_split(
        &resolved_key.org_id,
        feature_id,
        shares,
        bytes,
        current_time_millis(),
    );
}

/// The events period each resource of a request carries as `events_retention_days`, so
/// the `product_events` rows views derive from its spans keep its source's period.
fn events_stamps(resolved_key: &ResolvedIngestKey, named_sources: &[NamedSource]) -> EventsStamps {
    EventsStamps::new(
        resolved_key.retention.get(RetentionSignal::Events),
        named_source_stamps(resolved_key, named_sources, RetentionSignal::Events),
    )
}

/// Where a request's rows are written and what they are stamped with.
#[derive(Clone, Copy)]
struct NativeTarget<'a> {
    org_id: &'a str,
    destination: ExportDestination,
    stamps: SourceStamps<'a>,
    /// Read by trace rows only.
    events: &'a EventsStamps,
}

#[hotpath::measure]
async fn accept_native_decoded_payload(
    state: &AppState,
    signal: Signal,
    decoded: &DecodedPayload,
    target: NativeTarget<'_>,
    stage: RowStage,
    memory: &mut DecodeReservation,
) -> Result<(), ApiError> {
    let native_start = Instant::now();
    let org_id = target.org_id;
    let stats = match decoded {
        DecodedPayload::Traces(request) => {
            // Both lookups are 30s-TTL cached; the span exists so a TTL miss that
            // stalls on PSBouncer is attributable instead of vanishing into
            // native_accept_duration.
            let config_span = resolve_config_internal_span();
            let config_span_handle = config_span.clone();
            let (policy, attribute_mappings) = async {
                let policy = state.sampling_resolver.resolve_policy(org_id).await;
                let attribute_mappings = state
                    .attribute_mapping_resolver
                    .resolve_mappings(org_id)
                    .await;
                (policy, attribute_mappings)
            }
            .instrument(config_span)
            .await;
            config_span_handle.record("maple.ingest.sampling_ratio", policy.trace_sample_ratio);
            config_span_handle.record(
                "maple.ingest.attribute_mapping_count",
                attribute_mappings.len(),
            );
            let source = RowSource::Traces {
                request,
                policy: &policy,
                mappings: attribute_mappings.as_slice(),
            };
            accept_row_source(state, signal, source, target, stage, memory).await?
        }
        DecodedPayload::Logs(request) => {
            let source = RowSource::Logs(request);
            accept_row_source(state, signal, source, target, stage, memory).await?
        }
        DecodedPayload::Metrics(request) => {
            let source = RowSource::Metrics(request);
            accept_row_source(state, signal, source, target, stage, memory).await?
        }
    };
    metrics::native_accept_duration(signal.path(), native_start.elapsed().as_secs_f64());
    metrics::native_rows(signal.path(), stats.rows as u64);
    if stats.dropped > 0 {
        metrics::native_sampled_dropped(signal.path(), stats.dropped as u64);
    }
    Span::current().record("maple.ingest.native_rows", stats.rows as u64);
    Span::current().record("maple.ingest.sampled_dropped", stats.dropped as u64);
    Ok(())
}

/// Plans a request's rows in pieces, admits it on its largest piece, then builds and
/// commits the pieces in order from one up-front queue reservation. Only a WAL write
/// or sync failure, or a dropped request, can stop it after a piece is written.
async fn accept_row_source(
    state: &AppState,
    signal: Signal,
    source: RowSource<'_>,
    target: NativeTarget<'_>,
    stage: RowStage,
    memory: &mut DecodeReservation,
) -> Result<AcceptStats, ApiError> {
    let NativeTarget {
        org_id,
        destination,
        stamps,
        events,
    } = target;
    let pipeline = state
        .telemetry_pipeline
        .as_ref()
        .ok_or_else(|| ApiError::service_unavailable("Telemetry pipeline is not configured"))?;
    let plan = source
        .plan_stamped(org_id, state.config.row_piece_bytes, stamps)
        .with_events(events.clone());
    Span::current().record("maple.ingest.row_pieces", plan.pieces.len());
    admit_rows(
        state,
        signal,
        org_id,
        &plan.total,
        plan.largest_piece_heap(),
        stage,
        memory,
    )?;
    pipeline
        .accept_planned(org_id, source, destination, &plan)
        .await
        .map_err(|failure| {
            let PlannedFailure {
                error,
                pieces_written,
                ..
            } = &failure;
            let stored_any = failure.stored_any();
            let mut api_error = api_error_from_pipeline(error);
            error!(
                error = %failure,
                signal = signal.path(),
                org_id,
                "Native telemetry pipeline rejected payload"
            );
            if stored_any {
                api_error.message =
                    partial_write_message(error, *pieces_written, plan.pieces.len());
            }
            match error {
                // Resending fails the same way: the batch is lost, or the unwritten part of it.
                PipelineError::Encode(_) if stored_any => {
                    metrics::org_data_loss(org_id, signal.path(), "encode_partial");
                }
                PipelineError::Encode(_) | PipelineError::TooLarge(_) => {
                    metrics::org_data_loss(org_id, signal.path(), error.kind());
                }
                _ => {}
            }
            record_stage_error(
                &Span::current(),
                error.kind(),
                &error.to_string(),
                error.is_server_fault(),
            );
            api_error
        })
}

/// The answer to a request that failed after some of its pieces were durable: those
/// are exported, so it must not say nothing was written.
fn partial_write_message(error: &PipelineError, written: usize, pieces: usize) -> String {
    let stored = if written == 0 {
        format!("Part of the first of the {pieces} pieces this batch was stored in was written and will be exported.")
    } else {
        format!("At least {written} of the {pieces} pieces this batch was stored in were written and will be exported.")
    };
    if matches!(error, PipelineError::Encode(_)) {
        format!("Maple could not encode the rest of this batch for storage. {stored} Resending fails the same way; contact support with this request's trace id.")
    } else {
        format!("Maple could not durably queue the rest of this batch. {stored} Resend it after the suggested delay; the written part is stored again.")
    }
}

/// How long a resolved billing org is reused before `org_billing_links` is re-read.
const BILLING_ORG_CACHE_TTL: Duration = Duration::from_secs(60);
/// Long enough for one flush pass of lookups and sends; the task's stop timeout is longer.
const AUTUMN_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(10);

fn current_time_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use tracing_subscriber::layer::SubscriberExt;

    #[test]
    fn replay_blob_key_matches_the_period_its_row_stores() {
        // An org on its own ClickHouse: the row holds the column default, so the key does too.
        let own_clickhouse = replay_key_retention_days(ExportDestination::ClickHouse, 180);
        assert_eq!(own_clickhouse, RetentionSignal::Sessions.default_stamp());
        assert_eq!(
            replay_object_key(own_clickhouse, "org_a", "sess", 3),
            "r30/v1/org_a/sess/00000003.json.gz"
        );
        // Tinybird rows store the resolved period.
        assert_eq!(replay_key_retention_days(ExportDestination::Tinybird, 180), 180);
    }

    #[test]
    fn clickhouse_private_endpoints_are_opt_in_or_self_hosted() {
        let allow = |raw: Option<&str>, mode: Option<&str>| {
            clickhouse_allow_private_endpoints(raw.map(str::to_owned), mode.map(str::to_owned))
        };
        assert_eq!(allow(None, None), Ok(false));
        assert_eq!(allow(Some("true"), None), Ok(true));
        assert_eq!(allow(None, Some("single_tenant")), Ok(true));
        assert_eq!(allow(Some("false"), Some("single_tenant")), Ok(false));
        // Only the value the key store reads as self-hosted turns the opt-in on.
        assert_eq!(allow(None, Some("false")), Ok(false));
        assert_eq!(allow(None, Some("multi_tenant")), Ok(false));
        assert!(allow(Some("maybe"), None).is_err());
    }

    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;

    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use maple_ingest::clickhouse_insert_mappings::SCHEMA_VERSION as CLICKHOUSE_SCHEMA_VERSION;
    use maple_ingest::row_budget::ROW_PIECE_BYTES;
    use maple_ingest::telemetry::{
        AttributeMappingRule, ClickHouseBreakerConfig, DatasourceNames, MappingOperation,
        MappingSourceContext, TinybirdConfig,
    };
    use maple_ingest::usage_metrics::billable_gb;
    use opentelemetry_sdk::trace::{SamplingDecision, SamplingResult, ShouldSample};

    use crate::admission::{
        INGEST_BAD_REQUEST, INGEST_PLAN_LIMIT_REACHED, INGEST_UNAUTHORIZED,
        INGEST_UNSUPPORTED_MEDIA_TYPE,
    };
    use crate::config::{
        clickhouse_allow_private_endpoints, decrypt_aes256_gcm, invalid_ingest_key_message,
        largest_decode_request_bytes, parse_base64_aes256_gcm_key, parse_blocked_ingest_keys,
        parse_fleet_size, parse_public_key_rate_limit_rps, parse_public_origin, parse_sample_ratio,
        ReplayBlobStoreConfig, SecretKey, SecretKeyring, WriteMode, DEFAULT_MAX_ROW_EXPANSION,
        DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS,
    };
    use crate::grpc::{
        accept_grpc_decoded, admit_grpc_export, grpc_error_kind, grpc_export_route,
        grpc_otel_status_for_rejection, grpc_router, grpc_status_for_collector_rejection,
        resolve_grpc_ingest_key, GrpcLogsService, GrpcMetricsService, GrpcTraceService,
        EMPTY_GRPC_MESSAGE, GRPC_HEALTH_SERVING_FRAME, GRPC_LOGS_SERVICE,
    };
    use crate::key_store::{
        ingest_rule_stats_upsert_sql, parse_postgres_config, postgres_client_span, pull_source_row,
        required_schema_revision, retention_row, schema_revision_at_least,
        schema_revision_is_compatible, AttributeMappingRow, AwsConnectionRow, ClickHouseTargetRow,
        ConnectorRow, GcpConnectorRow, KeyRow, OrgKeyRow, OrgRouting, PostgresKeyStore,
        PostgresTarget, PullSourceRow, SamplingPolicyRow, SourceRow, StaticKeyStore,
        GCP_CONNECTORS_TABLE, POSTGRES_STATEMENT_TIMEOUT_OPTION,
    };
    use crate::resolvers::{
        cap_attribute_mappings, gcp_audience_matches, infer_ingest_key_type,
        DEFAULT_SOURCE_USE_WRITE_INTERVAL, GCP_SETUP_REPORTS_PER_WINDOW, MAX_ATTRIBUTE_MAPPINGS,
        SOURCE_USE_WRITE_INTERVAL,
    };
    use crate::rules_gateway::{IngestRuleRows, IngestRuleStatRow};
    use crate::self_telemetry::{
        endpoint_loopback_to_self, should_export_self_telemetry, SelfTraceSampler,
        LOG_FILTER_DIRECTIVES, SPAN_FILTER_DIRECTIVES,
    };
    use crate::sources::SourceConfigRow;
    use crate::storage_ledger::{LedgerWriteError, StorageLedgerRow};
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    // `AtomicBool` is only used by the test fakes below; keeping it out of the
    // top-level import avoids an unused-import warning in non-test bin builds.
    use opentelemetry_proto::tonic::metrics::v1::metric;
    use std::sync::atomic::AtomicBool;

    /// The blob path's length count, unbounded and with its `io::Error`, for the rejection tests.
    fn decompressed_len(body: &[u8]) -> Result<u64, std::io::Error> {
        gunzip_len_bounded(body, usize::MAX).map_err(|e| match e {
            GunzipError::Invalid(e) => e,
            GunzipError::TooLarge => std::io::Error::other("unreachable under usize::MAX"),
        })
    }

    /// A source's use is recorded again after every interval, not once per process: the
    /// second record lands on an expired entry, which moka treats as an update.
    #[tokio::test]
    async fn source_use_is_recorded_again_after_each_interval() {
        let recent = recent_key_uses_cache();
        let interval = Duration::from_millis(40);
        let mut recorded = 0;
        for _ in 0..4 {
            if !recent.contains_key("source") {
                if recent
                    .entry("source".to_owned())
                    .or_insert(interval)
                    .await
                    .is_fresh()
                {
                    recorded += 1;
                }
            }
            tokio::time::sleep(interval * 2).await;
        }
        assert_eq!(recorded, 4);
    }

    #[tokio::test]
    async fn cors_preflight_allows_trace_context_and_sdk_headers() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1/traces", post(|| async { StatusCode::OK }))
            .layer(cors_layer());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let requested = "baggage,content-type,traceparent,tracestate,x-maple-ingest-key,x-maple-sdk";
        let response = reqwest::Client::new()
            .request(reqwest::Method::OPTIONS, format!("http://{addr}/v1/traces"))
            .header("origin", "https://app.example.com")
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", requested)
            .send()
            .await
            .unwrap();

        assert!(response.status().is_success());
        let allowed = response
            .headers()
            .get("access-control-allow-headers")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        for header in requested.split(',') {
            assert!(
                allowed.split(',').any(|entry| entry.trim() == header),
                "preflight must allow {header}, allowed: {allowed}"
            );
        }
    }

    #[test]
    fn self_trace_sample_ratio_must_be_in_the_unit_interval() {
        let parse = |raw: &str| parse_sample_ratio("RATIO", Some(raw.to_owned()), 1.0);
        assert_eq!(parse_sample_ratio("RATIO", None, 1.0), Ok(1.0));
        assert_eq!(parse(" "), Ok(1.0));
        assert_eq!(parse("0.05"), Ok(0.05));
        assert_eq!(parse("1"), Ok(1.0));
        for invalid in ["0", "-0.1", "1.5", "NaN", "inf", "five percent"] {
            assert!(parse(invalid).is_err(), "{invalid} must refuse to boot");
        }
    }

    #[test]
    fn sampled_self_spans_carry_their_sample_rate() {
        use opentelemetry::trace::{
            SpanContext, SpanId, SpanKind, TraceContextExt, TraceFlags, TraceId, TraceState,
        };

        let sample = |sampler: &SelfTraceSampler, parent: Option<&opentelemetry::Context>, id| {
            sampler.should_sample(
                parent,
                TraceId::from(id),
                "ingest",
                &SpanKind::Server,
                &[],
                &[],
            )
        };
        let sample_rate = |result: &SamplingResult| {
            result
                .attributes
                .iter()
                .find(|kv| kv.key.as_str() == "SampleRate")
                .map(|kv| kv.value.clone())
        };

        let sampled = SelfTraceSampler::new(0.05);
        // The ratio sampler keeps a trace when its id's low 64 bits fall under
        // ratio * 2^64, so 1 is always kept and u128::MAX never is.
        let root = sample(&sampled, None, 1);
        assert_eq!(root.decision, SamplingDecision::RecordAndSample);
        assert_eq!(sample_rate(&root), Some(opentelemetry::Value::F64(20.0)));
        let dropped = sample(&sampled, None, u128::MAX);
        assert_eq!(dropped.decision, SamplingDecision::Drop);
        assert_eq!(sample_rate(&dropped), None);

        // Children follow the root's decision and are weighted the same.
        let parent = opentelemetry::Context::new().with_remote_span_context(SpanContext::new(
            TraceId::from(u128::MAX),
            SpanId::from(7),
            TraceFlags::SAMPLED,
            false,
            TraceState::default(),
        ));
        let child = sample(&sampled, Some(&parent), u128::MAX);
        assert_eq!(child.decision, SamplingDecision::RecordAndSample);
        assert_eq!(sample_rate(&child), Some(opentelemetry::Value::F64(20.0)));

        // Unsampled, nothing is added: a SampleRate of 1 would only cost bytes.
        let unsampled = sample(&SelfTraceSampler::new(1.0), None, u128::MAX);
        assert_eq!(unsampled.decision, SamplingDecision::RecordAndSample);
        assert_eq!(sample_rate(&unsampled), None);
    }

    #[test]
    fn invalid_key_message_points_at_the_other_region() {
        assert_eq!(invalid_ingest_key_message(None), Ok("Invalid ingest key"));
        assert_eq!(
            invalid_ingest_key_message(Some("us")),
            Ok(concat!(
                "Invalid ingest key. Keys are region-specific: if your Maple org is in the EU, ",
                "send to https://ingest.eu.maple.dev."
            ))
        );
        assert_eq!(
            invalid_ingest_key_message(Some(" EU ")),
            Ok(concat!(
                "Invalid ingest key. Keys are region-specific: if your Maple org is in the US, ",
                "send to https://ingest.maple.dev."
            ))
        );
        assert!(invalid_ingest_key_message(Some("apac")).is_err());
    }

    #[test]
    fn postgres_target_is_derived_from_the_connection_string() {
        let config = "postgres://user:pw@psbouncer.example.com:6432/maple_prod"
            .parse::<tokio_postgres::Config>()
            .unwrap();
        let target = PostgresTarget::from_config(&config);
        assert_eq!(target.namespace, "maple_prod");
        assert_eq!(target.address, "psbouncer.example.com");
        assert_eq!(target.port, 6432);
    }

    #[test]
    fn postgres_client_span_declares_db_identity() {
        // A field that isn't declared here can't be filtered or grouped on, and
        // an absent `db.namespace` drops the span into the generic per-system
        // node on the service map instead of naming the database.
        let target = PostgresTarget {
            namespace: "maple_prod".to_owned(),
            address: "psbouncer.example.com".to_owned(),
            port: 6432,
        };
        let span = postgres_client_span("fetch_ingest_key", "SELECT", "org_ingest_keys", &target);
        for field in [
            "db.system.name",
            "db.operation.name",
            "db.collection.name",
            "db.namespace",
            "server.address",
            "server.port",
            "peer.service",
            "code.function.name",
        ] {
            assert!(span.has_field(field), "span is missing field `{field}`");
        }
    }

    #[test]
    fn hash_is_deterministic() {
        let hash_a = hash_ingest_key("maple_pk_123", "secret").unwrap();
        let hash_b = hash_ingest_key("maple_pk_123", "secret").unwrap();
        assert_eq!(hash_a, hash_b);
    }

    /// Rejections of the *caller* stay `Ok` — a rotated key or a 429 storm is
    /// high-volume and expected, and must not page anyone.
    #[test]
    fn caller_fault_rejections_do_not_mark_the_span_error() {
        assert_eq!(otel_status_for_rejection(401, "auth"), "Ok"); // missing/invalid ingest key
        assert_eq!(otel_status_for_rejection(402, "error"), "Ok"); // billing limit
        assert_eq!(otel_status_for_rejection(413, "payload_too_large"), "Ok");
        assert_eq!(otel_status_for_rejection(415, "unsupported_media"), "Ok");
        assert_eq!(otel_status_for_rejection(429, "throttle"), "Ok");
        assert_eq!(otel_status_for_rejection(429, "forward"), "Ok"); // pipeline shed
    }

    /// Rejections that destroy the sender's telemetry are `Error` regardless of
    /// status class. This is the regression that let a bug drop 99.2% of one
    /// org's logs for over a day while every dashboard read 0%.
    #[test]
    fn data_loss_rejections_mark_the_span_error_even_at_4xx() {
        assert_eq!(otel_status_for_rejection(400, "enrich"), "Error");
        assert_eq!(otel_status_for_rejection(400, "decode"), "Error");
        assert_eq!(otel_status_for_rejection(400, "bad_request"), "Error");
        assert_eq!(otel_status_for_rejection(400, "malformed_body"), "Ok"); // never a gzip stream

        assert!(rejection_loses_data("enrich"));
        assert!(rejection_loses_data("decode"));
        assert!(rejection_loses_data("bad_request"));
        assert!(!rejection_loses_data("auth"));
        assert!(!rejection_loses_data("throttle"));
        assert!(!rejection_loses_data("payload_too_large"));
        assert!(!rejection_loses_data("forward"));
    }

    #[test]
    fn server_faults_stay_error() {
        // e.g. auth resolver unavailable → 503.
        assert_eq!(otel_status_for_rejection(500, "error"), "Error");
        assert_eq!(otel_status_for_rejection(503, "unavailable"), "Error");
        assert_eq!(otel_status_for_rejection(503, "forward"), "Error");
    }

    /// Every label `rejection_loses_data` claims must actually be producible, or
    /// the rule silently covers nothing — the failure mode it exists to prevent.
    #[test]
    fn data_loss_labels_match_the_kinds_the_gateway_emits() {
        assert_eq!(ApiError::bad_request("x").error_kind(), "bad_request");
        // `decode` and `enrich` are the stage labels attached in
        // `handle_signal_inner`; they reach the span via the Err tuple.
        for stage in ["decode", "enrich"] {
            assert!(
                rejection_loses_data(stage),
                "{stage} is emitted as an error.type but is not classified"
            );
        }
    }

    #[test]
    fn api_error_kind_maps_status_to_stable_label() {
        // The native replay/session handlers derive `error.type` from this so
        // their spans are categorizable instead of "Unknown Error".
        assert_eq!(ApiError::unauthorized("x").error_kind(), "auth");
        assert_eq!(ApiError::bad_request("x").error_kind(), "bad_request");
        assert_eq!(
            ApiError::unsupported_media_type("x").error_kind(),
            "unsupported_media"
        );
        assert_eq!(
            ApiError::payload_too_large("x").error_kind(),
            "payload_too_large"
        );
        assert_eq!(ApiError::too_many_requests("x").error_kind(), "throttle");
        assert_eq!(
            ApiError::service_unavailable("x").error_kind(),
            "unavailable"
        );
        assert_eq!(
            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "x").error_kind(),
            "error"
        );
    }

    #[tokio::test]
    async fn api_error_body_uses_the_tagged_error_envelope() {
        let response = api_error_from_pipeline(&PipelineError::QueueUnavailable(
            "wal lane 46 is full".into(),
        ))
        .into_response();

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            response.headers().get(RETRY_AFTER).unwrap(),
            HeaderValue::from_static("5")
        );

        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: JsonValue = serde_json::from_slice(&body).unwrap();
        let error = &body["error"];
        assert_eq!(error["_tag"], "@maple/ingest/QueueUnavailable");
        assert_eq!(error["type"], "api_error");
        assert_eq!(error["code"], "ingest_queue_unavailable");
        assert_eq!(error["retryable"], true);
        assert_eq!(error["recovery"], "retry");
        assert_eq!(error["retry_after_seconds"], 5);
        // The internal cause is telemetry-only: it never reaches the wire.
        assert!(!body.to_string().contains("wal lane 46"));
    }

    #[test]
    fn pipeline_failures_carry_distinct_tags_and_retry_semantics() {
        let queue = api_error_from_pipeline(&PipelineError::QueueUnavailable("wal closed".into()));
        let encode = api_error_from_pipeline(&PipelineError::Encode("bad row".into()));

        // One is worth retrying and the other never is: the statuses say so, where the
        // single "Telemetry backend unavailable" string said neither.
        assert_eq!(queue.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(encode.status, StatusCode::BAD_REQUEST);
        assert_ne!(queue.kind.tag, encode.kind.tag);
        assert!(queue.kind.retryable);
        assert!(!encode.kind.retryable);
        assert_eq!(encode.kind.recovery, "contact_support");

        // The cause survives on the span even though it is off the wire.
        assert!(queue.reason().contains("wal closed"));
    }

    #[test]
    fn pipeline_error_kinds_match_the_pipeline_vocabulary() {
        for error in [
            PipelineError::Throttled("x"),
            PipelineError::Backpressure("x"),
            PipelineError::QueueUnavailable("x".into()),
            PipelineError::Encode("x".into()),
        ] {
            assert_eq!(api_error_from_pipeline(&error).error_kind(), error.kind());
        }
    }

    #[test]
    fn api_error_from_pipeline_maps_variants_to_status() {
        // Transient queue conditions are retryable → 429 (classified Ok via
        // otel_status_for_rejection, so a stalled BYO-ClickHouse target backing
        // the lane up does not flood the error dashboards as "Unknown Error").
        assert_eq!(
            api_error_from_pipeline(&PipelineError::Throttled("x")).status,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            api_error_from_pipeline(&PipelineError::Backpressure("x")).status,
            StatusCode::TOO_MANY_REQUESTS
        );
        // A backend failure worth resending stays 503 (Error), labeled via the span's
        // otel.status_description rather than surfacing as "Unknown Error".
        assert_eq!(
            api_error_from_pipeline(&PipelineError::QueueUnavailable("x".into())).status,
            StatusCode::SERVICE_UNAVAILABLE
        );
        // Permanent, so a 400 an exporter does not resend; its span is still an Error.
        assert_eq!(
            api_error_from_pipeline(&PipelineError::Encode("x".into())).status,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(otel_status_for_rejection(400, "encode"), "Error");
        assert_eq!(otel_status_for_rejection(429, "forward"), "Ok");
        assert_eq!(otel_status_for_rejection(503, "forward"), "Error");
    }

    #[test]
    fn sentinel_token_matches_only_exact_literal() {
        assert!(is_sentinel_token("MAPLE_TEST"));
        assert!(!is_sentinel_token("maple_test"));
        assert!(!is_sentinel_token(" MAPLE_TEST"));
        assert!(!is_sentinel_token("MAPLE_TEST "));
        assert!(!is_sentinel_token("MAPLE_TEST_KEY"));
        assert!(!is_sentinel_token(""));
        assert!(!is_sentinel_token("maple_pk_123"));
    }

    #[test]
    fn extract_ingest_key_ignores_a_value_longer_than_any_key() {
        let oversized = format!("maple_pk_{}", "a".repeat(MAX_INGEST_KEY_LEN));
        let mut bearer = HeaderMap::new();
        bearer.insert(AUTHORIZATION, format!("Bearer {oversized}").parse().unwrap());
        assert_eq!(extract_ingest_key(&bearer), None);
        let mut named = HeaderMap::new();
        named.insert("x-maple-ingest-key", oversized.parse().unwrap());
        assert_eq!(extract_ingest_key(&named), None);

        let longest = "k".repeat(MAX_INGEST_KEY_LEN);
        let mut accepted = HeaderMap::new();
        accepted.insert("x-maple-ingest-key", longest.parse().unwrap());
        assert_eq!(extract_ingest_key(&accepted), Some(longest));
    }

    #[test]
    fn extract_ingest_key_returns_sentinel_literal_unchanged() {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, "Bearer MAPLE_TEST".parse().unwrap());
        let token = extract_ingest_key(&headers).expect("token present");
        assert_eq!(token, SENTINEL_TOKEN);
        assert!(is_sentinel_token(&token));
    }

    #[test]
    fn enrichment_overwrites_tenant_fields() {
        let mut attributes = vec![
            KeyValue {
                key: "org_id".to_owned(),
                key_strindex: 0,
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue("spoofed".to_owned())),
                }),
            },
            KeyValue {
                key: "maple_org_id".to_owned(),
                key_strindex: 0,
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue("spoofed".to_owned())),
                }),
            },
        ];

        let resolved = ResolvedIngestKey {
            org_id: "org_real".to_owned(),
            key_type: IngestKeyType::Private,
            key_id: "abc".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            default_source: None,
            org_retention: RetentionOverrides::default(),
            retention: RetentionStamps::default(),
        };

        enrich_resource_attributes(&mut attributes, &resolved, &[]);

        let mut values = std::collections::HashMap::new();
        for attribute in &attributes {
            if let Some(AnyValue {
                value: Some(any_value::Value::StringValue(value)),
            }) = &attribute.value
            {
                values.insert(attribute.key.clone(), value.clone());
            }
        }

        assert_eq!(values.get("maple_org_id"), Some(&"org_real".to_owned()));
        assert_eq!(
            values.get("maple_ingest_key_type"),
            Some(&"private".to_owned())
        );
        assert_eq!(
            values.get("maple_ingest_source"),
            Some(&INGEST_SOURCE.to_owned())
        );
        assert!(!values.contains_key("org_id"));
    }

    fn test_key() -> ResolvedIngestKey {
        ResolvedIngestKey {
            org_id: "org_real".to_owned(),
            key_type: IngestKeyType::Private,
            key_id: "abc".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            default_source: None,
            org_retention: RetentionOverrides::default(),
            retention: RetentionStamps::default(),
        }
    }

    #[test]
    fn vercel_ai_gateway_requests_reach_agent_sessions_as_gateway_calls() {
        let mut decoded = decode_vercel_ai_gateway(
            br#"[{"eventType":"request","generationId":"gen_1","gatewayTimestamp":1794307651806,"requestDurationMs":1315,"responseStatusCode":200,"provider":"openai","model":"openai/gpt-4o-mini","modelType":"language","inputTokens":107,"outputTokens":33,"cost":"0.00022785","costCurrency":"USD"}]"#,
        )
        .expect("a drain delivery decodes");
        enrich_decoded_payload(&mut decoded, &test_key(), &[]);
        stamp_drain_source(&mut decoded, vercel_ai_gateway_drain::INGEST_SOURCE);
        let DecodedPayload::Traces(request) = decoded else {
            panic!("an AI Gateway delivery decodes to traces");
        };
        let resource_spans = &request.resource_spans[0];
        let string_value = |attributes: &[KeyValue], key: &str| {
            attributes
                .iter()
                .find(|attribute| attribute.key == key)
                .and_then(|attribute| match attribute.value.clone()?.value? {
                    any_value::Value::StringValue(value) => Some(value),
                    _ => None,
                })
        };
        let resource = &resource_spans.resource.as_ref().unwrap().attributes;
        assert_eq!(
            string_value(resource, "maple_ingest_source").as_deref(),
            Some(vercel_ai_gateway_drain::INGEST_SOURCE)
        );
        let span = &resource_spans.scope_spans[0].spans[0];
        assert_eq!(
            string_value(&span.attributes, ai_session::VENDOR_ID_ATTR).as_deref(),
            Some("vercel_ai_gateway")
        );
        assert_eq!(
            string_value(&span.attributes, "gen_ai.usage.cost").as_deref(),
            Some("0.00022785")
        );
    }

    #[test]
    fn vercel_logs_keep_the_drain_source_through_enrichment() {
        let mut decoded = decode_vercel_logs(br#"{"projectId":"prj_1"}"#)
            .expect("a drain delivery decodes");
        // The handler's order: enrichment, then the drain's own source.
        enrich_decoded_payload(&mut decoded, &test_key(), &[]);
        stamp_drain_source(&mut decoded, vercel_logs::INGEST_SOURCE);
        let DecodedPayload::Logs(request) = decoded else {
            panic!("a drain delivery decodes to logs");
        };
        let attributes = &request.resource_logs[0]
            .resource
            .as_ref()
            .unwrap()
            .attributes;
        let value = |key: &str| {
            attributes
                .iter()
                .find(|attribute| attribute.key == key)
                .and_then(|attribute| attribute.value.clone()?.value)
        };
        assert_eq!(
            value("maple_ingest_source"),
            Some(any_value::Value::StringValue(
                vercel_logs::INGEST_SOURCE.to_owned()
            ))
        );
        assert_eq!(
            value("maple_org_id"),
            Some(any_value::Value::StringValue("org_real".to_owned()))
        );
    }

    #[test]
    fn vercel_event_drains_reach_logs_under_their_own_source() {
        let mut decoded = decode_vercel_event_drain(
            EventDrain::AuditLog,
            br#"[{"schema":"vercel.audit_log.v1","id":"evt_1","teamId":"team_1","action":"drain-created","timestamp":1694723400000,"actor":{"type":"user","id":"usr_1","name":"Test User"}}]"#,
        )
        .expect("a drain delivery decodes");
        enrich_decoded_payload(&mut decoded, &test_key(), &[]);
        stamp_drain_source(&mut decoded, EventDrain::AuditLog.ingest_source());
        let DecodedPayload::Logs(request) = decoded else {
            panic!("an Audit Log delivery decodes to logs");
        };
        let resource_logs = &request.resource_logs[0];
        let attributes = &resource_logs.resource.as_ref().unwrap().attributes;
        let value = |key: &str| {
            attributes
                .iter()
                .find(|attribute| attribute.key == key)
                .and_then(|attribute| attribute.value.clone()?.value)
        };
        let string = |value: &str| Some(any_value::Value::StringValue(value.to_owned()));
        assert_eq!(
            value("maple_ingest_source"),
            string("vercel_audit_log_drain")
        );
        assert_eq!(value("service.name"), string("vercel-audit-log"));
        assert_eq!(value("maple_org_id"), string("org_real"));
        assert_eq!(
            resource_logs.scope_logs[0].log_records[0]
                .body
                .clone()
                .unwrap()
                .value,
            string("drain-created by Test User")
        );
    }

    fn decode_json(signal: Signal, payload: &str) -> Result<DecodedPayload, ApiError> {
        decode_otlp_payload(signal, PayloadFormat::Json, payload.as_bytes()).map(|(mut decoded, _)| {
            enrich_decoded_payload(&mut decoded, &test_key(), &[]);
            decoded
        })
    }

    /// Spec-legal encodings the generated types refuse: nanosecond timestamps as
    /// JSON numbers, `{}` for a log with no body or an attribute with no value,
    /// and `null` for an absent id. Rejecting these 400'd effectively all of one
    /// org's logs.
    #[test]
    fn lenient_log_payload_is_accepted() {
        let decoded = decode_json(
            Signal::Logs,
            r#"{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"api"}}]},"scopeLogs":[{"scope":{"name":"app"},"logRecords":[{"timeUnixNano":1753660000000000000,"observedTimeUnixNano":1753660000000000000,"severityNumber":9,"severityText":"INFO","body":{},"attributes":[{"key":"empty","value":{}},{"key":"kept","value":{"stringValue":"v"}}],"traceId":null}]}]}]}"#,
        )
        .expect("payload accepted");

        let DecodedPayload::Logs(request) = decoded else {
            panic!("expected logs");
        };
        assert_eq!(count_log_items(&request), 1);
        let record = &request.resource_logs[0].scope_logs[0].log_records[0];
        assert_eq!(record.time_unix_nano, 1_753_660_000_000_000_000);
        assert_eq!(record.severity_number, 9);
        assert!(record.body.is_none());
        // The empty attribute survives as a key with no value; the real one is intact.
        assert_eq!(record.attributes.len(), 2);
        assert!(record.attributes[0].value.is_none());
        assert!(record.attributes[1].value.is_some());
    }

    /// Metrics fail differently and worse: `Metric.data` is a flattened oneof, so
    /// the same encoding deserializes to `None` — a 200 with the data points
    /// thrown away, billed and never stored.
    #[test]
    fn numeric_nanos_no_longer_silently_empty_a_metric() {
        let decoded = decode_json(
            Signal::Metrics,
            r#"{"resourceMetrics":[{"resource":{"attributes":[]},"scopeMetrics":[{"metrics":[{"name":"m","gauge":{"dataPoints":[{"timeUnixNano":1753660000000000000,"asDouble":1.5}]}}]}]}]}"#,
        )
        .expect("payload accepted");

        let DecodedPayload::Metrics(request) = decoded else {
            panic!("expected metrics");
        };
        let metric = &request.resource_metrics[0].scope_metrics[0].metrics[0];
        let Some(metric::Data::Gauge(gauge)) = &metric.data else {
            panic!("gauge data dropped");
        };
        assert_eq!(gauge.data_points.len(), 1);
    }

    /// `asInt` as a JSON number or a decimal string must both decode to a
    /// value. It used to be stringified for the derives, which want a number,
    /// so every integer gauge and sum point decoded to `None` and stored 0.
    #[test]
    fn integer_metric_points_keep_their_value() {
        use opentelemetry_proto::tonic::metrics::v1::number_data_point;

        let decoded = decode_json(
            Signal::Metrics,
            r#"{"resourceMetrics":[{"resource":{"attributes":[]},"scopeMetrics":[{"metrics":[{"name":"g","gauge":{"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":42},{"timeUnixNano":"1753660000000000000","asInt":"43"}]}},{"name":"s","sum":{"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":44},{"timeUnixNano":"1753660000000000000","asInt":"-45"}]}}]}]}]}"#,
        )
        .expect("payload accepted");

        let DecodedPayload::Metrics(request) = decoded else {
            panic!("expected metrics");
        };
        let metrics = &request.resource_metrics[0].scope_metrics[0].metrics;
        let Some(metric::Data::Gauge(gauge)) = &metrics[0].data else {
            panic!("gauge data dropped");
        };
        let Some(metric::Data::Sum(sum)) = &metrics[1].data else {
            panic!("sum data dropped");
        };
        let values = |points: &[opentelemetry_proto::tonic::metrics::v1::NumberDataPoint]| {
            points.iter().map(|p| p.value).collect::<Vec<_>>()
        };
        assert_eq!(
            values(&gauge.data_points),
            vec![
                Some(number_data_point::Value::AsInt(42)),
                Some(number_data_point::Value::AsInt(43)),
            ]
        );
        assert_eq!(
            values(&sum.data_points),
            vec![
                Some(number_data_point::Value::AsInt(44)),
                Some(number_data_point::Value::AsInt(-45)),
            ]
        );
    }

    #[test]
    fn spec_compliant_payloads_still_decode() {
        let decoded = decode_json(
            Signal::Traces,
            r#"{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"GET /","kind":2,"startTimeUnixNano":"1753660000000000000","endTimeUnixNano":"1753660000000000001","status":{"code":1}}]}]}]}"#,
        )
        .expect("payload accepted");

        let DecodedPayload::Traces(request) = decoded else {
            panic!("expected traces");
        };
        let span = &request.resource_spans[0].scope_spans[0].spans[0];
        assert_eq!(span.name, "GET /");
        assert_eq!(span.kind, 2);
        assert_eq!(span.end_time_unix_nano, 1_753_660_000_000_000_001);
    }

    /// Enrichment still has to reach a request whose resource we normalized away.
    #[test]
    fn enrichment_applies_to_a_payload_with_no_resource() {
        let decoded = decode_json(
            Signal::Logs,
            r#"{"resourceLogs":[{"resource":{},"scopeLogs":[{"logRecords":[{"timeUnixNano":"1"}]}]}]}"#,
        )
        .expect("payload accepted");

        let DecodedPayload::Logs(request) = decoded else {
            panic!("expected logs");
        };
        let attributes = &request.resource_logs[0]
            .resource
            .as_ref()
            .expect("resource re-inserted")
            .attributes;
        assert!(attributes.iter().any(|a| a.key == "maple_org_id"
            && matches!(
                &a.value,
                Some(AnyValue { value: Some(any_value::Value::StringValue(v)) }) if v == "org_real"
            )));
    }

    /// Decode-time enrichment stamps AI vendor/session attributes onto spans,
    /// so both the native rows and the forwarded OTLP payload carry them.
    #[test]
    fn enrichment_stamps_ai_vendor_attributes_on_spans() {
        let decoded = decode_json(
            Signal::Traces,
            r#"{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"scope":{"name":"@mastra/otel-exporter"},"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"agent.generate","startTimeUnixNano":"1753660000000000000","endTimeUnixNano":"1753660000000000001","attributes":[{"key":"gen_ai.conversation.id","value":{"stringValue":"conv-42"}},{"key":"maple_ai.vendor.id","value":{"stringValue":"spoofed"}}]}]}]}]}"#,
        )
        .expect("payload accepted");

        let DecodedPayload::Traces(request) = decoded else {
            panic!("expected traces");
        };
        let attributes = &request.resource_spans[0].scope_spans[0].spans[0].attributes;
        let value = |key: &str| {
            attributes
                .iter()
                .find(|a| a.key == key)
                .map(|a| match &a.value {
                    Some(AnyValue {
                        value: Some(any_value::Value::StringValue(v)),
                    }) => v.clone(),
                    other => panic!("expected string value for {key}, got {other:?}"),
                })
        };
        assert_eq!(value("maple_ai.vendor.id").as_deref(), Some("mastra"));
        assert_eq!(value("maple_ai.vendor.version").as_deref(), Some("0"));
        assert_eq!(value("maple_ai.session.id").as_deref(), Some("conv-42"));
        assert_eq!(
            attributes
                .iter()
                .filter(|a| a.key == "maple_ai.vendor.id")
                .count(),
            1,
            "the spoofed customer stamp must be stripped, not kept alongside ours"
        );
    }

    /// An export request with nothing to export is a no-op, not a rejection.
    #[test]
    fn empty_export_request_is_accepted() {
        let decoded = decode_json(Signal::Logs, r"{}").expect("payload accepted");
        assert_eq!(decoded.item_count(), 0);
    }

    /// Genuinely malformed input is still refused — and now says why, which is
    /// the whole point: the previous message named neither the field nor the
    /// offset, so a customer had no way to find the bug in their exporter.
    #[test]
    fn malformed_payload_is_rejected_with_the_parser_reason() {
        let Err(error) = decode_json(Signal::Logs, r#"{"resourceLogs":"nope"}"#) else {
            panic!("expected rejection");
        };
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(
            error
                .message
                .starts_with("Invalid OTLP logs JSON payload: "),
            "unexpected message: {}",
            error.message
        );
        assert!(
            error.message.contains("invalid type"),
            "reason not preserved: {}",
            error.message
        );
    }

    #[test]
    fn rejection_reason_is_bounded() {
        let error = invalid_payload("logs", "JSON", "x".repeat(10_000));
        assert!(error.message.len() < MAX_PAYLOAD_ERROR_DETAIL + 64);
        assert!(error.message.ends_with('…'));
    }

    #[test]
    fn cloudflare_validation_payload_is_detected() {
        let parsed = parse_cloudflare_payload(br#"{"content":"tests"}"#).unwrap();
        assert!(matches!(parsed, ParsedCloudflarePayload::Validation));
    }

    #[test]
    fn cloudflare_ndjson_payload_parses_multiple_records() {
        let parsed = parse_cloudflare_payload(
            br#"{"RayID":"a","EdgeResponseStatus":200}
{"RayID":"b","EdgeResponseStatus":503}"#,
        )
        .unwrap();

        match parsed {
            ParsedCloudflarePayload::Validation => panic!("expected records"),
            ParsedCloudflarePayload::Records(records) => {
                assert_eq!(records.len(), 2);
                assert_eq!(
                    records[0].get("RayID").and_then(JsonValue::as_str),
                    Some("a")
                );
                assert_eq!(
                    records[1].get("RayID").and_then(JsonValue::as_str),
                    Some("b")
                );
            }
        }
    }

    #[test]
    fn cloudflare_timestamps_support_rfc3339_unix_and_unix_nano() {
        let rfc3339 = JsonValue::String("2025-03-07T12:34:56Z".to_owned());
        let unix = JsonValue::Number(serde_json::Number::from(1_741_351_296u64));
        let unix_nano = JsonValue::Number(serde_json::Number::from(1_741_351_296_123_456_789u64));

        assert_eq!(
            parse_cloudflare_timestamp(&rfc3339),
            Some(1_741_350_896_000_000_000)
        );
        assert_eq!(
            parse_cloudflare_timestamp(&unix),
            Some(1_741_351_296_000_000_000)
        );
        assert_eq!(
            parse_cloudflare_timestamp(&unix_nano),
            Some(1_741_351_296_123_456_789)
        );
    }

    #[test]
    fn cloudflare_log_record_maps_body_severity_and_attributes() {
        let resolved = ResolvedCloudflareConnector {
            connector_id: "connector_1".to_owned(),
            org_id: "org_1".to_owned(),
            service_name: "cloudflare/example.com".to_owned(),
            zone_name: "example.com".to_owned(),
            dataset: "http_requests".to_owned(),
            secret_key_id: "secret".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            source_pause: PauseWindow::default(),
            retention: RetentionRow::default(),
        };
        let record = serde_json::from_str::<JsonMap<String, JsonValue>>(
            r#"{
                "EdgeStartTimestamp": "2025-03-07T12:34:56Z",
                "ClientRequestMethod": "GET",
                "ClientRequestHost": "example.com",
                "ClientRequestURI": "/status",
                "EdgeResponseStatus": 503,
                "RayID": "abc123",
                "ClientCountry": "US",
                "ZoneName": "example.com"
            }"#,
        )
        .unwrap();

        let otlp = build_cloudflare_logs_request(&resolved, vec![record]);
        let resource_log = &otlp.resource_logs[0];
        let log_record = &resource_log.scope_logs[0].log_records[0];

        assert_eq!(log_record.severity_text, "ERROR");
        assert_eq!(log_record.severity_number, 17);
        assert_eq!(
            log_record.body.as_ref().and_then(|body| match &body.value {
                Some(any_value::Value::StringValue(value)) => Some(value.as_str()),
                _ => None,
            }),
            Some("GET example.com/status -> 503")
        );

        let mut resource_values = std::collections::HashMap::new();
        for attribute in &resource_log.resource.as_ref().unwrap().attributes {
            if let Some(AnyValue {
                value: Some(any_value::Value::StringValue(value)),
            }) = &attribute.value
            {
                resource_values.insert(attribute.key.as_str(), value.as_str());
            }
        }
        assert_eq!(
            resource_values.get("maple_ingest_source"),
            Some(&CLOUDFLARE_LOGPUSH_SOURCE)
        );
        assert_eq!(
            resource_values.get("service.name"),
            Some(&"cloudflare/example.com")
        );

        let mut log_values = std::collections::HashMap::new();
        for attribute in &log_record.attributes {
            if let Some(AnyValue {
                value: Some(any_value::Value::StringValue(value)),
            }) = &attribute.value
            {
                log_values.insert(attribute.key.as_str(), value.as_str());
            }
        }

        assert_eq!(log_values.get("RayID"), Some(&"abc123"));
        assert_eq!(log_values.get("ClientCountry"), Some(&"US"));
    }

    #[test]
    fn clickhouse_destination_uses_native_pipeline_even_in_forward_mode() {
        assert!(uses_native_pipeline_for(
            WriteMode::Forward,
            ExportDestination::ClickHouse
        ));
        assert!(!uses_forward_path_for(
            WriteMode::Forward,
            ExportDestination::ClickHouse
        ));
    }

    fn geo_headers(country: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("cf-ipcountry", country.parse().unwrap());
        headers
    }

    #[test]
    fn country_is_empty_unless_the_proxy_is_trusted() {
        // The gateway is reachable directly on its load balancer origin, so an
        // untrusted deployment must ignore the header entirely rather than let
        // a client label its own traffic.
        assert_eq!(derive_country(&geo_headers("DE"), false), "");
        assert_eq!(derive_country(&HeaderMap::new(), true), "");
    }

    #[test]
    fn country_normalizes_and_rejects_non_countries() {
        assert_eq!(derive_country(&geo_headers("de"), true), "DE");
        assert_eq!(derive_country(&geo_headers(" us "), true), "US");
        // Cloudflare's unknown/Tor sentinels are not countries — keeping them
        // would put two junk buckets in every breakdown.
        assert_eq!(derive_country(&geo_headers("XX"), true), "");
        assert_eq!(derive_country(&geo_headers("T1"), true), "");
        // Anything off-shape is dropped, which is what bounds the LowCardinality
        // dictionary to ~250 values.
        assert_eq!(derive_country(&geo_headers("DE; DROP"), true), "");
        assert_eq!(derive_country(&geo_headers("DEU"), true), "");
        assert_eq!(derive_country(&geo_headers("1"), true), "");
    }

    #[test]
    fn tinybird_destination_keeps_forward_mode_on_forward_path() {
        assert!(!uses_native_pipeline_for(
            WriteMode::Forward,
            ExportDestination::Tinybird
        ));
        assert!(uses_forward_path_for(
            WriteMode::Forward,
            ExportDestination::Tinybird
        ));
    }

    #[test]
    fn clickhouse_destination_is_terminal_in_dual_mode() {
        assert!(uses_native_pipeline_for(
            WriteMode::Dual,
            ExportDestination::ClickHouse
        ));
        assert!(!uses_forward_path_for(
            WriteMode::Dual,
            ExportDestination::ClickHouse
        ));
    }

    #[test]
    fn a_refused_relay_still_counts_when_the_native_pipeline_took_the_batch() {
        let refused = false;
        assert!(!batch_was_stored(
            refused,
            WriteMode::Forward,
            ExportDestination::Tinybird
        ));
        assert!(batch_was_stored(
            refused,
            WriteMode::Dual,
            ExportDestination::Tinybird
        ));
        assert!(batch_was_stored(
            true,
            WriteMode::Forward,
            ExportDestination::Tinybird
        ));
    }

    /// In-memory KeyStore used to exercise the resolver's behavior (caching,
    /// key-type inference, ResolvedIngestKey construction) without a database.
    /// Keyed on the same `(hash, column)` shape the real key store sees.
    #[derive(Default)]
    pub(crate) struct FakeKeyStore {
        /// Visitor id of every `touch_cookieless_visit` call.
        cookieless_touches: std::sync::Mutex<Vec<String>>,
        keys: std::sync::Mutex<std::collections::HashMap<(String, &'static str), KeyRow>>,
        sources: std::sync::Mutex<std::collections::HashMap<String, SourceRow>>,
        /// Key id of every `record_source_used` call.
        source_uses: std::sync::Mutex<Vec<String>>,
        /// (key id, reason) of every `record_source_rejected` call.
        source_rejections: std::sync::Mutex<Vec<(String, String)>>,
        /// `sources` rows: (org id, id, kind).
        source_rows: std::sync::Mutex<Vec<(String, String, &'static str)>>,
        /// Connector id to its `source_id`, joined as the connector queries join it.
        connector_sources: std::sync::Mutex<std::collections::HashMap<String, String>>,
        source_row_fetches: AtomicU64,
        /// Pause windows of `source_rows`, by source id; absent means not paused.
        source_pauses: std::sync::Mutex<std::collections::HashMap<String, PauseWindow>>,
        /// `org_retention_policies.retention_days` by org id, as the jsonb reads as text.
        org_retention: std::sync::Mutex<HashMap<String, String>>,
        /// `sources.retention_days` by source id, as the jsonb reads as text.
        source_retention: std::sync::Mutex<HashMap<String, String>>,
        /// The source ids each `claimable_source_ids` call asked about.
        claim_lookups: std::sync::Mutex<Vec<Vec<String>>>,
        /// Fails the source claim lookups.
        source_errors: AtomicBool,
        connectors: std::sync::Mutex<std::collections::HashMap<(String, String), ConnectorRow>>,
        gcp_connectors:
            std::sync::Mutex<std::collections::HashMap<(String, String), GcpConnectorRow>>,
        connector_successes: AtomicU64,
        /// (table, error) of every `record_connector_failure` call.
        connector_failures: std::sync::Mutex<Vec<(&'static str, String)>>,
        /// (connector id, report) of every `record_gcp_setup_report` call.
        gcp_setup_reports: std::sync::Mutex<Vec<(String, gcp_logging::SetupReport)>>,
        aws_connections:
            std::sync::Mutex<std::collections::HashMap<(String, String), AwsConnectionRow>>,
        /// (connection id, error) of every `record_aws_stream_health` call.
        aws_stream_health: std::sync::Mutex<Vec<(String, Option<String>)>>,
        routings: std::sync::Mutex<std::collections::HashMap<String, OrgRouting>>,
        /// `org_billing_links`: sub-org to the org that pays for it.
        billing_links: std::sync::Mutex<std::collections::HashMap<String, String>>,
        targets: std::sync::Mutex<std::collections::HashMap<String, ClickHouseTargetRow>>,
        ingest_key_fetches: AtomicU64,
        connector_fetches: AtomicU64,
        routing_fetches: AtomicU64,
        target_fetches: AtomicU64,
        routing_errors: AtomicBool,
        /// Makes `fetch_org_routing` never answer, like a connection that stopped replying.
        routing_hangs: AtomicBool,
        /// Stored ingest rules by org, as `fetch_ingest_rules` returns them.
        ingest_rules: std::sync::Mutex<std::collections::HashMap<String, IngestRuleRows>>,
        ingest_rule_fetches: AtomicU64,
        /// Fails `fetch_ingest_rules`.
        ingest_rule_errors: AtomicBool,
        /// Every row `record_ingest_rule_stats` was given.
        ingest_rule_stats: std::sync::Mutex<Vec<IngestRuleStatRow>>,
        /// Every row `record_storage_ledger` was given.
        storage_ledger: std::sync::Mutex<Vec<StorageLedgerRow>>,
        /// Fails `record_storage_ledger`.
        storage_ledger_errors: AtomicBool,
        /// Fails `record_storage_ledger` as if the connection dropped after it was sent.
        storage_ledger_unconfirmed: AtomicBool,
        sampling_policies: std::sync::Mutex<std::collections::HashMap<String, SamplingPolicyRow>>,
        sampling_policy_fetches: AtomicU64,
        sampling_policy_errors: AtomicBool,
        attribute_mappings:
            std::sync::Mutex<std::collections::HashMap<String, Vec<AttributeMappingRow>>>,
        attribute_mapping_fetches: AtomicU64,
        attribute_mapping_errors: AtomicBool,
        ingest_key_errors: AtomicBool,
        ingest_key_lookup_delay_ms: AtomicU64,
    }

    impl FakeKeyStore {
        fn insert_private(&self, raw_key: &str, row: KeyRow) {
            let hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            self.set_org_routing(
                &row.org_id,
                OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                },
            );
            self.keys
                .lock()
                .unwrap()
                .insert((hash, "private_key_hash"), row);
        }

        fn remove_private(&self, raw_key: &str) {
            let hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            self.keys
                .lock()
                .unwrap()
                .remove(&(hash, "private_key_hash"));
        }

        fn insert_public(&self, raw_key: &str, row: KeyRow) {
            let hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            self.set_org_routing(
                &row.org_id,
                OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                },
            );
            self.keys
                .lock()
                .unwrap()
                .insert((hash, "public_key_hash"), row);
        }

        fn insert_source(&self, raw_key: &str, row: SourceRow) {
            let hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            self.set_org_routing(&row.key.org_id, OrgRouting::from_key_row(&row.key));
            self.sources.lock().unwrap().insert(hash, row);
        }

        fn insert_connector(&self, connector_id: &str, raw_secret: &str, row: ConnectorRow) {
            let hash = hash_ingest_key(raw_secret, "test-hmac-key").unwrap();
            self.set_org_routing(
                &row.org_id,
                OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                },
            );
            self.connectors
                .lock()
                .unwrap()
                .insert((connector_id.to_owned(), hash), row);
        }

        fn insert_gcp_connector(&self, connector_id: &str, raw_secret: &str, row: GcpConnectorRow) {
            let hash = hash_ingest_key(raw_secret, "test-hmac-key").unwrap();
            self.set_org_routing(
                &row.org_id,
                OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                },
            );
            self.gcp_connectors
                .lock()
                .unwrap()
                .insert((connector_id.to_owned(), hash), row);
        }

        fn insert_aws_connection(
            &self,
            connection_id: &str,
            raw_secret: &str,
            row: AwsConnectionRow,
        ) {
            let hash = hash_ingest_key(raw_secret, "test-hmac-key").unwrap();
            self.set_org_routing(
                &row.org_id,
                OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                },
            );
            self.aws_connections
                .lock()
                .unwrap()
                .insert((connection_id.to_owned(), hash), row);
        }

        fn set_org_routing(&self, org_id: &str, routing: OrgRouting) {
            self.routings
                .lock()
                .unwrap()
                .insert(org_id.to_owned(), routing);
        }

        fn insert_clickhouse_target(&self, org_id: &str, row: ClickHouseTargetRow) {
            self.targets.lock().unwrap().insert(org_id.to_owned(), row);
        }
    }

    #[async_trait::async_trait]
    impl KeyStore for FakeKeyStore {
        async fn touch_cookieless_visit(
            &self,
            _org_id: &str,
            visitor_id: &str,
            _idle_ms: i64,
        ) -> Result<bool, String> {
            self.cookieless_touches
                .lock()
                .unwrap()
                .push(visitor_id.to_owned());
            Ok(false)
        }

        async fn fetch_ingest_key(
            &self,
            key_hash: &str,
            hash_column: &'static str,
        ) -> Result<Option<OrgKeyRow>, String> {
            self.ingest_key_fetches.fetch_add(1, Ordering::Relaxed);
            let delay_ms = self.ingest_key_lookup_delay_ms.load(Ordering::Relaxed);
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            if self.ingest_key_errors.load(Ordering::Relaxed) {
                return Err("simulated key store outage".to_owned());
            }
            let key = self
                .keys
                .lock()
                .unwrap()
                .get(&(key_hash.to_owned(), hash_column))
                .cloned();
            Ok(key.map(|key| {
                let default_source_id = self
                    .source_rows
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|row| row.0 == key.org_id && row.2 == "default")
                    .map(|row| row.1.clone());
                OrgKeyRow {
                    retention: self.retention_row(&key.org_id, default_source_id.as_deref()),
                    key,
                    default_source_id,
                }
            }))
        }
        async fn fetch_source_by_token_hash(
            &self,
            key_hash: &str,
        ) -> Result<Option<SourceRow>, String> {
            self.ingest_key_fetches.fetch_add(1, Ordering::Relaxed);
            if self.ingest_key_errors.load(Ordering::Relaxed) {
                return Err("simulated key store outage".to_owned());
            }
            let row = self.sources.lock().unwrap().get(key_hash).cloned();
            Ok(row.map(|row| {
                let source_id = row.config.as_ref().map(|config| config.id.as_str());
                SourceRow {
                    retention: self.retention_row(&row.key.org_id, source_id),
                    ..row
                }
            }))
        }
        async fn record_source_used(&self, key_id: &str, _now_ms: i64) -> Result<(), String> {
            self.source_uses.lock().unwrap().push(key_id.to_owned());
            Ok(())
        }
        async fn record_source_rejected(
            &self,
            key_id: &str,
            _now_ms: i64,
            reason: &str,
        ) -> Result<(), String> {
            self.source_rejections
                .lock()
                .unwrap()
                .push((key_id.to_owned(), reason.to_owned()));
            Ok(())
        }
        async fn claimable_source_ids(
            &self,
            org_id: &str,
            source_ids: &[String],
        ) -> Result<Vec<PullSourceRow>, String> {
            self.source_row_fetches.fetch_add(1, Ordering::Relaxed);
            self.claim_lookups.lock().unwrap().push(source_ids.to_vec());
            if self.source_errors.load(Ordering::Relaxed) {
                return Err("source lookup failed".to_owned());
            }
            Ok(self
                .source_rows
                .lock()
                .unwrap()
                .iter()
                .filter(|row| {
                    row.0 == org_id && row.2 == "integration" && source_ids.contains(&row.1)
                })
                .map(|row| self.pull_source_row(&row.1))
                .collect())
        }
        async fn fetch_connector(
            &self,
            connector_id: &str,
            secret_hash: &str,
        ) -> Result<Option<ConnectorRow>, String> {
            self.connector_fetches.fetch_add(1, Ordering::Relaxed);
            let row = self
                .connectors
                .lock()
                .unwrap()
                .get(&(connector_id.to_owned(), secret_hash.to_owned()))
                .cloned();
            Ok(row.map(|row| ConnectorRow {
                source: self.joined_source(connector_id, &row.org_id),
                org_retention: self.org_retention(&row.org_id),
                ..row
            }))
        }
        async fn fetch_gcp_connector(
            &self,
            connector_id: &str,
            secret_hash: &str,
        ) -> Result<Option<GcpConnectorRow>, String> {
            let row = self
                .gcp_connectors
                .lock()
                .unwrap()
                .get(&(connector_id.to_owned(), secret_hash.to_owned()))
                .cloned();
            Ok(row.map(|row| self.with_joined_source(connector_id, row)))
        }
        async fn fetch_gcp_connector_by_id(
            &self,
            connector_id: &str,
        ) -> Result<Option<GcpConnectorRow>, String> {
            let row = self
                .gcp_connectors
                .lock()
                .unwrap()
                .iter()
                .find(|((id, _), _)| id == connector_id)
                .map(|(_, row)| row.clone());
            Ok(row.map(|row| self.with_joined_source(connector_id, row)))
        }
        async fn fetch_sampling_policy(
            &self,
            org_id: &str,
        ) -> Result<Option<SamplingPolicyRow>, String> {
            self.sampling_policy_fetches.fetch_add(1, Ordering::Relaxed);
            if self.sampling_policy_errors.load(Ordering::Relaxed) {
                return Err("fake sampling policy lookup failure".to_owned());
            }
            Ok(self
                .sampling_policies
                .lock()
                .unwrap()
                .get(org_id)
                .cloned())
        }
        async fn fetch_attribute_mappings(
            &self,
            org_id: &str,
        ) -> Result<Vec<AttributeMappingRow>, String> {
            self.attribute_mapping_fetches
                .fetch_add(1, Ordering::Relaxed);
            if self.attribute_mapping_errors.load(Ordering::Relaxed) {
                return Err("fake attribute mapping lookup failure".to_owned());
            }
            Ok(self
                .attribute_mappings
                .lock()
                .unwrap()
                .get(org_id)
                .cloned()
                .unwrap_or_default())
        }
        async fn fetch_ingest_rules(&self, org_id: &str) -> Result<IngestRuleRows, String> {
            self.ingest_rule_fetches.fetch_add(1, Ordering::Relaxed);
            if self.ingest_rule_errors.load(Ordering::Relaxed) {
                return Err("fake ingest rule lookup failure".to_owned());
            }
            Ok(self
                .ingest_rules
                .lock()
                .unwrap()
                .get(org_id)
                .cloned()
                .unwrap_or_default())
        }
        async fn record_ingest_rule_stats(
            &self,
            rows: &[IngestRuleStatRow],
        ) -> Result<(), String> {
            self.ingest_rule_stats.lock().unwrap().extend_from_slice(rows);
            Ok(())
        }
        async fn record_storage_ledger(
            &self,
            rows: &[StorageLedgerRow],
        ) -> Result<(), LedgerWriteError> {
            if self.storage_ledger_errors.load(Ordering::Relaxed) {
                return Err(LedgerWriteError::NotWritten("storage ledger store down".to_owned()));
            }
            if self.storage_ledger_unconfirmed.load(Ordering::Relaxed) {
                return Err(LedgerWriteError::Unknown("connection lost after the write".to_owned()));
            }
            self.storage_ledger.lock().unwrap().extend_from_slice(rows);
            Ok(())
        }
        async fn fetch_clickhouse_target(
            &self,
            org_id: &str,
        ) -> Result<Option<ClickHouseTargetRow>, String> {
            self.target_fetches.fetch_add(1, Ordering::Relaxed);
            Ok(self.targets.lock().unwrap().get(org_id).cloned())
        }
        async fn fetch_org_routing(&self, org_id: &str) -> Result<Option<OrgRouting>, String> {
            self.routing_fetches.fetch_add(1, Ordering::Relaxed);
            if self.routing_hangs.load(Ordering::Relaxed) {
                std::future::pending::<()>().await;
            }
            if self.routing_errors.load(Ordering::Relaxed) {
                return Err("simulated routing store outage".to_owned());
            }
            Ok(self.routings.lock().unwrap().get(org_id).cloned())
        }
        async fn fetch_billing_org_id(&self, org_id: &str) -> Result<Option<String>, String> {
            Ok(self.billing_links.lock().unwrap().get(org_id).cloned())
        }
        async fn record_connector_success(
            &self,
            _table: &'static str,
            _connector_id: &str,
            _now_ms: i64,
        ) -> Result<(), String> {
            self.connector_successes.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        async fn record_connector_failure(
            &self,
            table: &'static str,
            _connector_id: &str,
            error: &str,
            _now_ms: i64,
        ) -> Result<(), String> {
            self.connector_failures
                .lock()
                .unwrap()
                .push((table, error.to_owned()));
            Ok(())
        }
        async fn record_gcp_setup_report(
            &self,
            connector_id: &str,
            report: gcp_logging::SetupReport,
            _now_ms: i64,
        ) -> Result<(), String> {
            self.gcp_setup_reports
                .lock()
                .unwrap()
                .push((connector_id.to_owned(), report));
            Ok(())
        }
        async fn fetch_aws_connection(
            &self,
            connection_id: &str,
            secret_hash: &str,
        ) -> Result<Option<AwsConnectionRow>, String> {
            self.connector_fetches.fetch_add(1, Ordering::Relaxed);
            let row = self
                .aws_connections
                .lock()
                .unwrap()
                .get(&(connection_id.to_owned(), secret_hash.to_owned()))
                .cloned();
            Ok(row.map(|row| AwsConnectionRow {
                source: self.joined_source(connection_id, &row.org_id),
                org_retention: self.org_retention(&row.org_id),
                ..row
            }))
        }
        async fn record_aws_stream_health(
            &self,
            connection_id: &str,
            error: Option<&str>,
            _now_ms: i64,
        ) -> Result<(), String> {
            self.aws_stream_health
                .lock()
                .unwrap()
                .push((connection_id.to_owned(), error.map(str::to_owned)));
            Ok(())
        }
    }

    fn make_routing_resolver(store: Arc<FakeKeyStore>, ttl: Duration) -> Arc<OrgRoutingResolver> {
        let store: Arc<dyn KeyStore> = store;
        Arc::new(OrgRoutingResolver {
            store,
            cache: Cache::builder().time_to_live(ttl).max_capacity(16).build(),
            last_known: org_routing_last_known_cache(),
            refresh_backoff: org_routing_refresh_backoff_cache(),
            read_timeout: ORG_ROUTING_READ_TIMEOUT,
        })
    }

    fn make_resolver(store: Arc<FakeKeyStore>) -> IngestKeyResolver {
        make_resolver_with_routing_ttl(store, Duration::from_mins(1))
    }

    fn make_resolver_with_routing_ttl(
        store: Arc<FakeKeyStore>,
        routing_ttl: Duration,
    ) -> IngestKeyResolver {
        let routing = make_routing_resolver(Arc::clone(&store), routing_ttl);
        let store: Arc<dyn KeyStore> = store;
        IngestKeyResolver {
            store,
            lookup_hmac_key: "test-hmac-key".to_owned(),
            cache: Cache::builder()
                .time_to_live(Duration::from_mins(1))
                .max_capacity(16)
                .build(),
            last_known: ingest_key_last_known_cache(
                Duration::from_mins(1).saturating_add(INGEST_KEY_STALE_GRACE),
            ),
            refresh_backoff: ingest_key_refresh_backoff_cache(INGEST_KEY_REFRESH_BACKOFF),
            negative_cache: Cache::builder()
                .time_to_live(Duration::from_secs(30))
                .max_capacity(16)
                .build(),
            routing,
            recent_key_uses: recent_key_uses_cache(),
            recent_key_rejections: recent_key_rejections_cache(),
            in_flight_key_uses: Arc::new(DashMap::new()),
            in_flight_key_rejections: Arc::new(DashMap::new()),
            lookup_semaphore: key_lookup_semaphore(),
            refresh_lookup_semaphore: key_refresh_semaphore(),
            source_claims: source_claims_cache(Duration::from_mins(1)),
            blocked_keys: Arc::default(),
        }
    }

    #[derive(Debug)]
    struct FakeClickHouseImport {
        query: String,
        database: String,
        user: String,
        content_encoding: String,
        body: String,
    }

    #[derive(Debug)]
    struct FakeForwardImport {
        content_type: String,
        content_encoding: String,
        body_len: usize,
    }

    async fn fake_clickhouse_import(
        State(tx): State<tokio::sync::mpsc::UnboundedSender<FakeClickHouseImport>>,
        Query(query): Query<std::collections::HashMap<String, String>>,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        let decoded = String::from_utf8(
            gunzip_bounded(&body, usize::MAX).expect("fake ClickHouse should receive gzip NDJSON"),
        )
        .expect("fake ClickHouse should receive UTF-8 NDJSON");

        drop(
            tx.send(FakeClickHouseImport {
                query: query.get("query").cloned().unwrap_or_default(),
                database: query.get("database").cloned().unwrap_or_default(),
                user: headers
                    .get("x-clickhouse-user")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
                content_encoding: headers
                    .get(CONTENT_ENCODING)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
                body: decoded,
            }),
        );

        StatusCode::OK
    }

    async fn fake_forward_collector(
        State(tx): State<tokio::sync::mpsc::UnboundedSender<FakeForwardImport>>,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        drop(
            tx.send(FakeForwardImport {
                content_type: headers
                    .get(CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
                content_encoding: headers
                    .get(CONTENT_ENCODING)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
                body_len: body.len(),
            }),
        );
        StatusCode::OK
    }

    pub(crate) fn unique_main_test_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "maple-ingest-main-{name}-{}-{}",
            std::process::id(),
            current_time_millis()
        ))
    }

    fn test_tinybird_config(queue_dir: PathBuf) -> TinybirdConfig {
        TinybirdConfig {
            endpoint: String::new(),
            token: String::new(),
            queue_dir,
            queue_max_bytes: 1024 * 1024,
            org_queue_max_bytes: 1024 * 1024,
            queue_channel_capacity: 10,
            wal_shards: 1,
            wal_segment_max_bytes: maple_ingest::telemetry::WAL_SEGMENT_MAX_BYTES,
            wal_store_heartbeat_interval: maple_ingest::wal_store::DEFAULT_HEARTBEAT_INTERVAL,
            batch_max_rows: 100,
            batch_max_bytes: 1024 * 1024,
            queue_max_age: Duration::ZERO,
            batch_max_wait: Duration::from_millis(1),
            export_max_attempts: 1,
            clickhouse_export_timeout: Duration::from_secs(5),
            clickhouse_breaker: ClickHouseBreakerConfig::default(),
            clickhouse_allow_private_endpoints: true,
            datasources: DatasourceNames::defaults(),
            datasource_session_replays: "session_replays".to_owned(),
            datasource_session_replay_events: "session_replay_events".to_owned(),
            datasource_session_events: "session_events".to_owned(),
            datasource_product_events: "product_events".to_owned(),
            datasource_profiles: "profiles".to_owned(),
        }
    }

    fn test_log_request(message: &str) -> ExportLogsServiceRequest {
        ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![KeyValue {
                        key: "service.name".to_owned(),
                        key_strindex: 0,
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("routing-test".to_owned())),
                        }),
                    }],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "routing-logger".to_owned(),
                        version: "1.0.0".to_owned(),
                        attributes: Vec::new(),
                        dropped_attributes_count: 0,
                    }),
                    log_records: vec![LogRecord {
                        time_unix_nano: 1_700_000_002_000_000_000,
                        observed_time_unix_nano: 1_700_000_002_000_000_000,
                        severity_number: 9,
                        severity_text: "INFO".to_owned(),
                        body: Some(AnyValue {
                            value: Some(any_value::Value::StringValue(message.to_owned())),
                        }),
                        ..Default::default()
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        }
    }

    fn test_headers(raw_key: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            AUTHORIZATION,
            format!("Bearer {raw_key}")
                .parse()
                .expect("valid auth header"),
        );
        headers.insert(CONTENT_TYPE, "application/x-protobuf".parse().unwrap());
        headers
    }

    pub(crate) async fn test_app_state(
        store: Arc<FakeKeyStore>,
        queue_dir: PathBuf,
        forward_endpoint: String,
        routing_ttl: Duration,
    ) -> AppState {
        let tinybird = test_tinybird_config(queue_dir);
        let key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&store);
        let routing = make_routing_resolver(Arc::clone(&store), routing_ttl);
        let clickhouse_targets = Arc::new(ClickHouseTargetResolver::new(
            Arc::clone(&key_store),
            None,
            16,
        ));
        let http_client = Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let telemetry_pipeline = TelemetryPipeline::new_with_clickhouse_validation(
            tinybird.clone(),
            http_client.clone(),
            Some(clickhouse_targets),
            false,
        )
        .await
        .expect("test pipeline should start without Tinybird credentials");

        AppState {
            key_store_ready: Arc::new(AtomicBool::new(true)),
            config: AppConfig {
                port: 0,
                otlp_grpc_port: None,
                internal_org_id: "org_test_internal".to_owned(),
                forward_endpoint,
                forward_endpoint_configured: false,
                forward_timeout: Duration::from_secs(5),
                self_trace_sample_ratio: 1.0,
                write_mode: WriteMode::Forward,
                tinybird,
                max_request_body_bytes: 1024 * 1024,
                max_decoded_body_bytes: 8 * 1024 * 1024,
                max_decode_heap_bytes: 64 * 1024 * 1024,
                max_row_expansion: DEFAULT_MAX_ROW_EXPANSION,
                row_piece_bytes: ROW_PIECE_BYTES,
                decode_memory_bytes: 128 * 1024 * 1024,
                max_concurrent_requests: 1_024,
                org_max_in_flight: 100,
                rate_limit_fleet_size: 1,
                public_key_rate_limit_rps: Some(DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS),
                gcp_org_max_in_flight: 100,
                request_timeout: Duration::from_secs(30),
                require_tls: false,
                key_store_backend: KeyStoreBackend::Static {
                    org_id: "org_test".to_owned(),
                },
                clickhouse_secret_keyring: None,
                lookup_hmac_key: "test-hmac-key".to_owned(),
                autumn_secret_key: None,
                autumn_api_url: "https://api.useautumn.com".to_owned(),
                autumn_flush_interval_secs: 1,
                autumn_allow_ttl_secs: 60,
                autumn_deny_ttl_secs: 5,
                ingest_key_cache_ttl_secs: 60,
                org_routing_cache_ttl_secs: 5,
                ingest_rules_enabled: false,
                audit_trail_enabled: false,
                ingest_rules_cache_ttl_secs: 30,
                replay_max_session_bytes: 1024 * 1024 * 1024,
                replay_blob_store: None,
                trust_proxy_geo: false,
                shutdown_drain_secs: 1,
                wal_store: None,
                invalid_key_message: "Invalid ingest key",
                blocked_ingest_keys: Arc::default(),
                public_origin: None,
            },
            #[expect(
                clippy::useless_conversion,
                reason = "identity in normal builds; under `--features hotpath` this wraps the \
                          client in the instrumented type"
            )]
            http_client: http_client.into(),
            telemetry_pipeline: Some(telemetry_pipeline),
            resolver: IngestKeyResolver {
                store: Arc::clone(&key_store),
                lookup_hmac_key: "test-hmac-key".to_owned(),
                cache: Cache::builder()
                    .time_to_live(Duration::from_mins(1))
                    .max_capacity(16)
                    .build(),
                last_known: ingest_key_last_known_cache(
                    Duration::from_mins(1).saturating_add(INGEST_KEY_STALE_GRACE),
                ),
                refresh_backoff: ingest_key_refresh_backoff_cache(INGEST_KEY_REFRESH_BACKOFF),
                negative_cache: Cache::builder()
                    .time_to_live(Duration::from_secs(30))
                    .max_capacity(16)
                    .build(),
                routing: Arc::clone(&routing),
                recent_key_uses: recent_key_uses_cache(),
                recent_key_rejections: recent_key_rejections_cache(),
                in_flight_key_uses: Arc::new(DashMap::new()),
                in_flight_key_rejections: Arc::new(DashMap::new()),
                lookup_semaphore: key_lookup_semaphore(),
                refresh_lookup_semaphore: key_refresh_semaphore(),
                source_claims: source_claims_cache(Duration::from_mins(1)),
                blocked_keys: Arc::default(),
            },
            org_inflight_limiter: OrgInFlightLimiter::new(100),
            decode_memory: DecodeMemory::new(128 * 1024 * 1024),
            key_rate_limiter: SourceRateLimiter::new(1),
            gcp_inflight_limiter: OrgInFlightLimiter::for_route(100, "gcp_in_flight"),
            sampling_resolver: SamplingPolicyResolver {
                store: Arc::clone(&key_store),
                cache: Cache::builder()
                    .time_to_live(Duration::from_secs(30))
                    .max_capacity(16)
                    .build(),
            },
            attribute_mapping_resolver: AttributeMappingResolver {
                store: Arc::clone(&key_store),
                cache: Cache::builder()
                    .time_to_live(Duration::from_secs(30))
                    .max_capacity(16)
                    .build(),
            },
            vercel_project_name_resolver: VercelProjectNameResolver {
                store: Arc::clone(&key_store),
                cache: Cache::builder()
                    .time_to_live(VERCEL_PROJECT_NAMES_TTL)
                    .max_capacity(16)
                    .build(),
            },
            ingest_rule_resolver: IngestRuleResolver::new(
                Arc::clone(&key_store),
                false,
                Duration::from_secs(30),
                16,
            ),
            ingest_rule_stats: Arc::new(IngestRuleStatsSink::default()),
            storage_ledger: Arc::new(StorageLedgerSink::default()),
            cloudflare_resolver: CloudflareConnectorResolver::new(
                Arc::clone(&key_store),
                "test-hmac-key".to_owned(),
                Arc::clone(&routing),
                Duration::from_mins(1),
            ),
            gcp_resolver: GcpConnectorResolver::new(
                Arc::clone(&key_store),
                "test-hmac-key".to_owned(),
                Arc::clone(&routing),
                Duration::from_mins(1),
                GooglePushAuth::with_keys(gcp_push_test_keys()),
            ),
            aws_resolver: AwsConnectionResolver::new(
                key_store,
                "test-hmac-key".to_owned(),
                routing,
                Duration::from_mins(1),
            ),
            autumn_tracker: None,
            autumn_entitlements: None,
            usage_metrics: None,
            replay_session_budget: ReplaySessionBudget::new(1024 * 1024 * 1024),
            replay_blob_store: None,
            cookieless: CookielessVisitors::new(store),
        }
    }

    /// Point a state's replay payloads at a fake S3 endpoint. Mirrors what
    /// `INGEST_REPLAY_R2_*` does in `Config::from_env`.
    fn with_replay_blob_store(mut state: AppState, endpoint: String) -> AppState {
        let config = ReplayBlobStoreConfig {
            endpoint,
            bucket: "replays".to_owned(),
            access_key_id: "test-access-key".to_owned(),
            secret_access_key: "test-secret-key".to_owned(),
            region: "auto".to_owned(),
            timeout: Duration::from_secs(5),
        };
        state.replay_blob_store = Some(ReplayBlobStore::new(
            state.http_client.clone(),
            &config.endpoint,
            config.bucket.clone(),
            config.access_key_id.clone(),
            config.secret_access_key.clone(),
            config.region.clone(),
            config.timeout,
        ));
        state.config.replay_blob_store = Some(config);
        state
    }

    #[tokio::test]
    async fn replay_budget_truncates_session_at_its_ceiling() {
        let budget = ReplaySessionBudget::new(1_000);

        // Under the ceiling: the session keeps accepting chunks.
        assert_eq!(budget.add("org_a", "s1", 400).await, 400);
        assert!(!budget.is_exhausted("org_a", "s1").await);
        assert_eq!(budget.add("org_a", "s1", 400).await, 800);
        assert!(!budget.is_exhausted("org_a", "s1").await);

        // The chunk that crosses is still accepted, so the recording truncates on
        // a chunk boundary rather than mid-payload.
        assert_eq!(budget.add("org_a", "s1", 400).await, 1_200);
        assert!(budget.is_exhausted("org_a", "s1").await);
    }

    #[tokio::test]
    async fn replay_budget_scopes_totals_per_session_and_org() {
        let budget = ReplaySessionBudget::new(1_000);
        budget.add("org_a", "s1", 1_200).await;

        // A different session in the same org is unaffected...
        assert!(!budget.is_exhausted("org_a", "s2").await);
        // ...as is the same session id belonging to a different org, so one
        // tenant cannot exhaust another's budget by guessing session ids.
        assert!(!budget.is_exhausted("org_b", "s1").await);
        assert!(budget.is_exhausted("org_a", "s1").await);
    }

    #[tokio::test]
    async fn replay_budget_disabled_when_limit_is_zero() {
        let budget = ReplaySessionBudget::new(0);
        budget.add("org_a", "s1", u64::MAX / 2).await;
        assert!(!budget.is_exhausted("org_a", "s1").await);
    }

    /// What a fake R2 recorded for one PUT.
    #[derive(Debug)]
    struct CapturedPut {
        path: String,
        authorization: String,
        content_type: String,
        content_encoding: String,
        body: Vec<u8>,
    }

    async fn fake_r2_put(
        State(tx): State<tokio::sync::mpsc::UnboundedSender<CapturedPut>>,
        Path(path): Path<String>,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned()
        };
        drop(tx.send(CapturedPut {
            path,
            authorization: header("authorization"),
            content_type: header("content-type"),
            content_encoding: header("content-encoding"),
            body: body.to_vec(),
        }));
        StatusCode::OK
    }

    async fn always_500() -> StatusCode {
        StatusCode::INTERNAL_SERVER_ERROR
    }

    fn gzip_bytes(plain: impl AsRef<[u8]>) -> Bytes {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(plain.as_ref()).unwrap();
        Bytes::from(encoder.finish().unwrap())
    }

    fn replay_blob_headers(raw_key: &str, session_id: &str, chunk_seq: u32) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            format!("Bearer {raw_key}").parse().unwrap(),
        );
        headers.insert("x-maple-session-id", session_id.parse().unwrap());
        headers.insert("x-maple-chunk-seq", chunk_seq.to_string().parse().unwrap());
        headers.insert("x-maple-event-count", "3".parse().unwrap());
        headers.insert("x-maple-duration-ms", "1200".parse().unwrap());
        headers
    }

    /// Total bytes the pipeline has committed to disk. The WAL is appended
    /// before a frame reaches the export channel, so this growing is the
    /// observable "a row was enqueued".
    fn queue_dir_bytes(dir: &std::path::Path) -> u64 {
        fn walk(dir: &std::path::Path) -> u64 {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return 0;
            };
            entries
                .flatten()
                .map(|entry| match entry.metadata() {
                    Ok(meta) if meta.is_dir() => walk(&entry.path()),
                    Ok(meta) => meta.len(),
                    Err(_) => 0,
                })
                .sum()
        }
        walk(dir)
    }

    async fn replay_blob_test_state(raw_key: &str, org_id: &str, queue_dir: PathBuf) -> AppState {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org_id.to_owned(),
                // Routes to ClickHouse. The fixture's `WriteMode::Forward` has no
                // Tinybird pipeline, so a Tinybird-destined chunk would 503 in
                // `native_rows_pipeline_for` before reaching the blob path.
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        test_app_state(
            store,
            queue_dir,
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await
    }

    #[tokio::test]
    async fn replay_chunk_payload_goes_to_the_blob_store_verbatim() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/{*path}", axum::routing::put(fake_r2_put))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("replay-blob-put");
        let state = replay_blob_test_state(
            "maple_sk_test_replay_blob",
            "org_replay_blob",
            queue_dir.clone(),
        )
        .await;
        let state = with_replay_blob_store(state, format!("http://{addr}"));

        let events = r#"[{"type":2,"timestamp":1}]"#;
        let gzipped = gzip_bytes(events);
        handle_replay_blob_inner(
            &state,
            &replay_blob_headers("maple_sk_test_replay_blob", "sess_42", 7),
            gzipped.clone(),
        )
        .await
        .expect("blob upload should succeed");

        let captured = rx.recv().await.expect("the blob store should see a PUT");

        // Key scheme: bucket first, then the r{days}/v1/{org}/{session}/{seq}.json.gz
        // the API side reconstructs from the ClickHouse row; no policy stamps 30 days.
        assert_eq!(
            captured.path,
            "replays/r30/v1/org_replay_blob/sess_42/00000007.json.gz"
        );
        // Stored verbatim — not re-gzipped, not the decompressed text. A
        // recompression here would silently double ingest CPU and break the
        // Content-Encoding contract the reader depends on.
        assert_eq!(captured.body, gzipped.to_vec());
        assert_eq!(captured.content_type, "application/json");
        assert_eq!(captured.content_encoding, "gzip");
        assert!(
            captured
                .authorization
                .starts_with("AWS4-HMAC-SHA256 Credential=test-access-key/"),
            "expected a SigV4 authorization header, got {:?}",
            captured.authorization
        );
        assert!(captured.authorization.contains("/auto/s3/aws4_request"));

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_failed_blob_upload_rejects_the_chunk_and_enqueues_no_row() {
        // The orphan-prevention invariant. A row whose payload never landed is
        // an unplayable gap in a session that still lists as recorded; the SDK
        // does not retry, so the only safe failure is to drop the chunk whole.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/{*path}", axum::routing::put(always_500));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("replay-blob-fail");
        let state = replay_blob_test_state(
            "maple_sk_test_replay_fail",
            "org_replay_fail",
            queue_dir.clone(),
        )
        .await;
        let state = with_replay_blob_store(state, format!("http://{addr}"));

        let before = queue_dir_bytes(&queue_dir);
        let error = handle_replay_blob_inner(
            &state,
            &replay_blob_headers("maple_sk_test_replay_fail", "sess_fail", 1),
            gzip_bytes(r#"[{"type":2,"timestamp":1}]"#),
        )
        .await
        .expect_err("a blob store 500 must reject the chunk");

        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            queue_dir_bytes(&queue_dir),
            before,
            "no index row may be committed when the payload was not stored"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// One request a fake Autumn saw: which endpoint, and the JSON body.
    #[derive(Debug)]
    pub(crate) struct AutumnCall {
        pub(crate) path: String,
        pub(crate) body: serde_json::Value,
    }

    impl AutumnCall {
        pub(crate) fn feature_id(&self) -> &str {
            self.body["feature_id"].as_str().unwrap_or_default()
        }
        pub(crate) fn tracked_value(&self) -> Option<f64> {
            self.body.get("value").and_then(serde_json::Value::as_f64)
        }
    }

    async fn fake_autumn(
        axum::extract::State(tx): axum::extract::State<
            tokio::sync::mpsc::UnboundedSender<AutumnCall>,
        >,
        Path(path): Path<String>,
        body: Bytes,
    ) -> axum::Json<serde_json::Value> {
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        let _ = tx.send(AutumnCall { path, body });
        axum::Json(serde_json::json!({ "allowed": true }))
    }

    /// Spawn a fake Autumn that allows everything and records every call, and
    /// point `state` at it with billing enforcement enabled.
    pub(crate) async fn with_fake_autumn(
        mut state: AppState,
    ) -> (AppState, tokio::sync::mpsc::UnboundedReceiver<AutumnCall>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1/{*path}", post(fake_autumn))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let api_url = format!("http://{addr}");
        state.autumn_entitlements = Some(AutumnEntitlements::new(
            state.http_client.clone(),
            "am_sk_test".to_owned(),
            &api_url,
            // A one-second allow TTL, so a test that wants a second gate can
            // have one without a long sleep; the decision cache itself is
            // tested in `autumn.rs`.
            1,
            1,
            BillingOrgResolver::unlinked(),
        ));
        state.autumn_tracker = Some(AutumnTracker::spawn(
            "am_sk_test".to_owned(),
            &api_url,
            1,
            BillingOrgResolver::unlinked(),
        ));
        (state, rx)
    }

    /// Point `state` at a fake Autumn that denies `denied_org` every feature
    /// and allows every other org.
    pub(crate) async fn with_autumn_denying(mut state: AppState, denied_org: &'static str) -> AppState {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route(
            "/v1/{*path}",
            post(move |body: Bytes| async move {
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                axum::Json(serde_json::json!({ "allowed": body["customer_id"] != denied_org }))
            }),
        );
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        state.autumn_entitlements = Some(AutumnEntitlements::new(
            state.http_client.clone(),
            "am_sk_test".to_owned(),
            &format!("http://{addr}"),
            60,
            60,
            BillingOrgResolver::unlinked(),
        ));
        state
    }

    /// A fake collector for `WriteMode::Forward` to deliver logs to.
    async fn spawn_forward_collector() -> (
        String,
        tokio::sync::mpsc::UnboundedReceiver<FakeForwardImport>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1/logs", post(fake_forward_collector))
            .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), rx)
    }

    /// Everything the fake Autumn has seen. The entitlement gate resolves before
    /// the handler returns, but usage is tracked out of band by the flush loop,
    /// so this waits out one flush interval before draining.
    async fn drain_autumn_calls(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<AutumnCall>,
    ) -> Vec<AutumnCall> {
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        let mut calls = Vec::new();
        while let Ok(call) = rx.try_recv() {
            calls.push(call);
        }
        calls
    }

    fn checks(calls: &[AutumnCall]) -> Vec<&AutumnCall> {
        calls
            .iter()
            .filter(|c| c.path == "balances.check")
            .collect()
    }

    /// Usage as Autumn was told it: `(feature_id, value)` per track call.
    fn tracked(calls: &[AutumnCall]) -> Vec<(&str, f64)> {
        calls
            .iter()
            .filter(|c| c.path == "balances.track")
            .filter_map(|c| c.tracked_value().map(|v| (c.feature_id(), v)))
            .collect()
    }

    fn bearer_headers(raw_key: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            format!("Bearer {raw_key}").parse().unwrap(),
        );
        headers
    }

    #[tokio::test]
    async fn product_events_endpoint_meters_each_enqueued_row_as_product_events() {
        let queue_dir = unique_main_test_dir("product-events-meter");
        let state =
            replay_blob_test_state("maple_sk_test_pe_meter", "org_pe_meter", queue_dir.clone())
                .await;
        let (state, mut rx) = with_fake_autumn(state).await;

        // Three valid rows and one the sanitiser drops (reserved `$`-prefixed
        // name). The dropped row is neither stored nor billed.
        let body = concat!(
            r#"{"name":"plan_started"}"#,
            "\n",
            r#"{"name":"$not_allowed"}"#,
            "\n",
            r#"{"name":"checkout_viewed","source":"mobile"}"#,
            "\n",
            r#"{"name":"$screen","source":"mobile","page_path":"Home"}"#,
            "\n",
        );
        let accepted = handle_product_events_inner(
            &state,
            &bearer_headers("maple_sk_test_pe_meter"),
            Bytes::from_static(body.as_bytes()),
        )
        .await
        .expect("product events should be accepted");
        assert_eq!(accepted, 3);

        let calls = drain_autumn_calls(&mut rx).await;
        // Every check on this endpoint is against `product_events`, never
        // `browser_sessions`. The check cannot reject here (`MeterAnyway`): a
        // gate would 402 every org whose Autumn customer has no
        // `product_events` balance yet, which is every org until the plan item
        // is pushed and granted — Autumn answers that with a real
        // `allowed: false`, not an error, so the fail-open does not cover it.
        let checks = checks(&calls);
        assert!(!checks.is_empty(), "expected Autumn checks, saw {calls:?}");
        for check in &checks {
            assert_eq!(check.feature_id(), "product_events", "{check:?}");
        }
        // Usage is billed once, for the enqueued row count, through the tracker.
        assert_eq!(tracked(&calls), vec![("product_events", 3.0)], "{calls:?}");

        let _ = std::fs::remove_dir_all(&queue_dir);
    }

    const VERCEL_AUDIT_DELIVERY: &str = concat!(
        r#"{"id":"evt_1","teamId":"team_1","action":"project.created","timestamp":1700000000000,"actor":{"type":"user","id":"usr_1"}}"#,
        "\n",
        r#"{"id":"evt_2","teamId":"team_1","timestamp":1700000000000}"#,
        "\n",
    );

    /// The Vercel connection's source in the fixtures, as its uuid and as the
    /// public id a drain names in `x-maple-source-id`.
    const AUDIT_SOURCE_UUID: &str = "0f8e6c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
    const AUDIT_SOURCE_ID: &str = "src_aXunrkWtzvXSkw9Z2smcft";

    /// What the fake Tinybird is sent: `(datasource, NDJSON rows)`.
    type TinybirdImports = tokio::sync::mpsc::UnboundedReceiver<(String, String)>;

    async fn fake_tinybird_import(
        State(tx): State<tokio::sync::mpsc::UnboundedSender<(String, String)>>,
        Query(query): Query<HashMap<String, String>>,
        body: Bytes,
    ) -> StatusCode {
        let rows = gunzip_bounded(&body, usize::MAX).unwrap_or_else(|_| body.to_vec());
        drop(tx.send((
            query.get("name").cloned().unwrap_or_default(),
            String::from_utf8(rows).expect("Tinybird should receive UTF-8 NDJSON"),
        )));
        StatusCode::OK
    }

    /// Turns the audit trail on, as the hosted gateway has it, with a pipeline
    /// that writes to a fake Tinybird the test can read.
    async fn store_audit_trail(
        state: &mut AppState,
        queue_dir: &std::path::Path,
    ) -> TinybirdImports {
        let imports =
            store_in_fake_tinybird(state, test_tinybird_config(queue_dir.join("audit-trail")))
                .await;
        state.config.audit_trail_enabled = true;
        imports
    }

    /// Makes `state` a gateway that writes to managed storage: a pipeline on
    /// `config` whose Tinybird is a fake the test can read.
    async fn store_in_fake_tinybird(
        state: &mut AppState,
        config: TinybirdConfig,
    ) -> TinybirdImports {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let pipeline = TelemetryPipeline::new(
            TinybirdConfig {
                endpoint,
                token: "token".to_owned(),
                ..config
            },
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .expect("the fake Tinybird pipeline should start");
        state.config.write_mode = WriteMode::Tinybird;
        state.telemetry_pipeline = Some(pipeline);
        rx
    }

    /// An org with a private key and a Vercel connection whose source is
    /// `AUDIT_SOURCE_ID`, on a gateway that stores the audit trail.
    async fn audit_trail_test_state(
        raw_key: &str,
        org_id: &str,
        queue_dir: PathBuf,
    ) -> (AppState, Arc<FakeKeyStore>, TinybirdImports) {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org_id.to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.insert_source_row(org_id, AUDIT_SOURCE_UUID, "integration");
        let mut state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        let imports = store_audit_trail(&mut state, &queue_dir).await;
        (state, store, imports)
    }

    /// The headers of the drain Maple creates: the key and the connection's source.
    fn vercel_drain_headers(raw_key: &str, source_id: &str) -> HeaderMap {
        let mut headers = bearer_headers(raw_key);
        headers.insert(SOURCE_ID_HEADER, source_id.parse().unwrap());
        headers
    }

    async fn vercel_audit_delivery(
        state: &AppState,
        headers: &HeaderMap,
    ) -> Result<usize, ApiError> {
        handle_vercel_audit_trail_inner(
            state,
            headers,
            Bytes::from_static(VERCEL_AUDIT_DELIVERY.as_bytes()),
        )
        .await
    }

    async fn nothing_reaches_the_audit_trail(imports: &mut TinybirdImports) -> bool {
        tokio::time::timeout(Duration::from_millis(200), imports.recv())
            .await
            .is_err()
    }

    /// A real export of the Maple SDK's Node profiler: 498 samples, each of them a
    /// row, since every one is on a span or a stack of its own.
    const PROFILES_SDK_EXPORT: &[u8] = include_bytes!("testdata/profiles-sdk-node.json");
    const PROFILES_SDK_ROWS: usize = 498;

    /// A gateway that takes profiles and writes them to a fake Tinybird with room
    /// for an export's rows.
    async fn profiles_test_state(
        store: Arc<FakeKeyStore>,
        queue_dir: PathBuf,
    ) -> (AppState, TinybirdImports) {
        profiles_test_state_with_org_queue(store, queue_dir, 64 * 1024 * 1024).await
    }

    /// `profiles_test_state` whose pipeline holds `org_queue_max_bytes` per org.
    async fn profiles_test_state_with_org_queue(
        store: Arc<FakeKeyStore>,
        queue_dir: PathBuf,
        org_queue_max_bytes: u64,
    ) -> (AppState, TinybirdImports) {
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        let config = TinybirdConfig {
            queue_max_bytes: 64 * 1024 * 1024,
            org_queue_max_bytes,
            ..test_tinybird_config(queue_dir.join("profiles"))
        };
        let imports = store_in_fake_tinybird(&mut state, config).await;
        (state, imports)
    }

    fn private_key_store(raw_key: &str, org_id: &str, clickhouse_ready: bool) -> Arc<FakeKeyStore> {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org_id.to_owned(),
                self_managed: clickhouse_ready,
                clickhouse_ready,
            },
        );
        store
    }

    fn profiles_headers(raw_key: &str, content_type: &'static str) -> HeaderMap {
        let mut headers = bearer_headers(raw_key);
        headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
        headers
    }

    async fn send_sdk_profiles(state: &AppState, raw_key: &str) -> Result<usize, ApiError> {
        handle_profiles_inner(
            state,
            &profiles_headers(raw_key, "application/json"),
            Bytes::from_static(PROFILES_SDK_EXPORT),
        )
        .await
        .map(|accepted| accepted.stored_rows)
    }

    /// The next `count` rows the fake Tinybird is sent, which must be profiles.
    async fn imported_profile_rows(
        imports: &mut TinybirdImports,
        count: usize,
    ) -> Vec<serde_json::Value> {
        let mut rows = Vec::new();
        while rows.len() < count {
            let (datasource, body) = tokio::time::timeout(Duration::from_secs(5), imports.recv())
                .await
                .expect("the rows should reach Tinybird")
                .expect("the Tinybird channel should stay open");
            assert_eq!(datasource, "profiles");
            rows.extend(
                body.lines()
                    .filter(|line| !line.is_empty())
                    .map(|line| serde_json::from_str(line).expect("each line is a row")),
            );
        }
        rows
    }

    async fn no_profiles_are_stored(imports: &mut TinybirdImports) -> bool {
        tokio::time::timeout(Duration::from_millis(200), imports.recv())
            .await
            .is_err()
    }

    #[tokio::test]
    async fn a_profiles_export_reaches_the_profiles_datasource_on_either_route() {
        let queue_dir = unique_main_test_dir("profiles-export");
        let key = "maple_sk_test_profiles";
        let store = private_key_store(key, "org_profiles", false);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        let base = serve_profiles_routes(Arc::new(state)).await;
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();

        // OTLP/JSON, as the Maple SDK sends it, on the development path.
        let response = client
            .post(format!("{base}/v1development/profiles"))
            .bearer_auth(key)
            .header(CONTENT_TYPE, "application/json")
            .header(profiles::VERSION_HEADER, "1")
            .body(PROFILES_SDK_EXPORT)
            .send()
            .await
            .expect("the gateway answers");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "{}");
        let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
        assert_eq!(rows.len(), PROFILES_SDK_ROWS);

        // The keys are the ones the insert mapping selects, on every row, plus the
        // gateway's `retention_days`: only the managed table has that column, and an
        // org's own ClickHouse skips the key (`input_format_skip_unknown_fields`).
        let mapping = maple_ingest::clickhouse_insert_mappings::mapping_for("profiles")
            .expect("the profiles mapping");
        let mut selects: Vec<&str> = mapping
            .selects
            .iter()
            .copied()
            .filter(|select| *select != maple_ingest::clickhouse_insert_mappings::ORG_PLACEHOLDER)
            .chain(["retention_days"])
            .collect();
        selects.sort_unstable();
        for row in &rows {
            let mut keys: Vec<&str> = row
                .as_object()
                .expect("a row is an object")
                .keys()
                .map(String::as_str)
                .collect();
            keys.sort_unstable();
            assert_eq!(keys, selects);
            // The managed table reads its `OrgId` from here.
            assert_eq!(row["resource_attributes"]["maple_org_id"], "org_profiles");
            assert_eq!(row["service_name"], "checkout-api");
            assert_eq!(row["sample_type"], "cpu");
        }
        let total: i64 = rows.iter().filter_map(|row| row["value"].as_i64()).sum();
        assert_eq!(total, 1_105_584_000);
        let first = &rows[0];
        assert_eq!(first["timestamp"], "2026-11-15 12:30:07.512875000");
        assert_eq!(
            first["resource_attributes"]["maple_ingest_key_type"],
            "private"
        );
        assert_eq!(first["frames"].as_array().map(Vec::len), Some(16));

        // The same export as gzipped protobuf, on the path the spec moves to.
        let request = profiles::decode_json(PROFILES_SDK_EXPORT).expect("the export decodes");
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&request.encode_to_vec()).unwrap();
        let response = client
            .post(format!("{base}/v1/profiles"))
            .bearer_auth(key)
            .header(CONTENT_TYPE, "application/x-protobuf")
            .header(CONTENT_ENCODING, "gzip")
            .body(encoder.finish().unwrap())
            .send()
            .await
            .expect("the gateway answers");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.bytes().await.unwrap().len(), 0);
        assert_eq!(
            imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await,
            rows
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_profiles_export_in_another_development_version_is_refused() {
        let queue_dir = unique_main_test_dir("profiles-version");
        let key = "maple_sk_test_profiles_version";
        let store = private_key_store(key, "org_profiles_version", false);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        let send = |version: &'static str| {
            let state = &state;
            async move {
                let mut headers = profiles_headers(key, "application/json");
                headers.insert(profiles::VERSION_HEADER, HeaderValue::from_static(version));
                handle_profiles_inner(state, &headers, Bytes::from_static(PROFILES_SDK_EXPORT))
                    .await
                    .map(|accepted| accepted.stored_rows)
            }
        };

        let refused = send("2")
            .await
            .expect_err("version 2 is another wire layout");
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        assert!(no_profiles_are_stored(&mut imports).await);

        assert_eq!(
            send("1").await.expect("version 1 is read"),
            PROFILES_SDK_ROWS
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_source_token_sends_profiles_only_when_its_signals_allow_them() {
        let queue_dir = unique_main_test_dir("profiles-source-signals");
        let store = Arc::new(FakeKeyStore::default());
        let token = |allowed: Option<&str>, attributes: &str| {
            source_row(
                "org_profiles_token",
                source_config(allowed, None, attributes),
            )
        };
        let traces_only = "maple_src_profiles_traces_and_logs_only_00000";
        let profiles_only = "maple_src_profiles_profiles_only_00000000000";
        let unscoped = "maple_src_profiles_every_signal_000000000000";
        store.insert_source(traces_only, token(Some(r#"["traces","logs"]"#), "[]"));
        store.insert_source(
            profiles_only,
            token(
                Some(r#"["profiles"]"#),
                r#"[{"key":"service.name","value":"billing","mode":"set"},
                    {"key":"service.version","value":"0.0.0","mode":"default"}]"#,
            ),
        );
        store.insert_source(unscoped, token(None, "[]"));
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;

        let denied = send_sdk_profiles(&state, traces_only)
            .await
            .expect_err("a token for other signals is refused");
        assert_eq!(denied.status, StatusCode::FORBIDDEN);
        assert!(no_profiles_are_stored(&mut imports).await);

        assert_eq!(
            send_sdk_profiles(&state, profiles_only)
                .await
                .expect("a profiles token is admitted"),
            PROFILES_SDK_ROWS
        );
        let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
        let attributes = &rows[0]["resource_attributes"];
        assert_eq!(attributes["maple_org_id"], "org_profiles_token");
        assert_eq!(attributes["maple_ingest_key_type"], "source");
        assert_eq!(
            attributes[SOURCE_ID_ATTRIBUTE],
            sources::public_source_id(SOURCE_UUID).expect("a source id")
        );
        // The token's overrides apply before the row's columns are read.
        assert_eq!(rows[0]["service_name"], "billing");
        assert_eq!(rows[0]["service_version"], "1.4.0");

        assert_eq!(
            send_sdk_profiles(&state, unscoped)
                .await
                .expect("an unscoped token sends every signal"),
            PROFILES_SDK_ROWS
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_malformed_profiles_body_is_the_senders_error() {
        let queue_dir = unique_main_test_dir("profiles-malformed");
        let key = "maple_sk_test_profiles_malformed";
        let store = private_key_store(key, "org_profiles_malformed", false);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        // A sample on a link whose trace id is three bytes long.
        let short_id = br#"{"resourceProfiles":[{"scopeProfiles":[{"profiles":[{"samples":[{"stackIndex":1,"linkIndex":1,"values":["1"]}]}]}]}],"dictionary":{"stringTable":["","main"],"functionTable":[{},{"nameStrindex":1}],"locationTable":[{},{"lines":[{"functionIndex":1}]}],"stackTable":[{},{"locationIndices":[1]}],"linkTable":[{},{"traceId":"abcd"}]}}"#;
        let cases: [(
            &'static str,
            Option<&'static str>,
            &'static [u8],
            StatusCode,
        ); 8] = [
            (
                "application/x-protobuf",
                None,
                &[0x0f],
                StatusCode::BAD_REQUEST,
            ),
            (
                "application/x-protobuf",
                None,
                PROFILES_SDK_EXPORT,
                StatusCode::BAD_REQUEST,
            ),
            (
                "application/json",
                None,
                br#"{"resourceProfiles":"#,
                StatusCode::BAD_REQUEST,
            ),
            (
                "application/json",
                None,
                br#"{"dictionary":{"stringTable":"nope"}}"#,
                StatusCode::BAD_REQUEST,
            ),
            ("application/json", None, short_id, StatusCode::BAD_REQUEST),
            (
                "application/json",
                Some("gzip"),
                b"not gzip",
                StatusCode::BAD_REQUEST,
            ),
            (
                "application/json",
                Some("br"),
                b"{}",
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
            (
                "text/plain",
                None,
                b"{}",
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
        ];
        for (content_type, encoding, body, status) in cases {
            let mut headers = profiles_headers(key, content_type);
            if let Some(encoding) = encoding {
                headers.insert(CONTENT_ENCODING, HeaderValue::from_static(encoding));
            }
            let refused = handle_profiles_inner(&state, &headers, Bytes::from_static(body))
                .await
                .expect_err("a malformed body is refused");
            assert_eq!(refused.status, status, "{content_type} {encoding:?}");
        }
        assert!(no_profiles_are_stored(&mut imports).await);

        // An export with nothing in it is accepted and stores nothing.
        let empty = handle_profiles_inner(
            &state,
            &profiles_headers(key, "application/json"),
            Bytes::from_static(b"{}"),
        )
        .await;
        assert_eq!(
            empty.expect("an empty export is not an error"),
            ProfilesAccepted::default()
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // The `profiles` table is not required on an org's own ClickHouse, so its rows
    // go to managed storage whatever warehouse the org's other telemetry is in.
    #[tokio::test]
    async fn profiles_of_an_org_on_its_own_clickhouse_go_to_managed_storage() {
        let queue_dir = unique_main_test_dir("profiles-own-clickhouse");
        let key = "maple_sk_test_profiles_byo";
        let store = private_key_store(key, "org_profiles_byo", true);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;

        assert_eq!(
            send_sdk_profiles(&state, key)
                .await
                .expect("the export is accepted"),
            PROFILES_SDK_ROWS
        );
        let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
        assert_eq!(
            rows[0]["resource_attributes"]["maple_org_id"],
            "org_profiles_byo"
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // A gateway that only forwards, or only writes to an org's own ClickHouse, has
    // nowhere to put profiles.
    #[tokio::test]
    async fn a_gateway_without_managed_storage_refuses_profiles() {
        let queue_dir = unique_main_test_dir("profiles-no-managed-storage");
        let key = "maple_sk_test_profiles_forward";
        let state = test_app_state(
            private_key_store(key, "org_profiles_forward", true),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;

        let refused = send_sdk_profiles(&state, key)
            .await
            .expect_err("there is no managed storage to write to");
        assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// Both routes of a gateway on `state`, and the base URL they are served on.
    async fn serve_profiles_routes(state: Arc<AppState>) -> String {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = with_profiles_routes(Router::new()).with_state(state);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        base
    }

    // Profiles are a plan feature: checked before the body is read, billed in GB once stored.
    #[tokio::test]
    async fn profiles_are_gated_and_billed_on_the_profiles_feature() {
        let queue_dir = unique_main_test_dir("profiles-billing");
        let key = "maple_sk_test_profiles_billing";
        let store = private_key_store(key, "org_profiles_billing", false);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        let (state, mut rx) = with_fake_autumn(state).await;

        assert_eq!(
            send_sdk_profiles(&state, key).await.expect("an allowed org stores profiles"),
            PROFILES_SDK_ROWS
        );
        assert_eq!(
            imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await.len(),
            PROFILES_SDK_ROWS
        );
        let calls = drain_autumn_calls(&mut rx).await;
        assert!(checks(&calls)
            .iter()
            .any(|call| call.feature_id() == PROFILES_FEATURE_ID));
        let billed = tracked(&calls);
        assert_eq!(billed.len(), 1, "{billed:?}");
        assert_eq!(billed[0].0, PROFILES_FEATURE_ID);
        let expected = billable_gb(PROFILES_SDK_EXPORT.len() as u64);
        assert!((billed[0].1 - expected).abs() < 1e-12, "{billed:?}");

        // An org Autumn denies is refused before anything is decoded or stored.
        let denied_dir = unique_main_test_dir("profiles-billing-denied");
        let store = private_key_store(key, "org_profiles_denied", false);
        let (state, mut imports) = profiles_test_state(store, denied_dir.clone()).await;
        let state = with_autumn_denying(state, "org_profiles_denied").await;
        let refused = send_sdk_profiles(&state, key)
            .await
            .expect_err("a denied org is refused");
        assert_eq!(refused.status, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        assert!(no_profiles_are_stored(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
        drop(std::fs::remove_dir_all(&denied_dir));
    }

    // A refused commit bills nothing, whatever it stored before the refusal: the resend bills the
    // whole export, once. Any commit error returns before usage is recorded.
    #[tokio::test]
    async fn a_refused_profiles_commit_bills_nothing_and_its_resend_bills_once() {
        let key = "maple_sk_test_profiles_refused_billing";
        let refused_dir = unique_main_test_dir("profiles-refused-billing");
        let store = private_key_store(key, "org_profiles_refused_billing", false);
        // The org's queue cannot hold the export, so the commit is refused.
        let (state, mut imports) =
            profiles_test_state_with_org_queue(store, refused_dir.clone(), 100 * 1024).await;
        let (state, mut rx) = with_fake_autumn(state).await;
        let refused = send_sdk_profiles(&state, key)
            .await
            .expect_err("the export is past the org's queue");
        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(no_profiles_are_stored(&mut imports).await);
        assert!(tracked(&drain_autumn_calls(&mut rx).await).is_empty());

        // The resend to a gateway with room is stored and billed whole, once.
        let resent_dir = unique_main_test_dir("profiles-resent-billing");
        let store = private_key_store(key, "org_profiles_refused_billing", false);
        let (state, mut imports) = profiles_test_state(store, resent_dir.clone()).await;
        let (state, mut rx) = with_fake_autumn(state).await;
        assert_eq!(
            send_sdk_profiles(&state, key).await.expect("the resend is stored"),
            PROFILES_SDK_ROWS
        );
        assert_eq!(
            imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await.len(),
            PROFILES_SDK_ROWS
        );
        let calls = drain_autumn_calls(&mut rx).await;
        let billed = tracked(&calls);
        assert_eq!(billed.len(), 1, "{billed:?}");
        let expected = billable_gb(PROFILES_SDK_EXPORT.len() as u64);
        assert!((billed[0].1 - expected).abs() < 1e-12, "{billed:?}");
        drop(std::fs::remove_dir_all(&refused_dir));
        drop(std::fs::remove_dir_all(&resent_dir));
    }

    // The billed bytes of a stored export wait in the storage ledger under the org's period.
    #[tokio::test]
    async fn a_billed_profiles_export_adds_its_bytes_to_the_storage_ledger() {
        let queue_dir = unique_main_test_dir("profiles-storage-ledger");
        let key = "maple_sk_test_profiles_ledger";
        let store = private_key_store(key, "org_profiles_ledger", false);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        let (state, _rx) = with_fake_autumn(state).await;
        send_sdk_profiles(&state, key).await.expect("the export is stored");
        assert_eq!(
            imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await.len(),
            PROFILES_SDK_ROWS
        );
        let rows = state.storage_ledger.take();
        assert_ne!(rows, Vec::new());
        assert!(rows
            .iter()
            .all(|row| row.org_id == "org_profiles_ledger" && row.signal == PROFILES_FEATURE_ID));
        assert!(rows.iter().map(|row| row.bytes).sum::<u64>() > 0);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // Storage is billed only for what Maple stores: never the sentinel org, never an org's own
    // ClickHouse, and nothing where ingest is not billed.
    #[tokio::test]
    async fn stored_bytes_skip_the_sentinel_org_and_own_clickhouse() {
        let queue_dir = unique_main_test_dir("storage-ledger-skips");
        let store = private_key_store("maple_sk_test_ledger_skips", "org_real", false);
        let (state, _imports) = profiles_test_state(store, queue_dir.clone()).await;
        let shares = [(30_u16, 1_usize)];
        record_stored_bytes(&state, &test_key(), "logs", &shares, 10);
        assert_eq!(state.storage_ledger.take(), Vec::new(), "ingest is not billed here");

        let (state, _rx) = with_fake_autumn(state).await;
        let sentinel = ResolvedIngestKey {
            org_id: SENTINEL_ORG_ID.to_owned(),
            ..test_key()
        };
        let own_clickhouse = ResolvedIngestKey {
            clickhouse_ready: true,
            ..test_key()
        };
        record_stored_bytes(&state, &sentinel, "logs", &shares, 10);
        record_stored_bytes(&state, &own_clickhouse, "logs", &shares, 10);
        assert_eq!(state.storage_ledger.take(), Vec::new());
        record_stored_bytes(&state, &test_key(), "logs", &shares, 10);
        let rows = state.storage_ledger.take();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].org_id.as_str(), rows[0].bytes), ("org_real", 10));
        // Profiles stay in Maple's storage for an org on its own ClickHouse, so they are billed.
        record_managed_stored_bytes(&state, &own_clickhouse, PROFILES_FEATURE_ID, &shares, 10);
        assert_eq!(state.storage_ledger.take().len(), 1);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // A store that keeps failing loses nothing: the rows wait, however many flushes fail.
    #[tokio::test]
    async fn a_failing_store_keeps_the_storage_ledger_rows() {
        let store = FakeKeyStore::default();
        store.storage_ledger_errors.store(true, Ordering::Relaxed);
        let sink = StorageLedgerSink::default();
        sink.record("org_a", "logs", 30, 10, 1_764_072_000_000);
        for _ in 0..40 {
            assert_eq!(sink.flush(&store).await, 0);
        }
        assert_eq!(*store.storage_ledger.lock().unwrap(), Vec::new());

        store.storage_ledger_errors.store(false, Ordering::Relaxed);
        sink.flush(&store).await;
        let written = store.storage_ledger.lock().unwrap().clone();
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].bytes, 10);
    }

    // A write that may have committed is not retried: the upsert adds, so it could bill twice.
    #[tokio::test]
    async fn a_write_that_may_have_committed_is_not_retried() {
        let store = FakeKeyStore::default();
        store.storage_ledger_unconfirmed.store(true, Ordering::Relaxed);
        let sink = StorageLedgerSink::default();
        sink.record("org_a", "logs", 30, 10, 1_764_072_000_000);
        sink.flush(&store).await;

        store.storage_ledger_unconfirmed.store(false, Ordering::Relaxed);
        sink.flush(&store).await;
        assert_eq!(*store.storage_ledger.lock().unwrap(), Vec::new());
    }

    // The spec's development path and the path it moves to both take an export.
    #[tokio::test]
    async fn both_profiles_routes_take_an_export() {
        let queue_dir = unique_main_test_dir("profiles-routes");
        let key = "maple_sk_test_profiles_routes";
        let store = private_key_store(key, "org_profiles_routes", false);
        let (state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        let base = serve_profiles_routes(Arc::new(state)).await;
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        for route in PROFILES_ROUTES {
            let response = client
                .post(format!("{base}{route}"))
                .bearer_auth(key)
                .header(CONTENT_TYPE, "application/json")
                .body(PROFILES_SDK_EXPORT)
                .send()
                .await
                .expect("the gateway answers");
            assert_eq!(response.status(), StatusCode::OK, "{route}");
            let rows = imported_profile_rows(&mut imports, PROFILES_SDK_ROWS).await;
            assert_eq!(rows.len(), PROFILES_SDK_ROWS);
        }
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A protobuf export of `samples` samples on one short stack, each on a link of
    /// its own and so a row of its own: small on the wire, many times that as rows.
    fn profiles_export_of_many_rows(samples: i32) -> ExportProfilesServiceRequest {
        let mut request = profiles::decode_json(
            br#"{"resourceProfiles":[{"scopeProfiles":[{"profiles":[{}]}]}],"dictionary":{"stringTable":["","main"],"functionTable":[{},{"nameStrindex":1}],"locationTable":[{},{"lines":[{"functionIndex":1}]}],"stackTable":[{},{"locationIndices":[1]}]}}"#,
        )
        .expect("the export decodes");
        let sample = |link_index| opentelemetry_proto::tonic::profiles::v1development::Sample {
            stack_index: 1,
            link_index,
            values: vec![1],
            ..Default::default()
        };
        request.resource_profiles[0].scope_profiles[0].profiles[0].samples =
            (0..samples).map(sample).collect();
        request
    }

    // The decoded export and its rows share the one decode heap ceiling, so the
    // process-wide memory, sized for one request at every ceiling, always holds them.
    #[tokio::test]
    async fn a_profiles_export_that_can_never_fit_is_too_large_and_only_contention_is_busy() {
        let queue_dir = unique_main_test_dir("profiles-never-fits");
        let key = "maple_sk_test_profiles_never_fits";
        let store = private_key_store(key, "org_profiles_never_fits", false);
        let (mut state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        // Large enough that its decode outgrows the row-piece room the sizing adds.
        let body = Bytes::from(profiles_export_of_many_rows(80_000).encode_to_vec());
        let estimate = decode_budget::protobuf_cost(OtlpSignal::Profiles, &body, u64::MAX)
            .expect("an unbounded estimate");
        // Under every ceiling: the body, and a decode that takes half the heap.
        assert!(body.len() <= state.config.max_request_body_bytes);
        state.config.max_decoded_body_bytes = state.config.max_request_body_bytes;
        state.config.max_decode_heap_bytes = 2 * estimate;
        // Process-wide memory as the config sizes it, with nothing to spare. The body,
        // the decode and a heap ceiling of rows on top of them would not fit in it.
        state.decode_memory = DecodeMemory::new(largest_decode_request_bytes(
            state.config.max_request_body_bytes,
            state.config.max_decoded_body_bytes,
            state.config.max_decode_heap_bytes,
        ));
        let rows_on_top = body.len() as u64 + estimate + state.config.max_decode_heap_bytes;
        assert!(rows_on_top > state.decode_memory.total_bytes());
        let headers = profiles_headers(key, "application/x-protobuf");

        // An idle gateway, twice: the answer never depends on what a retry finds.
        for _ in 0..2 {
            let refused = handle_profiles_inner(&state, &headers, body.clone())
                .await
                .expect_err("the rows do not fit one request's decode heap");
            assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
            assert!(!refused.kind.retryable);
            assert_eq!(state.decode_memory.reserved_bytes(), 0);
        }
        assert!(no_profiles_are_stored(&mut imports).await);

        // The same gateway with its decode memory held by other requests is busy.
        let mut others = state.decode_memory.reservation();
        assert!(others.try_add(state.decode_memory.total_bytes() - 1024));
        let busy = send_sdk_profiles(&state, key)
            .await
            .expect_err("there is no decode memory left");
        assert_eq!(busy.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(busy.error_kind(), "decode_busy");
        assert!(busy.kind.retryable);
        drop(others);
        assert_eq!(
            send_sdk_profiles(&state, key)
                .await
                .expect("an export that fits is accepted once memory is free"),
            PROFILES_SDK_ROWS
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// An export of `small` one-frame rows, one row of a stack at the depth cap whose
    /// frames are `name_len` characters each, then five more one-frame rows.
    fn profiles_export_with_one_large_row(small: usize, name_len: usize) -> Bytes {
        fn sample(stack: usize, link: usize) -> serde_json::Value {
            serde_json::json!({ "stackIndex": stack, "linkIndex": link, "values": ["1"] })
        }
        let mut samples: Vec<serde_json::Value> = (0..small).map(|link| sample(1, link)).collect();
        samples.push(sample(2, 0));
        samples.extend((small..small + 5).map(|link| sample(1, link)));
        let request = serde_json::json!({
            "resourceProfiles": [{ "scopeProfiles": [{ "profiles": [{ "samples": samples }] }] }],
            "dictionary": {
                "stringTable": ["", "main", "x".repeat(name_len)],
                "functionTable": [{}, { "nameStrindex": 1 }, { "nameStrindex": 2 }],
                "locationTable": [
                    {},
                    { "lines": [{ "functionIndex": 1 }] },
                    { "lines": [{ "functionIndex": 2 }] },
                ],
                "stackTable": [
                    {},
                    { "locationIndices": [1] },
                    { "locationIndices": vec![2; profiles::MAX_STACK_DEPTH] },
                ],
            },
        });
        Bytes::from(serde_json::to_vec(&request).expect("the export encodes"))
    }

    // A profile carries the same resource as the org's traces and logs, so every redact rule
    // runs on it, whatever signals it names and ignoring conditions written for spans.
    #[tokio::test]
    async fn a_profiles_export_is_redacted_by_every_redact_rule() {
        let queue_dir = unique_main_test_dir("profiles-redacted");
        let key = "maple_sk_test_profiles_redacted";
        let org = "org_profiles_redacted";
        let store = private_key_store(key, org, false);
        store.set_ingest_rules(
            org,
            &[
                serde_json::json!({
                    "signals": ["logs"],
                    "conditions": [],
                    "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                        "scopes": ["attributes", "resource"], "method": "mask" }
                }),
                serde_json::json!({
                    "signals": ["traces"],
                    "conditions": [{ "field": "name", "op": "eq", "value": "GET /never" }],
                    "action": { "_tag": "redact", "keys": ["deploy.secret"], "detectors": [],
                        "patterns": [], "scopes": ["resource"], "method": "remove" }
                }),
            ],
        );
        let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
        let state = with_ingest_rules(state, &store);
        let request = serde_json::json!({
            "resourceProfiles": [{
                "resource": { "attributes": [
                    { "key": "service.name", "value": { "stringValue": "checkout" } },
                    { "key": "owner", "value": { "stringValue": "jane@example.com" } },
                    { "key": "deploy.secret", "value": { "stringValue": "s3cr3t" } },
                ] },
                "scopeProfiles": [{ "profiles": [{ "samples": [
                    { "stackIndex": 1, "attributeIndices": [1, 2], "values": ["1"] },
                ] }] }],
            }],
            "dictionary": {
                "stringTable": ["", "main", "customer", "contact", "eve@example.com"],
                "functionTable": [{}, { "nameStrindex": 1 }],
                "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
                "stackTable": [{}, { "locationIndices": [1] }],
                "attributeTable": [
                    {},
                    { "keyStrindex": 2, "value": { "stringValue": "bob@example.com" } },
                    // A value held in the string table is scanned like an inline one.
                    { "keyStrindex": 3, "value": { "stringValueStrindex": 4 } },
                ],
            },
        });
        let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));

        let headers = profiles_headers(key, "application/json");
        let accepted = handle_profiles_inner(&state, &headers, body)
            .await
            .expect("the export is accepted");
        assert_eq!(accepted.stored_rows, 1);
        let rows = imported_profile_rows(&mut imports, 1).await;
        let resource = &rows[0]["resource_attributes"];
        assert_eq!(resource["service.name"], "checkout");
        assert_eq!(resource["owner"], "[REDACTED:email]");
        assert!(resource.get("deploy.secret").is_none(), "{resource}");
        assert_eq!(rows[0]["sample_attributes"]["customer"], "[REDACTED:email]");
        assert_eq!(rows[0]["sample_attributes"]["contact"], "[REDACTED:email]");
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // Many tiny inlined copies are reserved from the process-wide budget in steps, not each
    // rounded up to a KiB: 40,000 one-byte copies would otherwise ask for about 39 MiB.
    #[tokio::test]
    async fn many_tiny_inlined_copies_fit_the_decode_memory_they_use() {
        const ENTRIES: usize = 20_000;
        let queue_dir = unique_main_test_dir("profiles-redact-tiny");
        let key = "maple_sk_test_profiles_redact_tiny";
        let org = "org_profiles_redact_tiny";
        let store = private_key_store(key, org, false);
        store.set_ingest_rules(org, &[mask_emails_rule()]);
        let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
        let mut state = with_ingest_rules(state, &store);
        let mut table = vec![serde_json::json!({})];
        table.extend(
            (0..ENTRIES).map(|_| serde_json::json!({ "keyStrindex": 2, "value": { "stringValueStrindex": 3 } })),
        );
        let request = serde_json::json!({
            "resourceProfiles": [{ "scopeProfiles": [{ "profiles": [{ "samples": [
                { "stackIndex": 1, "attributeIndices": [1], "values": ["1"] },
            ] }] }] }],
            "dictionary": {
                "stringTable": ["", "main", "k", "v"],
                "functionTable": [{}, { "nameStrindex": 1 }],
                "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
                "stackTable": [{}, { "locationIndices": [1] }],
                "attributeTable": table,
            },
        });
        let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));
        let estimate = decode_budget::json_cost(&body, u64::MAX).expect("an unbounded estimate");
        // The export, its decode and 16 MiB to spare: room for the copies, not for a KiB each.
        state.decode_memory = DecodeMemory::new(body.len() as u64 + estimate + 16 * 1024 * 1024);
        let headers = profiles_headers(key, "application/json");

        let accepted = handle_profiles_inner(&state, &headers, body)
            .await
            .expect("an idle gateway holds the copies");
        assert_eq!(accepted.stored_rows, 1);
        assert_eq!(imported_profile_rows(&mut imports, 1).await.len(), 1);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // A source's overrides land on the resource before the org's rules run, as on traces and
    // logs, so a rule redacts an override's value too. A key at string-table index 0 reads as
    // empty in redaction and in the stored row alike, whatever the sender put there.
    #[tokio::test]
    async fn profiles_are_redacted_after_the_source_overrides_land() {
        let queue_dir = unique_main_test_dir("profiles-overrides-redacted");
        let org = "org_profiles_overrides_redacted";
        let token = "maple_src_profiles_overrides_redacted_000000";
        let store = Arc::new(FakeKeyStore::default());
        store.insert_source(
            token,
            source_row(
                org,
                source_config(
                    None,
                    None,
                    r#"[{"key":"team.secret","value":"s3cr3t","mode":"set"},
                        {"key":"owner","value":"ops@example.com","mode":"set"},
                        {"key":"region.secret","value":"eu","mode":"default"}]"#,
                ),
            ),
        );
        store.set_ingest_rules(
            org,
            &[
                serde_json::json!({
                    "signals": ["traces"], "conditions": [],
                    "action": { "_tag": "redact", "keys": ["*.secret", "password"], "detectors": [],
                        "patterns": [], "scopes": ["resource"], "method": "remove" }
                }),
                serde_json::json!({
                    "signals": ["logs"], "conditions": [],
                    "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                        "scopes": ["resource"], "method": "mask" }
                }),
            ],
        );
        let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
        let state = with_ingest_rules(state, &store);
        let request = serde_json::json!({
            "resourceProfiles": [{
                "resource": { "attributes": [
                    { "key": "service.name", "value": { "stringValue": "checkout" } },
                    { "keyStrindex": 0, "value": { "stringValue": "hunter2" } },
                ] },
                "scopeProfiles": [{ "profiles": [{ "samples": [
                    { "stackIndex": 1, "values": ["1"] },
                ] }] }],
            }],
            "dictionary": {
                "stringTable": ["password", "main"],
                "functionTable": [{}, { "nameStrindex": 1 }],
                "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
                "stackTable": [{}, { "locationIndices": [1] }],
            },
        });
        let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));
        let headers = profiles_headers(token, "application/json");

        let accepted = handle_profiles_inner(&state, &headers, body)
            .await
            .expect("the export is accepted");
        assert_eq!(accepted.stored_rows, 1);
        let rows = imported_profile_rows(&mut imports, 1).await;
        let resource = rows[0]["resource_attributes"]
            .as_object()
            .expect("resource attributes are a map");
        assert_eq!(resource["service.name"], "checkout");
        // A `set` override a remove rule names is gone, a `default` one too.
        assert!(!resource.contains_key("team.secret"), "{resource:?}");
        assert!(!resource.contains_key("region.secret"), "{resource:?}");
        // A `set` override a mask rule matches is masked.
        assert_eq!(resource["owner"], "[REDACTED:email]");
        // Index 0 is the empty key, never the sender's "password".
        assert!(!resource.contains_key("password"), "{resource:?}");
        assert!(resource.values().all(|value| value != "hunter2"), "{resource:?}");
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // Inlining one shared string into every entry that names it is the sender's bytes many
    // times over, so the copies are charged to the decode heap before they are made.
    #[tokio::test]
    async fn redacting_a_profiles_export_charges_the_text_it_inlines() {
        const ENTRIES: usize = 10_000;
        let queue_dir = unique_main_test_dir("profiles-redact-inline");
        let key = "maple_sk_test_profiles_redact_inline";
        let org = "org_profiles_redact_inline";
        let store = private_key_store(key, org, false);
        store.set_ingest_rules(org, &[mask_emails_rule()]);
        let (state, mut imports) = profiles_test_state(Arc::clone(&store), queue_dir.clone()).await;
        let mut state = with_ingest_rules(state, &store);
        state.config.max_decode_heap_bytes = 64 * 1024 * 1024;
        let mut table = vec![serde_json::json!({})];
        table.extend(
            (0..ENTRIES).map(|_| serde_json::json!({ "keyStrindex": 2, "value": { "stringValueStrindex": 3 } })),
        );
        let request = serde_json::json!({
            "resourceProfiles": [{ "scopeProfiles": [{ "profiles": [{ "samples": [
                { "stackIndex": 1, "attributeIndices": [1], "values": ["1"] },
            ] }] }] }],
            "dictionary": {
                "stringTable": ["", "main", "k", "x".repeat(64 * 1024)],
                "functionTable": [{}, { "nameStrindex": 1 }],
                "locationTable": [{}, { "lines": [{ "functionIndex": 1 }] }],
                "stackTable": [{}, { "locationIndices": [1] }],
                "attributeTable": table,
            },
        });
        let body = Bytes::from(serde_json::to_vec(&request).expect("the export encodes"));
        assert!(body.len() <= state.config.max_request_body_bytes);
        let headers = profiles_headers(key, "application/json");

        let refused = handle_profiles_inner(&state, &headers, body)
            .await
            .expect_err("the inlined copies are past the decode heap ceiling");
        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(!refused.kind.retryable);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        assert!(no_profiles_are_stored(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // A profiles export is reserved whole before its first frame, as a planned OTLP
    // request is: one past the org's queue stores nothing, so a resend never doubles rows.
    #[tokio::test]
    async fn a_profiles_export_past_the_org_queue_is_refused_before_any_frame() {
        const SMALL_ROWS: usize = 100;
        let queue_dir = unique_main_test_dir("profiles-whole-commit");
        let key = "maple_sk_test_profiles_whole";
        let store = private_key_store(key, "org_profiles_whole", false);
        // The org's queue holds half an export batch: the small rows' frame alone
        // would fit, the export with its large row never does.
        let (mut state, mut imports) =
            profiles_test_state_with_org_queue(store, queue_dir.clone(), 100 * 1024).await;
        state.config.tinybird.batch_max_bytes = 200 * 1024;
        let headers = profiles_headers(key, "application/json");

        let refused = handle_profiles_inner(
            &state,
            &headers,
            profiles_export_with_one_large_row(SMALL_ROWS, 700),
        )
        .await
        .expect_err("the export is past the org's queue");
        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(refused.error_kind(), INGEST_ROWS_EXCEED_QUEUE.error_kind);
        assert!(
            refused.message.contains("No data was written"),
            "{}",
            refused.message
        );
        assert!(no_profiles_are_stored(&mut imports).await);

        // Nothing stays reserved: an export that fits is stored whole afterwards.
        let accepted = handle_profiles_inner(
            &state,
            &headers,
            profiles_export_with_one_large_row(SMALL_ROWS, 1),
        )
        .await
        .expect("an export under the org's queue is accepted");
        assert_eq!(accepted.stored_rows, SMALL_ROWS + 6);
        assert_eq!(
            imported_profile_rows(&mut imports, SMALL_ROWS + 6).await.len(),
            SMALL_ROWS + 6
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // Each row repeats a whole stack, so stored bytes are held to
    // `INGEST_MAX_ROW_EXPANSION` times the decoded export, like the OTLP signals.
    // The SDK's JSON export stores about 8 to 10 times its size.
    #[tokio::test]
    async fn a_profiles_export_past_the_row_expansion_ceiling_is_refused() {
        let queue_dir = unique_main_test_dir("profiles-row-expansion");
        let key = "maple_sk_test_profiles_expansion";
        let store = private_key_store(key, "org_profiles_expansion", false);
        let (mut state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;

        state.config.max_row_expansion = 4;
        let refused = send_sdk_profiles(&state, key)
            .await
            .expect_err("the rows store more than 4 times the export");
        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(refused.error_kind(), INGEST_ROW_EXPANSION.error_kind);
        assert!(!refused.kind.retryable);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        assert!(no_profiles_are_stored(&mut imports).await);

        // Under the ceiling, and with it off, the same export is stored.
        for ceiling in [16, 0] {
            state.config.max_row_expansion = ceiling;
            assert_eq!(
                send_sdk_profiles(&state, key)
                    .await
                    .expect("the export fits"),
                PROFILES_SDK_ROWS
            );
            assert_eq!(
                imported_profile_rows(&mut imports, PROFILES_SDK_ROWS)
                    .await
                    .len(),
                PROFILES_SDK_ROWS
            );
        }
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // The sender learns what was left out, in the encoding it sent.
    #[tokio::test]
    async fn an_export_that_lost_rows_answers_with_a_partial_success() {
        let accepted = ProfilesAccepted {
            stored_rows: 8,
            dropped_rows: 3,
            rejected_profiles: 2,
        };
        let body = |content_type: &'static str, accepted| async move {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
            let response = profiles_export_response(&headers, accepted);
            axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap()
        };

        let json: serde_json::Value =
            serde_json::from_slice(&body("application/json", accepted).await).unwrap();
        assert_eq!(json["partialSuccess"]["rejectedProfiles"], "2");
        assert!(json["partialSuccess"]["errorMessage"]
            .as_str()
            .unwrap()
            .starts_with("3 profile rows"));

        let protobuf =
            ExportProfilesServiceResponse::decode(body("application/x-protobuf", accepted).await)
                .unwrap();
        assert_eq!(protobuf.partial_success.unwrap().rejected_profiles, 2);

        // A full success stays the empty response.
        let full = ProfilesAccepted {
            stored_rows: 8,
            ..Default::default()
        };
        assert_eq!(&body("application/json", full).await[..], b"{}");
        assert!(body("application/x-protobuf", full).await.is_empty());
    }

    // A row larger than one export batch is left out and the rest of the export stored.
    #[tokio::test]
    async fn a_profile_row_larger_than_an_export_batch_is_dropped_not_committed() {
        let queue_dir = unique_main_test_dir("profiles-row-ceiling");
        let key = "maple_sk_test_profiles_row_ceiling";
        let store = private_key_store(key, "org_profiles_row_ceiling", false);
        let (mut state, mut imports) = profiles_test_state(store, queue_dir.clone()).await;
        state.config.tinybird.batch_max_bytes = 64 * 1024;

        let stored = handle_profiles_inner(
            &state,
            &profiles_headers(key, "application/json"),
            profiles_export_with_one_large_row(3, 700),
        )
        .await
        .expect("the rows that fit are accepted");
        assert_eq!(
            stored,
            ProfilesAccepted {
                stored_rows: 8,
                dropped_rows: 1,
                rejected_profiles: 1,
            }
        );
        let rows = imported_profile_rows(&mut imports, 8).await;
        assert_eq!(rows.len(), 8);
        for row in &rows {
            assert_eq!(row["frames"], serde_json::json!(["main"]));
        }
        assert!(no_profiles_are_stored(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[test]
    fn a_profile_row_never_outgrows_an_export_batch() {
        assert_eq!(
            profile_row_max_bytes(4 * 1024 * 1024),
            profiles::MAX_ROW_BYTES - 1
        );
        assert_eq!(
            profile_row_max_bytes(64 * 1024 * 1024),
            profiles::MAX_ROW_BYTES - 1
        );
        assert_eq!(profile_row_max_bytes(1024), 1023);
    }

    #[test]
    fn profile_rows_are_committed_in_runs_no_longer_than_an_export_batch() {
        let row = |len: usize| vec![b'x'; len];
        let lens = |chunks: Vec<Vec<Vec<u8>>>| -> Vec<Vec<usize>> {
            chunks
                .into_iter()
                .map(|chunk| chunk.iter().map(Vec::len).collect())
                .collect()
        };
        // Each row counts its newline: 4 + 5 fits in 10, a third row does not.
        assert_eq!(
            lens(chunk_rows(
                vec![row(3), row(4), row(3), row(20), row(1)],
                10
            )),
            vec![vec![3, 4], vec![3], vec![20], vec![1]]
        );
        assert_eq!(lens(chunk_rows(Vec::new(), 10)), Vec::<Vec<usize>>::new());
    }

    #[tokio::test]
    async fn vercel_audit_drain_stores_each_event_that_names_an_action() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail");
        let (state, _store, mut imports) =
            audit_trail_test_state("maple_sk_test_audit", "org_audit", queue_dir.clone()).await;

        let accepted = vercel_audit_delivery(
            &state,
            &vercel_drain_headers("maple_sk_test_audit", AUDIT_SOURCE_ID),
        )
        .await
        .expect("the drain's delivery should be accepted");

        // The second event names no action: there is nothing to say happened.
        assert_eq!(accepted, 1);
        let (datasource, rows) = tokio::time::timeout(Duration::from_secs(2), imports.recv())
            .await
            .expect("the event should reach Tinybird")
            .expect("the Tinybird channel should stay open");
        assert_eq!(datasource, "audit_trail_events");
        let row: serde_json::Value = serde_json::from_str(rows.trim()).expect("one NDJSON row");
        assert_eq!(
            (
                row["OrgId"].as_str(),
                row["ProviderEventId"].as_str(),
                row["Action"].as_str()
            ),
            (Some("org_audit"), Some("evt_1"), Some("project.created"))
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // The integration's health reads its own source's last use; the key's default
    // source has nothing to say about whether the audit drain delivers.
    #[tokio::test]
    async fn vercel_audit_drain_records_use_of_the_integrations_source() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail-source-use");
        let (state, store, _imports) =
            audit_trail_test_state("maple_sk_test_use", "org_use", queue_dir.clone()).await;

        vercel_audit_delivery(
            &state,
            &vercel_drain_headers("maple_sk_test_use", AUDIT_SOURCE_ID),
        )
        .await
        .expect("the drain's delivery should be accepted");

        for _ in 0..50 {
            if !store.source_uses.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *store.source_uses.lock().unwrap(),
            vec![AUDIT_SOURCE_UUID.to_owned()]
        );
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // The drain Maple creates sends the private key and names the connection's
    // source. Any other sender could write the org an audit event it made up.
    #[tokio::test]
    async fn vercel_audit_drain_refuses_a_sender_that_is_not_the_orgs_drain() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail-senders");
        let (state, store, mut imports) =
            audit_trail_test_state("maple_sk_test_senders", "org_senders", queue_dir.clone()).await;
        // The public key ships in browser bundles.
        let public_hash = hash_ingest_key("maple_pk_test_senders", "test-hmac-key").unwrap();
        store.keys.lock().unwrap().insert(
            (public_hash, "public_key_hash"),
            KeyRow {
                org_id: "org_senders".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        // A log shipper's token: allowed to send logs, and nothing else.
        let token = "maple_src_audit_senders_0000000000000000000000";
        store.insert_source(
            token,
            source_row(
                "org_senders",
                source_config(Some(r#"["logs"]"#), None, "[]"),
            ),
        );
        // Another org's integration source, named by this org's key.
        let foreign = "5b8f2c1e-7a55-4c0e-9a3b-0d2c7e5b9a11";
        store.insert_source_row("org_other", foreign, "integration");
        let foreign_id = sources::public_source_id(foreign).expect("a uuid has a public id");

        for (sender, headers) in [
            (
                "the public key",
                vercel_drain_headers("maple_pk_test_senders", AUDIT_SOURCE_ID),
            ),
            (
                "a source token",
                vercel_drain_headers(token, AUDIT_SOURCE_ID),
            ),
            (
                "the private key naming no source",
                bearer_headers("maple_sk_test_senders"),
            ),
            (
                "the private key naming another org's source",
                vercel_drain_headers("maple_sk_test_senders", &foreign_id),
            ),
        ] {
            let refused = vercel_audit_delivery(&state, &headers)
                .await
                .expect_err(sender);
            assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{sender}");
        }
        assert!(nothing_reaches_the_audit_trail(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn vercel_audit_drain_acks_and_drops_while_the_integration_is_paused() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail-paused");
        let (state, store, mut imports) =
            audit_trail_test_state("maple_sk_test_paused", "org_paused", queue_dir.clone()).await;
        store.pause_source(AUDIT_SOURCE_UUID, current_time_millis() - 1000, None);

        let accepted = vercel_audit_delivery(
            &state,
            &vercel_drain_headers("maple_sk_test_paused", AUDIT_SOURCE_ID),
        )
        .await
        .expect("a paused source's delivery is acked");

        assert_eq!(accepted, 0);
        assert!(nothing_reaches_the_audit_trail(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // A store that cannot be asked has not said the sender is unknown: the drain
    // must read as retryable, not as misconfigured.
    #[tokio::test]
    async fn vercel_audit_drain_asks_for_a_retry_while_its_source_cannot_be_checked() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail-store-down");
        let (state, store, mut imports) =
            audit_trail_test_state("maple_sk_test_down", "org_down", queue_dir.clone()).await;
        let headers = vercel_drain_headers("maple_sk_test_down", AUDIT_SOURCE_ID);
        store.source_errors.store(true, Ordering::Relaxed);

        let refused = vercel_audit_delivery(&state, &headers)
            .await
            .expect_err("an unchecked source must not be stored");
        assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(nothing_reaches_the_audit_trail(&mut imports).await);

        // The store back, the same delivery is taken.
        store.source_errors.store(false, Ordering::Relaxed);
        assert_eq!(vercel_audit_delivery(&state, &headers).await.ok(), Some(1));
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // A few hundred bytes of gzip can inflate into a body that parses into
    // gigabytes; an audit delivery has no reason to be large.
    #[tokio::test]
    async fn vercel_audit_drain_refuses_a_delivery_that_inflates_past_its_limit() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail-bomb");
        let (state, _store, mut imports) =
            audit_trail_test_state("maple_sk_test_bomb", "org_bomb", queue_dir.clone()).await;
        let mut headers = vercel_drain_headers("maple_sk_test_bomb", AUDIT_SOURCE_ID);
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        let body = gzip_bytes("[],".repeat(AUDIT_TRAIL_MAX_DECODED_BYTES / 2));

        let refused = handle_vercel_audit_trail_inner(&state, &headers, body)
            .await
            .expect_err("a delivery past the limit must be refused");

        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(nothing_reaches_the_audit_trail(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // Every event is a stored row whatever its size, so a small body of many
    // events is refused on its count.
    #[tokio::test]
    async fn vercel_audit_drain_refuses_a_delivery_of_more_events_than_any_drain_sends() {
        let queue_dir = unique_main_test_dir("vercel-audit-trail-count");
        let (state, _store, mut imports) =
            audit_trail_test_state("maple_sk_test_count", "org_count", queue_dir.clone()).await;
        let headers = vercel_drain_headers("maple_sk_test_count", AUDIT_SOURCE_ID);
        let body = Bytes::from("{\"action\":\"a\"}\n".repeat(AUDIT_TRAIL_MAX_EVENTS + 1));
        assert!(body.len() < AUDIT_TRAIL_MAX_DECODED_BYTES);

        let refused = handle_vercel_audit_trail_inner(&state, &headers, body)
            .await
            .expect_err("a delivery past the event limit must be refused");

        assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(nothing_reaches_the_audit_trail(&mut imports).await);
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    // Audit rows are not metered, so the rate is what bounds a sender.
    #[tokio::test]
    async fn an_orgs_audit_deliveries_are_refused_past_their_rate() {
        let queue_dir = unique_main_test_dir("audit-trail-rate");
        let (state, _store, _imports) =
            audit_trail_test_state("maple_sk_test_rate", "org_rate", queue_dir.clone()).await;

        assert!(audit_trail_rate_gate(&state, "org_rate", "gcp", 1)
            .await
            .is_ok());
        let refused = audit_trail_rate_gate(&state, "org_rate", "gcp", 1)
            .await
            .expect_err("a second delivery inside the second is past a rate of one");
        assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
        // Another org, and the same org's other provider, have their own allowance.
        assert!(audit_trail_rate_gate(&state, "org_other", "gcp", 1)
            .await
            .is_ok());
        assert!(audit_trail_rate_gate(&state, "org_rate", "vercel", 1)
            .await
            .is_ok());
        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn custom_session_events_are_metered_as_product_events_but_gated_on_browser_sessions() {
        let queue_dir = unique_main_test_dir("session-events-custom-meter");
        let state =
            replay_blob_test_state("maple_sk_test_se_meter", "org_se_meter", queue_dir.clone())
                .await;
        let (state, mut rx) = with_fake_autumn(state).await;

        // Two `track()` calls, one automatic click, one unknown type (dropped).
        let body = concat!(
            r#"{"type":"custom","message":"signup_completed"}"#,
            "\n",
            r#"{"type":"click","message":"button#buy"}"#,
            "\n",
            r#"{"type":"custom","message":"plan_selected","attributes":{"plan":"pro"}}"#,
            "\n",
            r#"{"type":"not-a-real-type"}"#,
            "\n",
        );
        let accepted = handle_session_events_inner(
            &state,
            &bearer_headers("maple_sk_test_se_meter"),
            Bytes::from_static(body.as_bytes()),
        )
        .await
        .expect("session events should be accepted");
        assert_eq!(
            accepted, 3,
            "custom + click rows are stored, unknown is dropped"
        );

        let calls = drain_autumn_calls(&mut rx).await;

        // The REJECTING gate stays on browser_sessions: an exhausted
        // product-events allowance must not 402 a whole transcript. The
        // product_events check beside it is `MeterAnyway` and cannot reject.
        let gated: Vec<&str> = checks(&calls).iter().map(|c| c.feature_id()).collect();
        assert!(
            gated.contains(&"browser_sessions"),
            "the transcript must be gated on browser_sessions, saw {calls:?}"
        );

        // Only the two custom rows are billed, and as product_events.
        assert_eq!(tracked(&calls), vec![("product_events", 2.0)], "{calls:?}");

        let _ = std::fs::remove_dir_all(&queue_dir);
    }

    #[tokio::test]
    async fn session_events_without_custom_rows_bill_nothing() {
        let queue_dir = unique_main_test_dir("session-events-no-custom");
        let state =
            replay_blob_test_state("maple_sk_test_se_auto", "org_se_auto", queue_dir.clone()).await;
        let (state, mut rx) = with_fake_autumn(state).await;

        let body = concat!(
            r#"{"type":"click","message":"a"}"#,
            "\n",
            r#"{"type":"navigation","message":"/pricing"}"#,
            "\n",
        );
        let accepted = handle_session_events_inner(
            &state,
            &bearer_headers("maple_sk_test_se_auto"),
            Bytes::from_static(body.as_bytes()),
        )
        .await
        .expect("session events should be accepted");
        assert_eq!(accepted, 2);

        let calls = drain_autumn_calls(&mut rx).await;
        // Automatic events ride on the session's browser_sessions unit: the
        // gate fires and nothing is billed.
        assert!(tracked(&calls).is_empty(), "{calls:?}");
        assert_eq!(calls.len(), 1, "{calls:?}");
        assert_eq!(calls[0].path, "balances.check");
        assert_eq!(calls[0].feature_id(), "browser_sessions");

        let _ = std::fs::remove_dir_all(&queue_dir);
    }

    #[tokio::test]
    async fn session_metadata_bills_a_repeated_session_start_once() {
        let queue_dir = unique_main_test_dir("replay-meta-billing");
        let state = replay_blob_test_state(
            "maple_sk_test_meta_bill",
            "org_meta_bill",
            queue_dir.clone(),
        )
        .await;
        let (state, mut rx) = with_fake_autumn(state).await;

        let body = r#"{"session_id":"sess_1","version":1,"billable_start":1}"#.to_owned() + "\n";
        let accepted = handle_replay_meta_inner(
            &state,
            &bearer_headers("maple_sk_test_meta_bill"),
            Bytes::from(body.repeat(1000)),
        )
        .await
        .expect("session metadata should be accepted");
        assert_eq!(accepted, 1000, "every row is still stored");

        let calls = drain_autumn_calls(&mut rx).await;
        assert_eq!(
            tracked(&calls),
            vec![("browser_sessions", 1.0)],
            "{calls:?}"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    fn cookieless_headers(key: &str, ip: &str, user_agent: &str) -> HeaderMap {
        let mut headers = bearer_headers(key);
        headers.insert("cf-connecting-ip", ip.parse().unwrap());
        headers.insert("user-agent", user_agent.parse().unwrap());
        headers
    }

    async fn cookieless_visitor(state: &AppState, headers: &HeaderMap, org_id: &str) -> String {
        let mut row = serde_json::json!({ "visitor_id": "cookieless", "visitor_is_new": 1 });
        let obj = row.as_object_mut().unwrap();
        assert!(cookieless::is_cookieless(obj));
        let visitor = state
            .cookieless
            .visitor_id(headers, state.config.trust_proxy_geo, org_id)
            .await;
        cookieless::apply(obj, visitor.as_deref());
        let visitor = obj["visitor_id"].as_str().unwrap().to_owned();
        // Unknown history only for an identified row; an unidentified one is not new.
        let expected_is_new = if visitor.is_empty() { 0 } else { 2 };
        assert_eq!(obj["visitor_is_new"], expected_is_new);
        visitor
    }

    #[tokio::test]
    async fn cookieless_rows_get_a_visitor_id_per_client_only_behind_the_trusted_proxy() {
        let queue_dir = unique_main_test_dir("cookieless-visitor-id");
        let mut state =
            replay_blob_test_state("maple_sk_test_cl_id", "org_cl_id", queue_dir.clone()).await;
        let alice = cookieless_headers("maple_sk_test_cl_id", "203.0.113.7", "Firefox");
        let bob = cookieless_headers("maple_sk_test_cl_id", "198.51.100.2", "Firefox");

        assert_eq!(
            cookieless_visitor(&state, &alice, "org_cl_id").await,
            "",
            "an untrusted client IP identifies no one"
        );

        state.config.trust_proxy_geo = true;
        let first = cookieless_visitor(&state, &alice, "org_cl_id").await;
        assert!(uuid::Uuid::parse_str(&first).is_ok(), "{first}");
        assert_eq!(first, cookieless_visitor(&state, &alice, "org_cl_id").await);
        assert_ne!(first, cookieless_visitor(&state, &bob, "org_cl_id").await);
        assert_ne!(first, cookieless_visitor(&state, &alice, "org_other").await);

        // A first-party proxy forwards the visitor's public IP in `x-forwarded-for`
        // while Cloudflare places the proxy's IP in `cf-connecting-ip`; `x-forwarded-for`
        // must take precedence so visitors behind a first-party proxy are not merged.
        let mut via_first_party_proxy =
            cookieless_headers("maple_sk_test_cl_id", "192.0.2.50", "Firefox");
        via_first_party_proxy.insert("x-forwarded-for", "203.0.113.7, 192.0.2.50".parse().unwrap());
        assert_eq!(
            first,
            cookieless_visitor(&state, &via_first_party_proxy, "org_cl_id").await
        );

        // When only `x-forwarded-for` is present (no `cf-connecting-ip`), it still resolves.
        let mut xff_only = bearer_headers("maple_sk_test_cl_id");
        xff_only.insert("x-forwarded-for", "203.0.113.7, 192.0.2.50".parse().unwrap());
        xff_only.insert("user-agent", "Firefox".parse().unwrap());
        assert_eq!(first, cookieless_visitor(&state, &xff_only, "org_cl_id").await);

        let stored = serde_json::json!({ "visitor_id": "kept-visitor" });
        let row = stored.as_object().unwrap();
        assert!(!cookieless::is_cookieless(row));
        assert_eq!(row["visitor_id"], "kept-visitor");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_cookieless_heartbeat_extends_the_visit_and_a_start_does_not() {
        let queue_dir = unique_main_test_dir("cookieless-touch");
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_cl_touch",
            KeyRow {
                org_id: "org_cl_touch".to_owned(),
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        let mut state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        state.config.trust_proxy_geo = true;
        let alice = cookieless_headers("maple_sk_test_cl_touch", "203.0.113.7", "Firefox");
        let row = |version: u32, billable: u8| {
            Bytes::from(format!(
                r#"{{"session_id":"sess_t","version":{version},"billable_start":{billable},"visitor_id":"cookieless"}}"#
            ))
        };

        handle_replay_meta_inner(&state, &alice, row(1, 1)).await.unwrap();
        assert!(store.cookieless_touches.lock().unwrap().is_empty(), "a start claims, not touches");

        handle_replay_meta_inner(&state, &alice, row(2, 0)).await.unwrap();
        // Throttled: a second heartbeat inside the interval writes nothing.
        handle_replay_meta_inner(&state, &alice, row(3, 0)).await.unwrap();
        let visitor = cookieless_visitor(&state, &alice, "org_cl_touch").await;
        assert_eq!(*store.cookieless_touches.lock().unwrap(), vec![visitor]);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn cookieless_session_starts_bill_once_per_visit() {
        let queue_dir = unique_main_test_dir("cookieless-billing");
        let mut state =
            replay_blob_test_state("maple_sk_test_cl_bill", "org_cl_bill", queue_dir.clone()).await;
        state.config.trust_proxy_geo = true;
        let (state, mut rx) = with_fake_autumn(state).await;
        let start = |session: &str| {
            Bytes::from(format!(
                r#"{{"session_id":"{session}","version":1,"billable_start":1,"visitor_id":"cookieless"}}"#
            ))
        };

        // Three page loads by one visitor (each a new in-memory session), then another visitor.
        let alice = cookieless_headers("maple_sk_test_cl_bill", "203.0.113.7", "Firefox");
        for session in ["sess_a1", "sess_a2", "sess_a3"] {
            handle_replay_meta_inner(&state, &alice, start(session))
                .await
                .expect("session metadata should be accepted");
        }
        let bob = cookieless_headers("maple_sk_test_cl_bill", "198.51.100.2", "Firefox");
        handle_replay_meta_inner(&state, &bob, start("sess_b1"))
            .await
            .expect("session metadata should be accepted");
        // One body with many starts from a new visitor: one claim, one bill.
        let dave = cookieless_headers("maple_sk_test_cl_bill", "192.0.2.44", "Safari");
        let many: Vec<String> = (0..50)
            .map(|n| {
                format!(
                    r#"{{"session_id":"sess_d{n}","version":1,"billable_start":1,"visitor_id":"cookieless"}}"#
                )
            })
            .collect();
        handle_replay_meta_inner(&state, &dave, Bytes::from(many.join("\n")))
            .await
            .expect("session metadata should be accepted");
        // A body whose billing slots are full claims no visit, so Frank's next start still bills.
        let frank = cookieless_headers("maple_sk_test_cl_bill", "192.0.2.66", "Opera");
        let full: Vec<String> = (0..4)
            .map(|n| {
                format!(
                    r#"{{"session_id":"sess_p{n}","version":1,"billable_start":1,"visitor_id":"00000000-0000-4000-8000-00000000000{n}"}}"#
                )
            })
            .chain(std::iter::once(
                r#"{"session_id":"sess_f1","version":1,"billable_start":1,"visitor_id":"cookieless"}"#
                    .to_owned(),
            ))
            .collect();
        handle_replay_meta_inner(&state, &frank, Bytes::from(full.join("\n")))
            .await
            .expect("session metadata should be accepted");
        handle_replay_meta_inner(&state, &frank, start("sess_f2"))
            .await
            .expect("session metadata should be accepted");
        // A cookieless start reusing a counted session id claims nothing, so Gina's next start bills.
        let gina = cookieless_headers("maple_sk_test_cl_bill", "192.0.2.77", "Vivaldi");
        let shared = concat!(
            r#"{"session_id":"sess_g1","version":1,"billable_start":1,"visitor_id":"00000000-0000-4000-8000-0000000000aa"}"#,
            "\n",
            r#"{"session_id":"sess_g1","version":1,"billable_start":1,"visitor_id":"cookieless"}"#,
        );
        handle_replay_meta_inner(&state, &gina, Bytes::from_static(shared.as_bytes()))
            .await
            .expect("session metadata should be accepted");
        handle_replay_meta_inner(&state, &gina, start("sess_g2"))
            .await
            .expect("session metadata should be accepted");
        // No trusted client IP: no visitor to claim a visit for, so not billed.
        handle_replay_meta_inner(&state, &bearer_headers("maple_sk_test_cl_bill"), start("sess_c1"))
            .await
            .expect("session metadata should be accepted");

        let calls = drain_autumn_calls(&mut rx).await;
        let billed: f64 = tracked(&calls)
            .iter()
            .filter(|(feature, _)| *feature == "browser_sessions")
            .map(|(_, count)| count)
            .sum();
        // Alice, Bob and Dave once each, the four persistent starts, Frank's later start,
        // Gina's shared-id request once and her later start.
        assert!((billed - 10.0).abs() < f64::EPSILON, "{calls:?}");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn replay_chunks_stay_inline_when_no_blob_store_is_configured() {
        // The self-hosted / BYO-ClickHouse path, and the pre-cutover managed
        // path: unset credentials must behave exactly as before.
        let queue_dir = unique_main_test_dir("replay-blob-inline");
        let state = replay_blob_test_state(
            "maple_sk_test_replay_inline",
            "org_replay_inline",
            queue_dir.clone(),
        )
        .await;
        assert!(state.replay_blob_store.is_none());

        let before = queue_dir_bytes(&queue_dir);
        handle_replay_blob_inner(
            &state,
            &replay_blob_headers("maple_sk_test_replay_inline", "sess_inline", 0),
            gzip_bytes(r#"[{"type":2,"timestamp":1}]"#),
        )
        .await
        .expect("the inline path should accept the chunk");

        assert!(
            queue_dir_bytes(&queue_dir) > before,
            "the inline path must still enqueue a row carrying the payload"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn replay_blob_gzip_bomb_is_refused_before_upload_and_budget() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/{*path}", axum::routing::put(fake_r2_put))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (raw_key, org_id) = ("maple_sk_test_replay_bomb", "org_replay_bomb");
        let queue_dir = unique_main_test_dir("replay-blob-bomb");
        let state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
        let mut state = with_replay_blob_store(state, format!("http://{addr}"));
        state.config.max_decoded_body_bytes = 1024 * 1024;

        let bomb = gzip_bytes(&"a".repeat(4 * 1024 * 1024));
        assert!(bomb.len() < 64 * 1024, "fixture should compress well");
        let error =
            handle_replay_blob_inner(&state, &replay_blob_headers(raw_key, "sess_bomb", 0), bomb)
                .await
                .expect_err("a chunk inflating past the decoded limit must be refused");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(rx.try_recv().is_err(), "a refused chunk must not be stored");
        assert_eq!(
            state
                .replay_session_budget
                .add(org_id, "sess_bomb", 0)
                .await,
            0,
            "a refused chunk must not be charged to the session"
        );

        handle_replay_blob_inner(
            &state,
            &replay_blob_headers(raw_key, "sess_bomb", 1),
            gzip_bytes(r#"[{"type":2,"timestamp":1}]"#),
        )
        .await
        .expect("a normal chunk is still accepted");

        // A trailer that understates the stream does not get more inflated than it reserved.
        let mut understated = gzip_bytes(&"a".repeat(64 * 1024)).to_vec();
        let trailer = understated.len() - 4;
        understated[trailer..].copy_from_slice(&8_u32.to_le_bytes());
        let error = handle_replay_blob_inner(
            &state,
            &replay_blob_headers(raw_key, "sess_bomb", 3),
            Bytes::from(understated),
        )
        .await
        .expect_err("a chunk inflating past its declared size must be refused");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);

        // A chunk the shared decode memory cannot hold right now is shed, not inflated.
        let mut others = state.decode_memory.reservation();
        assert!(others.try_add(state.decode_memory.total_bytes()));
        let shed = handle_replay_blob_inner(
            &state,
            &replay_blob_headers(raw_key, "sess_bomb", 2),
            gzip_bytes(r#"[{"type":2,"timestamp":2}]"#),
        )
        .await
        .expect_err("a chunk must be shed while decode memory is full");
        assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
        drop(others);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        assert!(rx.recv().await.is_some(), "the normal chunk is stored");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn replay_routes_refuse_a_denied_org_before_storing_anything() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/{*path}", axum::routing::put(fake_r2_put))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("replay-denied");
        let store = Arc::new(FakeKeyStore::default());
        let (denied, allowed) = (
            "maple_sk_test_replay_denied",
            "maple_sk_test_replay_allowed",
        );
        for (raw_key, org_id) in [
            (denied, "org_replay_denied"),
            (allowed, "org_replay_allowed"),
        ] {
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: org_id.to_owned(),
                    self_managed: true,
                    clickhouse_ready: true,
                },
            );
        }
        let state = test_app_state(
            store,
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        let state = with_autumn_denying(state, "org_replay_denied").await;
        let state = with_replay_blob_store(state, format!("http://{addr}"));
        let chunk = || gzip_bytes(r#"[{"type":2,"timestamp":1}]"#);

        let before = queue_dir_bytes(&queue_dir);
        let error = handle_replay_blob_inner(
            &state,
            &replay_blob_headers(denied, "sess_denied", 3),
            chunk(),
        )
        .await
        .expect_err("a denied org's replay chunk must be refused");
        assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);

        // A continuation row (no billable session start) is refused too.
        let error = handle_replay_meta_inner(
            &state,
            &bearer_headers(denied),
            Bytes::from_static(br#"{"session_id":"sess_denied","version":2,"billable_start":0}"#),
        )
        .await
        .expect_err("a denied org's session metadata must be refused");
        assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);

        assert!(rx.try_recv().is_err(), "nothing may reach the blob store");
        assert_eq!(
            queue_dir_bytes(&queue_dir),
            before,
            "nothing may be enqueued"
        );

        handle_replay_blob_inner(
            &state,
            &replay_blob_headers(allowed, "sess_ok", 0),
            chunk(),
        )
        .await
        .expect("an allowed org's chunk is accepted");
        assert!(rx.recv().await.is_some(), "the allowed chunk is stored");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn inline_replay_and_otlp_refuse_gzip_bombs() {
        let queue_dir = unique_main_test_dir("inline-bomb");
        let (raw_key, org_id) = ("maple_sk_test_inline_bomb", "org_inline_bomb");
        let mut state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
        state.config.max_decoded_body_bytes = 1024 * 1024;
        let bomb = || gzip_bytes(&"a".repeat(4 * 1024 * 1024));

        let error = handle_replay_blob_inner(
            &state,
            &replay_blob_headers(raw_key, "sess_inline_bomb", 0),
            bomb(),
        )
        .await
        .expect_err("inline replay must refuse a gzip bomb");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);

        let mut headers = test_headers(raw_key);
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        let (error, error_kind) = handle_signal_inner(&state, &headers, bomb(), Ingress::Otlp(Signal::Logs))
            .await
            .expect_err("OTLP must refuse a gzip bomb");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(error_kind, "payload_too_large");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A logs export of one record carrying `attributes` empty attributes: two
    /// bytes each on the wire, a whole `KeyValue` each once decoded.
    fn many_empty_attributes(attributes: usize) -> ExportLogsServiceRequest {
        let mut request = test_log_request("many attributes");
        request.resource_logs[0].scope_logs[0].log_records[0].attributes =
            vec![KeyValue::default(); attributes];
        request
    }

    #[tokio::test]
    async fn otlp_refuses_a_payload_that_decodes_past_the_memory_budget() {
        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("otlp-decode-budget");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_decode_budget";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_decode_budget".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;
        state.config.max_decode_heap_bytes = 4 * 1024 * 1024;

        let protobuf = many_empty_attributes(50_000).encode_to_vec();
        assert!(protobuf.len() < 128 * 1024, "fixture stays small on the wire");
        let json = format!("{{\"resourceLogs\":[{}{{}}]}}", "{},".repeat(30_000));
        let mut json_headers = test_headers(raw_key);
        json_headers.insert(CONTENT_TYPE, "application/json".parse().unwrap());
        let mut gzip_headers = test_headers(raw_key);
        gzip_headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        for (case, headers, body) in [
            ("protobuf", test_headers(raw_key), Bytes::from(protobuf.clone())),
            ("gzip protobuf", gzip_headers, gzip_bytes(&protobuf)),
            ("json", json_headers, Bytes::from(json)),
        ] {
            let (error, error_kind) = handle_signal_inner(&state, &headers, body, Ingress::Otlp(Signal::Logs))
                .await
                .expect_err(case);
            assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE, "{case}");
            assert_eq!(error_kind, "payload_too_large", "{case}");
        }
        assert!(forward_rx.try_recv().is_err(), "nothing refused is forwarded");

        // A real batch under the same budget is still accepted.
        let (response, item_count, _, _) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(many_empty_attributes(100).encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("a batch within the budget is accepted");
        assert_eq!((response.status(), item_count), (StatusCode::OK, 1));

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn otlp_sheds_a_body_the_shared_decode_memory_cannot_hold() {
        let (forward_url, _forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("otlp-decode-memory");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_decode_memory";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_decode_memory".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;
        let batch = || Bytes::from(test_log_request("shared memory").encode_to_vec());

        // Other requests hold all but a sliver of the shared memory.
        let memory = state.decode_memory.clone();
        let mut others = memory.reservation();
        assert!(others.try_add(memory.total_bytes()));
        let (error, error_kind) =
            handle_signal_inner(&state, &test_headers(raw_key), batch(), Ingress::Otlp(Signal::Logs))
                .await
                .expect_err("no memory is free");
        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(error_kind, "decode_busy");
        let response = error.into_response();
        assert_eq!(response.headers()[RETRY_AFTER], "1", "the client retries");

        drop(others);
        let (response, item_count, _, _) =
            handle_signal_inner(&state, &test_headers(raw_key), batch(), Ingress::Otlp(Signal::Logs))
                .await
                .expect("accepted once memory frees up");
        assert_eq!((response.status(), item_count), (StatusCode::OK, 1));
        assert_eq!(memory.reserved_bytes(), 0, "a finished request returns its memory");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn otlp_gzip_is_inflated_only_up_to_the_size_it_declares() {
        let queue_dir = unique_main_test_dir("otlp-gzip-declared");
        let (raw_key, org_id) = ("maple_sk_test_gzip_declared", "org_gzip_declared");
        let state = replay_blob_test_state(raw_key, org_id, queue_dir.clone()).await;
        let mut headers = test_headers(raw_key);
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        let gzip = gzip_bytes(test_log_request("declared").encode_to_vec());

        // A trailer declaring more than the decoded ceiling is refused unread.
        let mut overdeclared = gzip.to_vec();
        let at = overdeclared.len() - 4;
        overdeclared[at..].copy_from_slice(&u32::MAX.to_le_bytes());
        let (error, error_kind) =
            handle_signal_inner(&state, &headers, Bytes::from(overdeclared), Ingress::Otlp(Signal::Logs))
                .await
                .expect_err("over");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(error_kind, "payload_too_large");
        // One declaring less than it inflates to is not kept past what it declared: the
        // body is measured without its bytes, and a trailer that lies is not gzip.
        let mut underdeclared = gzip.to_vec();
        underdeclared[at..].copy_from_slice(&1_u32.to_le_bytes());
        let (error, error_kind) =
            handle_signal_inner(&state, &headers, Bytes::from(underdeclared), Ingress::Otlp(Signal::Logs))
                .await
                .expect_err("under");
        assert_eq!((error.status, error_kind), (StatusCode::BAD_REQUEST, "decode"));
        assert_eq!(state.decode_memory.reserved_bytes(), 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A gateway that stores natively, with a pipeline that exports to a fake
    /// Tinybird the test can read and queues large enough for a refused shape.
    async fn native_test_state(
        raw_key: &str,
        org_id: &str,
        queue_dir: &std::path::Path,
    ) -> (AppState, TinybirdImports) {
        native_test_state_capped(raw_key, org_id, queue_dir, 1024 * 1024 * 1024).await
    }

    /// `native_test_state` with each org's queue capped at `org_queue_max_bytes`.
    async fn native_test_state_capped(
        raw_key: &str,
        org_id: &str,
        queue_dir: &std::path::Path,
        org_queue_max_bytes: u64,
    ) -> (AppState, TinybirdImports) {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org_id.to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        native_test_state_on(store, queue_dir, org_queue_max_bytes).await
    }

    /// `native_test_state_capped` over a key store the test keeps, to set an org's
    /// sampling or rules in.
    async fn native_test_state_on(
        store: Arc<FakeKeyStore>,
        queue_dir: &std::path::Path,
        org_queue_max_bytes: u64,
    ) -> (AppState, TinybirdImports) {
        let mut state = test_app_state(
            store,
            queue_dir.to_path_buf(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let pipeline = TelemetryPipeline::new(
            TinybirdConfig {
                endpoint,
                token: "token".to_owned(),
                queue_max_bytes: 1024 * 1024 * 1024,
                org_queue_max_bytes,
                // A request reserves a slot per frame up front, as many as its pieces.
                queue_channel_capacity: 1_000,
                batch_max_rows: 100_000,
                ..test_tinybird_config(queue_dir.join("native"))
            },
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .expect("the native pipeline should start");
        state.config.write_mode = WriteMode::Tinybird;
        state.telemetry_pipeline = Some(pipeline);
        (state, rx)
    }

    /// The rows the fake Tinybird has been sent, per datasource, once `rows` arrived.
    async fn exported_rows(
        imports: &mut TinybirdImports,
        rows: usize,
    ) -> Vec<(String, serde_json::Value)> {
        let mut exported = Vec::new();
        while exported.len() < rows {
            let (datasource, ndjson) = tokio::time::timeout(Duration::from_secs(5), imports.recv())
                .await
                .expect("rows are exported")
                .expect("the fake Tinybird is running");
            for line in ndjson.lines().filter(|line| !line.is_empty()) {
                exported.push((datasource.clone(), serde_json::from_str(line).unwrap()));
            }
        }
        exported
    }

    async fn nothing_is_exported(imports: &mut TinybirdImports) -> bool {
        tokio::time::timeout(Duration::from_millis(200), imports.recv())
            .await
            .is_err()
    }

    const SHARED_STRING: usize = 64 * 1024;

    /// `points` empty data points under one metric with a long description: a few
    /// hundred bytes compressed, and the description again on every row.
    fn repeated_description(points: usize) -> ExportMetricsServiceRequest {
        use opentelemetry_proto::tonic::metrics::v1::{
            Gauge, Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics,
        };
        ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                scope_metrics: vec![ScopeMetrics {
                    metrics: vec![Metric {
                        name: "m".to_owned(),
                        description: "d".repeat(SHARED_STRING),
                        data: Some(metric::Data::Gauge(Gauge {
                            data_points: vec![NumberDataPoint::default(); points],
                        })),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
    }

    /// `spans` empty spans under a resource with one long attribute.
    fn repeated_resource_attribute(spans: usize) -> ExportTraceServiceRequest {
        use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span as OtlpSpan};
        ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![KeyValue {
                        key: "process.command_line".to_owned(),
                        key_strindex: 0,
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("c".repeat(SHARED_STRING))),
                        }),
                    }],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_spans: vec![ScopeSpans {
                    spans: vec![OtlpSpan::default(); spans],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
    }

    /// `records` empty log records under a scope with a long name.
    fn repeated_scope_name(records: usize) -> ExportLogsServiceRequest {
        let mut request = test_log_request("");
        let scope_logs = &mut request.resource_logs[0].scope_logs[0];
        scope_logs.scope = Some(InstrumentationScope {
            name: "s".repeat(SHARED_STRING),
            ..Default::default()
        });
        scope_logs.log_records = vec![LogRecord::default(); records];
        request
    }

    /// Sends `points` empty data points under a long description, as protobuf.
    async fn send_repeated_description(
        state: &AppState,
        raw_key: &str,
        points: usize,
    ) -> Result<(Response, usize, String, usize), (ApiError, &'static str)> {
        handle_signal_inner(
            state,
            &test_headers(raw_key),
            Bytes::from(repeated_description(points).encode_to_vec()),
            Ingress::Otlp(Signal::Metrics),
        )
        .await
    }

    /// Each signal's request that repeats one shared string on thousands of rows.
    fn repeating_requests() -> [(Signal, Vec<u8>); 3] {
        [
            (Signal::Metrics, repeated_description(8_000).encode_to_vec()),
            (
                Signal::Traces,
                repeated_resource_attribute(8_000).encode_to_vec(),
            ),
            (Signal::Logs, repeated_scope_name(8_000).encode_to_vec()),
        ]
    }

    fn gzip_headers(raw_key: &str) -> HeaderMap {
        let mut headers = test_headers(raw_key);
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        headers
    }

    #[tokio::test]
    async fn a_request_that_repeats_a_shared_string_is_refused_before_anything_is_stored() {
        let queue_dir = unique_main_test_dir("row-expansion");
        let raw_key = "maple_sk_test_row_expansion";
        let (state, mut imports) =
            native_test_state(raw_key, "org_row_expansion", &queue_dir).await;
        let pipeline = state.telemetry_pipeline.clone().unwrap();
        let counted = metrics::data_loss_count("row_expansion");

        for (signal, protobuf) in repeating_requests() {
            let body = gzip_bytes(&protobuf);
            assert!(body.len() < 2 * 1024, "{}: tiny on the wire", signal.path());
            let (error, error_kind) =
                handle_signal_inner(&state, &gzip_headers(raw_key), body, Ingress::Otlp(signal))
                    .await
                    .expect_err(signal.path());
            // The same refusal whichever signal carries the repeated string.
            assert_eq!(
                error.status,
                StatusCode::PAYLOAD_TOO_LARGE,
                "{}",
                signal.path()
            );
            assert_eq!(
                error.kind.tag,
                "@maple/ingest/RowExpansion",
                "{}",
                signal.path()
            );
            assert_eq!(error_kind, "row_expansion", "{}", signal.path());
            assert_eq!(
                pipeline.wal_backlog_bytes(),
                0,
                "{}: no row committed",
                signal.path()
            );
            assert_eq!(state.decode_memory.reserved_bytes(), 0, "{}", signal.path());
        }
        assert!(
            metrics::data_loss_count("row_expansion") >= counted + 3,
            "each refusal is counted as lost data"
        );
        assert!(nothing_is_exported(&mut imports).await);

        // Over gRPC the refusal is one an exporter does not retry.
        let status = accept_grpc_decoded(
            &state,
            Signal::Metrics,
            DecodedPayload::Metrics(repeated_description(8_000)),
            &state
                .resolver
                .resolve_ingest_key(raw_key)
                .await
                .unwrap()
                .unwrap(),
            KeyAdmission::Ingest,
            Received::unbudgeted(repeated_description(8_000).encoded_len()),
            &ClaimOutcome::default(),
            None,
        )
        .await
        .expect_err("refused over gRPC too");
        assert_eq!(status.code(), tonic::Code::InvalidArgument);
        assert_eq!(pipeline.wal_backlog_bytes(), 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_request_that_repeats_a_shared_string_is_not_forwarded() {
        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("row-expansion-forward");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_row_expansion_forward";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_row_expansion_forward".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;

        let (error, error_kind) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(repeated_scope_name(8_000).encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect_err("the collector would store the same rows");
        assert_eq!(
            (error.status, error_kind),
            (StatusCode::PAYLOAD_TOO_LARGE, "row_expansion")
        );
        assert!(
            forward_rx.try_recv().is_err(),
            "nothing refused is forwarded"
        );
        assert_eq!(state.decode_memory.reserved_bytes(), 0);

        // The same records without the long scope name are forwarded as ever.
        let mut ordinary = repeated_scope_name(8_000);
        ordinary.resource_logs[0].scope_logs[0].scope = None;
        let body = ordinary.encode_to_vec();
        let (response, item_count, _, metered) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(body.clone()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("an ordinary batch is forwarded");
        assert_eq!(
            (response.status(), item_count, metered),
            (StatusCode::OK, 8_000, body.len())
        );
        assert!(
            forward_rx.try_recv().is_ok(),
            "the batch reached the collector"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// The rules an org's spans get are its first, in a stable order, up to both caps.
    #[test]
    fn attribute_mappings_past_the_caps_are_not_applied() {
        let rule = |index: usize, key_len: usize| AttributeMappingRule {
            source_context: MappingSourceContext::Span,
            source_key: format!("s{index}"),
            target_key: format!("t{index}").repeat(key_len),
            operation: MappingOperation::Copy,
        };
        let kept = cap_attribute_mappings("org", (0..100).map(|index| rule(index, 1)));
        assert_eq!(kept.len(), MAX_ATTRIBUTE_MAPPINGS);
        assert_eq!(kept[0].source_key, "s0");
        assert_eq!(kept[MAX_ATTRIBUTE_MAPPINGS - 1].source_key, "s63");

        // Four rules of 6 KiB keys pass the byte cap at the third.
        let kept = cap_attribute_mappings("org", (0..4).map(|index| rule(index, 3 * 1024)));
        assert_eq!(kept.len(), 2);
    }

    #[tokio::test]
    async fn the_row_expansion_ceiling_is_a_setting() {
        let queue_dir = unique_main_test_dir("row-expansion-setting");
        let raw_key = "maple_sk_test_row_expansion_setting";
        let (mut state, mut imports) =
            native_test_state(raw_key, "org_row_expansion_setting", &queue_dir).await;
        // 500 rows of a 64 KiB description: about 480 times the request's size.
        let body_len = repeated_description(500).encoded_len();

        state.config.max_row_expansion = 400;
        let (error, error_kind) = send_repeated_description(&state, raw_key, 500)
            .await
            .expect_err("past the ceiling");
        assert_eq!(
            (error.status, error_kind),
            (StatusCode::PAYLOAD_TOO_LARGE, "row_expansion")
        );
        assert!(nothing_is_exported(&mut imports).await);

        // Under the default ceiling, and with the ceiling off, it is stored whole.
        for ceiling in [DEFAULT_MAX_ROW_EXPANSION, 0] {
            state.config.max_row_expansion = ceiling;
            let (response, item_count, _, metered) =
                send_repeated_description(&state, raw_key, 500)
                    .await
                    .expect("within the ceiling");
            assert_eq!(
                (response.status(), item_count, metered),
                (StatusCode::OK, 1, body_len),
                "ceiling {ceiling}"
            );
            assert_eq!(exported_rows(&mut imports, 500).await.len(), 500);
        }

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn rows_larger_than_the_shared_memory_are_stored_a_piece_at_a_time() {
        let queue_dir = unique_main_test_dir("row-memory");
        let raw_key = "maple_sk_test_row_memory";
        let (mut state, mut imports) =
            native_test_state(raw_key, "org_row_memory", &queue_dir).await;
        let pipeline = state.telemetry_pipeline.clone().unwrap();
        // Only the memory bounds what these store.
        state.config.max_row_expansion = 0;
        let memory = state.decode_memory.clone();
        let send = |points: usize| send_repeated_description(&state, raw_key, points);

        // While other requests hold all but less than a piece, it is shed before any
        // row is written, with a retryable 503.
        let mut others = memory.reservation();
        assert!(others.try_add(memory.total_bytes() - 4 * 1024 * 1024));
        let (error, error_kind) = send(1_000).await.expect_err("no room for a piece");
        assert_eq!(
            (error.status, error_kind),
            (StatusCode::SERVICE_UNAVAILABLE, "decode_busy")
        );
        assert!(error.message.contains("storing"), "shed at the row stage");
        assert_eq!(error.into_response().headers()[RETRY_AFTER], "1");
        assert_eq!(pipeline.wal_backlog_bytes(), 0, "nothing was committed");
        assert!(nothing_is_exported(&mut imports).await);
        drop(others);

        // 2,200 rows of 64 KiB are more than the 128 MiB this gateway has in all, and
        // are stored whole: a piece of them is reserved and written at a time.
        let points = 2_200;
        let rows_bytes = (points * SHARED_STRING) as u64;
        assert!(rows_bytes > memory.total_bytes());
        let body_len = repeated_description(points).encoded_len();
        let (response, item_count, _, metered) = send(points).await.expect("stored in pieces");
        assert_eq!(
            (response.status(), item_count, metered),
            (StatusCode::OK, 1, body_len)
        );
        assert_eq!(memory.reserved_bytes(), 0, "a finished request returns its memory");
        let rows = exported_rows(&mut imports, points).await;
        assert_eq!(rows.len(), points, "every row once");
        assert!(rows.iter().all(|(datasource, row)| {
            datasource == "metrics_gauge"
                && row["metric_description"].as_str().map(str::len) == Some(SHARED_STRING)
        }));

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A batch shaped like a JVM service's, whose rows come to more than the gateway's
    /// whole shared memory, is accepted: only a piece of its rows is held at a time.
    #[tokio::test]
    async fn an_ordinary_batch_whose_rows_outgrow_the_shared_memory_is_accepted() {
        let queue_dir = unique_main_test_dir("row-outgrow");
        let raw_key = "maple_sk_test_row_outgrow";
        let (mut state, mut imports) =
            native_test_state(raw_key, "org_row_outgrow", &queue_dir).await;
        state.decode_memory = DecodeMemory::new(40 * 1024 * 1024);
        let mut batch = test_log_request("GET /api/orders 200");
        let resource = batch.resource_logs[0].resource.as_mut().unwrap();
        resource.attributes.push(KeyValue {
            key: "process.command_line".to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(
                    "/usr/lib/jvm/bin/java -Xmx2g -javaagent:/otel.jar ".repeat(40),
                )),
            }),
        });
        let records = &mut batch.resource_logs[0].scope_logs[0].log_records;
        *records = vec![records[0].clone(); 20_000];
        let rows = RowSource::Logs(&batch).plan("org", ROW_PIECE_BYTES).total;
        assert!(rows.row_bytes() > state.decode_memory.total_bytes(), "{rows:?}");
        let body = gzip_bytes(batch.encode_to_vec());

        let (response, item_count, _, _) =
            handle_signal_inner(&state, &gzip_headers(raw_key), body, Ingress::Otlp(Signal::Logs))
                .await
                .expect("an ordinary batch is never refused for its size");
        assert_eq!((response.status(), item_count), (StatusCode::OK, 20_000));
        assert_eq!(exported_rows(&mut imports, 20_000).await.len(), 20_000);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// An ordinary batch spread across many pieces reaches the warehouse whole and once,
    /// each row as it is when the batch is built in one piece.
    #[tokio::test]
    async fn a_batch_built_in_many_pieces_is_stored_whole() {
        let queue_dir = unique_main_test_dir("row-pieces");
        let raw_key = "maple_sk_test_row_pieces";
        let (mut state, mut imports) =
            native_test_state(raw_key, "org_row_pieces", &queue_dir).await;
        let request = test_log_request("piece");
        let mut batch = request.clone();
        let records = &mut batch.resource_logs[0].scope_logs[0].log_records;
        let record = records[0].clone();
        *records = (0..3_000)
            .map(|index| LogRecord {
                time_unix_nano: 1_700_000_000_000_000_000 + index,
                ..record.clone()
            })
            .collect();
        let whole: Vec<serde_json::Value> = maple_ingest::telemetry::encode_log_rows(&batch)
            .unwrap()
            .iter()
            .flat_map(|payload| payload.split(|byte| *byte == b'\n'))
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();

        state.config.row_piece_bytes = 16 * 1024;
        let plan = RowSource::Logs(&batch).plan("org_row_pieces", state.config.row_piece_bytes);
        assert!(plan.pieces.len() > 20, "{} pieces", plan.pieces.len());
        let (response, item_count, _, _) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(batch.encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("accepted");
        assert_eq!((response.status(), item_count), (StatusCode::OK, 3_000));
        let mut rows: Vec<serde_json::Value> = exported_rows(&mut imports, 3_000)
            .await
            .into_iter()
            .map(|(_, row)| row)
            .collect();
        let key = |row: &serde_json::Value| row["timestamp"].as_str().unwrap_or("").to_owned();
        rows.sort_by_key(key);
        let mut expected = whole;
        expected.sort_by_key(key);
        assert_eq!(rows.len(), 3_000);
        // The enrichment the gateway adds is the same on every row of both.
        for (row, expected) in rows.iter().zip(&expected) {
            assert_eq!(row["timestamp"], expected["timestamp"]);
            assert_eq!(row["body"], expected["body"]);
        }
        assert!(nothing_is_exported(&mut imports).await, "no row twice");
        assert_eq!(state.decode_memory.reserved_bytes(), 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A batch whose rows the org's queue could never hold at once is refused before
    /// its first piece, instead of storing pieces until the cap and failing.
    #[tokio::test]
    async fn rows_larger_than_the_org_queue_are_refused_before_any_piece_is_written() {
        let queue_dir = unique_main_test_dir("rows-exceed-queue");
        let raw_key = "maple_sk_test_rows_exceed_queue";
        let mib = 1024 * 1024;
        let (mut state, mut imports) =
            native_test_state_capped(raw_key, "org_rows_exceed_queue", &queue_dir, 16 * mib).await;
        // Expansion is not what this refuses.
        state.config.max_row_expansion = 0;
        let pipeline = state.telemetry_pipeline.clone().unwrap();
        let request = repeated_description(400);
        let plan = RowSource::Metrics(&request).plan("org_rows_exceed_queue", ROW_PIECE_BYTES);
        assert!(plan.pieces.len() > 2, "stored in several pieces");
        assert!(plan.total.row_bytes() > 16 * mib);
        assert!(
            plan.largest_piece_heap() < 16 * mib,
            "any one piece fits the queue"
        );
        let counted = metrics::data_loss_count("rows_exceed_queue");

        let (error, error_kind) = send_repeated_description(&state, raw_key, 400)
            .await
            .expect_err("larger than the org queue");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(error.kind.tag, "@maple/ingest/RowsExceedQueue");
        assert!(!error.kind.retryable);
        assert_eq!(error_kind, "rows_exceed_queue");
        assert_eq!(pipeline.wal_backlog_bytes(), 0, "no piece written");
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        assert_eq!(metrics::data_loss_count("rows_exceed_queue"), counted + 1);
        assert!(nothing_is_exported(&mut imports).await);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn the_row_stage_is_admitted_on_what_it_stores_and_allocates() {
        let queue_dir = unique_main_test_dir("row-admission");
        let (state, _imports) = native_test_state(
            "maple_sk_test_row_admission",
            "org_row_admission",
            &queue_dir,
        )
        .await;
        let mib = 1024 * 1024;
        let rows = RowEstimate {
            rows: 100,
            payload_bytes: [8 * mib, 0, 0, 0],
            work_bytes: mib,
        };
        let stage = RowStage {
            metered_bytes: 1024 * 1024,
            decode_heap: 4 * mib,
            native: true,
            forward_bytes: 2 * mib,
            parse_heap: 0,
        };
        let admit = |stage: RowStage, memory: &mut DecodeReservation| {
            admit_rows(
                &state,
                Signal::Logs,
                "org_row_admission",
                &rows,
                rows.heap_bytes(),
                stage,
                memory,
            )
        };

        // The rows and the forward body are both reserved, before either exists.
        let mut memory = state.decode_memory.reservation();
        admit(stage, &mut memory).expect("eight times its size, well inside the memory");
        assert_eq!(memory.held_bytes(), rows.heap_bytes() + 2 * mib);
        // A forward-only request builds no rows here, only the body.
        let mut forward_only = state.decode_memory.reservation();
        let forwarded = RowStage {
            native: false,
            ..stage
        };
        admit(forwarded, &mut forward_only).expect("forward only");
        assert_eq!(forward_only.held_bytes(), 2 * mib);
        drop((memory, forward_only));

        // Past the ceiling on what it is metered for, in either mode.
        for native in [true, false] {
            let expanded = RowStage {
                metered_bytes: 8 * 1024,
                native,
                ..stage
            };
            let error = admit(expanded, &mut state.decode_memory.reservation())
                .expect_err("1024 times its metered size");
            assert_eq!(error.kind.tag, "@maple/ingest/RowExpansion");
        }

        // With the decode memory the request still holds it could never fit, so
        // retrying is pointless; without it, it is only waiting on other requests.
        let total = state.decode_memory.total_bytes();
        let holding = RowStage {
            decode_heap: total - 8 * mib,
            ..stage
        };
        let error = admit(holding, &mut state.decode_memory.reservation())
            .expect_err("more than the gateway has, with what it already holds");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        // The forward body is reserved at its real size: one that could never fit is a
        // 413, and one that fits only an idle gateway waits as rows do.
        let mut forward_only = state.decode_memory.reservation();
        let whole_budget = RowStage {
            native: false,
            forward_bytes: 2 * total,
            ..stage
        };
        let error = admit(whole_budget, &mut forward_only).expect_err("larger than the budget");
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            forward_only.held_bytes(),
            0,
            "nothing reserved for a refusal"
        );
        let most_of_it = RowStage {
            native: false,
            forward_bytes: total - 8 * mib,
            ..stage
        };
        admit(most_of_it, &mut forward_only).expect("fits an idle gateway");
        assert_eq!(forward_only.held_bytes(), total - 8 * mib, "reserved whole");
        let error = admit(most_of_it, &mut state.decode_memory.reservation())
            .expect_err("the first one holds the memory");
        assert_eq!(error.kind.tag, "@maple/ingest/DecodeBusy");
        assert!(error.kind.retryable);
        drop(forward_only);
        let mut others = state.decode_memory.reservation();
        assert!(others.try_add(total - 8 * mib));
        let error = admit(stage, &mut state.decode_memory.reservation())
            .expect_err("other requests hold the memory");
        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(error.kind.retryable);
        drop(others);

        // What parse rules wrote is reserved with the rows: it fits an idle gateway, and waits
        // when other requests leave room for the rows but not for it.
        let parsed = RowStage { parse_heap: mib, ..stage };
        let mut memory = state.decode_memory.reservation();
        admit(parsed, &mut memory).expect("fits an idle gateway");
        assert_eq!(memory.held_bytes(), rows.heap_bytes() + 2 * mib + mib);
        drop(memory);
        let mut others = state.decode_memory.reservation();
        assert!(others.try_add(total - rows.heap_bytes() - 2 * mib - mib / 2));
        admit(stage, &mut state.decode_memory.reservation()).expect("the rows alone still fit");
        let error = admit(parsed, &mut state.decode_memory.reservation())
            .expect_err("no room left for the parsed attributes");
        assert_eq!(error.kind.tag, "@maple/ingest/DecodeBusy");
        assert!(error.kind.retryable);
        drop(others);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn ordinary_batches_are_stored_and_metered_on_their_decoded_size() {
        use opentelemetry_proto::tonic::metrics::v1::{
            Gauge, Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics,
        };
        use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span as OtlpSpan};
        let queue_dir = unique_main_test_dir("row-ordinary");
        let raw_key = "maple_sk_test_row_ordinary";
        let (state, mut imports) = native_test_state(raw_key, "org_row_ordinary", &queue_dir).await;
        let resource = || test_log_request("").resource_logs[0].resource.clone();
        let logs = {
            let mut request = test_log_request("checkout priced a cart");
            let records = &mut request.resource_logs[0].scope_logs[0].log_records;
            *records = vec![records[0].clone(); 40];
            request
        };
        let traces = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: resource(),
                scope_spans: vec![ScopeSpans {
                    spans: (1..=40)
                        .map(|index| OtlpSpan {
                            trace_id: vec![index; 16],
                            span_id: vec![index; 8],
                            name: "GET /carts".to_owned(),
                            start_time_unix_nano: 1_700_000_000_000_000_000,
                            end_time_unix_nano: 1_700_000_000_040_000_000,
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let metrics = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource: resource(),
                scope_metrics: vec![ScopeMetrics {
                    metrics: vec![Metric {
                        name: "process.cpu.time".to_owned(),
                        description: "CPU seconds used by the process.".to_owned(),
                        unit: "s".to_owned(),
                        data: Some(metric::Data::Gauge(Gauge {
                            data_points: vec![
                                NumberDataPoint {
                                    time_unix_nano: 1_700_000_000_000_000_000,
                                    ..Default::default()
                                };
                                40
                            ],
                        })),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };

        // Items are records and spans, and for metrics the metrics themselves.
        for (signal, protobuf, datasource, items) in [
            (Signal::Logs, logs.encode_to_vec(), "logs", 40),
            (Signal::Traces, traces.encode_to_vec(), "traces", 40),
            (Signal::Metrics, metrics.encode_to_vec(), "metrics_gauge", 1),
        ] {
            let path = signal.path();
            let (response, item_count, _, metered) = handle_signal_inner(
                &state,
                &test_headers(raw_key),
                Bytes::from(protobuf.clone()),
                Ingress::Otlp(signal),
            )
            .await
            .expect(path);
            // Metered on the bytes it decoded to, whatever its rows come to.
            assert_eq!(
                (response.status(), item_count, metered),
                (StatusCode::OK, items, protobuf.len()),
                "{}",
                signal.path()
            );
            let rows = exported_rows(&mut imports, 40).await;
            assert_eq!(rows.len(), 40, "{}", signal.path());
            assert!(
                rows.iter().all(|(name, row)| {
                    name == datasource && row["service_name"] == "routing-test"
                }),
                "{}: each row carries its resource",
                signal.path()
            );
            assert_eq!(state.decode_memory.reserved_bytes(), 0, "{}", signal.path());
        }

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[test]
    fn replay_text_gunzip_is_bounded_and_keeps_utf8_rejection() {
        let events = r#"[{"type":2,"timestamp":1}]"#;
        assert_eq!(
            gunzip_replay_text(&gzip_bytes(events), events.len()).unwrap(),
            events
        );
        assert!(matches!(
            gunzip_replay_text(&gzip_bytes(events), events.len() - 1),
            Err(GunzipError::TooLarge)
        ));

        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&[0xff, 0xfe]).unwrap();
        let not_utf8 = encoder.finish().unwrap();
        match gunzip_replay_text(&not_utf8, 1024) {
            Err(GunzipError::Invalid(error)) => {
                assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
            }
            other => panic!("expected an invalid-data error, got {other:?}"),
        }
    }

    #[test]
    fn decompressed_len_matches_read_to_string_and_rejects_garbage() {
        // `byte_size` is a published API field and the input to the per-session
        // budget, both denominated in decompressed bytes — the streaming counter
        // must not quietly redefine it as compressed bytes.
        for payload in [
            "[]",
            r#"[{"type":2,"timestamp":1}]"#,
            &"x".repeat(256 * 1024),
        ] {
            let gzipped = gzip_bytes(payload);
            assert_eq!(
                decompressed_len(&gzipped).expect("valid gzip should decode"),
                payload.len() as u64,
                "byte count drifted for a {}-byte payload",
                payload.len()
            );
        }

        let error = decompressed_len(b"not gzip at all")
            .expect_err("malformed gzip must still be rejected");
        let rejection = replay_gunzip_rejection(&HeaderMap::new(), b"not gzip at all", &error);
        assert_eq!(rejection.status, StatusCode::BAD_REQUEST);
        assert!(
            rejection
                .message
                .starts_with("failed to gunzip replay chunk: "),
            "message must keep the stable fingerprint prefix, got {:?}",
            rejection.message
        );
        // Never a gzip stream: a caller-side rejection, no telemetry lost.
        assert_eq!(rejection.error_kind(), "malformed_body");
        assert_eq!(
            otel_status_for_rejection(rejection.status.as_u16(), rejection.error_kind()),
            "Ok"
        );

        // The crawler signatures seen in production: a valid zero-MTIME header
        // missing the `8b`, and a body that stops after the magic bytes.
        // Plus a right-magic header with an unknown compression method, and one
        // with a reserved flag bit set: neither is a stream deflate ever wrote.
        for body in [
            &b"\x1f\x08\x00\x00\x00\x00\x00\x00\x03\xec\xbd\x89\x28\x2b\x1c\x39\x00\x00\x00\x00"[..],
            &b"\x1f\x8b\x08"[..],
            &b"\x1f\x8b\x07\x00\x00\x00\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"[..],
            &b"\x1f\x8b\x08\x80\x00\x00\x00\x00\x00\x03\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"[..],
        ] {
            let error = decompressed_len(body).expect_err("crawler body must be rejected");
            let rejection = replay_gunzip_rejection(&HeaderMap::new(), body, &error);
            assert_eq!(rejection.error_kind(), "malformed_body", "{:?}", body);
        }

        // A real stream cut short is a recording chunk we lost: still an `Error`.
        use std::io::Write as _;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&vec![b'x'; 4096]).unwrap();
        let gzipped = encoder.finish().unwrap();
        let truncated = &gzipped[..gzipped.len() / 2];
        let error = decompressed_len(truncated).expect_err("truncated gzip must be rejected");
        let rejection = replay_gunzip_rejection(&HeaderMap::new(), truncated, &error);
        assert_eq!(rejection.error_kind(), "bad_request");
        assert_eq!(
            otel_status_for_rejection(rejection.status.as_u16(), rejection.error_kind()),
            "Error"
        );
    }

    #[tokio::test]
    async fn unresolvable_clickhouse_target_is_only_looked_up_once_per_ttl() {
        // The export retry loop calls this on every attempt of every batch, and a
        // `None` used to be the one outcome nothing cached — so an org with no
        // target row (or one stamped with a schema revision this binary predates)
        // drove `INGEST_EXPORT_MAX_ATTEMPTS` Postgres queries per batch, against
        // the same 8-connection pool the accept path resolves ingest keys
        // through.
        let store = Arc::new(FakeKeyStore::default());
        let resolver =
            ClickHouseTargetResolver::new(Arc::clone(&store) as Arc<dyn KeyStore>, None, 16);

        for _ in 0..20 {
            assert!(resolver
                .resolve_clickhouse_target("org_missing")
                .await
                .unwrap()
                .is_none());
        }
        assert_eq!(
            store.target_fetches.load(Ordering::Relaxed),
            1,
            "a missing target must be remembered, not re-queried on every attempt"
        );

        // A row stamped with a revision this binary refuses — here the legacy
        // content-hash shape, which parses to -1 — is equally unresolvable, and
        // equally pointless to re-query.
        store.insert_clickhouse_target(
            "org_legacy_revision",
            ClickHouseTargetRow {
                ch_url: "https://ch.example.com".to_owned(),
                ch_user: "ingest".to_owned(),
                ch_password_ciphertext: None,
                ch_password_iv: None,
                ch_password_tag: None,
                ch_database: "maple".to_owned(),
                schema_version: "2967fa9b".to_owned(),
            },
        );
        for _ in 0..20 {
            assert!(resolver
                .resolve_clickhouse_target("org_legacy_revision")
                .await
                .unwrap()
                .is_none());
        }
        assert_eq!(
            store.target_fetches.load(Ordering::Relaxed),
            2,
            "a refused schema revision must be remembered too"
        );
    }

    #[tokio::test]
    async fn request_timeout_sheds_a_stalled_request_as_a_retryable_503() {
        // The condition this exists for: a handler that neither fails nor
        // returns. Before the deadline the request simply sat there, so the
        // stall showed up as p95 in the tens of seconds with a per-route error
        // rate of zero — a hung request is not a failed one, and nothing on the
        // accept path was counting the difference.
        // A parameterised route, so the middleware's `MatchedPath` lookup is
        // exercised on the shape that would otherwise put one metric label on
        // every connector id.
        let app = Router::new()
            .route(
                "/v1/logpush/cloudflare/http_requests/{connector_id}",
                post(|| async {
                    std::future::pending::<()>().await;
                    StatusCode::OK
                }),
            )
            .layer(axum::middleware::from_fn_with_state(
                Duration::from_millis(50),
                request_timeout_middleware,
            ));

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let response = Client::new()
            .post(format!(
                "http://{addr}/v1/logpush/cloudflare/http_requests/conn_abc123"
            ))
            .body("x")
            .send()
            .await
            .expect("the gateway must answer rather than hang");

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        // Retry-After and a retryable tag are the difference between a client
        // that backs off and one that hammers a saturated gateway.
        assert_eq!(
            response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|value| value.to_str().ok()),
            Some("5")
        );
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["error"]["_tag"], "@maple/ingest/RequestTimeout");
        assert_eq!(body["error"]["retryable"], true);
    }

    #[test]
    fn replay_gunzip_rejection_keeps_body_bytes_out_of_the_message() {
        // The message is the error fingerprint. Diagnostics (hex prefix,
        // content-type) go on the span so one cause stays one issue.
        let error = decompressed_len(b"[{\"type\":4}]").expect_err("json is not gzip");
        let mut headers = HeaderMap::new();
        headers.insert("content-type", "application/octet-stream".parse().unwrap());
        let rejection = replay_gunzip_rejection(&headers, b"[{\"type\":4}]", &error);
        assert!(!rejection.message.contains("5b7b"), "{}", rejection.message);
        assert!(
            !rejection.message.contains("octet-stream"),
            "{}",
            rejection.message
        );
        assert_eq!(hex_prefix(b"\x1f\x8b\x08\x00", 16), "1f8b0800");
        assert_eq!(hex_prefix(b"[{", 1), "5b");
        assert_eq!(truncate_chars("héllo", 2), "hé");
        assert_eq!(truncate_chars("ab", 5), "ab");
    }

    #[tokio::test]
    async fn resolve_ingest_key_returns_self_managed_false_when_no_settings_row() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_shared",
            KeyRow {
                org_id: "org_shared".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );

        let resolved = make_resolver(store)
            .resolve_ingest_key("maple_sk_test_shared")
            .await
            .expect("resolve should succeed")
            .expect("key should be found");

        assert_eq!(resolved.org_id, "org_shared");
        assert!(!resolved.self_managed);
        assert!(!resolved.clickhouse_ready);
    }

    #[tokio::test]
    async fn resolve_ingest_key_returns_self_managed_true_when_active_settings_row() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_byo",
            KeyRow {
                org_id: "org_byo".to_owned(),
                self_managed: true,
                clickhouse_ready: true,
            },
        );

        let resolved = make_resolver(store)
            .resolve_ingest_key("maple_sk_test_byo")
            .await
            .expect("resolve should succeed")
            .expect("key should be found");

        assert_eq!(resolved.org_id, "org_byo");
        assert!(resolved.self_managed);
        assert!(resolved.clickhouse_ready);
    }

    #[tokio::test]
    async fn resolve_ingest_key_keeps_stale_schema_on_managed_native_path() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_stale_schema",
            KeyRow {
                org_id: "org_stale".to_owned(),
                self_managed: true,
                clickhouse_ready: false,
            },
        );

        let resolved = make_resolver(store)
            .resolve_ingest_key("maple_sk_test_stale_schema")
            .await
            .expect("resolve should succeed")
            .expect("key should be found");

        assert!(resolved.self_managed);
        assert!(!resolved.clickhouse_ready);
        assert_eq!(
            native_destination_for(&resolved),
            ExportDestination::Tinybird
        );
    }

    #[tokio::test]
    async fn resolve_ingest_key_refreshes_routing_before_auth_cache_expires() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_becomes_ready",
            KeyRow {
                org_id: "org_transition".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );

        let resolver = make_resolver_with_routing_ttl(Arc::clone(&store), Duration::from_millis(5));
        let first = resolver
            .resolve_ingest_key("maple_sk_test_becomes_ready")
            .await
            .expect("resolve should succeed")
            .expect("key should be found");
        assert!(!first.clickhouse_ready);
        assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);

        store.set_org_routing(
            "org_transition",
            OrgRouting {
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        tokio::time::sleep(Duration::from_millis(10)).await;

        let second = resolver
            .resolve_ingest_key("maple_sk_test_becomes_ready")
            .await
            .expect("resolve should succeed")
            .expect("key should be found");
        assert!(second.self_managed);
        assert!(second.clickhouse_ready);
        assert_eq!(
            native_destination_for(&second),
            ExportDestination::ClickHouse
        );
        assert_eq!(
            store.ingest_key_fetches.load(Ordering::Relaxed),
            1,
            "auth identity should stay cached while routing refreshes"
        );
        assert_eq!(store.routing_fetches.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn resolve_ingest_key_serves_last_known_routing_when_refresh_fails() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_d1_blip",
            KeyRow {
                org_id: "org_d1_blip".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );

        let resolver = make_resolver_with_routing_ttl(Arc::clone(&store), Duration::from_millis(5));
        let first = resolver
            .resolve_ingest_key("maple_sk_test_d1_blip")
            .await
            .expect("initial resolve should succeed")
            .expect("key should be found");
        assert!(!first.clickhouse_ready);

        store.set_org_routing(
            "org_d1_blip",
            OrgRouting {
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        tokio::time::sleep(Duration::from_millis(10)).await;

        let ready = resolver
            .resolve_ingest_key("maple_sk_test_d1_blip")
            .await
            .expect("routing refresh should succeed")
            .expect("key should be found");
        assert!(ready.clickhouse_ready);

        store.routing_errors.store(true, Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(10)).await;

        let stale = resolver
            .resolve_ingest_key("maple_sk_test_d1_blip")
            .await
            .expect("warm key should not 503 when routing refresh fails")
            .expect("key should be found");
        assert!(
            stale.clickhouse_ready,
            "last-known ready routing should be served during a routing-store outage"
        );
        assert_eq!(
            store.ingest_key_fetches.load(Ordering::Relaxed),
            1,
            "auth identity should stay cached through the routing-store outage"
        );
        assert!(
            store.routing_fetches.load(Ordering::Relaxed) >= 2,
            "routing refresh should have been attempted before falling back to stale"
        );
    }

    #[tokio::test]
    async fn resolve_connector_refreshes_routing_before_auth_cache_expires() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_connector(
            "connector_ready_later",
            "secret-before-ready",
            ConnectorRow {
                org_id: "org_logpush_transition".to_owned(),
                service_name: "cloudflare/example.com".to_owned(),
                zone_name: "example.com".to_owned(),
                dataset: "http_requests".to_owned(),
                enabled: true,
                self_managed: false,
                clickhouse_ready: false,
                source: None,
                org_retention: RetentionOverrides::default(),
            },
        );
        let routing = make_routing_resolver(Arc::clone(&store), Duration::from_millis(5));
        let key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&store);
        let resolver = CloudflareConnectorResolver::new(
            key_store,
            "test-hmac-key".to_owned(),
            routing,
            Duration::from_mins(1),
        );

        let first = resolver
            .resolve_connector("connector_ready_later", "secret-before-ready")
            .await
            .expect("resolve should succeed")
            .expect("connector should be found");
        assert!(!first.clickhouse_ready);
        assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 1);

        store.set_org_routing(
            "org_logpush_transition",
            OrgRouting {
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        tokio::time::sleep(Duration::from_millis(10)).await;

        let second = resolver
            .resolve_connector("connector_ready_later", "secret-before-ready")
            .await
            .expect("resolve should succeed")
            .expect("connector should be found");
        assert!(second.self_managed);
        assert!(second.clickhouse_ready);
        assert_eq!(
            store.connector_fetches.load(Ordering::Relaxed),
            1,
            "connector identity should stay cached while routing refreshes"
        );
        assert_eq!(store.routing_fetches.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn cloudflare_resolver_caches_negative_lookups_and_throttles_health_writes() {
        let store = Arc::new(FakeKeyStore::default());
        let routing = make_routing_resolver(Arc::clone(&store), Duration::from_secs(60));
        let key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&store);
        let resolver = CloudflareConnectorResolver::new(
            key_store,
            "test-hmac-key".to_owned(),
            routing,
            Duration::from_mins(1),
        );

        assert!(resolver
            .resolve_connector("missing_conn", "bad-secret")
            .await
            .unwrap()
            .is_none());
        assert!(resolver
            .resolve_connector("missing_conn", "bad-secret")
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            store.connector_fetches.load(Ordering::Relaxed),
            1,
            "repeated misses for the same (connector, secret) must hit negative_cache"
        );

        resolver.record_success("conn_1").await;
        resolver.record_success("conn_1").await;
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 1);

        resolver.record_failure("conn_1", "bad payload").await;
        resolver.record_failure("conn_1", "bad payload").await;
        assert_eq!(store.connector_failures.lock().unwrap().len(), 1);

        // Recording a failure invalidates the success throttle so recovery clears last_error promptly.
        resolver.record_success("conn_1").await;
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 2);

        // Alternating failures/successes stay bounded to at most 1 failure and 2 successes per interval.
        resolver.record_failure("conn_1", "bad payload").await;
        resolver.record_success("conn_1").await;
        assert_eq!(store.connector_failures.lock().unwrap().len(), 1);
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn postgres_key_store_builds_pool_with_timeouts() {
        let store = PostgresKeyStore::new("postgres://user:pass@127.0.0.1:5432/maple", false);
        assert!(
            store.is_ok(),
            "deadpool pool with timeouts must build cleanly with Tokio1 runtime: {:?}",
            store.err()
        );
    }

    #[tokio::test]
    async fn product_events_sheds_when_decode_memory_is_exhausted() {
        let queue_dir = unique_main_test_dir("product-events-busy");
        let mut state = replay_blob_test_state(
            "maple_sk_events_decode_busy",
            "org_events_busy",
            queue_dir.clone(),
        )
        .await;
        state.decode_memory = DecodeMemory::new(64 * 1024);
        let mut hold = state.decode_memory.reservation();
        assert!(hold.try_add(state.decode_memory.total_bytes()));

        let err = handle_product_events_inner(
            &state,
            &bearer_headers("maple_sk_events_decode_busy"),
            Bytes::from_static(br#"{"name":"signup","source":"backend"}"#),
        )
        .await
        .expect_err("saturated decode memory must shed /v1/events with 503");
        assert_eq!(err.status, StatusCode::SERVICE_UNAVAILABLE);
        drop(hold);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        drop(std::fs::remove_dir_all(queue_dir));
    }

    const GCP_LOG_ENTRY: &str = r#"{
        "logName": "projects/my-project/logs/run.googleapis.com%2Fstdout",
        "insertId": "insert-1",
        "timestamp": "2025-03-07T12:34:56.123456789Z",
        "severity": "WARNING",
        "textPayload": "cache miss",
        "resource": {
            "type": "cloud_run_revision",
            "labels": {
                "project_id": "my-project",
                "service_name": "checkout",
                "revision_name": "checkout-00042-abc",
                "location": "europe-west4"
            }
        }
    }"#;

    async fn spawn_fake_clickhouse() -> (
        String,
        tokio::sync::mpsc::UnboundedReceiver<FakeClickHouseImport>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .route("/", post(fake_clickhouse_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (url, rx)
    }

    /// One org with three connectors: `gcp_conn_1`, `gcp_conn_off` whose log
    /// forwarding is turned off, both set up by an earlier script that put the
    /// secret in the push URL, and `GCP_SIGNED_CONNECTOR`, set up with
    /// Terraform and never reported on, whose pushes Pub/Sub signs.
    async fn gcp_logpush_state(
        name: &str,
        clickhouse_url: &str,
    ) -> (Arc<AppState>, Arc<FakeKeyStore>, PathBuf) {
        let queue_dir = unique_main_test_dir(name);
        let store = Arc::new(FakeKeyStore::default());
        for (connector_id, secret, logs_enabled, applied_logs_enabled) in [
            ("gcp_conn_1", "gcp-secret", true, Some(true)),
            ("gcp_conn_off", "gcp-secret-off", false, Some(true)),
            (GCP_SIGNED_CONNECTOR, "gcp-secret-signed", true, None),
        ] {
            store.insert_gcp_connector(
                connector_id,
                secret,
                GcpConnectorRow {
                    org_id: "org_gcp".to_owned(),
                    project_id: "acme-host".to_owned(),
                    logs_enabled,
                    applied_logs_enabled,
                    self_managed: true,
                    clickhouse_ready: true,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
        }
        store.insert_clickhouse_target(
            "org_gcp",
            ClickHouseTargetRow {
                ch_url: clickhouse_url.to_owned(),
                ch_user: "ingest".to_owned(),
                ch_password_ciphertext: None,
                ch_password_iv: None,
                ch_password_tag: None,
                ch_database: "maple".to_owned(),
                schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
            },
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_mins(1),
        )
        .await;
        (Arc::new(state), store, queue_dir)
    }

    async fn gcp_push(
        state: &Arc<AppState>,
        connector_id: &str,
        secret: Option<&str>,
        body: &'static str,
    ) -> Response {
        handle_gcp_logpush(
            State(Arc::clone(state)),
            Path(connector_id.to_owned()),
            Query(LogpushQuery {
                secret: secret.map(str::to_owned),
            }),
            HeaderMap::new(),
            axum::body::Body::from(Bytes::from_static(body.as_bytes())),
        )
        .await
    }

    const GCP_SIGNED_CONNECTOR: &str = "0a1b2c3d-4e5f-4071-8293-a4b5c6d7e8f9";
    const GCP_SIGNED_ACCOUNT: &str =
        "maple-push-0a1b2c3d4e5f4071829@acme-host.iam.gserviceaccount.com";
    const GCP_PUSH_TEST_KEY: &[u8] = include_bytes!("testdata/gcp-push-test-key.pk8");
    const GCP_PUSH_TEST_KEY_N: &str = include_str!("testdata/gcp-push-test-key.n");

    fn gcp_push_test_keys() -> maple_ingest::gcp_push_auth::Keys {
        maple_ingest::gcp_push_auth::Keys::from([(
            "key-1".to_owned(),
            maple_ingest::gcp_push_auth::RsaKey {
                n: URL_SAFE_NO_PAD.decode(GCP_PUSH_TEST_KEY_N.trim()).unwrap(),
                e: vec![1, 0, 1],
            },
        )])
    }

    /// An ID token as Pub/Sub signs it for a push subscription's account.
    fn gcp_push_token(email: &str, audience: &str) -> String {
        use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
        let now = current_time_millis() / 1000;
        let encode = |value: serde_json::Value| URL_SAFE_NO_PAD.encode(value.to_string());
        let signed = format!(
            "{}.{}",
            encode(serde_json::json!({ "alg": "RS256", "kid": "key-1", "typ": "JWT" })),
            encode(serde_json::json!({
                "iss": "https://accounts.google.com",
                "aud": audience,
                "iat": now,
                "exp": now + 3600,
                "email": email,
                "email_verified": true,
            })),
        );
        let pair = RsaKeyPair::from_pkcs8(GCP_PUSH_TEST_KEY).unwrap();
        let mut signature = vec![0; pair.public().modulus_len()];
        pair.sign(
            &RSA_PKCS1_SHA256,
            &ring::rand::SystemRandom::new(),
            signed.as_bytes(),
            &mut signature,
        )
        .unwrap();
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
    }

    async fn gcp_signed_push(
        state: &Arc<AppState>,
        connector_id: &str,
        token: &str,
        body: &'static str,
    ) -> Response {
        let mut headers = HeaderMap::new();
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        handle_gcp_logpush(
            State(Arc::clone(state)),
            Path(connector_id.to_owned()),
            Query(LogpushQuery { secret: None }),
            headers,
            axum::body::Body::from(Bytes::from_static(body.as_bytes())),
        )
        .await
    }

    #[tokio::test]
    async fn gcp_logpush_accepts_a_push_signed_as_the_connectors_push_account() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-signed", &ch_url).await;
        let token = gcp_push_token(
            GCP_SIGNED_ACCOUNT,
            &format!("https://ingest.test/v1/logpush/gcp/{GCP_SIGNED_CONNECTOR}"),
        );

        for _ in 0..2 {
            let response =
                gcp_signed_push(&state, GCP_SIGNED_CONNECTOR, &token, GCP_LOG_ENTRY).await;
            assert_eq!(response.status(), StatusCode::OK);
            tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
                .await
                .expect("the entry is stored")
                .expect("fake ClickHouse is running");
        }
        // Nothing reported on it before: the first push proves log forwarding
        // is set up, and only the first records it.
        assert_eq!(
            *store.gcp_setup_reports.lock().unwrap(),
            [(
                GCP_SIGNED_CONNECTOR.to_owned(),
                gcp_logging::SetupReport {
                    logs: Some(true),
                    metrics: None
                }
            )]
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_refuses_a_token_for_another_account_or_connector() {
        let (state, store, queue_dir) =
            gcp_logpush_state("gcp-logpush-signed-refused", "http://127.0.0.1:1").await;
        let audience = format!("https://ingest.test/v1/logpush/gcp/{GCP_SIGNED_CONNECTOR}");

        for (case, connector_id, token) in [
            (
                "the same name in another project",
                GCP_SIGNED_CONNECTOR,
                gcp_push_token(
                    "maple-push-0a1b2c3d4e5f4071829@attacker.iam.gserviceaccount.com",
                    &audience,
                ),
            ),
            (
                "a token for another connector's endpoint",
                GCP_SIGNED_CONNECTOR,
                gcp_push_token(
                    GCP_SIGNED_ACCOUNT,
                    "https://ingest.test/v1/logpush/gcp/gcp_conn_1",
                ),
            ),
            (
                "another connector's endpoint with this token",
                "gcp_conn_1",
                gcp_push_token(GCP_SIGNED_ACCOUNT, &audience),
            ),
            (
                "not a token",
                GCP_SIGNED_CONNECTOR,
                "gcp-secret-signed".to_owned(),
            ),
        ] {
            let response = gcp_signed_push(&state, connector_id, &token, GCP_LOG_ENTRY).await;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{case}");
        }
        assert!(store.gcp_setup_reports.lock().unwrap().is_empty());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    const AWS_CONNECTION: &str = "6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e5f";
    const AWS_STREAM_SECRET: &str = "aws-stream-secret";

    async fn aws_firehose_state(
        name: &str,
        clickhouse_url: &str,
        max_decoded_body_bytes: usize,
    ) -> (Arc<AppState>, Arc<FakeKeyStore>, PathBuf) {
        let queue_dir = unique_main_test_dir(name);
        let store = Arc::new(FakeKeyStore::default());
        store.insert_aws_connection(
            AWS_CONNECTION,
            AWS_STREAM_SECRET,
            AwsConnectionRow {
                org_id: "org_aws".to_owned(),
                self_managed: true,
                clickhouse_ready: true,
                source: None,
                org_retention: RetentionOverrides::default(),
            },
        );
        store.insert_clickhouse_target(
            "org_aws",
            ClickHouseTargetRow {
                ch_url: clickhouse_url.to_owned(),
                ch_user: "ingest".to_owned(),
                ch_password_ciphertext: None,
                ch_password_iv: None,
                ch_password_tag: None,
                ch_database: "maple".to_owned(),
                schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
            },
        );
        let mut state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_mins(1),
        )
        .await;
        state.config.max_decoded_body_bytes = max_decoded_body_bytes;
        (Arc::new(state), store, queue_dir)
    }

    /// One `AWS/ECS` `CPUUtilization` point as a CloudWatch metric stream writes it.
    fn cloudwatch_cpu_request() -> ExportMetricsServiceRequest {
        use opentelemetry_proto::tonic::common::v1::KeyValueList;
        use opentelemetry_proto::tonic::metrics::v1::{
            metric, summary_data_point::ValueAtQuantile, Metric, ResourceMetrics, ScopeMetrics,
            Summary, SummaryDataPoint,
        };
        let string = |key: &str, value: &str| KeyValue {
            key: key.to_owned(),
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(value.to_owned())),
            }),
            ..Default::default()
        };
        let point = SummaryDataPoint {
            attributes: vec![
                string("Namespace", "AWS/ECS"),
                string("MetricName", "CPUUtilization"),
                KeyValue {
                    key: "Dimensions".to_owned(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::KvlistValue(KeyValueList {
                            values: vec![
                                string("ClusterName", "prod"),
                                string("ServiceName", "checkout"),
                            ],
                        })),
                    }),
                    ..Default::default()
                },
            ],
            start_time_unix_nano: 1_800_000_000_000_000_000,
            time_unix_nano: 1_800_000_060_000_000_000,
            count: 4,
            sum: 100.0,
            quantile_values: vec![
                ValueAtQuantile {
                    quantile: 0.0,
                    value: 10.0,
                },
                ValueAtQuantile {
                    quantile: 1.0,
                    value: 40.0,
                },
            ],
            flags: 0,
        };
        ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource: Some(Resource {
                    attributes: vec![
                        string("cloud.provider", "aws"),
                        string("cloud.account.id", "123456789012"),
                        string("cloud.region", "us-east-1"),
                    ],
                    ..Default::default()
                }),
                scope_metrics: vec![ScopeMetrics {
                    scope: None,
                    metrics: vec![Metric {
                        name: "amazonaws.com/AWS/ECS/CPUUtilization".to_owned(),
                        unit: "Percent".to_owned(),
                        data: Some(metric::Data::Summary(Summary {
                            data_points: vec![point],
                        })),
                        ..Default::default()
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        }
    }

    /// A Firehose delivery whose one record holds two length-delimited requests.
    fn firehose_body(records: &[&str]) -> String {
        let records: Vec<JsonValue> = records
            .iter()
            .map(|data| serde_json::json!({ "data": data }))
            .collect();
        serde_json::json!({
            "requestId": "body-request-id",
            "timestamp": 1_800_000_000_000_i64,
            "records": records,
        })
        .to_string()
    }

    fn cloudwatch_record() -> String {
        let mut data = cloudwatch_cpu_request().encode_length_delimited_to_vec();
        data.extend(cloudwatch_cpu_request().encode_length_delimited_to_vec());
        STANDARD.encode(data)
    }

    async fn aws_deliver(
        state: &Arc<AppState>,
        connection_id: &str,
        secret: Option<&str>,
        body: Bytes,
        gzip: bool,
    ) -> (StatusCode, JsonValue) {
        let mut headers = HeaderMap::new();
        headers.insert(
            FIREHOSE_REQUEST_ID_HEADER,
            HeaderValue::from_static("header-request-id"),
        );
        if let Some(secret) = secret {
            headers.insert(
                FIREHOSE_ACCESS_KEY_HEADER,
                HeaderValue::from_str(secret).unwrap(),
            );
        }
        if gzip {
            headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        let response = handle_aws_firehose(
            State(Arc::clone(state)),
            Path(connection_id.to_owned()),
            headers,
            axum::body::Body::from(body),
        )
        .await;
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn aws_firehose_rejects_bad_credentials_without_a_lookup_for_malformed_ids() {
        let (state, store, queue_dir) =
            aws_firehose_state("aws-firehose-auth", "http://127.0.0.1:1", 8 * 1024 * 1024).await;
        let body = || Bytes::from(firehose_body(&[]));

        for (case, connection_id) in [
            ("uppercase uuid", "6F1C2B9E-1D3A-4C5B-9E8F-0A1B2C3D4E5F"),
            ("not a uuid", "aws_conn_1"),
            ("path-like", "../6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e"),
        ] {
            let (status, response) = aws_deliver(
                &state,
                connection_id,
                Some(AWS_STREAM_SECRET),
                body(),
                false,
            )
            .await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{case}");
            assert_eq!(response["requestId"], "header-request-id", "{case}");
            assert!(response["errorMessage"].is_string(), "{case}");
        }
        assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 0);

        for (case, secret) in [("missing key", None), ("wrong key", Some("wrong-secret"))] {
            let (status, _) = aws_deliver(&state, AWS_CONNECTION, secret, body(), false).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{case}");
        }
        let (status, _) = aws_deliver(
            &state,
            "00000000-0000-4000-8000-000000000000",
            Some(AWS_STREAM_SECRET),
            body(),
            false,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(store.aws_stream_health.lock().unwrap().is_empty());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn aws_firehose_stores_a_gzipped_metric_stream_and_acks_an_unreadable_record() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, store, queue_dir) =
            aws_firehose_state("aws-firehose-accept", &ch_url, 8 * 1024 * 1024).await;

        let body = gzip_bytes(&firehose_body(&[
            &cloudwatch_record(),
            &cloudwatch_record(),
        ]));
        let (status, response) =
            aws_deliver(&state, AWS_CONNECTION, Some(AWS_STREAM_SECRET), body, true).await;
        assert_eq!(status, StatusCode::OK, "{response}");
        assert_eq!(response["requestId"], "body-request-id");
        assert!(response["timestamp"].is_i64());
        assert!(response.get("errorMessage").is_none());

        let mut stored = Vec::new();
        while let Ok(Some(import)) =
            tokio::time::timeout(Duration::from_secs(2), ch_rx.recv()).await
        {
            stored.push(import);
            if stored.len() == 2 {
                break;
            }
        }
        let gauges = stored
            .iter()
            .find(|import| import.query.starts_with("INSERT INTO metrics_gauge"))
            .expect("the average, min and max gauges should be stored");
        assert!(
            gauges.body.contains("aws.ecs.cpu_utilization.max"),
            "{}",
            gauges.body
        );
        assert!(gauges.body.contains("checkout"), "{}", gauges.body);
        let sums = stored
            .iter()
            .find(|import| import.query.starts_with("INSERT INTO metrics_sum"))
            .expect("the sum and count should be stored");
        assert!(
            sums.body.contains("aws.ecs.cpu_utilization.count"),
            "{}",
            sums.body
        );
        assert_eq!(
            *store.aws_stream_health.lock().unwrap(),
            [(AWS_CONNECTION.to_owned(), None)]
        );

        // Bad base64 never decodes, so it is acked rather than retried by Firehose.
        // Sent twice: the `stream_last_error` write is throttled to one.
        for _ in 0..2 {
            let (status, _) = aws_deliver(
                &state,
                AWS_CONNECTION,
                Some(AWS_STREAM_SECRET),
                Bytes::from(firehose_body(&["!!not base64!!"])),
                false,
            )
            .await;
            assert_eq!(status, StatusCode::OK);
        }
        assert_eq!(
            *store.aws_stream_health.lock().unwrap(),
            [
                (AWS_CONNECTION.to_owned(), None),
                (
                    AWS_CONNECTION.to_owned(),
                    Some(aws_metric_stream::UNREADABLE_DELIVERY.to_owned())
                ),
            ]
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
                .await
                .is_err(),
            "an unreadable record must not be stored"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn aws_firehose_refuses_a_delivery_that_decodes_past_the_limit() {
        let (state, store, queue_dir) =
            aws_firehose_state("aws-firehose-too-large", "http://127.0.0.1:1", 64).await;

        let (status, response) = aws_deliver(
            &state,
            AWS_CONNECTION,
            Some(AWS_STREAM_SECRET),
            Bytes::from(firehose_body(&[&cloudwatch_record()])),
            false,
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(response["errorMessage"].is_string());
        assert_eq!(
            *store.aws_stream_health.lock().unwrap(),
            [(
                AWS_CONNECTION.to_owned(),
                Some(aws_metric_stream::DELIVERY_TOO_LARGE.to_owned())
            )]
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_rejects_bad_credentials() {
        let (state, _store, queue_dir) =
            gcp_logpush_state("gcp-logpush-auth", "http://127.0.0.1:1").await;

        for (case, connector_id, secret) in [
            ("missing secret", "gcp_conn_1", None),
            ("wrong secret", "gcp_conn_1", Some("wrong-secret")),
            ("unknown connector", "gcp_conn_unknown", Some("gcp-secret")),
            ("malformed id", "not/a connector id", Some("gcp-secret")),
        ] {
            let response = gcp_push(&state, connector_id, secret, GCP_LOG_ENTRY).await;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{case}");
        }

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_stores_a_log_entry_and_acks_a_poison_payload() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-accept", &ch_url).await;

        let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
        assert_eq!(accepted.status(), StatusCode::OK);
        let stored = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("the entry should reach the org's ClickHouse")
            .expect("ClickHouse channel should stay open");
        assert!(stored.query.starts_with("INSERT INTO logs"));
        assert!(stored.body.contains("cache miss"), "{}", stored.body);
        assert!(
            stored.body.contains(r#""service_name":"checkout""#),
            "{}",
            stored.body
        );
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 1);
        assert!(store.connector_failures.lock().unwrap().is_empty());

        // The wrapped Pub/Sub envelope can never parse, and Pub/Sub redelivers
        // anything but an ack, so it is acked. Sent twice: the connector's
        // `last_error` write is throttled to one.
        for _ in 0..2 {
            let poison = gcp_push(
                &state,
                "gcp_conn_1",
                Some("gcp-secret"),
                r#"{"message":{"data":"e30=","messageId":"1"},"subscription":"s"}"#,
            )
            .await;
            assert_eq!(poison.status(), StatusCode::OK);
        }
        assert_eq!(
            *store.connector_failures.lock().unwrap(),
            [(
                GCP_CONNECTORS_TABLE,
                gcp_logging::NOT_A_LOG_ENTRY.to_owned()
            )]
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
                .await
                .is_err(),
            "a poison payload must not be stored"
        );

        // The next accepted entry is recorded at once and clears the error,
        // although a success was already written within the interval.
        let again = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
        assert_eq!(again.status(), StatusCode::OK);
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 2);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    const GCP_AUDIT_ENTRY: &str = r#"{"logName":"projects/acme-prod/logs/cloudaudit.googleapis.com%2Factivity","insertId":"abc123","timestamp":"2026-10-09T10:00:00Z","resource":{"type":"service_account","labels":{"project_id":"acme-prod"}},"protoPayload":{"serviceName":"iam.googleapis.com","methodName":"google.iam.admin.v1.CreateServiceAccountKey","authenticationInfo":{"principalEmail":"ada@acme.test"}}}"#;

    // An Admin Activity entry names a person and what they changed. It goes to
    // the audit trail, which only admins read, and never to the org's logs.
    #[tokio::test]
    async fn gcp_logpush_stores_an_audit_entry_in_the_audit_trail_and_not_as_a_log() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (mut state, store, queue_dir) = gcp_logpush_state("gcp-logpush-audit", &ch_url).await;
        let mut imports = store_audit_trail(
            Arc::get_mut(&mut state).expect("the state is not shared yet"),
            &queue_dir,
        )
        .await;

        let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_AUDIT_ENTRY).await;

        assert_eq!(accepted.status(), StatusCode::OK);
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 1);
        let (datasource, rows) = tokio::time::timeout(Duration::from_secs(2), imports.recv())
            .await
            .expect("the entry should reach Tinybird")
            .expect("the Tinybird channel should stay open");
        assert_eq!(datasource, "audit_trail_events");
        let row: serde_json::Value = serde_json::from_str(rows.trim()).expect("one NDJSON row");
        assert_eq!(
            (
                row["OrgId"].as_str(),
                row["ProviderEventId"].as_str(),
                row["ActorEmail"].as_str()
            ),
            (Some("org_gcp"), Some("abc123"), Some("ada@acme.test"))
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(200), ch_rx.recv())
                .await
                .is_err(),
            "an audit entry must not be written to the org's logs"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    // A gateway that only forwards has no audit trail table, and one where the
    // trail is not turned on does not write to it: there the entry stays a log.
    #[tokio::test]
    async fn gcp_logpush_keeps_an_audit_entry_as_a_log_where_the_gateway_only_forwards() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, _store, queue_dir) = gcp_logpush_state("gcp-logpush-audit-fwd", &ch_url).await;

        let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_AUDIT_ENTRY).await;

        assert_eq!(accepted.status(), StatusCode::OK);
        let stored = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("the entry should reach the org's ClickHouse")
            .expect("ClickHouse channel should stay open");
        assert!(stored.query.starts_with("INSERT INTO logs"));
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_acks_an_entry_past_the_rule_scan_budget() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (mut state, store, queue_dir) = gcp_logpush_state("gcp-logpush-scan", &ch_url).await;
        store.set_ingest_rules("org_gcp", &[mask_emails_rule()]);
        Arc::get_mut(&mut state).expect("the state is not shared yet").ingest_rule_resolver =
            IngestRuleResolver::new(Arc::<FakeKeyStore>::clone(&store), true, Duration::from_secs(30), 16)
                .with_scan_budget(1);

        // Redelivery would be refused the same way, so it is acked, and nothing is stored.
        let refused = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
        assert_eq!(refused.status(), StatusCode::OK);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
                .await
                .is_err(),
            "an unscanned entry must not be stored"
        );
        assert_eq!(
            *store.connector_failures.lock().unwrap(),
            [(GCP_CONNECTORS_TABLE, gcp_logging::RULES_SCAN_BUDGET.to_owned())]
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_acks_and_drops_while_log_forwarding_is_off() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-off", &ch_url).await;

        // Acked: a non-2xx would have Pub/Sub redeliver the entry for the
        // subscription's whole retention.
        let dropped = gcp_push(
            &state,
            "gcp_conn_off",
            Some("gcp-secret-off"),
            GCP_LOG_ENTRY,
        )
        .await;
        assert_eq!(dropped.status(), StatusCode::OK);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
                .await
                .is_err(),
            "nothing may be stored while log forwarding is off"
        );
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);
        assert!(store.connector_failures.lock().unwrap().is_empty());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_records_a_setup_report_and_stores_nothing() {
        const LOGS_ON: &str = r#"{"logName":"projects/p/logs/maple-setup","timestamp":"2026-10-09T10:00:00Z","jsonPayload":{"logs":true}}"#;
        const LOGS_OFF: &str = r#"{"logName":"projects/p/logs/maple-setup","timestamp":"2026-10-09T10:00:00Z","jsonPayload":{"logs":false,"metrics":true}}"#;
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-report", &ch_url).await;

        // Through the topic of a connector that forwards logs, and straight
        // from the script of one whose log forwarding is off.
        for (connector_id, secret, body) in [
            ("gcp_conn_1", "gcp-secret", LOGS_ON),
            ("gcp_conn_off", "gcp-secret-off", LOGS_OFF),
        ] {
            let response = gcp_push(&state, connector_id, Some(secret), body).await;
            assert_eq!(response.status(), StatusCode::OK, "{connector_id}");
        }
        // Another connector's secret reports for nobody.
        let forged = gcp_push(&state, "gcp_conn_off", Some("gcp-secret"), LOGS_ON).await;
        assert_eq!(forged.status(), StatusCode::UNAUTHORIZED);

        assert_eq!(
            *store.gcp_setup_reports.lock().unwrap(),
            [
                (
                    "gcp_conn_1".to_owned(),
                    gcp_logging::SetupReport {
                        logs: Some(true),
                        metrics: None
                    }
                ),
                (
                    "gcp_conn_off".to_owned(),
                    gcp_logging::SetupReport {
                        logs: Some(false),
                        metrics: Some(true)
                    }
                ),
            ]
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
                .await
                .is_err(),
            "a setup report must not be stored as a log"
        );
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);
        assert!(store.connector_failures.lock().unwrap().is_empty());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_refuses_pushes_over_the_org_gcp_in_flight_cap() {
        let (ch_url, _ch_rx) = spawn_fake_clickhouse().await;
        let (state, _store, queue_dir) = gcp_logpush_state("gcp-logpush-cap", &ch_url).await;

        // Every GCP slot of the org taken by pushes still in progress.
        let held: Vec<_> = (0..state.config.gcp_org_max_in_flight)
            .map(|_| state.gcp_inflight_limiter.try_acquire("org_gcp").unwrap())
            .collect();
        let refused = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        // The org's other ingest keeps its own slots.
        assert!(state.org_inflight_limiter.try_acquire("org_gcp").is_some());

        drop(held);
        let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
        assert_eq!(accepted.status(), StatusCode::OK);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_refuses_setup_reports_past_the_window_limit() {
        const REPORT: &str = r#"{"logName":"projects/p/logs/maple-setup","timestamp":"2026-10-09T10:00:00Z","jsonPayload":{"logs":true}}"#;
        let (state, store, queue_dir) =
            gcp_logpush_state("gcp-logpush-report-limit", "http://127.0.0.1:1").await;

        for _ in 0..GCP_SETUP_REPORTS_PER_WINDOW {
            let response = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), REPORT).await;
            assert_eq!(response.status(), StatusCode::OK);
        }
        let refused = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), REPORT).await;
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        // The limit is per connector.
        let other = gcp_push(&state, "gcp_conn_off", Some("gcp-secret-off"), REPORT).await;
        assert_eq!(other.status(), StatusCode::OK);

        assert_eq!(
            store.gcp_setup_reports.lock().unwrap().len(),
            GCP_SETUP_REPORTS_PER_WINDOW as usize + 1
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Regression for the gateway going silent in its own traces: a global
    /// `warn` filter (the #581 default) discards every `info_span!` before the
    /// OTel layer sees it. The span filter must admit info spans; the log
    /// filter is the one allowed to drop info events — and only as a
    /// per-layer filter, never registry-wide.
    #[test]
    fn span_filter_admits_info_spans_that_the_log_filter_would_drop() {
        use tracing::callsite::{DefaultCallsite, Identifier};
        use tracing::field::FieldSet;
        use tracing::metadata::Kind;
        use tracing::{Level, Metadata, Subscriber};

        static SPAN_CALLSITE: DefaultCallsite = DefaultCallsite::new(&SPAN_META);
        static SPAN_META: Metadata<'static> = Metadata::new(
            "filter_probe_span",
            "maple_ingest::probe",
            Level::INFO,
            None,
            None,
            None,
            FieldSet::new(&[], Identifier(&SPAN_CALLSITE)),
            Kind::SPAN,
        );
        static EVENT_CALLSITE: DefaultCallsite = DefaultCallsite::new(&EVENT_META);
        static EVENT_META: Metadata<'static> = Metadata::new(
            "filter_probe_event",
            "maple_ingest::probe",
            Level::INFO,
            None,
            None,
            None,
            FieldSet::new(&[], Identifier(&EVENT_CALLSITE)),
            Kind::EVENT,
        );

        let span_filter = tracing_subscriber::registry()
            .with(tracing_subscriber::EnvFilter::new(SPAN_FILTER_DIRECTIVES));
        assert!(
            span_filter.enabled(&SPAN_META),
            "the registry-wide filter must let info spans reach the OTel layer"
        );

        let log_filter = tracing_subscriber::registry()
            .with(tracing_subscriber::EnvFilter::new(LOG_FILTER_DIRECTIVES));
        assert!(
            !log_filter.enabled(&EVENT_META),
            "hot-path info logs stay off by default"
        );
        assert!(
            !log_filter.enabled(&SPAN_META),
            "the log filter drops info spans too, which is why it must stay per-layer"
        );
    }

    /// Records `(thread, span name, parent span name)` for every span opened
    /// while it is installed, so a test can assert the shape of the trace rather
    /// than just that individual spans exist.
    ///
    /// Installed as the *global* default rather than a thread-local one: callsite
    /// interest is cached process-wide, so with a thread-local subscriber a
    /// sibling test reaching a span macro first caches `Interest::never` and the
    /// span silently never gets created for us. `set_global_default` rebuilds
    /// that cache. The cost is that concurrently-running tests land in the same
    /// capture, which is why every record is tagged with its thread.
    /// One opened span: the thread that opened it, its name, and its parent's
    /// name (`None` for a root).
    type CapturedSpan = (std::thread::ThreadId, String, Option<String>);

    #[derive(Clone, Default)]
    struct SpanTreeCapture {
        spans: Arc<std::sync::Mutex<Vec<CapturedSpan>>>,
    }

    static SPAN_TREE_CAPTURE: std::sync::OnceLock<SpanTreeCapture> = std::sync::OnceLock::new();

    /// Install the capture globally, once per test process.
    fn install_span_capture() -> &'static SpanTreeCapture {
        SPAN_TREE_CAPTURE.get_or_init(|| {
            let capture = SpanTreeCapture::default();
            tracing::subscriber::set_global_default(
                tracing_subscriber::registry().with(capture.clone()),
            )
            .expect("no other test may install a global subscriber");
            capture
        })
    }

    impl SpanTreeCapture {
        /// Scoped to the calling thread. `#[tokio::test]` uses a current-thread
        /// runtime, so the handler and the export worker it spawns both run here
        /// (and children inherit it), while other tests' spans are filtered out.
        #[expect(
            clippy::option_option,
            reason = "the two levels are distinct answers: the outer is whether the span was \
                      recorded at all, the inner is whether it had a parent"
        )]
        fn parent_of(&self, name: &str) -> Option<Option<String>> {
            let this_thread = std::thread::current().id();
            self.spans
                .lock()
                .unwrap()
                .iter()
                .find(|(thread, span, _)| *thread == this_thread && span == name)
                .map(|(_, _, parent)| parent.clone())
        }

        fn assert_child_of(&self, child: &str, parent: &str) {
            let observed = self
                .parent_of(child)
                .unwrap_or_else(|| panic!("span `{child}` was never created"));
            assert_eq!(
                observed.as_deref(),
                Some(parent),
                "span `{child}` should be a child of `{parent}`"
            );
        }
    }

    impl<S> tracing_subscriber::Layer<S> for SpanTreeCapture
    where
        S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
    {
        fn on_new_span(
            &self,
            _attrs: &tracing::span::Attributes<'_>,
            id: &tracing::Id,
            ctx: tracing_subscriber::layer::Context<'_, S>,
        ) {
            let Some(span) = ctx.span(id) else {
                return;
            };
            // A child keeps its parent's thread, so a test's tree stays together
            // across work moved to the blocking pool.
            let parent = span.parent();
            let thread = parent
                .as_ref()
                .and_then(|parent| parent.extensions().get::<std::thread::ThreadId>().copied())
                .unwrap_or_else(|| std::thread::current().id());
            span.extensions_mut().insert(thread);
            let parent = parent.map(|parent| parent.name().to_owned());
            self.spans
                .lock()
                .unwrap()
                .push((thread, span.name().to_owned(), parent));
        }
    }

    /// The whole point of the child spans: a single slow request must show *which*
    /// stage was slow. Without this the trace collapses to one server span and the
    /// per-stage histograms are the only signal, which cannot attribute an
    /// individual request.
    /// `PipelineError::is_server_fault` decides the stage span's status and
    /// `api_error_from_pipeline` the reply, which decides the server span's. A new
    /// variant that gets one right and the other wrong would mislabel error dashboards.
    #[test]
    fn pipeline_error_fault_split_matches_the_server_span() {
        for error in [
            PipelineError::Backpressure("lane full"),
            PipelineError::Throttled("org cap"),
            PipelineError::QueueUnavailable("wal io".to_owned()),
            PipelineError::Encode("bad row".to_owned()),
        ] {
            let reply = api_error_from_pipeline(&error);
            let status = reply.status.as_u16();
            let on_span = otel_status_for_rejection(status, process_error_kind(&reply));
            assert_eq!(
                on_span == "Error",
                error.is_server_fault(),
                "{} answers HTTP {status} with a span that is {on_span}",
                error.kind()
            );
            // Only a failure worth resending is a 5xx, which an exporter retries.
            assert_eq!(
                status >= 500,
                matches!(error, PipelineError::QueueUnavailable(_)),
                "{}",
                error.kind()
            );
        }
        // The exception: more than the queue holds is the caller's, and its data is lost.
        let too_large = PipelineError::TooLarge("more than the queue holds".to_owned());
        let reply = api_error_from_pipeline(&too_large);
        let on_span = otel_status_for_rejection(reply.status.as_u16(), process_error_kind(&reply));
        assert_eq!((on_span, too_large.is_server_fault()), ("Error", false));
    }

    /// `MAPLE_TEST` is a PUBLIC constant, so a sentinel export is
    /// attacker-authored: it must look successful and store nothing. The HTTP
    /// path discards in `handle_signal_inner`; this pins the gRPC twin, which
    /// used to run `process_decoded_payload` unconditionally.
    #[tokio::test]
    async fn sentinel_grpc_export_writes_nothing() {
        let (forward_tx, mut forward_rx) = tokio::sync::mpsc::unbounded_channel();
        let forward_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let forward_addr = forward_listener.local_addr().unwrap();
        let forward_app = Router::new()
            .route("/v1/logs", post(fake_forward_collector))
            .with_state(forward_tx);
        tokio::spawn(async move {
            axum::serve(forward_listener, forward_app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("grpc-sentinel");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_sentinel";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_sentinel".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            format!("http://{forward_addr}"),
            Duration::from_millis(5),
        )
        .await;

        let sentinel = resolve_grpc_ingest_key(&state, &bearer_headers("MAPLE_TEST"))
            .await
            .expect("the sentinel token authenticates");
        assert_eq!(sentinel.org_id, SENTINEL_ORG_ID);

        let payload = test_log_request("sentinel over grpc");
        let decoded_bytes = payload.encoded_len();
        accept_grpc_decoded(
            &state,
            Signal::Logs,
            DecodedPayload::Logs(payload),
            &sentinel,
            KeyAdmission::Ingest,
            Received::unbudgeted(decoded_bytes),
            &ClaimOutcome::default(),
            None,
        )
        .await
        .expect("a sentinel export must look successful to the client");

        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "the sentinel org must not write telemetry"
        );

        // The same harness with a real key, so the assertion above cannot pass
        // because nothing was ever wired up.
        let resolved = state
            .resolver
            .resolve_ingest_key(raw_key)
            .await
            .expect("resolution should not fail")
            .expect("the test key resolves");
        let real = test_log_request("real key over grpc");
        let real_bytes = real.encoded_len();
        accept_grpc_decoded(
            &state,
            Signal::Logs,
            DecodedPayload::Logs(real),
            &resolved,
            KeyAdmission::Ingest,
            Received::unbudgeted(real_bytes),
            &ClaimOutcome::default(),
            None,
        )
        .await
        .expect("a real export is accepted");
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("a real key forwards")
            .expect("forward channel should stay open");
        assert!(forwarded.body_len > 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A body no decoder accepts, so a billing refusal for it means the
    /// entitlement gate answered before any decoder saw it.
    const UNDECODABLE_BODY: &[u8] = b"neither gzip nor protobuf nor json";

    #[tokio::test]
    async fn otlp_gate_precedes_decode_and_admits_an_allowed_org() {
        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("otlp-gate");
        let store = Arc::new(FakeKeyStore::default());
        for (raw_key, org_id) in [
            ("maple_sk_test_otlp_denied", "org_otlp_denied"),
            ("maple_sk_test_otlp_allowed", "org_otlp_allowed"),
        ] {
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: org_id.to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
        }
        let state = with_autumn_denying(
            test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_millis(5),
            )
            .await,
            "org_otlp_denied",
        )
        .await;

        let mut headers = test_headers("maple_sk_test_otlp_denied");
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        let (error, error_kind) = handle_signal_inner(
            &state,
            &headers,
            Bytes::from_static(UNDECODABLE_BODY),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect_err("a denied org must be refused");
        assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(error_kind, "billing_limit");

        // The same gate lets an allowed org through to the collector, and its
        // own undecodable body is still the decoder's to refuse.
        let (response, item_count, org_id, _) = handle_signal_inner(
            &state,
            &test_headers("maple_sk_test_otlp_allowed"),
            Bytes::from(test_log_request("allowed").encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("an allowed org is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!((item_count, org_id.as_str()), (1, "org_otlp_allowed"));
        tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("an allowed export is forwarded")
            .expect("forward channel should stay open");

        let mut headers = test_headers("maple_sk_test_otlp_allowed");
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        let (error, error_kind) = handle_signal_inner(
            &state,
            &headers,
            Bytes::from_static(UNDECODABLE_BODY),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect_err("an undecodable body is refused");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert_eq!(error_kind, "decode");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn vercel_log_drain_maps_each_delivery_format_onto_otlp_logs() {
        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("vercel-log-drain");
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_test_vercel",
            KeyRow {
                org_id: "org_vercel".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(5),
        )
        .await;
        let headers = |encoding: Option<&str>| {
            let mut headers = test_headers("maple_sk_test_vercel");
            headers.insert(CONTENT_TYPE, "application/x-ndjson".parse().unwrap());
            if let Some(encoding) = encoding {
                headers.insert(CONTENT_ENCODING, encoding.parse().unwrap());
            }
            headers
        };
        let log = r#"{"id":"1","projectId":"prj_1","deploymentId":"dpl_1","source":"lambda","level":"info","message":"hi","timestamp":1573817187330}"#;
        let ndjson = format!("{log}\n{log}\n");
        let gzipped_array = gzip_bytes(format!("[{log}]")).to_vec();

        // The drain's test delivery is an empty batch.
        for (body, encoding, rows) in [
            (ndjson.into_bytes(), None, 2),
            (gzipped_array, Some("gzip"), 1),
            (b"[]".to_vec(), None, 0),
        ] {
            let (response, item_count, org_id, _) = handle_signal_inner(
                &state,
                &headers(encoding),
                Bytes::from(body),
                Ingress::VercelLogDrain,
            )
            .await
            .expect("a drain delivery is accepted");
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!((item_count, org_id.as_str()), (rows, "org_vercel"));
            let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
                .await
                .expect("the delivery is forwarded")
                .expect("forward channel should stay open");
            assert_eq!(forwarded.content_type, "application/x-protobuf");
        }

        let (error, error_kind) = handle_signal_inner(
            &state,
            &headers(None),
            Bytes::from_static(b"{\"projectId\":"),
            Ingress::VercelLogDrain,
        )
        .await
        .expect_err("malformed JSON is refused");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert_eq!(error_kind, "enrich");

        let (error, _) = handle_signal_inner(
            &state,
            &HeaderMap::new(),
            Bytes::from_static(b"[]"),
            Ingress::VercelLogDrain,
        )
        .await
        .expect_err("a delivery without the ingest key is refused");
        assert_eq!(error.status, StatusCode::UNAUTHORIZED);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn blocked_key_is_refused_in_every_header_spelling() {
        let (forward_url, _forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("blocked-key");
        let store = Arc::new(FakeKeyStore::default());
        let (blocked, allowed) = ("maple_sk_test_blocked", "maple_sk_test_allowed");
        for raw_key in [blocked, allowed] {
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_blocked_key".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
        }
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;
        state.resolver.blocked_keys = Arc::new(parse_blocked_ingest_keys(Some(blocked)));

        let body = || Bytes::from(test_log_request("blocked").encode_to_vec());
        for (name, value) in [
            ("authorization", format!("Bearer {blocked}")),
            ("authorization", format!("bearer {blocked}")),
            ("authorization", format!("BEARER {blocked}")),
            ("authorization", format!("Bearer  {blocked}\t")),
            ("x-maple-ingest-key", format!(" {blocked} ")),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(name, value.parse().unwrap());
            headers.insert(CONTENT_TYPE, "application/x-protobuf".parse().unwrap());
            let (error, _) = handle_signal_inner(&state, &headers, body(), Ingress::Otlp(Signal::Logs))
                .await
                .expect_err("a blocked key must be refused");
            assert_eq!(error.status, StatusCode::UNAUTHORIZED, "{name}: {value:?}");
            let grpc = resolve_grpc_ingest_key(&state, &headers).await;
            assert!(
                matches!(&grpc, Err(status) if status.code() == tonic::Code::Unauthenticated),
                "gRPC must refuse a blocked key: {name}: {value:?}"
            );
        }

        let (response, ..) =
            handle_signal_inner(&state, &test_headers(allowed), body(), Ingress::Otlp(Signal::Logs))
                .await
                .expect("an unblocked key still ingests");
        assert_eq!(response.status(), StatusCode::OK);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[test]
    fn blocked_keys_parse_like_the_edge_rule() {
        let keys = parse_blocked_ingest_keys(Some(" maple_sk_a, ,maple_pk_b,"));
        assert_eq!(keys.len(), 2);
        assert!(keys.contains("maple_sk_a") && keys.contains("maple_pk_b"));
        assert!(parse_blocked_ingest_keys(None).is_empty());
    }

    #[tokio::test]
    async fn logpush_gate_precedes_decode_and_admits_an_allowed_org() {
        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("logpush-gate");
        let store = Arc::new(FakeKeyStore::default());
        for (connector_id, org_id) in [
            ("connector_denied", "org_logpush_denied"),
            ("connector_allowed", "org_logpush_allowed"),
        ] {
            store.insert_connector(
                connector_id,
                "connector-secret",
                ConnectorRow {
                    org_id: org_id.to_owned(),
                    service_name: "cloudflare/example.com".to_owned(),
                    zone_name: "example.com".to_owned(),
                    dataset: "http_requests".to_owned(),
                    enabled: true,
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
        }
        let state = with_autumn_denying(
            test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_millis(5),
            )
            .await,
            "org_logpush_denied",
        )
        .await;
        let push = |connector_id: &'static str, gzip: bool, body: &'static [u8]| {
            let state = &state;
            async move {
                let mut headers = HeaderMap::new();
                if gzip {
                    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
                }
                handle_cloudflare_logpush_inner(
                    state,
                    connector_id,
                    Some("connector-secret"),
                    &headers,
                    Bytes::from_static(body),
                )
                .await
            }
        };

        let (error, error_kind) = push("connector_denied", true, UNDECODABLE_BODY)
            .await
            .expect_err("a denied org must be refused");
        assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);
        assert_eq!(error_kind, "billing_limit");

        // An allowed org's validation ping and log batch both pass the gate.
        let (response, _, _, outcome) = push("connector_allowed", false, br#"{"content":"tests"}"#)
            .await
            .expect("a validation ping is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(outcome, LogpushOutcome::Validation);

        let (response, item_count, org_id, outcome) = push(
            "connector_allowed",
            false,
            b"{\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":200}\n\
              {\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":404}\n",
        )
        .await
        .expect("a log batch is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!((item_count, org_id.as_str()), (2, "org_logpush_allowed"));
        assert_eq!(outcome, LogpushOutcome::Accepted);
        tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("an allowed batch is forwarded")
            .expect("forward channel should stay open");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    fn grpc_export_request(raw_key: &str, body: Vec<u8>) -> Request {
        Request::builder()
            .method(Method::POST)
            .uri(format!("/{GRPC_LOGS_SERVICE}/Export"))
            .header(CONTENT_TYPE, "application/grpc")
            .header(AUTHORIZATION, format!("Bearer {raw_key}"))
            .body(axum::body::Body::from(body))
            .unwrap()
    }

    /// A gRPC frame: uncompressed flag, big-endian length, then the message.
    fn grpc_frame(message: &[u8]) -> Vec<u8> {
        let mut frame = vec![0u8];
        frame.extend_from_slice(&u32::try_from(message.len()).unwrap().to_be_bytes());
        frame.extend_from_slice(message);
        frame
    }

    /// `grpc-status` from the response headers; tonic puts it there only when
    /// the call failed.
    fn grpc_header_status(response: &Response) -> Option<&str> {
        response
            .headers()
            .get("grpc-status")
            .and_then(|value| value.to_str().ok())
    }

    /// `grpc_export_route` decides which requests are admitted, so it has to
    /// name exactly the paths tonic serves.
    #[test]
    fn grpc_export_route_matches_the_paths_tonic_serves() {
        use opentelemetry_proto::tonic::collector::logs::v1::logs_service_server::LogsServiceServer;
        use opentelemetry_proto::tonic::collector::metrics::v1::metrics_service_server::MetricsServiceServer;
        use opentelemetry_proto::tonic::collector::trace::v1::trace_service_server::TraceServiceServer;
        use tonic::server::NamedService;

        let signal_for = |service: &str| {
            grpc_export_route(&format!("/{service}/Export")).map(|(_, signal)| signal.path())
        };
        assert_eq!(
            signal_for(TraceServiceServer::<GrpcTraceService>::NAME),
            Some("traces")
        );
        assert_eq!(
            signal_for(LogsServiceServer::<GrpcLogsService>::NAME),
            Some("logs")
        );
        assert_eq!(
            signal_for(MetricsServiceServer::<GrpcMetricsService>::NAME),
            Some("metrics")
        );
        assert_eq!(signal_for("grpc.health.v1.Health"), None);
    }

    #[tokio::test]
    async fn grpc_admission_refuses_on_the_headers_alone() {
        use tonic::codegen::Service as _;

        let queue_dir = unique_main_test_dir("grpc-admission-refuse");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_denied";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_denied".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = with_autumn_denying(
            test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(30),
            )
            .await,
            "org_grpc_denied",
        )
        .await;
        let mut router = grpc_router(Arc::new(state));

        // Neither body is a gRPC frame: had tonic been handed either, it would
        // have answered with a decode failure instead.
        let denied = router
            .call(grpc_export_request(raw_key, UNDECODABLE_BODY.to_vec()))
            .await
            .unwrap();
        assert_eq!(
            grpc_header_status(&denied),
            Some("8"),
            "a denied org is RESOURCE_EXHAUSTED"
        );

        let unknown = router
            .call(grpc_export_request(
                "maple_sk_test_grpc_unknown",
                UNDECODABLE_BODY.to_vec(),
            ))
            .await
            .unwrap();
        assert_eq!(
            grpc_header_status(&unknown),
            Some("16"),
            "an unknown key is UNAUTHENTICATED"
        );

        // The sentinel token has no org to bill, so it is never gated, and its
        // upload is never kept, so it is never decoded either: undecodable bytes
        // that claim gzip still get one empty OK reply.
        let mut sentinel_request = grpc_export_request("MAPLE_TEST", UNDECODABLE_BODY.to_vec());
        sentinel_request
            .headers_mut()
            .insert("grpc-encoding", HeaderValue::from_static("gzip"));
        let sentinel = router.call(sentinel_request).await.unwrap();
        assert_eq!(grpc_header_status(&sentinel), None);
        let body = axum::body::to_bytes(sentinel.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            body.as_ref(),
            EMPTY_GRPC_MESSAGE,
            "one empty export response"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// A gzip-compressed gRPC frame, as the OTel Collector sends by default.
    fn gzip_grpc_frame(message: &[u8]) -> Vec<u8> {
        use flate2::write::GzEncoder;
        use std::io::Write as _;

        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(message).unwrap();
        let compressed = encoder.finish().unwrap();
        let mut frame = vec![1u8];
        frame.extend_from_slice(&u32::try_from(compressed.len()).unwrap().to_be_bytes());
        frame.extend_from_slice(&compressed);
        frame
    }

    #[tokio::test]
    async fn grpc_export_takes_gzip_within_the_http_body_limits() {
        use tonic::codegen::Service as _;

        let (forward_url, _forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("grpc-gzip-limit");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_gzip";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_gzip".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;
        let (raw_limit, decoded_limit) = (
            state.config.max_request_body_bytes,
            state.config.max_decoded_body_bytes,
        );
        let mut router = grpc_router(Arc::new(state));
        let message = |len: usize| test_log_request(&"x".repeat(len)).encode_to_vec();
        let gzip_request_as = |raw_key: &str, message: &[u8]| {
            let mut request = grpc_export_request(raw_key, gzip_grpc_frame(message));
            request
                .headers_mut()
                .insert("grpc-encoding", HeaderValue::from_static("gzip"));
            request
        };
        let gzip_request = |message: &[u8]| gzip_request_as(raw_key, message);

        // The sentinel's upload is swapped out before tonic reads it, so even one
        // that would inflate past the decoded ceiling is never inflated.
        let sentinel = router
            .call(gzip_request_as("MAPLE_TEST", &message(decoded_limit)))
            .await
            .unwrap();
        assert_eq!(
            grpc_header_status(&sentinel),
            None,
            "a sentinel export is answered without being inflated"
        );

        // Past tonic's 4 MiB default, inside the decoded ceiling, compressed under the raw one.
        let accepted = router
            .call(gzip_request(&message(5 * 1024 * 1024)))
            .await
            .unwrap();
        assert_eq!(
            grpc_header_status(&accepted),
            None,
            "a gzip export is accepted"
        );

        let inflated = router
            .call(gzip_request(&message(decoded_limit)))
            .await
            .unwrap();
        assert_eq!(
            grpc_header_status(&inflated),
            Some("8"),
            "gzip that inflates past the decoded limit is RESOURCE_EXHAUSTED"
        );

        // A compressed message must say how; one in an encoding we do not take is
        // UNIMPLEMENTED, as tonic answered.
        for (encoding, code) in [(None, "13"), (Some("zstd"), "12")] {
            let mut request = grpc_export_request(raw_key, gzip_grpc_frame(&message(16)));
            if let Some(encoding) = encoding {
                request
                    .headers_mut()
                    .insert("grpc-encoding", HeaderValue::from_static(encoding));
            }
            let response = router.call(request).await.unwrap();
            assert_eq!(grpc_header_status(&response), Some(code), "{encoding:?}");
        }

        // Each extra frame would be decompressed up to the decoded limit.
        let mut two_frames = gzip_grpc_frame(&message(16));
        two_frames.extend(gzip_grpc_frame(&message(16)));
        let extra_frame = {
            let mut request = grpc_export_request(raw_key, two_frames);
            request
                .headers_mut()
                .insert("grpc-encoding", HeaderValue::from_static("gzip"));
            router.call(request).await.unwrap()
        };
        assert_eq!(
            grpc_header_status(&extra_frame),
            Some("3"),
            "a second message in one export is INVALID_ARGUMENT"
        );

        let oversized = grpc_frame(&message(2 * raw_limit));
        let streamed = router
            .call(grpc_export_request(raw_key, oversized.clone()))
            .await
            .unwrap();
        assert_eq!(
            grpc_header_status(&streamed),
            Some("8"),
            "a body past the raw limit is RESOURCE_EXHAUSTED"
        );
        let declared = {
            let mut request = grpc_export_request(raw_key, oversized.clone());
            request
                .headers_mut()
                .insert(axum::http::header::CONTENT_LENGTH, oversized.len().into());
            router.call(request).await.unwrap()
        };
        assert_eq!(
            grpc_header_status(&declared),
            Some("8"),
            "a declared length past the raw limit is refused before the body is read"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn grpc_export_past_the_memory_budget_is_resource_exhausted() {
        use tonic::codegen::Service as _;

        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("grpc-decode-budget");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_decode_budget";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_decode_budget".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;
        state.config.max_decode_heap_bytes = 4 * 1024 * 1024;
        let mut router = grpc_router(Arc::new(state));

        let message = many_empty_attributes(50_000).encode_to_vec();
        let plain = router
            .call(grpc_export_request(raw_key, grpc_frame(&message)))
            .await
            .unwrap();
        assert_eq!(grpc_header_status(&plain), Some("8"), "RESOURCE_EXHAUSTED");
        let mut gzip = grpc_export_request(raw_key, gzip_grpc_frame(&message));
        gzip.headers_mut()
            .insert("grpc-encoding", HeaderValue::from_static("gzip"));
        let gzip = router.call(gzip).await.unwrap();
        assert_eq!(grpc_header_status(&gzip), Some("8"), "RESOURCE_EXHAUSTED");
        assert!(forward_rx.try_recv().is_err(), "nothing refused is forwarded");

        let within = router
            .call(grpc_export_request(
                raw_key,
                grpc_frame(&many_empty_attributes(100).encode_to_vec()),
            ))
            .await
            .unwrap();
        assert_eq!(grpc_header_status(&within), None, "a batch within the budget is accepted");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn grpc_admission_holds_the_org_slot_and_decode_memory_before_reading() {
        use tonic::codegen::Service as _;

        let (forward_url, _forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("grpc-org-slot");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_org_slot";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_org_slot".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await;
        state.org_inflight_limiter = OrgInFlightLimiter::new(1);
        let state = Arc::new(state);
        let mut router = grpc_router(Arc::clone(&state));
        let undecodable_gzip = || {
            let mut request = grpc_export_request(raw_key, UNDECODABLE_BODY.to_vec());
            request
                .headers_mut()
                .insert("grpc-encoding", HeaderValue::from_static("gzip"));
            request
        };

        // The org's one slot is taken: refused before its bytes are read, so not a
        // decode error.
        let slot = state
            .org_inflight_limiter
            .try_acquire("org_grpc_org_slot")
            .unwrap();
        let refused = router.call(undecodable_gzip()).await.unwrap();
        assert_eq!(grpc_header_status(&refused), Some("8"), "RESOURCE_EXHAUSTED");
        drop(slot);

        // No decode memory is free: UNAVAILABLE, which exporters retry.
        let mut others = state.decode_memory.reservation();
        assert!(others.try_add(state.decode_memory.total_bytes()));
        let busy = router
            .call(grpc_export_request(
                raw_key,
                grpc_frame(&test_log_request("busy").encode_to_vec()),
            ))
            .await
            .unwrap();
        assert_eq!(grpc_header_status(&busy), Some("14"), "UNAVAILABLE");
        drop(others);

        let accepted = router
            .call(grpc_export_request(
                raw_key,
                grpc_frame(&test_log_request("accepted").encode_to_vec()),
            ))
            .await
            .unwrap();
        assert_eq!(grpc_header_status(&accepted), None);
        assert_eq!(state.decode_memory.reserved_bytes(), 0);
        assert!(
            state.org_inflight_limiter.try_acquire("org_grpc_org_slot").is_some(),
            "the slot is returned after the reply"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn grpc_export_past_the_deadline_is_unavailable() {
        use tonic::codegen::Service as _;

        let queue_dir = unique_main_test_dir("grpc-deadline");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_deadline";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_deadline".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let mut state = test_app_state(
            store,
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        state.config.request_timeout = Duration::from_millis(50);
        let mut router = grpc_router(Arc::new(state));

        // A client that sends half a frame and then stalls.
        let frame = grpc_frame(&test_log_request("stalled").encode_to_vec());
        let half = Bytes::copy_from_slice(&frame[..frame.len() / 2]);
        let stalled = futures_util::StreamExt::chain(
            futures_util::stream::once(async move { Ok::<_, std::io::Error>(half) }),
            futures_util::stream::pending(),
        );
        let mut request = grpc_export_request(raw_key, Vec::new());
        *request.body_mut() = axum::body::Body::from_stream(stalled);

        let response = tokio::time::timeout(Duration::from_secs(5), router.call(request))
            .await
            .expect("the gateway answers at its own deadline")
            .unwrap();
        assert_eq!(
            grpc_header_status(&response),
            Some("14"),
            "a stalled export is UNAVAILABLE, which exporters retry"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn grpc_export_is_accepted_through_admission() {
        use tonic::codegen::Service as _;

        let (forward_tx, mut forward_rx) = tokio::sync::mpsc::unbounded_channel();
        let forward_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let forward_addr = forward_listener.local_addr().unwrap();
        let forward_app = Router::new()
            .route("/v1/logs", post(fake_forward_collector))
            .with_state(forward_tx);
        tokio::spawn(async move {
            axum::serve(forward_listener, forward_app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("grpc-admission-accept");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_grpc_admitted";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_grpc_admitted".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let (state, mut autumn_rx) = with_fake_autumn(
            test_app_state(
                store,
                queue_dir.clone(),
                format!("http://{forward_addr}"),
                Duration::from_millis(5),
            )
            .await,
        )
        .await;
        let mut router = grpc_router(Arc::new(state));

        let response = router
            .call(grpc_export_request(
                raw_key,
                grpc_frame(&test_log_request("through admission").encode_to_vec()),
            ))
            .await
            .unwrap();
        assert_eq!(grpc_header_status(&response), None, "the export succeeded");
        // Gated in admission, against the signal's own feature.
        let check = autumn_rx.try_recv().expect("admission asks Autumn");
        assert_eq!(
            (check.path.as_str(), check.feature_id()),
            ("balances.check", "logs")
        );
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("an admitted export is forwarded")
            .expect("forward channel should stay open");
        assert!(forwarded.body_len > 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn grpc_paused_sources_get_an_empty_ok_without_decoding() {
        use tonic::codegen::Service as _;

        let queue_dir = unique_main_test_dir("grpc-paused");
        let store = Arc::new(FakeKeyStore::default());
        let paused = "maple_src_grpc_paused_key_000000000000000000";
        let mut config = source_config(None, None, "[]");
        config.paused_at_ms = Some(current_time_millis() - 1_000);
        store.insert_source(paused, source_row("org_custom", config));
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        let mut router = grpc_router(Arc::new(state));

        // Undecodable and claiming gzip: decoding it would have failed the call.
        let mut request = grpc_export_request(paused, UNDECODABLE_BODY.to_vec());
        request
            .headers_mut()
            .insert("grpc-encoding", HeaderValue::from_static("gzip"));
        let response = router.call(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(grpc_header_status(&response), None, "the export succeeded");
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            body.as_ref(),
            EMPTY_GRPC_MESSAGE,
            "one empty export response"
        );
        assert!(store.source_uses.lock().unwrap().is_empty());

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// The router tests above call the services in-process. This one puts a
    /// real gRPC client on a real HTTP/2 connection, where a refusal is answered
    /// while the client is still sending its message.
    #[tokio::test]
    async fn grpc_client_sees_refusals_and_keeps_its_connection() {
        use opentelemetry_proto::tonic::collector::logs::v1::logs_service_client::LogsServiceClient;

        let (forward_url, mut forward_rx) = spawn_forward_collector().await;
        let queue_dir = unique_main_test_dir("grpc-wire");
        let store = Arc::new(FakeKeyStore::default());
        for (raw_key, org_id) in [
            ("maple_sk_test_wire_denied", "org_wire_denied"),
            ("maple_sk_test_wire_allowed", "org_wire_allowed"),
        ] {
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: org_id.to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
        }
        let state = with_autumn_denying(
            test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_millis(5),
            )
            .await,
            "org_wire_denied",
        )
        .await;
        // Room for the 1 MiB exports below; the test config's raw limit is 1 MiB.
        let mut state = state;
        state.config.max_request_body_bytes = 4 * 1024 * 1024;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(
            tonic::transport::Server::builder()
                .add_routes(grpc_router(Arc::new(state)).into())
                .serve_with_incoming(tonic::transport::server::TcpIncoming::from(listener)),
        );
        let mut client = LogsServiceClient::connect(format!("http://{addr}"))
            .await
            .unwrap();
        let export = |raw_key: &str, message: &str| {
            let mut request = tonic::Request::new(test_log_request(message));
            request.metadata_mut().insert(
                "authorization",
                format!("Bearer {raw_key}").parse().unwrap(),
            );
            request
        };

        // Far larger than the HTTP/2 flow-control window, so every refusal
        // lands mid-upload. Repeated to show the abandoned streams do not cost
        // the connection.
        let large = "x".repeat(1024 * 1024);
        for _ in 0..64 {
            let status = client
                .export(export("maple_sk_test_wire_denied", &large))
                .await
                .expect_err("a denied org must be refused");
            assert_eq!(status.code(), tonic::Code::ResourceExhausted);
        }
        let status = client
            .export(export("maple_sk_test_wire_unknown", &large))
            .await
            .expect_err("an unknown key must be refused");
        assert_eq!(status.code(), tonic::Code::Unauthenticated);

        client
            .export(export("maple_sk_test_wire_allowed", &large))
            .await
            .expect("an allowed export succeeds on the same connection");
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("an allowed export is forwarded")
            .expect("forward channel should stay open");
        assert!(forwarded.body_len > large.len());

        // gzip is the OTel Collector's default exporter compression.
        let mut gzip_client = client.send_compressed(tonic::codec::CompressionEncoding::Gzip);
        gzip_client
            .export(export("maple_sk_test_wire_allowed", &large))
            .await
            .expect("a gzip export succeeds");
        tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("a gzip export is forwarded")
            .expect("forward channel should stay open");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn native_request_emits_a_span_per_pipeline_stage() {
        let (ch_tx, mut ch_rx) = tokio::sync::mpsc::unbounded_channel();
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(fake_clickhouse_import))
            .with_state(ch_tx);
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("span-tree");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_span_tree";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_span_tree".to_owned(),
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        store.insert_clickhouse_target(
            "org_span_tree",
            ClickHouseTargetRow {
                ch_url: format!("http://{ch_addr}"),
                ch_user: "ingest".to_owned(),
                ch_password_ciphertext: None,
                ch_password_iv: None,
                ch_password_tag: None,
                ch_database: "maple".to_owned(),
                schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
            },
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_millis(5),
        )
        .await;

        let capture = install_span_capture();

        // Stands in for the `ingest` server span that handle_signal creates.
        let server_span = tracing::info_span!("ingest");
        let (response, item_count, _, _) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(test_log_request("span tree").encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .instrument(server_span)
        .await
        .expect("request should be accepted through the native ClickHouse path");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(item_count, 1);

        capture.assert_child_of("ingest.authenticate", "ingest");
        capture.assert_child_of("ingest.decode", "ingest");
        capture.assert_child_of("ingest.parse", "ingest");
        capture.assert_child_of("ingest.accept", "ingest");
        capture.assert_child_of("ingest.encode_rows", "ingest.accept");
        capture.assert_child_of("ingest.wal_commit", "ingest.accept");

        // The export lane drains asynchronously, so its batch is deliberately a
        // root: one batch aggregates frames from many requests and cannot be
        // parented under any single one.
        tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("ready org should write to ClickHouse")
            .expect("ClickHouse channel should stay open");
        assert_eq!(
            capture.parent_of("ingest.export_batch"),
            Some(None),
            "export batches must stay root spans and link back instead"
        );
    }

    #[tokio::test]
    #[expect(
        clippy::too_many_lines,
        reason = "an end-to-end scenario test; the setup is the test"
    )]
    async fn forward_mode_switches_ready_org_to_clickhouse_without_forwarding_again() {
        let (ch_tx, mut ch_rx) = tokio::sync::mpsc::unbounded_channel();
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(fake_clickhouse_import))
            .with_state(ch_tx);
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let (forward_tx, mut forward_rx) = tokio::sync::mpsc::unbounded_channel();
        let forward_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let forward_addr = forward_listener.local_addr().unwrap();
        let forward_app = Router::new()
            .route("/v1/logs", post(fake_forward_collector))
            .with_state(forward_tx);
        tokio::spawn(async move {
            axum::serve(forward_listener, forward_app).await.unwrap();
        });

        let queue_dir = unique_main_test_dir("forward-ready-clickhouse");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_test_forward_ready";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_forward_ready".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            format!("http://{forward_addr}"),
            Duration::from_millis(5),
        )
        .await;

        let first_payload = test_log_request("before setup").encode_to_vec();
        let (first_response, first_count, _, _) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(first_payload),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("non-ready request should be accepted through forward path");
        assert_eq!(first_response.status(), StatusCode::OK);
        assert_eq!(first_count, 1);
        let first_forward = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("non-ready org should forward")
            .expect("forward channel should stay open");
        assert_eq!(first_forward.content_type, "application/x-protobuf");
        assert_eq!(first_forward.content_encoding, "");
        assert!(first_forward.body_len > 0);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
                .await
                .is_err(),
            "non-ready org must not write to ClickHouse"
        );

        store.set_org_routing(
            "org_forward_ready",
            OrgRouting {
                self_managed: true,
                clickhouse_ready: true,
            },
        );
        store.insert_clickhouse_target(
            "org_forward_ready",
            ClickHouseTargetRow {
                ch_url: format!("http://{ch_addr}"),
                ch_user: "ingest".to_owned(),
                ch_password_ciphertext: None,
                ch_password_iv: None,
                ch_password_tag: None,
                ch_database: "maple".to_owned(),
                schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
            },
        );
        tokio::time::sleep(Duration::from_millis(10)).await;

        let second_payload = test_log_request("after setup").encode_to_vec();
        let (second_response, second_count, _, _) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(second_payload),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("ready request should be accepted through ClickHouse path");
        assert_eq!(second_response.status(), StatusCode::OK);
        assert_eq!(second_count, 1);

        let clickhouse = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("ready org should write to ClickHouse")
            .expect("ClickHouse channel should stay open");
        assert!(clickhouse.query.starts_with("INSERT INTO logs"));
        assert!(clickhouse.query.contains(" FROM input('"));
        assert!(clickhouse.query.ends_with(" FORMAT JSONEachRow"));
        assert_eq!(clickhouse.database, "maple");
        assert_eq!(clickhouse.user, "ingest");
        assert_eq!(clickhouse.content_encoding, "gzip");
        assert!(clickhouse.body.contains("after setup"));
        assert!(
            !clickhouse.body.contains("before setup"),
            "the earlier Tinybird-routed request must not be replayed into ClickHouse"
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "ready org must not forward to the Tinybird collector path"
        );
        assert_eq!(
            store.ingest_key_fetches.load(Ordering::Relaxed),
            1,
            "same key should stay auth-cached across setup transition"
        );
        assert!(
            store.routing_fetches.load(Ordering::Relaxed) >= 1,
            "routing cache should refresh independently from auth cache"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn decrypt_aes256_gcm_matches_node_crypto_fixture() {
        // Generated with Node's createCipheriv("aes-256-gcm", Buffer.alloc(32, 5), iv).
        let key = parse_base64_aes256_gcm_key("BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=")
            .expect("base64 key parses");
        let plaintext = decrypt_aes256_gcm(
            "vDjK0A+Vv5bHlJ2a3A==",
            "AQIDBAUGBwgJCgsM",
            "b7D1umrvI8557NFvR9nJ/A==",
            &key,
            &[],
        )
        .expect("fixture decrypts");
        assert_eq!(plaintext, "ch-secret-123");
    }

    const FIXTURE_KEY: &str = "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=";
    const OTHER_KEY: &str = "BgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgY=";
    // A v3 envelope sealed by SecretBox.ts for org "org_fixture" and `ch_url` = CH_URL under
    // FIXTURE_KEY. The same triple is opened in packages/backend/src/platform/secret-slots.test.ts.
    const CH_URL: &str = "https://ch.example.com:8443";
    const V3_CIPHERTEXT: &str = "v3.IGjfnBNl.xeDTFXH6xa2O+HjUIA==";
    const V3_IV: &str = "AAECAwQFBgcICQoL";
    const V3_TAG: &str = "kDzWdYJ8UBBoQYMWpL9KSg==";
    // The same password in the v2 envelope, bound to the org only.
    const V2_CIPHERTEXT: &str = "v2.IGjfnBNl.1HbzraIYWPNUxiGCnA==";
    const V2_IV: &str = "3gBID0+h49Y9q+SD";
    const V2_TAG: &str = "s2cyY7uChmyKqIcJzE8m7Q==";

    #[test]
    fn secret_keyring_opens_a_v3_password_only_at_the_url_it_was_sealed_for() {
        let keyring = SecretKeyring::parse(FIXTURE_KEY, None).expect("keyring parses");
        let opened =
            keyring.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(opened, Ok("ch-secret-123".to_owned()));
        let moved = keyring.open_clickhouse_password(
            "org_fixture",
            "https://attacker.example:8443",
            V3_CIPHERTEXT,
            V3_IV,
            V3_TAG,
        );
        assert_eq!(moved, Err("Decryption failed".to_owned()));
    }

    #[test]
    fn secret_keyring_refuses_a_v3_password_moved_to_another_org() {
        let keyring = SecretKeyring::parse(FIXTURE_KEY, None).expect("keyring parses");
        let moved =
            keyring.open_clickhouse_password("org_other", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(moved, Err("Decryption failed".to_owned()));
    }

    #[test]
    fn secret_keyring_opens_with_a_decrypt_only_key_after_rotation() {
        let rotated = SecretKeyring::parse(OTHER_KEY, Some(&format!(" {FIXTURE_KEY} ,")))
            .expect("keyring parses");
        let v3 =
            rotated.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(v3, Ok("ch-secret-123".to_owned()));
    }

    #[test]
    fn secret_keyring_refuses_a_password_not_bound_to_its_url() {
        let keyring = SecretKeyring::parse(FIXTURE_KEY, None).expect("keyring parses");
        let v2 =
            keyring.open_clickhouse_password("org_fixture", CH_URL, V2_CIPHERTEXT, V2_IV, V2_TAG);
        let old = keyring.open_clickhouse_password(
            "org_fixture",
            CH_URL,
            "vDjK0A+Vv5bHlJ2a3A==",
            "AQIDBAUGBwgJCgsM",
            "b7D1umrvI8557NFvR9nJ/A==",
        );
        let unbound = Err("Stored value is not bound to its destination".to_owned());
        assert_eq!(v2, unbound);
        assert_eq!(old, unbound);
    }

    #[test]
    fn secret_keyring_names_a_missing_key_and_rejects_a_malformed_one() {
        let other = SecretKeyring::parse(OTHER_KEY, None).expect("keyring parses");
        let missing =
            other.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(
            missing,
            Err("Sealed with a key this deployment does not hold".to_owned())
        );
        assert!(SecretKeyring::parse(FIXTURE_KEY, Some("not-a-key")).is_err());
    }

    // FIXTURE_KEY's slot keys, as `clickHousePasswordSlotKeys` in packages/infra derives them.
    // Pinned the same in packages/backend/src/platform/secret-slot-keys-parity.test.ts.
    const FIXTURE_SLOT_KEYS: &str = "IGjfnBNl:DxboU6BYcIHPRlnXrZyrpik+g9IlCixfjGcrpISh4AU=";

    fn slot_keys_of(master: &str) -> String {
        let key = SecretKey::new(parse_base64_aes256_gcm_key(master).expect("fixture key"))
            .expect("fixture derives");
        format!("{}:{}", key.id, STANDARD.encode(key.clickhouse_password_subkey))
    }

    #[test]
    fn secret_keyring_slot_keys_match_the_pinned_derivation() {
        assert_eq!(slot_keys_of(FIXTURE_KEY), FIXTURE_SLOT_KEYS);
    }

    #[test]
    fn secret_keyring_slot_keys_open_v3_and_refuse_an_unbound_v2() {
        let keyring = SecretKeyring::parse_slot_keys(FIXTURE_SLOT_KEYS).expect("slot keys parse");
        // Slot keys refuse an unbound v2 value exactly as the master key does (#2804).
        let v2 = keyring.open_clickhouse_password("org_fixture", CH_URL, V2_CIPHERTEXT, V2_IV, V2_TAG);
        assert_eq!(
            v2,
            Err("Stored value is not bound to its destination".to_owned())
        );
        let v3 = keyring.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(v3, Ok("ch-secret-123".to_owned()));
        let moved = keyring.open_clickhouse_password(
            "org_fixture",
            "https://attacker.example:8443",
            V3_CIPHERTEXT,
            V3_IV,
            V3_TAG,
        );
        assert_eq!(moved, Err("Decryption failed".to_owned()));
        let other_org =
            keyring.open_clickhouse_password("org_other", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(other_org, Err("Decryption failed".to_owned()));
    }

    #[test]
    fn secret_keyring_slot_keys_open_with_a_decrypt_only_entry_after_rotation() {
        let rotated = format!(" {} , {FIXTURE_SLOT_KEYS} ,", slot_keys_of(OTHER_KEY));
        let keyring = SecretKeyring::parse_slot_keys(&rotated).expect("slot keys parse");
        let v3 = keyring.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG);
        assert_eq!(v3, Ok("ch-secret-123".to_owned()));
    }

    #[test]
    fn secret_keyring_slot_keys_refuse_a_wrong_key_id_or_subkey() {
        let wrong_id = SecretKeyring::parse_slot_keys(&FIXTURE_SLOT_KEYS.replace("IGjfnBNl", "AAAAAAAA"))
            .expect("slot keys parse");
        assert_eq!(
            wrong_id.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG),
            Err("Sealed with a key this deployment does not hold".to_owned())
        );
        // The fixture's keyId with another master's subkey: a mislabelled key does not open.
        let other_subkey = slot_keys_of(OTHER_KEY);
        let (_, subkey) = other_subkey.split_once(':').expect("id:subkey");
        let mislabelled =
            SecretKeyring::parse_slot_keys(&format!("IGjfnBNl:{subkey}")).expect("slot keys parse");
        assert_eq!(
            mislabelled.open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG),
            Err("Decryption failed".to_owned())
        );
    }

    #[test]
    fn secret_keyring_slot_keys_reject_malformed_values() {
        for raw in [
            "",
            " , ",
            "IGjfnBNl",
            "IGjfnBNl:not-base64!",
            "IGjfnBNl:AAAA",
            "short:DxboU6BYcIHPRlnXrZyrpik+g9IlCixfjGcrpISh4AU=",
            "IGjfnBNl:DxboU6BYcIHPRlnXrZyrpik+g9IlCixfjGcrpISh4AU=,garbage",
            FIXTURE_KEY,
        ] {
            let parsed = SecretKeyring::parse_slot_keys(raw);
            assert!(parsed.is_err(), "{raw:?} should not parse");
        }
    }

    #[test]
    fn secret_keyring_prefers_slot_keys_and_falls_back_to_master_keys() {
        // Slot keys win: an unusable master beside them is never read.
        let from_slot_keys =
            SecretKeyring::from_env_values(Some(FIXTURE_SLOT_KEYS), Some("not-a-key"), None)
                .expect("slot keys used");
        assert!(from_slot_keys
            .open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG)
            .is_ok());
        // Blank slot keys fall back to the master key, as on a self-hosted deploy.
        let from_master = SecretKeyring::from_env_values(Some("  "), Some(FIXTURE_KEY), None)
            .expect("master key used");
        assert!(from_master
            .open_clickhouse_password("org_fixture", CH_URL, V3_CIPHERTEXT, V3_IV, V3_TAG)
            .is_ok());
        assert!(SecretKeyring::from_env_values(None, None, None).is_err());
        assert!(SecretKeyring::from_env_values(Some("IGjfnBNl:bad"), Some(FIXTURE_KEY), None).is_err());
    }

    #[test]
    fn schema_revision_accepts_newer_schemas_and_rejects_older_ones() {
        let needed = required_schema_revision();
        assert!(needed > 0, "generated SCHEMA_VERSION should be numeric");

        // Exactly current, and ahead of this binary: both writable. The second
        // is the rollout window — an org stamped at the new revision before the
        // matching binary ships keeps writing to its own ClickHouse instead of
        // silently falling back to Tinybird.
        assert!(schema_revision_is_compatible(&needed.to_string()));
        assert!(schema_revision_is_compatible(&(needed + 1).to_string()));

        // Behind this binary: the columns genuinely are not there yet.
        assert!(!schema_revision_is_compatible(&(needed - 1).to_string()));

        // Legacy content-hash revisions are not comparable — treated as older.
        assert!(!schema_revision_is_compatible("old-revision"));
        assert!(!schema_revision_is_compatible(""));
    }

    #[test]
    fn schema_revision_compares_numerically_not_lexicographically() {
        // Revisions are stored as text, where "12" sorts *before* "9". A string
        // comparison would call an org at revision 12 "behind" revision 9 and
        // strand every org the moment the count reached double digits.
        assert!(schema_revision_at_least("12", 9), "12 is ahead of 9");
        assert!(!schema_revision_at_least("9", 12), "9 is behind 12");
        assert!(schema_revision_at_least("100", 99), "100 is ahead of 99");
    }

    #[tokio::test]
    async fn clickhouse_target_resolver_requires_current_schema() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_clickhouse_target(
            "org_old",
            ClickHouseTargetRow {
                ch_url: "https://clickhouse.example".to_owned(),
                ch_user: "ingest".to_owned(),
                ch_password_ciphertext: None,
                ch_password_iv: None,
                ch_password_tag: None,
                ch_database: "maple".to_owned(),
                schema_version: "old-revision".to_owned(),
            },
        );

        let resolver = ClickHouseTargetResolver::new(store, None, 16);

        let target = resolver
            .resolve_clickhouse_target("org_old")
            .await
            .expect("target lookup should not fail");
        assert!(target.is_none());
    }

    #[tokio::test]
    async fn clickhouse_target_resolver_decrypts_current_schema_password() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_clickhouse_target(
            "org_fixture",
            ClickHouseTargetRow {
                ch_url: format!("{CH_URL}/"),
                ch_user: "ingest".to_owned(),
                // The fixture password in v3 for this exact `ch_url`, trailing slash included.
                ch_password_ciphertext: Some(V3_CIPHERTEXT.to_owned()),
                ch_password_iv: Some(V3_IV.to_owned()),
                ch_password_tag: Some("jkCOg5e0Y+nPj6FCPR0IPA==".to_owned()),
                ch_database: "maple".to_owned(),
                schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
            },
        );

        let resolver = ClickHouseTargetResolver::new(
            store,
            Some(
                SecretKeyring::parse("BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=", None).unwrap(),
            ),
            16,
        );

        let target = resolver
            .resolve_clickhouse_target("org_fixture")
            .await
            .expect("target lookup should not fail")
            .expect("target should resolve");
        assert_eq!(target.endpoint, CH_URL);
        assert_eq!(target.user, "ingest");
        assert_eq!(target.password, "ch-secret-123");
        assert_eq!(target.database, "maple");
    }

    #[tokio::test]
    async fn clickhouse_target_resolver_rejects_password_over_http() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_clickhouse_target(
            "org_fixture",
            ClickHouseTargetRow {
                ch_url: "http://clickhouse.example/".to_owned(),
                ch_user: "ingest".to_owned(),
                // The fixture password sealed in v3 for this exact `ch_url`.
                ch_password_ciphertext: Some(V3_CIPHERTEXT.to_owned()),
                ch_password_iv: Some(V3_IV.to_owned()),
                ch_password_tag: Some("5P0wvEF8hm5nYU3du07Jtg==".to_owned()),
                ch_database: "maple".to_owned(),
                schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
            },
        );

        let resolver = ClickHouseTargetResolver::new(
            store,
            Some(
                SecretKeyring::parse("BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=", None).unwrap(),
            ),
            16,
        );

        let error = resolver
            .resolve_clickhouse_target("org_fixture")
            .await
            .expect_err("password-authenticated http endpoint should be rejected");
        assert!(error.contains("https"));
    }

    #[tokio::test]
    async fn resolve_ingest_key_returns_none_when_hash_missing() {
        // Unknown key (e.g. before the API has written the row, or after a
        // reroll under a different HMAC) must produce Ok(None) so the caller
        // emits a 401 rather than crashing.
        let store = Arc::new(FakeKeyStore::default());
        let resolved = make_resolver(store)
            .resolve_ingest_key("maple_sk_unknown")
            .await
            .expect("resolve should succeed");
        assert!(resolved.is_none());
    }

    #[tokio::test]
    async fn resolve_ingest_key_negative_caches_unknown_keys() {
        // A repeated unknown key must be answered from the negative cache, not
        // by a store lookup per request — that's the unauthenticated
        // DB-amplification path.
        let store = Arc::new(FakeKeyStore::default());
        let resolver = make_resolver(Arc::clone(&store));
        for _ in 0..3 {
            let resolved = resolver
                .resolve_ingest_key("maple_sk_unknown")
                .await
                .expect("resolve should succeed");
            assert!(resolved.is_none());
        }
        assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);
    }

    /// The error of a result whose success type has no `Debug`.
    fn rejected<T, E>(result: Result<T, E>, context: &str) -> E {
        match result {
            Ok(_) => panic!("{context}"),
            Err(error) => error,
        }
    }

    const SOURCE_UUID: &str = "0f8e6c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
    const SOURCE_PUBLIC_ID: &str = "src_aXunrkWtzvXSkw9Z2smcft";

    fn source_row(org_id: &str, config: SourceConfigRow) -> SourceRow {
        SourceRow {
            key: KeyRow {
                org_id: org_id.to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
            config: Some(config),
            retention: RetentionRow::default(),
        }
    }

    fn source_config(
        allowed_signals: Option<&str>,
        rate_limit_rps: Option<i32>,
        resource_attributes: &str,
    ) -> SourceConfigRow {
        SourceConfigRow {
            id: SOURCE_UUID.to_owned(),
            allowed_signals_json: allowed_signals.map(str::to_owned),
            rate_limit_rps,
            resource_attributes_json: resource_attributes.to_owned(),
            expires_at_ms: None,
            paused_at_ms: None,
            paused_until_ms: None,
        }
    }

    fn string_attributes(attributes: &[KeyValue]) -> std::collections::HashMap<String, String> {
        attributes
            .iter()
            .filter_map(|attribute| match &attribute.value {
                Some(AnyValue {
                    value: Some(any_value::Value::StringValue(value)),
                }) => Some((attribute.key.clone(), value.clone())),
                _ => None,
            })
            .collect()
    }

    fn string_attribute(key: &str, value: &str) -> KeyValue {
        KeyValue {
            key: key.to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(value.to_owned())),
            }),
        }
    }

    #[test]
    fn source_token_prefix_infers_the_source_type() {
        assert!(matches!(
            infer_ingest_key_type("maple_src_abcdefghijklmnopqrstuvwxyz012345"),
            Some(IngestKeyType::Source)
        ));
        assert_eq!(IngestKeyType::Source.as_str(), "source");
        assert!(infer_ingest_key_type("maple_xk_abc").is_none());
    }

    #[test]
    fn source_overrides_apply_before_the_maple_stamps() {
        let policy = SourcePolicy::from_row(&source_config(
            None,
            None,
            r#"[{"key":"service.name","value":"checkout","mode":"set"},
                {"key":"deployment.environment","value":"prod","mode":"default"},
                {"key":"team","value":"payments","mode":"default"},
                {"key":"maple_ingest_source","value":"spoofed","mode":"set"},
                {"key":"maple_org_id","value":"org_evil","mode":"set"}]"#,
        ));
        let resolved = ResolvedIngestKey {
            org_id: "org_real".to_owned(),
            key_type: IngestKeyType::Source,
            key_id: "abc".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: Some(Arc::new(policy)),
            default_source: None,
            org_retention: RetentionOverrides::default(),
            retention: RetentionStamps::default(),
        };
        let mut attributes = vec![
            string_attribute("service.name", "from-sdk"),
            string_attribute("deployment.environment", "staging"),
            string_attribute("maple_source_id", "spoofed"),
        ];

        enrich_resource_attributes(&mut attributes, &resolved, &[]);
        let values = string_attributes(&attributes);

        assert_eq!(values["service.name"], "checkout");
        assert_eq!(values["deployment.environment"], "staging");
        assert_eq!(values["team"], "payments");
        assert_eq!(values["maple_org_id"], "org_real");
        assert_eq!(values["maple_ingest_key_type"], "source");
        assert_eq!(values["maple_ingest_source"], INGEST_SOURCE);
        assert_eq!(values["maple_source_id"], SOURCE_PUBLIC_ID);
        assert_eq!(
            attributes
                .iter()
                .filter(|attribute| attribute.key == "service.name")
                .count(),
            1
        );
    }

    #[test]
    fn default_keys_without_a_default_source_strip_the_source_stamp() {
        // A sender-supplied source id that is not verified must not survive a default key.
        let mut attributes = vec![
            string_attribute("service.name", "from-sdk"),
            string_attribute("maple_source_id", "src_spoofed"),
        ];
        enrich_resource_attributes(&mut attributes, &test_key(), &[]);
        let values = string_attributes(&attributes);
        assert_eq!(values["service.name"], "from-sdk");
        assert_eq!(values["maple_ingest_key_type"], "private");
        assert!(!values.contains_key("maple_source_id"));
    }

    const DEFAULT_SOURCE_UUID: &str = "5b1d3c7e-9a2f-4b6d-8e0c-1f2a3b4c5d6e";
    const INTEGRATION_SOURCE_UUID: &str = "7c2e4d8f-0b3a-4c7e-9f1d-2a3b4c5d6e7f";

    fn public_id(uuid: &str) -> String {
        sources::public_source_id(uuid).expect("a uuid")
    }

    fn default_key_with_source() -> ResolvedIngestKey {
        ResolvedIngestKey {
            default_source: SourceRef::from_id(DEFAULT_SOURCE_UUID.to_owned()),
            ..test_key()
        }
    }

    fn stamped_source_id(
        claim: Option<&str>,
        resolved: &ResolvedIngestKey,
        verified: &[String],
    ) -> Option<String> {
        let mut attributes = vec![string_attribute("service.name", "from-sdk")];
        if let Some(claim) = claim {
            attributes.push(string_attribute("maple_source_id", claim));
        }
        enrich_resource_attributes(&mut attributes, resolved, verified);
        assert_eq!(
            attributes
                .iter()
                .filter(|attribute| attribute.key == "maple_source_id")
                .count(),
            usize::from(string_attributes(&attributes).contains_key("maple_source_id")),
        );
        string_attributes(&attributes).remove("maple_source_id")
    }

    #[test]
    fn default_keys_stamp_the_default_source_unless_a_verified_claim_names_another() {
        let resolved = default_key_with_source();
        let default_id = public_id(DEFAULT_SOURCE_UUID);
        let integration_id = public_id(INTEGRATION_SOURCE_UUID);
        let verified = vec![integration_id.clone()];

        assert_eq!(
            stamped_source_id(None, &resolved, &verified),
            Some(default_id.clone())
        );
        // An integration poller's own source, verified as this org's, is kept.
        assert_eq!(
            stamped_source_id(Some(&integration_id), &resolved, &verified),
            Some(integration_id.clone())
        );
        // Unknown or foreign ids and undecodable values give way to the default.
        let foreign = public_id(SOURCE_UUID);
        assert_eq!(
            stamped_source_id(Some(&foreign), &resolved, &verified),
            Some(default_id.clone())
        );
        assert_eq!(
            stamped_source_id(Some("src_not-base58!"), &resolved, &verified),
            Some(default_id)
        );
        // With no default source an unverified claim is removed.
        assert_eq!(
            stamped_source_id(Some(&foreign), &test_key(), &verified),
            None
        );
        assert_eq!(
            stamped_source_id(Some(&integration_id), &test_key(), &verified),
            Some(integration_id)
        );
    }

    #[test]
    fn source_tokens_always_overwrite_the_sender_source_id() {
        let resolved = ResolvedIngestKey {
            key_type: IngestKeyType::Source,
            source: Some(Arc::new(SourcePolicy::from_row(&source_config(
                None, None, "[]",
            )))),
            ..test_key()
        };
        let claimed = public_id(INTEGRATION_SOURCE_UUID);
        // Even a claim some caller verified never wins over the token's own source.
        assert_eq!(
            stamped_source_id(Some(&claimed), &resolved, std::slice::from_ref(&claimed)),
            Some(SOURCE_PUBLIC_ID.to_owned())
        );
        assert!(!resolved.accepts_source_claims());
    }

    #[test]
    fn claims_are_collected_once_and_only_for_default_keys() {
        let claimed = public_id(INTEGRATION_SOURCE_UUID);
        let mut request = test_log_request("claims");
        request.resource_logs[0]
            .resource
            .as_mut()
            .expect("resource")
            .attributes
            .push(string_attribute("maple_source_id", &claimed));
        let duplicate = request.resource_logs[0].clone();
        request.resource_logs.push(duplicate);
        let decoded = DecodedPayload::Logs(request);

        assert_eq!(claimed_source_ids(&decoded, &test_key()), vec![claimed]);
        let token = ResolvedIngestKey {
            key_type: IngestKeyType::Source,
            ..test_key()
        };
        assert!(claimed_source_ids(&decoded, &token).is_empty());
    }

    #[tokio::test]
    async fn session_event_rows_follow_the_source_signals() {
        let queue_dir = unique_main_test_dir("session-events-source-signals");
        let store = Arc::new(FakeKeyStore::default());
        // Routed to ClickHouse: the forward-mode fixture has no Tinybird pipeline.
        let routed = |allowed: &str| SourceRow {
            key: KeyRow {
                org_id: "org_se_custom".to_owned(),
                self_managed: true,
                clickhouse_ready: true,
            },
            config: Some(source_config(Some(allowed), None, "[]")),
            retention: RetentionRow::default(),
        };
        let sessions_only = "maple_src_session_events_sessions_only_000000";
        let events_only = "maple_src_session_events_events_only_0000000";
        let traces_only = "maple_src_session_events_traces_only_0000000";
        store.insert_source(sessions_only, routed(r#"["sessions"]"#));
        store.insert_source(events_only, routed(r#"["events"]"#));
        store.insert_source(traces_only, routed(r#"["traces"]"#));
        let state = test_app_state(
            store,
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;

        let body = concat!(
            r#"{"type":"custom","message":"signup_completed"}"#,
            "\n",
            r#"{"type":"click","message":"button#buy"}"#,
            "\n",
            r#"{"type":"custom","message":"plan_selected"}"#,
            "\n",
        );
        let send = |key: &'static str| {
            let state = &state;
            async move {
                handle_session_events_inner(
                    state,
                    &bearer_headers(key),
                    Bytes::from_static(body.as_bytes()),
                )
                .await
            }
        };

        assert_eq!(
            send(sessions_only).await.expect("sessions key is admitted"),
            1
        );
        assert_eq!(send(events_only).await.expect("events key is admitted"), 2);
        let denied = send(traces_only)
            .await
            .expect_err("traces-only key is refused");
        assert_eq!(denied.status, StatusCode::FORBIDDEN);

        let _ = std::fs::remove_dir_all(&queue_dir);
    }

    #[tokio::test]
    async fn source_token_resolves_from_sources_with_policy() {
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_src_resolves_from_custom_table_0000000";
        store.insert_source(
            raw_key,
            source_row(
                "org_custom",
                source_config(Some(r#"["logs"]"#), Some(10), "[]"),
            ),
        );
        let resolver = make_resolver(Arc::clone(&store));

        let resolved = resolver
            .resolve_ingest_key(raw_key)
            .await
            .expect("resolution should not fail")
            .expect("an enabled source resolves");
        assert_eq!(resolved.org_id, "org_custom");
        assert!(matches!(resolved.key_type, IngestKeyType::Source));
        let source = resolved.source.expect("source tokens carry their policy");
        assert_eq!(source.public_id, SOURCE_PUBLIC_ID);
        assert_eq!(source.rate_limit_rps, Some(10));
        assert!(source.allows(SourceSignal::Logs));
        assert!(!source.allows(SourceSignal::Traces));

        // A source token never falls through to the default key table.
        store.insert_private(
            "maple_src_only_in_default_table_000000000000",
            KeyRow {
                org_id: "org_wrong_table".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        assert!(resolver
            .resolve_ingest_key("maple_src_only_in_default_table_000000000000")
            .await
            .expect("resolution should not fail")
            .is_none());
    }

    #[tokio::test]
    async fn expired_sources_are_refused_and_paused_ones_dropped_with_success() {
        let queue_dir = unique_main_test_dir("source-401");
        let store = Arc::new(FakeKeyStore::default());
        let paused = "maple_src_paused_key_00000000000000000000000";
        let expired = "maple_src_expired_key_0000000000000000000000";
        let mut paused_config = source_config(None, None, "[]");
        paused_config.id = "1f8e6c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b".to_owned();
        paused_config.paused_at_ms = Some(current_time_millis() - 1_000);
        store.insert_source(paused, source_row("org_custom", paused_config));
        let mut expired_config = source_config(None, None, "[]");
        expired_config.expires_at_ms = Some(current_time_millis() - 1_000);
        store.insert_source(expired, source_row("org_custom", expired_config));
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            "http://127.0.0.1:1".to_owned(),
            Duration::from_secs(30),
        )
        .await;
        let body = Bytes::from(test_log_request("refused").encode_to_vec());

        let (response, decoded_bytes, org_id, items) =
            handle_signal_inner(&state, &test_headers(paused), body.clone(), Ingress::Otlp(Signal::Logs))
                .await
                .expect("a paused key is answered with success");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            (decoded_bytes, org_id.as_str(), items),
            (0, "org_custom", 0)
        );
        assert!(
            resolve_replay_key(&state, &bearer_headers(paused), &[SourceSignal::Events])
                .await
                .expect("the replay paths accept a paused key")
                .is_none(),
            "and drop what it sends"
        );
        assert!(
            store.source_uses.lock().unwrap().is_empty(),
            "dropped data does not count as use"
        );

        let (error, error_kind) =
            handle_signal_inner(&state, &test_headers(expired), body, Ingress::Otlp(Signal::Logs))
                .await
                .expect_err("an expired key is refused");
        assert_eq!(error.status, StatusCode::UNAUTHORIZED);
        assert_eq!(error.message, "Ingest key expired");
        assert_eq!(error_kind, "auth");

        let replay = rejected(
            resolve_replay_key(&state, &bearer_headers(expired), &[SourceSignal::Events]).await,
            "the replay paths check expiry too",
        );
        assert_eq!(replay.status, StatusCode::UNAUTHORIZED);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn accepted_source_data_records_its_use_once_per_interval() {
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_src_records_use_000000000000000000000";
        store.insert_source(
            raw_key,
            source_row("org_custom", source_config(None, None, "[]")),
        );
        let resolver = make_resolver(Arc::clone(&store));
        let resolved = resolver
            .resolve_ingest_key(raw_key)
            .await
            .expect("resolution should not fail")
            .expect("the key resolves");

        for _ in 0..3 {
            resolver.note_source_use(&resolved, false);
        }
        // The writes run on spawned tasks; give them a moment to land.
        for _ in 0..50 {
            if !store.source_uses.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            *store.source_uses.lock().unwrap(),
            vec![SOURCE_UUID.to_owned()]
        );
    }

    #[tokio::test]
    async fn static_store_resolves_source_tokens_without_a_policy() {
        let store: Arc<dyn KeyStore> = Arc::new(StaticKeyStore {
            org_id: "org_static".to_owned(),
        });
        let resolver = IngestKeyResolver {
            store: Arc::clone(&store),
            lookup_hmac_key: "test-hmac-key".to_owned(),
            cache: Cache::builder().max_capacity(16).build(),
            last_known: ingest_key_last_known_cache(INGEST_KEY_STALE_GRACE),
            refresh_backoff: ingest_key_refresh_backoff_cache(INGEST_KEY_REFRESH_BACKOFF),
            negative_cache: Cache::builder().max_capacity(16).build(),
            routing: Arc::new(OrgRoutingResolver {
                store,
                cache: Cache::builder().max_capacity(16).build(),
                last_known: org_routing_last_known_cache(),
                refresh_backoff: org_routing_refresh_backoff_cache(),
                read_timeout: ORG_ROUTING_READ_TIMEOUT,
            }),
            recent_key_uses: recent_key_uses_cache(),
            recent_key_rejections: recent_key_rejections_cache(),
            in_flight_key_uses: Arc::new(DashMap::new()),
            in_flight_key_rejections: Arc::new(DashMap::new()),
            lookup_semaphore: key_lookup_semaphore(),
            refresh_lookup_semaphore: key_refresh_semaphore(),
            source_claims: source_claims_cache(Duration::from_mins(1)),
            blocked_keys: Arc::default(),
        };
        let resolved = resolver
            .resolve_ingest_key("maple_src_static_backend_key_0000000000000")
            .await
            .expect("resolution should not fail")
            .expect("the static store accepts any well-formed key");
        assert_eq!(resolved.org_id, "org_static");
        assert!(matches!(resolved.key_type, IngestKeyType::Source));
        assert!(resolved.source.is_none());
    }

    /// A forward collector that keeps each `/v1/logs` body.
    async fn spawn_capturing_logs_collector(
    ) -> (String, tokio::sync::mpsc::UnboundedReceiver<Bytes>) {
        async fn capture(
            State(tx): State<tokio::sync::mpsc::UnboundedSender<Bytes>>,
            body: Bytes,
        ) -> StatusCode {
            drop(tx.send(body));
            StatusCode::OK
        }
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1/logs", post(capture))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), rx)
    }

    /// A `/v1/logs` collector that refuses every batch with `status`.
    async fn spawn_refusing_logs_collector(status: StatusCode) -> String {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/v1/logs", post(move || async move { status }));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    /// Waits for the spawned `last_used_at` writes to settle, then reads them.
    async fn recorded_key_uses(store: &FakeKeyStore) -> Vec<String> {
        tokio::time::sleep(Duration::from_millis(100)).await;
        store.source_uses.lock().unwrap().clone()
    }

    /// Waits for the spawned `last_rejected_at` writes to settle, then reads them.
    async fn recorded_rejections(store: &FakeKeyStore) -> Vec<(String, String)> {
        tokio::time::sleep(Duration::from_millis(100)).await;
        store.source_rejections.lock().unwrap().clone()
    }

    #[tokio::test]
    async fn a_batch_the_collector_refuses_does_not_count_as_key_use() {
        let forward_url = spawn_refusing_logs_collector(StatusCode::BAD_REQUEST).await;
        let queue_dir = unique_main_test_dir("source-refused");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_src_refused_by_collector_000000000000";
        store.insert_source(
            raw_key,
            source_row("org_custom", source_config(None, None, "[]")),
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        let body = Bytes::from(test_log_request("refused").encode_to_vec());

        let (response, _items, _org_id, metered_bytes) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            body,
            Ingress::Otlp(Signal::Logs),
        )
                .await
                .expect("a collector 4xx is relayed, not raised");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(metered_bytes, 0, "a refused batch is not billed");
        assert!(recorded_key_uses(&store).await.is_empty());

        // Over gRPC a collector 4xx refusal in Forward mode must surface a non-OK
        // gRPC status instead of silently acknowledging, and is not key use either.
        let resolved = state
            .resolver
            .resolve_ingest_key(raw_key)
            .await
            .expect("resolution should not fail")
            .expect("the test key resolves");
        let payload = test_log_request("refused over grpc");
        let decoded_bytes = payload.encoded_len();
        let status = accept_grpc_decoded(
            &state,
            Signal::Logs,
            DecodedPayload::Logs(payload),
            &resolved,
            KeyAdmission::Ingest,
            Received::unbudgeted(decoded_bytes),
            &ClaimOutcome::default(),
            None,
        )
        .await
        .expect_err("a collector 4xx refusal over gRPC must return an error status");
        assert_eq!(status.code(), tonic::Code::InvalidArgument);
        assert!(recorded_key_uses(&store).await.is_empty());

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn source_token_end_to_end_overrides_denies_and_rate_limits() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir("source-e2e");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_src_end_to_end_key_00000000000000000000";
        store.insert_source(
            raw_key,
            source_row(
                "org_custom_e2e",
                source_config(
                    Some(r#"["logs"]"#),
                    Some(2),
                    r#"[{"key":"service.name","value":"checkout","mode":"set"}]"#,
                ),
            ),
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        let body = Bytes::from(test_log_request("source").encode_to_vec());

        // Request 1: accepted, with the override in the forwarded payload.
        let (response, _, org_id, _) =
            handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Logs))
                .await
                .expect("an allowed signal is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(org_id, "org_custom_e2e");
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("the export is forwarded")
            .expect("forward channel should stay open");
        let forwarded = ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
        let resource = forwarded.resource_logs[0]
            .resource
            .as_ref()
            .expect("resource");
        let values = string_attributes(&resource.attributes);
        assert_eq!(values["service.name"], "checkout");
        assert_eq!(values["maple_org_id"], "org_custom_e2e");
        assert_eq!(values["maple_ingest_key_type"], "source");
        assert_eq!(values["maple_source_id"], SOURCE_PUBLIC_ID);
        assert_eq!(
            recorded_key_uses(&store).await,
            vec![SOURCE_UUID.to_owned()]
        );

        // A signal outside the allow-list is 403 on every transport.
        let (error, error_kind) =
            handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Traces))
                .await
                .expect_err("traces are not allowed");
        assert_eq!(error.status, StatusCode::FORBIDDEN);
        assert_eq!(
            error.message,
            "This ingest key is not allowed to send traces"
        );
        assert_eq!(error_kind, "forbidden");
        // The refusal is stamped on the source, so its health turns Failing.
        assert_eq!(
            recorded_rejections(&store).await,
            vec![(
                SOURCE_UUID.to_owned(),
                "Sent traces, which this source does not allow".to_owned()
            )]
        );
        let error = rejected(
            resolve_replay_key(&state, &bearer_headers(raw_key), &[SourceSignal::Events]).await,
            "product events are not allowed",
        );
        assert_eq!(error.status, StatusCode::FORBIDDEN);
        let status = rejected(
            admit_grpc_export(&state, &bearer_headers(raw_key), Signal::Metrics).await,
            "metrics over gRPC are not allowed",
        );
        assert_eq!(status.code(), tonic::Code::PermissionDenied);

        // Request 2 spends the last token of the 2 rps burst; request 3 is 429.
        handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Logs))
            .await
            .expect("the second request fits the burst");
        let (error, error_kind) =
            handle_signal_inner(&state, &test_headers(raw_key), body, Ingress::Otlp(Signal::Logs))
                .await
                .expect_err("the third request is over the limit");
        assert_eq!(error.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(error_kind, "throttle");
        let response = error.into_response();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|value| value.to_str().ok()),
            Some("1")
        );
        let status = rejected(
            admit_grpc_export(&state, &bearer_headers(raw_key), Signal::Logs).await,
            "gRPC shares the key's bucket",
        );
        assert_eq!(status.code(), tonic::Code::ResourceExhausted);
        // Later refusals inside the minute are not written again.
        assert_eq!(recorded_rejections(&store).await.len(), 1);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    impl FakeKeyStore {
        /// A `sources` row of `kind`: "default", "token" or "integration".
        fn insert_source_row(&self, org_id: &str, id: &str, kind: &'static str) {
            self.source_rows
                .lock()
                .unwrap()
                .push((org_id.to_owned(), id.to_owned(), kind));
        }

        /// Sets a connector's `source_id`.
        fn link_connector_source(&self, connector_id: &str, source_id: &str) {
            self.connector_sources
                .lock()
                .unwrap()
                .insert(connector_id.to_owned(), source_id.to_owned());
        }

        /// The connector's source as the `LEFT JOIN sources` reads it: same org only.
        fn joined_source(&self, connector_id: &str, org_id: &str) -> Option<PullSourceRow> {
            let source_id = self
                .connector_sources
                .lock()
                .unwrap()
                .get(connector_id)
                .cloned()?;
            let exists = self
                .source_rows
                .lock()
                .unwrap()
                .iter()
                .any(|row| row.0 == org_id && row.1 == source_id);
            exists.then(|| self.pull_source_row(&source_id))
        }

        fn with_joined_source(&self, connector_id: &str, row: GcpConnectorRow) -> GcpConnectorRow {
            GcpConnectorRow {
                source: self.joined_source(connector_id, &row.org_id),
                org_retention: self.org_retention(&row.org_id),
                ..row
            }
        }

        /// Stores an org's `org_retention_policies.retention_days`.
        fn set_org_retention(&self, org_id: &str, retention_days: &str) {
            self.org_retention
                .lock()
                .unwrap()
                .insert(org_id.to_owned(), retention_days.to_owned());
        }

        /// Stores a source's `sources.retention_days`.
        fn set_source_retention(&self, source_id: &str, retention_days: &str) {
            self.source_retention
                .lock()
                .unwrap()
                .insert(source_id.to_owned(), retention_days.to_owned());
        }

        /// The org's policy as the `LEFT JOIN org_retention_policies` reads it.
        fn org_retention(&self, org_id: &str) -> RetentionOverrides {
            let stored = self.org_retention.lock().unwrap().get(org_id).cloned();
            RetentionOverrides::parse(stored.as_deref())
        }

        /// A source's own overrides, as its `retention_days` column reads.
        fn source_retention(&self, source_id: &str) -> RetentionOverrides {
            let stored = self.source_retention.lock().unwrap().get(source_id).cloned();
            RetentionOverrides::parse(stored.as_deref())
        }

        fn retention_row(&self, org_id: &str, source_id: Option<&str>) -> RetentionRow {
            RetentionRow {
                org: self.org_retention(org_id),
                source: source_id
                    .map(|id| self.source_retention(id))
                    .unwrap_or_default(),
            }
        }

        fn pause_source(&self, id: &str, paused_at_ms: i64, paused_until_ms: Option<i64>) {
            self.source_pauses.lock().unwrap().insert(
                id.to_owned(),
                PauseWindow {
                    paused_at_ms: Some(paused_at_ms),
                    paused_until_ms,
                },
            );
        }

        fn pull_source_row(&self, id: &str) -> PullSourceRow {
            let pauses = self.source_pauses.lock().unwrap();
            PullSourceRow {
                id: id.to_owned(),
                pause: pauses.get(id).copied().unwrap_or_default(),
                retention: self.source_retention(id),
            }
        }
    }

    #[tokio::test]
    async fn default_keys_resolve_the_org_default_source_with_the_key() {
        let store = Arc::new(FakeKeyStore::default());
        let org_key = KeyRow {
            org_id: "org_with_default".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        };
        store.insert_private("maple_sk_with_default", org_key.clone());
        store.insert_private(
            "maple_sk_without_default",
            KeyRow {
                org_id: "org_without_default".to_owned(),
                ..org_key
            },
        );
        store.insert_source_row("org_with_default", DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row("org_with_default", INTEGRATION_SOURCE_UUID, "token");
        let resolver = make_resolver(Arc::clone(&store));

        for _ in 0..3 {
            let resolved = resolver
                .resolve_ingest_key("maple_sk_with_default")
                .await
                .unwrap()
                .expect("key resolves");
            assert_eq!(
                resolved.source_public_id(),
                Some(public_id(DEFAULT_SOURCE_UUID).as_str())
            );
            assert_eq!(resolved.source_row_id(), Some(DEFAULT_SOURCE_UUID));
        }
        // Read in the key's own query and cached with it: one lookup for three requests.
        assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);
        assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 0);

        let without = resolver
            .resolve_ingest_key("maple_sk_without_default")
            .await
            .unwrap()
            .expect("key resolves");
        assert_eq!(without.default_source, None);
        assert_eq!(without.source_public_id(), None);
    }

    #[tokio::test]
    async fn source_claims_verify_pull_sources_of_the_org_and_cache_both_answers() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
        // A push (token) source of the org itself is not claimable.
        store.insert_source_row("org_a", SOURCE_UUID, "token");
        store.insert_source_row("org_b", DEFAULT_SOURCE_UUID, "integration");
        let resolver = make_resolver(Arc::clone(&store));
        let own = public_id(INTEGRATION_SOURCE_UUID);
        let claims = vec![
            own.clone(),
            public_id(SOURCE_UUID),
            public_id(DEFAULT_SOURCE_UUID),
            "src_garbage!".to_owned(),
            "not-a-source".to_owned(),
        ];

        for _ in 0..2 {
            assert_eq!(
                resolver
                    .verify_source_claims("org_a", claims.clone())
                    .await
                    .active,
                vec![own.clone()]
            );
        }
        // One query for the three decodable claims; the second pass is all cache.
        assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 1);
        assert_eq!(store.claim_lookups.lock().unwrap()[0].len(), 3);
        assert_eq!(
            resolver
                .verify_source_claims("org_b", vec![public_id(DEFAULT_SOURCE_UUID)])
                .await
                .active,
            vec![public_id(DEFAULT_SOURCE_UUID)]
        );
    }

    #[tokio::test]
    async fn source_claims_are_deduped_and_capped_in_one_lookup() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
        let resolver = make_resolver(Arc::clone(&store));
        let own = public_id(INTEGRATION_SOURCE_UUID);
        let mut claims = vec![own.clone(), own.clone()];
        claims.extend((0..2_000).map(|_| public_id(&uuid::Uuid::new_v4().to_string())));

        assert_eq!(
            resolver
                .verify_source_claims("org_a", claims.clone())
                .await
                .active,
            vec![own.clone()]
        );
        let lookups = store.claim_lookups.lock().unwrap().clone();
        assert_eq!(lookups.len(), 1, "one query per request");
        assert_eq!(lookups[0].len(), MAX_SOURCE_CLAIMS);
        assert_eq!(lookups[0][0], INTEGRATION_SOURCE_UUID);

        // A real claim past the cap is never looked up, so it stays unverified.
        // Seven claims answered above plus one undecodable: none reach the store.
        let mut late = claims[2..1 + MAX_SOURCE_CLAIMS].to_vec();
        late.push("src_garbage!".to_owned());
        late.push(own);
        assert!(resolver
            .verify_source_claims("org_a", late)
            .await
            .active
            .is_empty());
        assert_eq!(store.claim_lookups.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_cached_claim_of_a_timed_pause_resumes_at_its_deadline() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
        store.pause_source(
            INTEGRATION_SOURCE_UUID,
            1,
            Some(current_time_millis() + 150),
        );
        let resolver = make_resolver(Arc::clone(&store));
        let own = public_id(INTEGRATION_SOURCE_UUID);

        let verified = resolver
            .verify_source_claims("org_a", vec![own.clone()])
            .await;
        assert_eq!(verified.paused, vec![own.clone()]);
        assert!(verified.active.is_empty());
        tokio::time::sleep(Duration::from_millis(200)).await;
        let verified = resolver
            .verify_source_claims("org_a", vec![own.clone()])
            .await;
        assert_eq!(verified.active, vec![own]);
        assert!(verified.paused.is_empty());
        // Judged from the cached window: no second lookup.
        assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn source_claim_lookup_errors_leave_claims_unverified_and_uncached() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
        let resolver = make_resolver(Arc::clone(&store));
        let own = public_id(INTEGRATION_SOURCE_UUID);

        store.source_errors.store(true, Ordering::Relaxed);
        assert!(resolver
            .verify_source_claims("org_a", vec![own.clone()])
            .await
            .active
            .is_empty());
        store.source_errors.store(false, Ordering::Relaxed);
        assert_eq!(
            resolver
                .verify_source_claims("org_a", vec![own.clone()])
                .await
                .active,
            vec![own]
        );
        assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn gcp_connectors_carry_their_integration_source_when_it_exists() {
        let (state, store, queue_dir) =
            gcp_logpush_state("gcp-integration-source", "http://127.0.0.1:1").await;
        store.insert_source_row("org_gcp", INTEGRATION_SOURCE_UUID, "integration");
        store.link_connector_source("gcp_conn_1", INTEGRATION_SOURCE_UUID);
        // A `source_id` naming another org's source joins nothing.
        store.insert_source_row("org_other", DEFAULT_SOURCE_UUID, "integration");
        store.link_connector_source("gcp_conn_off", DEFAULT_SOURCE_UUID);

        let with_source = state
            .gcp_resolver
            .resolve_connector("gcp_conn_1", "gcp-secret")
            .await
            .unwrap()
            .expect("connector resolves");
        assert_eq!(
            with_source.key.source_public_id(),
            Some(public_id(INTEGRATION_SOURCE_UUID).as_str())
        );
        assert!(!with_source.key.accepts_source_claims());
        let without = state
            .gcp_resolver
            .resolve_connector("gcp_conn_off", "gcp-secret-off")
            .await
            .unwrap()
            .expect("connector resolves");
        assert_eq!(without.key.source_public_id(), None);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn default_source_use_is_held_longer_and_skipped_for_claimed_batches() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            "maple_sk_default_use",
            KeyRow {
                org_id: "org_default_use".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.insert_source_row("org_default_use", DEFAULT_SOURCE_UUID, "default");
        let resolver = make_resolver(Arc::clone(&store));
        let resolved = resolver
            .resolve_ingest_key("maple_sk_default_use")
            .await
            .unwrap()
            .expect("key resolves");

        // A poller's batch (it kept a verified claim) is not default-source use.
        resolver.note_source_use(&resolved, true);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(store.source_uses.lock().unwrap().is_empty());

        resolver.note_source_use(&resolved, false);
        for _ in 0..50 {
            if !store.source_uses.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *store.source_uses.lock().unwrap(),
            vec![DEFAULT_SOURCE_UUID.to_owned()]
        );
        assert_eq!(
            resolver.recent_key_uses.get(DEFAULT_SOURCE_UUID).await,
            Some(DEFAULT_SOURCE_USE_WRITE_INTERVAL),
            "the default source is rewritten at most every five minutes"
        );
    }

    #[tokio::test]
    async fn default_key_end_to_end_keeps_verified_claims_and_records_unclaimed_default_use() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir("default-source-e2e");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_default_source_e2e";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_default_e2e".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.insert_source_row("org_default_e2e", DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row("org_default_e2e", INTEGRATION_SOURCE_UUID, "integration");
        store.insert_source_row("org_someone_else", SOURCE_UUID, "token");
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        let mut request = test_log_request("claims");
        let template = request.resource_logs[0].clone();
        request.resource_logs.clear();
        let claims = [
            Some(public_id(INTEGRATION_SOURCE_UUID)),
            Some(public_id(SOURCE_UUID)),
            Some("src_garbage!".to_owned()),
            None,
        ];
        for claim in &claims {
            let mut resource_logs = template.clone();
            if let Some(claim) = claim {
                let resource = resource_logs.resource.as_mut().expect("resource");
                resource
                    .attributes
                    .push(string_attribute("maple_source_id", claim));
            }
            request.resource_logs.push(resource_logs);
        }

        let (response, ..) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(request.encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("default key traffic is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("the export is forwarded")
            .expect("forward channel should stay open");
        let forwarded = ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
        let stamped: Vec<String> = forwarded
            .resource_logs
            .iter()
            .map(|resource_logs| {
                let resource = resource_logs.resource.as_ref().expect("resource");
                string_attributes(&resource.attributes)["maple_source_id"].clone()
            })
            .collect();
        let default_id = public_id(DEFAULT_SOURCE_UUID);
        assert_eq!(
            stamped,
            vec![
                public_id(INTEGRATION_SOURCE_UUID),
                default_id.clone(),
                default_id.clone(),
                default_id,
            ]
        );
        // The batch kept a poller's claim: its source is used, the default source is not.
        assert_eq!(
            recorded_key_uses(&store).await,
            vec![INTEGRATION_SOURCE_UUID.to_owned()]
        );

        let (response, ..) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            Bytes::from(test_log_request("no claims").encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("default key traffic is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            recorded_key_uses(&store).await,
            vec![
                INTEGRATION_SOURCE_UUID.to_owned(),
                DEFAULT_SOURCE_UUID.to_owned()
            ]
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    fn header_claimed_logs(header: Option<&str>, own_claim: Option<&str>) -> DecodedPayload {
        let mut request = test_log_request("header claim");
        let mut claimed = request.resource_logs[0].clone();
        if let Some(own_claim) = own_claim {
            claimed
                .resource
                .as_mut()
                .expect("resource")
                .attributes
                .push(string_attribute("maple_source_id", own_claim));
        }
        request.resource_logs.push(claimed);
        request.resource_logs.push(ResourceLogs::default());
        let mut decoded = DecodedPayload::Logs(request);
        let mut headers = HeaderMap::new();
        if let Some(header) = header {
            headers.insert(SOURCE_ID_HEADER, header.parse().expect("header value"));
        }
        apply_header_source_claim(&mut decoded, &headers, &test_key());
        decoded
    }

    fn resource_claims(decoded: &DecodedPayload) -> Vec<Option<String>> {
        let DecodedPayload::Logs(request) = decoded else {
            panic!("logs");
        };
        request
            .resource_logs
            .iter()
            .map(|r| {
                r.resource
                    .as_ref()
                    .and_then(|resource| source_id_claim(&resource.attributes))
                    .map(str::to_owned)
            })
            .collect()
    }

    #[test]
    fn the_source_header_claims_every_resource_without_its_own() {
        let header = public_id(INTEGRATION_SOURCE_UUID);
        let own = public_id(SOURCE_UUID);
        assert_eq!(
            resource_claims(&header_claimed_logs(Some(&header), Some(&own))),
            vec![Some(header.clone()), Some(own), Some(header)]
        );
        assert_eq!(
            resource_claims(&header_claimed_logs(Some("  "), None)),
            vec![None, None, None]
        );
        let oversized = "s".repeat(MAX_PUBLIC_ID_LEN + 1);
        assert_eq!(
            resource_claims(&header_claimed_logs(Some(&oversized), None)),
            vec![None, None, None]
        );
    }

    #[test]
    fn the_source_header_is_ignored_for_source_tokens() {
        let mut decoded = DecodedPayload::Logs(test_log_request("token"));
        let mut headers = HeaderMap::new();
        headers.insert(
            SOURCE_ID_HEADER,
            public_id(INTEGRATION_SOURCE_UUID)
                .parse()
                .expect("header value"),
        );
        let token = ResolvedIngestKey {
            key_type: IngestKeyType::Source,
            ..test_key()
        };
        apply_header_source_claim(&mut decoded, &headers, &token);
        assert_eq!(resource_claims(&decoded), vec![None]);
    }

    #[tokio::test]
    async fn header_claims_are_verified_like_attribute_claims() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir("header-source-claim");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_header_source_claim";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_header_claim".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.insert_source_row("org_header_claim", DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row("org_header_claim", INTEGRATION_SOURCE_UUID, "integration");
        store.insert_source_row("org_someone_else", SOURCE_UUID, "token");
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;

        let mut stamped = Vec::new();
        for header in [public_id(INTEGRATION_SOURCE_UUID), public_id(SOURCE_UUID)] {
            let mut headers = test_headers(raw_key);
            headers.insert(SOURCE_ID_HEADER, header.parse().expect("header value"));
            let (response, ..) = handle_signal_inner(
                &state,
                &headers,
                Bytes::from(test_log_request("header claim").encode_to_vec()),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect("default key traffic is accepted");
            assert_eq!(response.status(), StatusCode::OK);
            let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
                .await
                .expect("the export is forwarded")
                .expect("forward channel should stay open");
            let forwarded =
                ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
            let resource = forwarded.resource_logs[0]
                .resource
                .as_ref()
                .expect("resource");
            stamped.push(string_attributes(&resource.attributes)["maple_source_id"].clone());
        }
        // The org's own source is kept; another org's id gives way to the default source.
        assert_eq!(
            stamped,
            vec![
                public_id(INTEGRATION_SOURCE_UUID),
                public_id(DEFAULT_SOURCE_UUID)
            ]
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn paused_pull_source_claims_drop_only_their_resources() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir("paused-pull-source");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_paused_pull_source";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_paused".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.insert_source_row("org_paused", DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row("org_paused", INTEGRATION_SOURCE_UUID, "integration");
        store.insert_source_row("org_paused", SOURCE_UUID, "integration");
        // One paused until resumed; one whose timed pause already ended.
        store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);
        store.pause_source(SOURCE_UUID, 1, Some(2));
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        let request_with = |claims: &[Option<String>]| {
            let mut request = test_log_request("paused");
            let template = request.resource_logs[0].clone();
            request.resource_logs = claims
                .iter()
                .map(|claim| {
                    let mut resource_logs = template.clone();
                    if let Some(claim) = claim {
                        let resource = resource_logs.resource.as_mut().expect("resource");
                        resource
                            .attributes
                            .push(string_attribute("maple_source_id", claim));
                    }
                    resource_logs
                })
                .collect();
            Bytes::from(request.encode_to_vec())
        };
        let paused = Some(public_id(INTEGRATION_SOURCE_UUID));

        let (response, ..) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            request_with(&[paused.clone(), Some(public_id(SOURCE_UUID)), None]),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("default key traffic is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("the kept resources are forwarded")
            .expect("forward channel should stay open");
        let forwarded = ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
        let stamped: Vec<String> = forwarded
            .resource_logs
            .iter()
            .map(|resource_logs| {
                let resource = resource_logs.resource.as_ref().expect("resource");
                string_attributes(&resource.attributes)["maple_source_id"].clone()
            })
            .collect();
        assert_eq!(
            stamped,
            vec![public_id(SOURCE_UUID), public_id(DEFAULT_SOURCE_UUID)]
        );

        // Only paused resources: success to the sender, nothing forwarded.
        let (response, item_count, ..) = handle_signal_inner(
            &state,
            &test_headers(raw_key),
            request_with(&[paused.clone(), paused.clone()]),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("a paused source's batch is acked");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(item_count, 0);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "a paused source's batch must not be forwarded"
        );
        // A poller's batch, even with unclaimed resources beside a paused claim, is not default use.
        // Only the unpaused claim whose data was kept counts as used.
        handle_signal_inner(
            &state,
            &test_headers(raw_key),
            request_with(&[paused, None]),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("default key traffic is accepted");
        assert_eq!(
            recorded_key_uses(&store).await,
            vec![SOURCE_UUID.to_owned()]
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn paused_drops_meter_only_the_rest_and_the_claim_cap_is_no_bypass() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir("paused-pull-metering");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_paused_pull_metering";
        let org = "org_paused_meter";
        let key = KeyRow {
            org_id: org.to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        };
        store.insert_private(raw_key, key);
        store.insert_source_row(org, DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row(org, INTEGRATION_SOURCE_UUID, "integration");
        store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);
        let others: Vec<String> = (0..MAX_SOURCE_CLAIMS)
            .map(|_| uuid::Uuid::new_v4().to_string())
            .collect();
        for id in &others {
            store.insert_source_row(org, id, "integration");
        }
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        let paused = Some(public_id(INTEGRATION_SOURCE_UUID));
        let send = |claims: Vec<Option<String>>| {
            let mut request = test_log_request("metering");
            let template = request.resource_logs[0].clone();
            request.resource_logs = claims
                .iter()
                .map(|claim| {
                    let mut resource_logs = template.clone();
                    if let Some(claim) = claim {
                        let resource = resource_logs.resource.as_mut().expect("resource");
                        resource
                            .attributes
                            .push(string_attribute("maple_source_id", claim));
                    }
                    resource_logs
                })
                .collect();
            let body = request.encode_to_vec();
            let state = &state;
            async move {
                let len = body.len();
                let (.., metered) = handle_signal_inner(
                    state,
                    &test_headers(raw_key),
                    Bytes::from(body),
                    Ingress::Otlp(Signal::Logs),
                )
                .await
                .expect("default key traffic is accepted");
                (len, metered)
            }
        };
        async fn forwarded_resources(
            rx: &mut tokio::sync::mpsc::UnboundedReceiver<Bytes>,
        ) -> usize {
            let body = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .expect("forwarded")
                .expect("forward channel should stay open");
            ExportLogsServiceRequest::decode(body)
                .expect("protobuf")
                .resource_logs
                .len()
        }

        // Nothing dropped: metered exactly as received.
        let (len, metered) = send(vec![None]).await;
        assert_eq!(metered, len);
        assert_eq!(forwarded_resources(&mut forward_rx).await, 1);
        // Half dropped: only the retained share is metered.
        let (len, metered) = send(vec![paused.clone(), None]).await;
        assert!(metered > 0 && metered < len, "{metered} of {len}");
        assert_eq!(forwarded_resources(&mut forward_rx).await, 1);

        // The paused claim comes after the cap's worth of others: still dropped.
        let mut claims: Vec<Option<String>> = others.iter().map(|id| Some(public_id(id))).collect();
        claims.extend([paused, None]);
        let (len, metered) = send(claims).await;
        assert!(metered < len);
        assert_eq!(
            forwarded_resources(&mut forward_rx).await,
            MAX_SOURCE_CLAIMS + 1
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn gcp_logpush_acks_and_drops_while_the_integration_source_is_paused() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, store, queue_dir) = gcp_logpush_state("gcp-logpush-paused", &ch_url).await;
        store.insert_source_row("org_gcp", INTEGRATION_SOURCE_UUID, "integration");
        store.link_connector_source("gcp_conn_1", INTEGRATION_SOURCE_UUID);
        store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);

        let dropped = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_LOG_ENTRY).await;
        assert_eq!(dropped.status(), StatusCode::OK);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), ch_rx.recv())
                .await
                .is_err(),
            "nothing may be stored while the source is paused"
        );
        assert!(recorded_key_uses(&store).await.is_empty());

        drop(std::fs::remove_dir_all(queue_dir));
    }
    #[tokio::test]
    async fn source_claims_are_accepted_only_for_integration_sources() {
        let store = Arc::new(FakeKeyStore::default());
        store.insert_source_row("org_kinds", DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row("org_kinds", SOURCE_UUID, "token");
        store.insert_source_row("org_kinds", INTEGRATION_SOURCE_UUID, "integration");
        let resolver = make_resolver(Arc::clone(&store));

        let verified = resolver
            .verify_source_claims(
                "org_kinds",
                vec![
                    public_id(DEFAULT_SOURCE_UUID),
                    public_id(SOURCE_UUID),
                    public_id(INTEGRATION_SOURCE_UUID),
                ],
            )
            .await;
        assert_eq!(verified.active, vec![public_id(INTEGRATION_SOURCE_UUID)]);
        assert!(verified.paused.is_empty());
    }

    #[tokio::test]
    async fn a_verified_claim_records_use_for_its_source_once_per_interval() {
        let (forward_url, _forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir("claimed-source-use");
        let store = Arc::new(FakeKeyStore::default());
        let raw_key = "maple_sk_claimed_source_use";
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: "org_claimed_use".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.insert_source_row("org_claimed_use", DEFAULT_SOURCE_UUID, "default");
        store.insert_source_row("org_claimed_use", INTEGRATION_SOURCE_UUID, "integration");
        // A token source claimed with the default key is not verified, so not used.
        store.insert_source_row("org_claimed_use", SOURCE_UUID, "token");
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        let mut request = test_log_request("claimed use");
        let template = request.resource_logs[0].clone();
        request.resource_logs = [INTEGRATION_SOURCE_UUID, SOURCE_UUID]
            .iter()
            .map(|id| {
                let mut resource_logs = template.clone();
                let resource = resource_logs.resource.as_mut().expect("resource");
                resource
                    .attributes
                    .push(string_attribute("maple_source_id", &public_id(id)));
                resource_logs
            })
            .collect();
        let body = Bytes::from(request.encode_to_vec());

        for _ in 0..2 {
            let (response, ..) =
                handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Logs))
                    .await
                    .expect("default key traffic is accepted");
            assert_eq!(response.status(), StatusCode::OK);
        }
        assert_eq!(
            recorded_key_uses(&store).await,
            vec![INTEGRATION_SOURCE_UUID.to_owned()]
        );
        assert_eq!(
            state
                .resolver
                .recent_key_uses
                .get(INTEGRATION_SOURCE_UUID)
                .await,
            Some(SOURCE_USE_WRITE_INTERVAL)
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// Two Cloudflare Logpush connectors of one org: `cf_with_source`, linked to
    /// `INTEGRATION_SOURCE_UUID`, and `cf_without_source`, whose org has no OAuth link.
    async fn cloudflare_logpush_state(
        name: &str,
    ) -> (
        AppState,
        Arc<FakeKeyStore>,
        PathBuf,
        tokio::sync::mpsc::UnboundedReceiver<Bytes>,
    ) {
        let (forward_url, forward_rx) = spawn_capturing_logs_collector().await;
        let queue_dir = unique_main_test_dir(name);
        let store = Arc::new(FakeKeyStore::default());
        for connector_id in ["cf_with_source", "cf_without_source"] {
            store.insert_connector(
                connector_id,
                "connector-secret",
                ConnectorRow {
                    org_id: "org_cf_source".to_owned(),
                    service_name: "cloudflare/example.com".to_owned(),
                    zone_name: "example.com".to_owned(),
                    dataset: "http_requests".to_owned(),
                    enabled: true,
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
        }
        store.insert_source_row("org_cf_source", INTEGRATION_SOURCE_UUID, "integration");
        store.link_connector_source("cf_with_source", INTEGRATION_SOURCE_UUID);
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        (state, store, queue_dir, forward_rx)
    }

    const CLOUDFLARE_BATCH: &[u8] =
        b"{\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":200}\n";

    async fn cloudflare_push(
        state: &AppState,
        connector_id: &str,
    ) -> Result<(Response, usize, String, LogpushOutcome), (ApiError, &'static str)> {
        handle_cloudflare_logpush_inner(
            state,
            connector_id,
            Some("connector-secret"),
            &HeaderMap::new(),
            Bytes::from_static(CLOUDFLARE_BATCH),
        )
        .await
    }

    #[tokio::test]
    async fn cloudflare_logpush_stamps_and_uses_its_connector_source_only_when_it_has_one() {
        let (state, store, queue_dir, mut forward_rx) =
            cloudflare_logpush_state("cloudflare-logpush-source").await;

        let mut stamped = Vec::new();
        for connector_id in ["cf_with_source", "cf_without_source"] {
            let (response, item_count, _, outcome) = cloudflare_push(&state, connector_id)
                .await
                .expect("a log batch is accepted");
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!((item_count, outcome), (1, LogpushOutcome::Accepted));
            let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
                .await
                .expect("the batch is forwarded")
                .expect("forward channel should stay open");
            let forwarded =
                ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
            let resource = forwarded.resource_logs[0]
                .resource
                .as_ref()
                .expect("resource");
            stamped.push(string_attributes(&resource.attributes).remove("maple_source_id"));
        }
        assert_eq!(
            stamped,
            vec![Some(public_id(INTEGRATION_SOURCE_UUID)), None]
        );
        assert_eq!(
            recorded_key_uses(&store).await,
            vec![INTEGRATION_SOURCE_UUID.to_owned()]
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn cloudflare_logpush_acks_and_drops_while_its_source_is_paused() {
        let (state, store, queue_dir, mut forward_rx) =
            cloudflare_logpush_state("cloudflare-logpush-paused").await;
        store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);

        let (response, item_count, org_id, outcome) = cloudflare_push(&state, "cf_with_source")
            .await
            .expect("a paused source's batch is acked");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            (item_count, org_id.as_str(), outcome),
            (0, "org_cf_source", LogpushOutcome::SourcePaused)
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "nothing may be stored while the source is paused"
        );
        assert!(recorded_key_uses(&store).await.is_empty());
        assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);

        // The org's other connector has no source, so it is not paused with it.
        let (_, item_count, _, outcome) = cloudflare_push(&state, "cf_without_source")
            .await
            .expect("a log batch is accepted");
        assert_eq!((item_count, outcome), (1, LogpushOutcome::Accepted));

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[test]
    fn fleet_size_defaults_to_one_and_refuses_zero() {
        assert_eq!(parse_fleet_size(None), Ok(1));
        assert_eq!(parse_fleet_size(Some("4".to_owned())), Ok(4));
        assert!(parse_fleet_size(Some("0".to_owned())).is_err());
        assert!(parse_fleet_size(Some("many".to_owned())).is_err());
    }

    // Ingest rules in the gateway (docs/ingest-rules.md).

    impl FakeKeyStore {
        /// Stores `rules` (spec JSON, in position order) as the org's enabled rules.
        fn set_ingest_rules(&self, org_id: &str, rules: &[serde_json::Value]) {
            let rows = IngestRuleRows {
                rules: rules
                    .iter()
                    .enumerate()
                    .map(|(index, rule)| (format!("rule_{index}"), rule.to_string()))
                    .collect(),
                hash_salt: "test-salt".to_owned(),
            };
            self.ingest_rules
                .lock()
                .unwrap()
                .insert(org_id.to_owned(), rows);
        }
    }

    /// Turns ingest rules on for `state`, reading them from `store`.
    fn with_ingest_rules(mut state: AppState, store: &Arc<FakeKeyStore>) -> AppState {
        state.ingest_rule_resolver = IngestRuleResolver::new(
            Arc::<FakeKeyStore>::clone(store),
            true,
            Duration::from_secs(30),
            16,
        );
        state
    }

    fn mask_emails_rule() -> serde_json::Value {
        serde_json::json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                "scopes": ["attributes", "body"], "method": "mask" }
        })
    }

    fn drop_debug_logs_rule() -> serde_json::Value {
        serde_json::json!({
            "signals": ["logs"],
            "conditions": [{ "field": "severity", "op": "lt", "value": "info" }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        })
    }

    /// A one-record log request at `severity_number`.
    fn log_request_at(message: &str, severity_number: i32) -> ExportLogsServiceRequest {
        let mut request = test_log_request(message);
        request.resource_logs[0].scope_logs[0].log_records[0].severity_number = severity_number;
        request
    }

    fn forwarded_bodies(request: &ExportLogsServiceRequest) -> Vec<String> {
        request
            .resource_logs
            .iter()
            .flat_map(|resource| &resource.scope_logs)
            .flat_map(|scope| &scope.log_records)
            .filter_map(|record| match record.body.as_ref()?.value.as_ref()? {
                any_value::Value::StringValue(text) => Some(text.clone()),
                _ => None,
            })
            .collect()
    }

    async fn next_forwarded_logs(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<Bytes>,
    ) -> ExportLogsServiceRequest {
        let body = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("forwarded")
            .expect("forward channel should stay open");
        ExportLogsServiceRequest::decode(body).expect("protobuf")
    }

    /// A forward-mode state for one private key whose org is `org`, plus its store.
    async fn rules_forward_state(
        name: &str,
        raw_key: &str,
        org: &str,
        forward_url: String,
    ) -> (AppState, Arc<FakeKeyStore>, PathBuf) {
        let queue_dir = unique_main_test_dir(name);
        let store = Arc::new(FakeKeyStore::default());
        store.insert_private(
            raw_key,
            KeyRow {
                org_id: org.to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        let state = test_app_state(
            Arc::clone(&store),
            queue_dir.clone(),
            forward_url,
            Duration::from_secs(30),
        )
        .await;
        (state, store, queue_dir)
    }

    #[tokio::test]
    async fn forwarded_logs_carry_redacted_values_only() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_forward";
        let (state, store, queue_dir) =
            rules_forward_state("rules-forward", raw_key, "org_rules_forward", forward_url).await;
        store.set_ingest_rules("org_rules_forward", &[mask_emails_rule()]);
        let state = with_ingest_rules(state, &store);

        let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
        let (response, ..) = handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
            .await
            .expect("accepted");
        assert_eq!(response.status(), StatusCode::OK);
        let forwarded = next_forwarded_logs(&mut forward_rx).await;
        assert_eq!(forwarded_bodies(&forwarded), ["login from [REDACTED:email]"]);

        // The counts reach the stats table on the next flush.
        state.ingest_rule_stats.flush(store.as_ref()).await;
        let rows = store.ingest_rule_stats.lock().unwrap().clone();
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!((rows[0].rule_id.as_str(), rows[0].signal), ("rule_0", "logs"));
        assert_eq!((rows[0].counts.matched, rows[0].counts.redacted_values), (1, 1));

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_dropped_debug_log_is_not_forwarded_and_meters_nothing() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_drop";
        let (state, store, queue_dir) =
            rules_forward_state("rules-drop", raw_key, "org_rules_drop", forward_url).await;
        store.set_ingest_rules("org_rules_drop", &[drop_debug_logs_rule()]);
        let state = with_ingest_rules(state, &store);

        let body = log_request_at("noisy debug line", 5).encode_to_vec();
        let (response, item_count, _, metered) =
            handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
                .await
                .expect("a fully dropped batch is still acked");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!((item_count, metered), (0, 0));
        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "a dropped log must not be forwarded"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_partial_drop_meters_only_what_is_kept() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_partial";
        let (state, store, queue_dir) =
            rules_forward_state("rules-partial", raw_key, "org_rules_partial", forward_url).await;
        store.set_ingest_rules("org_rules_partial", &[drop_debug_logs_rule()]);
        let state = with_ingest_rules(state, &store);

        let mut request = log_request_at("kept info line", 9);
        let mut debug = request.resource_logs[0].scope_logs[0].log_records[0].clone();
        debug.severity_number = 5;
        debug.body = Some(AnyValue {
            value: Some(any_value::Value::StringValue("dropped debug line".to_owned())),
        });
        request.resource_logs[0].scope_logs[0].log_records.push(debug);
        let body = request.encode_to_vec();
        let received = body.len();
        let (_, item_count, _, metered) =
            handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
                .await
                .expect("accepted");
        assert_eq!(item_count, 1);
        assert!(metered > 0 && metered < received, "{metered} of {received}");
        let forwarded = next_forwarded_logs(&mut forward_rx).await;
        assert_eq!(forwarded_bodies(&forwarded), ["kept info line"]);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn disabled_ingest_rules_never_query_the_store() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_off";
        let (state, store, queue_dir) =
            rules_forward_state("rules-off", raw_key, "org_rules_off", forward_url).await;
        store.set_ingest_rules("org_rules_off", &[mask_emails_rule()]);
        // `test_app_state` builds its config with ingest rules turned off.

        let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
        let (_, _, _, metered) =
            handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body.clone()), Ingress::Otlp(Signal::Logs))
                .await
                .expect("accepted");
        assert_eq!(metered, body.len());
        let forwarded = next_forwarded_logs(&mut forward_rx).await;
        assert_eq!(forwarded_bodies(&forwarded), ["login from jane@example.com"]);
        assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 0);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_failed_rule_lookup_keeps_serving_the_last_good_rules() {
        let store = Arc::new(FakeKeyStore::default());
        store.set_ingest_rules("org_rules_lkg", &[mask_emails_rule(), drop_debug_logs_rule()]);
        let resolver = IngestRuleResolver::new(
            Arc::<FakeKeyStore>::clone(&store),
            true,
            Duration::from_secs(30),
            16,
        );
        let loaded = |rules: Result<Arc<rules_gateway::OrgRules>, rules_gateway::RulesUnavailable>| {
            rules.expect("rules resolve").compiled.len()
        };
        // Concurrent misses share one fetch.
        let (a, b, c) = tokio::join!(
            resolver.resolve_rules("org_rules_lkg"),
            resolver.resolve_rules("org_rules_lkg"),
            resolver.resolve_rules("org_rules_lkg"),
        );
        assert_eq!((loaded(a), loaded(b), loaded(c)), (2, 2, 2));
        assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 1);

        store.ingest_rule_errors.store(true, Ordering::Relaxed);
        resolver.expire("org_rules_lkg").await;
        assert_eq!(loaded(resolver.resolve_rules("org_rules_lkg").await), 2);
        assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 2);
        // Within the backoff the store is not asked again.
        assert_eq!(loaded(resolver.resolve_rules("org_rules_lkg").await), 2);
        assert_eq!(store.ingest_rule_fetches.load(Ordering::Relaxed), 2);

        // An org never loaded has nothing safe to fall back on.
        assert!(resolver.resolve_rules("org_never_loaded").await.is_err());
    }

    #[tokio::test]
    async fn a_rule_lookup_with_nothing_to_fall_back_on_refuses_with_a_retryable_503() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_closed";
        let (state, store, queue_dir) =
            rules_forward_state("rules-closed", raw_key, "org_rules_closed", forward_url).await;
        store.set_ingest_rules("org_rules_closed", &[mask_emails_rule()]);
        store.ingest_rule_errors.store(true, Ordering::Relaxed);
        let state = with_ingest_rules(state, &store);

        let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
        let Err((error, _)) =
            handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs)).await
        else {
            panic!("an unredactable payload must not be accepted");
        };
        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            error.into_response().headers().get(RETRY_AFTER),
            Some(&HeaderValue::from_static("5"))
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "nothing may be forwarded unredacted"
        );

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    /// Sends one email-bearing log as `raw_key` and returns the refusal and the kind its span
    /// records; nothing may be forwarded.
    async fn refused_unforwarded(
        state: &AppState,
        raw_key: &str,
        forward_rx: &mut tokio::sync::mpsc::UnboundedReceiver<Bytes>,
    ) -> (ApiError, &'static str) {
        let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
        let Err((error, kind)) =
            handle_signal_inner(state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs)).await
        else {
            panic!("the payload must be refused");
        };
        assert!(
            tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
                .await
                .is_err(),
            "nothing may be forwarded unredacted"
        );
        (error, kind)
    }

    #[tokio::test]
    async fn rules_past_the_org_regex_budget_refuse_that_org_only() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_heavy";
        let (state, store, queue_dir) =
            rules_forward_state("rules-heavy", raw_key, "org_rules_heavy", forward_url).await;
        // Each `\w{17}` compiles to just under 1 MiB; 24 of them pass the org budget.
        let heavy = serde_json::json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": [], "patterns": [r"\w{17}"],
                "scopes": ["attributes"], "method": "mask" }
        });
        let mut rules = vec![mask_emails_rule()];
        rules.extend(std::iter::repeat_n(heavy, 24));
        store.set_ingest_rules("org_rules_heavy", &rules);
        let other_key = "maple_sk_rules_light";
        store.insert_private(
            other_key,
            KeyRow {
                org_id: "org_rules_light".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            },
        );
        store.set_ingest_rules("org_rules_light", &[mask_emails_rule()]);
        let state = with_ingest_rules(state, &store);

        for _ in 0..2 {
            let (error, _) = refused_unforwarded(&state, raw_key, &mut forward_rx).await;
            assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        }
        assert_eq!(
            store.ingest_rule_fetches.load(Ordering::Relaxed),
            1,
            "the refusal is cached, not recompiled per request"
        );

        let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
        handle_signal_inner(&state, &test_headers(other_key), Bytes::from(body), Ingress::Otlp(Signal::Logs))
            .await
            .expect("another org's rules still apply");
        let forwarded = next_forwarded_logs(&mut forward_rx).await;
        assert_eq!(forwarded_bodies(&forwarded), ["login from [REDACTED:email]"]);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn a_payload_past_the_rule_scan_budget_is_refused_with_413() {
        let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
        let raw_key = "maple_sk_rules_scan";
        let (mut state, store, queue_dir) =
            rules_forward_state("rules-scan", raw_key, "org_rules_scan", forward_url).await;
        store.set_ingest_rules("org_rules_scan", &[mask_emails_rule()]);
        // The 27-byte body is scanned again after a mask: 54 bytes.
        state.ingest_rule_resolver =
            IngestRuleResolver::new(Arc::<FakeKeyStore>::clone(&store), true, Duration::from_secs(30), 16)
                .with_scan_budget(40);

        let (error, kind) = refused_unforwarded(&state, raw_key, &mut forward_rx).await;
        assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
        // `kind` is what the HTTP server span records.
        assert_eq!(
            otel_status_for_rejection(error.status.as_u16(), kind),
            "Error",
            "the sender's data is lost, so the span must count as an error"
        );

        // Over gRPC the refusal is a code exporters do not retry.
        let resolved = state
            .resolver
            .resolve_ingest_key(raw_key)
            .await
            .expect("resolution should not fail")
            .expect("the test key resolves");
        let payload = log_request_at("login from jane@example.com", 9);
        let decoded_bytes = payload.encoded_len();
        let status = accept_grpc_decoded(
            &state,
            Signal::Logs,
            DecodedPayload::Logs(payload),
            &resolved,
            KeyAdmission::Ingest,
            Received::unbudgeted(decoded_bytes),
            &ClaimOutcome::default(),
            None,
        )
        .await
        .expect_err("past the scan budget");
        assert_eq!(status.code(), tonic::Code::Internal);
        assert_eq!(grpc_otel_status_for_rejection(status.code()), "Error");

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn rule_stats_count_only_payloads_the_collector_took() {
        let forward_url = spawn_refusing_logs_collector(StatusCode::SERVICE_UNAVAILABLE).await;
        let raw_key = "maple_sk_rules_refused";
        let (state, store, queue_dir) =
            rules_forward_state("rules-refused", raw_key, "org_rules_refused", forward_url).await;
        store.set_ingest_rules("org_rules_refused", &[mask_emails_rule()]);
        let state = with_ingest_rules(state, &store);

        let body = log_request_at("login from jane@example.com", 9).encode_to_vec();
        let accepted =
            handle_signal_inner(&state, &test_headers(raw_key), Bytes::from(body), Ingress::Otlp(Signal::Logs)).await;
        assert!(
            accepted.map_or(true, |(response, ..)| !response.status().is_success()),
            "the collector refused the batch"
        );
        state.ingest_rule_stats.flush(store.as_ref()).await;
        assert!(store.ingest_rule_stats.lock().unwrap().is_empty());

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    const GCP_EMAIL_LOG_ENTRY: &str = r#"{
        "logName": "projects/my-project/logs/run.googleapis.com%2Fstdout",
        "insertId": "insert-2",
        "timestamp": "2025-03-07T12:34:56.123456789Z",
        "severity": "WARNING",
        "textPayload": "password reset for jane@example.com",
        "resource": {
            "type": "cloud_run_revision",
            "labels": {
                "project_id": "my-project",
                "service_name": "checkout",
                "revision_name": "checkout-00042-abc",
                "location": "europe-west4"
            }
        }
    }"#;

    /// `gcp_logpush_state` with ingest rules on, before it is shared.
    async fn gcp_rules_state(
        name: &str,
        clickhouse_url: &str,
        rules: &[serde_json::Value],
    ) -> (AppState, Arc<FakeKeyStore>, PathBuf) {
        let (state, store, queue_dir) = gcp_logpush_state(name, clickhouse_url).await;
        let Ok(state) = Arc::try_unwrap(state) else {
            panic!("the GCP test state is not shared yet");
        };
        store.set_ingest_rules("org_gcp", rules);
        let state = with_ingest_rules(state, &store);
        (state, store, queue_dir)
    }

    #[tokio::test]
    async fn stored_rows_hold_the_redacted_value_never_the_raw_one() {
        let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
        let (state, _store, queue_dir) =
            gcp_rules_state("rules-gcp-redact", &ch_url, &[mask_emails_rule()]).await;
        let state = Arc::new(state);

        let accepted = gcp_push(&state, "gcp_conn_1", Some("gcp-secret"), GCP_EMAIL_LOG_ENTRY).await;
        assert_eq!(accepted.status(), StatusCode::OK);
        let stored = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
            .await
            .expect("the entry should reach the org's ClickHouse")
            .expect("ClickHouse channel should stay open");
        assert!(stored.query.starts_with("INSERT INTO logs"));
        assert!(stored.body.contains("password reset for [REDACTED:email]"), "{}", stored.body);
        assert!(!stored.body.contains("jane@example.com"), "{}", stored.body);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[tokio::test]
    async fn cloudflare_batches_meter_only_what_the_rules_leave() {
        let (state, store, queue_dir, mut forward_rx) =
            cloudflare_logpush_state("rules-cloudflare-meter").await;
        // Drops the INFO (200) record and keeps the WARN (404) one.
        store.set_ingest_rules(
            "org_cf_source",
            &[serde_json::json!({
                "signals": ["logs"],
                "conditions": [{ "field": "severity", "op": "lt", "value": "warn" }],
                "action": { "_tag": "drop", "keepPercent": 0 }
            })],
        );
        let state = with_ingest_rules(state, &store);
        let (state, mut autumn_rx) = with_fake_autumn(state).await;
        const BATCH: &[u8] = b"{\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":200}\n\
            {\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":404}\n";

        let (response, ..) = handle_cloudflare_logpush_inner(
            &state,
            "cf_without_source",
            Some("connector-secret"),
            &HeaderMap::new(),
            Bytes::from_static(BATCH),
        )
        .await
        .expect("accepted");
        assert_eq!(response.status(), StatusCode::OK);
        let forwarded = next_forwarded_logs(&mut forward_rx).await;
        assert_eq!(forwarded.resource_logs[0].scope_logs[0].log_records.len(), 1);
        let calls = drain_autumn_calls(&mut autumn_rx).await;
        let tracked = tracked(&calls);
        let unscaled = billable_gb(BATCH.len() as u64);
        assert_eq!(tracked.len(), 1, "{tracked:?}");
        assert_eq!(tracked[0].0, "logs");
        assert!(tracked[0].1 > 0.0 && tracked[0].1 < unscaled, "{} of {unscaled}", tracked[0].1);

        drop(std::fs::remove_dir_all(&queue_dir));
    }

    #[test]
    fn retained_share_composes_and_never_exceeds_what_was_received() {
        let mut retained = Retained::default();
        assert_eq!(retained.metered_bytes(1_000), 1_000);
        // A paused-source drop keeps half, then the rules keep half of that.
        retained.retain(200, 100);
        retained.retain(80, 40);
        assert_eq!(retained.metered_bytes(1_000), 250);
        // Hashing that grows the payload bills no more than before it.
        retained.retain(40, 60);
        assert_eq!(retained.metered_bytes(1_000), 250);
        // Items are what the rules left, recounted, not the count before them.
        assert_eq!(retained.metered_items(3), 3);
        retained.kept_items = Some(1);
        assert_eq!(retained.metered_items(3), 1);
    }

    #[test]
    fn rule_stats_upsert_numbers_every_row_and_adds_on_conflict() {
        let sql = ingest_rule_stats_upsert_sql(2);
        assert!(sql.contains(
            "($1, $2, to_timestamp($3::bigint / 1000.0), $4, $5::bigint, $6::bigint, $7::bigint, $8::bigint, $9::bigint), \
             ($10, $11, to_timestamp($12::bigint / 1000.0), $13, $14::bigint, $15::bigint, $16::bigint, $17::bigint, $18::bigint)"
        ));
        assert!(sql.contains("dropped_bytes = org_ingest_rule_stats.dropped_bytes + EXCLUDED.dropped_bytes"));
        assert!(sql.contains("parse_failed = org_ingest_rule_stats.parse_failed + EXCLUDED.parse_failed"));
    }

    /// Prometheus remote write, posted over HTTP to the gateway's own routes.
    mod prometheus_write {
        use super::*;
        use maple_ingest::prometheus_remote_write::{
            Label, MetricMetadata, MetricType, Sample, TimeSeries, WriteRequest, STALE_NAN_BITS,
        };

        const T0: i64 = 1_700_000_000_000;

        fn series(labels: &[(&str, &str)], samples: &[(f64, i64)]) -> TimeSeries {
            TimeSeries {
                labels: labels
                    .iter()
                    .map(|(name, value)| Label {
                        name: (*name).to_owned(),
                        value: (*value).to_owned(),
                    })
                    .collect(),
                samples: samples
                    .iter()
                    .map(|&(value, timestamp)| Sample { value, timestamp })
                    .collect(),
                exemplars: Vec::new(),
                histograms: Vec::new(),
            }
        }

        fn snappy(plain: &[u8]) -> Vec<u8> {
            snap::raw::Encoder::new().compress_vec(plain).unwrap()
        }

        /// One scrape of an `api` target as Prometheus would write it: a counter, a
        /// gauge, two buckets of a classic histogram, and what Maple does not store.
        fn scrape() -> WriteRequest {
            let target = [("instance", "10.0.0.1:9090"), ("job", "api")];
            let with = |name: &'static str, extra: &[(&'static str, &'static str)]| {
                let mut labels = vec![("__name__", name)];
                labels.extend_from_slice(extra);
                labels.extend_from_slice(&target);
                labels
            };
            WriteRequest {
                timeseries: vec![
                    series(
                        &with("http_requests_total", &[("code", "200")]),
                        &[(1027.0, T0)],
                    ),
                    series(&with("process_resident_memory_bytes", &[]), &[(5.5e7, T0)]),
                    series(
                        &with("rpc_duration_seconds_bucket", &[("le", "0.5")]),
                        &[(12.0, T0)],
                    ),
                    series(
                        &with("rpc_duration_seconds_bucket", &[("le", "+Inf")]),
                        &[(20.0, T0)],
                    ),
                    series(&with("up", &[]), &[(f64::from_bits(STALE_NAN_BITS), T0)]),
                    series(&target, &[(1.0, T0)]),
                ],
                metadata: vec![MetricMetadata {
                    kind: MetricType::Gauge.into(),
                    metric_family_name: "process_resident_memory_bytes".to_owned(),
                    help: "Resident memory size in bytes.".to_owned(),
                    unit: "bytes".to_owned(),
                }],
            }
        }

        /// A gateway with one private key, forwarding to `forward_endpoint`.
        async fn gateway_state(
            raw_key: &str,
            org_id: &str,
            queue_dir: &std::path::Path,
            forward_endpoint: String,
        ) -> AppState {
            let store = Arc::new(FakeKeyStore::default());
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: org_id.to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            test_app_state(
                store,
                queue_dir.to_path_buf(),
                forward_endpoint,
                Duration::from_secs(30),
            )
            .await
        }

        /// Serves the gateway's routes on a local port; returns the remote write URL.
        async fn serve(state: AppState) -> String {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let url = format!(
                "http://{}{}",
                listener.local_addr().unwrap(),
                prometheus_remote_write::ROUTE
            );
            let app = ingest_routes().with_state(Arc::new(state));
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            url
        }

        /// A request with the headers Prometheus sets on a 1.0 remote write.
        fn remote_write(url: &str, body: Vec<u8>) -> reqwest::RequestBuilder {
            Client::new()
                .post(url)
                .header(CONTENT_ENCODING, "snappy")
                .header(CONTENT_TYPE, "application/x-protobuf")
                .header("X-Prometheus-Remote-Write-Version", "0.1.0")
                .header("User-Agent", "Prometheus/3.5.0")
                .body(body)
        }

        /// The response's status and the `code` of its error envelope.
        async fn outcome(request: reqwest::RequestBuilder) -> (StatusCode, String) {
            let response = request.send().await.expect("the gateway answers");
            let status = response.status();
            let body: serde_json::Value = response.json().await.unwrap_or_default();
            (
                status,
                body["error"]["code"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            )
        }

        /// A collector for `WriteMode::Forward` that keeps what it is sent at `/v1/metrics`.
        async fn spawn_metrics_collector() -> (
            String,
            tokio::sync::mpsc::UnboundedReceiver<(HeaderMap, Bytes)>,
        ) {
            async fn capture(
                State(tx): State<tokio::sync::mpsc::UnboundedSender<(HeaderMap, Bytes)>>,
                headers: HeaderMap,
                body: Bytes,
            ) -> StatusCode {
                drop(tx.send((headers, body)));
                StatusCode::OK
            }
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new()
                .route("/v1/metrics", post(capture))
                .with_state(tx);
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            (format!("http://{addr}"), rx)
        }

        /// Rows the fake Tinybird received, by datasource, until `expected` rows arrived.
        async fn imported_rows(
            imports: &mut TinybirdImports,
            expected: usize,
        ) -> HashMap<String, Vec<serde_json::Value>> {
            let mut rows: HashMap<String, Vec<serde_json::Value>> = HashMap::new();
            while rows.values().map(Vec::len).sum::<usize>() < expected {
                let (datasource, ndjson) =
                    tokio::time::timeout(Duration::from_secs(5), imports.recv())
                        .await
                        .expect("the rows are exported")
                        .expect("the import channel stays open");
                rows.entry(datasource).or_default().extend(
                    ndjson
                        .lines()
                        .map(|line| serde_json::from_str(line).expect("a row is JSON")),
                );
            }
            rows
        }

        #[tokio::test]
        async fn a_remote_write_is_stored_as_otlp_metric_rows() {
            let queue_dir = unique_main_test_dir("prometheus-native");
            let raw_key = "maple_sk_test_prometheus_native";
            let mut state = gateway_state(
                raw_key,
                "org_prometheus",
                &queue_dir,
                "http://127.0.0.1:1".to_owned(),
            )
            .await;
            let mut imports = store_in_fake_tinybird(&mut state, test_tinybird_config(queue_dir.join("native"))).await;
            let (state, mut autumn) = with_fake_autumn(state).await;
            let url = serve(state).await;

            let plain = scrape().encode_to_vec();
            let response = remote_write(&url, snappy(&plain))
                .bearer_auth(raw_key)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);

            let rows = imported_rows(&mut imports, 4).await;
            // (name, value, is_monotonic, aggregation_temporality), then the `le` attribute.
            let sums: Vec<_> = rows["metrics_sum"]
                .iter()
                .map(|row| {
                    (
                        row["metric_name"].as_str().unwrap(),
                        row["value"].as_f64().unwrap(),
                        row["is_monotonic"].as_bool().unwrap(),
                        row["aggregation_temporality"].as_i64().unwrap(),
                        row["metric_attributes"]["le"].as_str(),
                    )
                })
                .collect();
            assert_eq!(
                sums,
                vec![
                    ("http_requests_total", 1027.0, true, 2, None),
                    ("rpc_duration_seconds_bucket", 12.0, true, 2, Some("0.5")),
                    ("rpc_duration_seconds_bucket", 20.0, true, 2, Some("+Inf")),
                ]
            );
            let counter = &rows["metrics_sum"][0];
            assert_eq!(
                counter["metric_attributes"],
                serde_json::json!({ "code": "200", "instance": "10.0.0.1:9090", "job": "api" })
            );
            assert_eq!(
                counter["resource_attributes"],
                serde_json::json!({
                    "maple_ingest_key_type": "private",
                    "maple_ingest_source": "prometheus-remote-write",
                    "maple_org_id": "org_prometheus",
                    "service.instance.id": "10.0.0.1:9090",
                    "service.name": "api",
                })
            );
            assert_eq!(counter["service_name"], "api");
            assert_eq!(counter["scope_name"], "maple-prometheus-remote-write");
            assert_eq!(counter["timestamp"], "2023-11-14 22:13:20.000000000");
            assert_eq!(
                counter["start_timestamp"], "1970-01-01 00:00:00.000000000",
                "remote write does not say when a series started"
            );
            assert_eq!(counter["flags"], 0);

            // The stale `up` sample and the series without a name left no row.
            assert_eq!(rows["metrics_gauge"].len(), 1);
            let gauge = &rows["metrics_gauge"][0];
            assert_eq!(gauge["metric_name"], "process_resident_memory_bytes");
            assert_eq!(gauge["value"], 5.5e7);
            assert_eq!(gauge["metric_unit"], "bytes");
            assert_eq!(
                gauge["metric_description"],
                "Resident memory size in bytes."
            );
            assert_eq!(rows.len(), 2, "only sums and gauges: {:?}", rows.keys());

            // Metered once, as metrics, on the size of the OTLP request it was mapped to.
            let (mapped, _) = prometheus_remote_write::decode(&plain).unwrap();
            let calls = drain_autumn_calls(&mut autumn).await;
            assert_eq!(
                tracked(&calls),
                vec![("metrics", billable_gb(mapped.encoded_len() as u64))],
                "{calls:?}"
            );
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn many_samples_of_one_series_are_metered_for_what_they_store() {
            let queue_dir = unique_main_test_dir("prometheus-metered");
            let raw_key = "maple_sk_test_prometheus_metered";
            let mut state = gateway_state(
                raw_key,
                "org_prometheus_metered",
                &queue_dir,
                "http://127.0.0.1:1".to_owned(),
            )
            .await;
            let mut imports = store_in_fake_tinybird(&mut state, test_tinybird_config(queue_dir.join("native"))).await;
            let (state, mut autumn) = with_fake_autumn(state).await;
            let url = serve(state).await;

            // One series with wide labels and 200 samples: the labels cross the wire once
            // and are stored 200 times.
            let wide = "x".repeat(200);
            let names: Vec<String> = (0..8).map(|i| format!("label_{i}")).collect();
            let mut pairs: Vec<(&str, &str)> = vec![("__name__", "queue_depth"), ("job", "api")];
            pairs.extend(names.iter().map(|name| (name.as_str(), wide.as_str())));
            let samples: Vec<(f64, i64)> = (0..200_i32)
                .map(|i| (f64::from(i), T0 + i64::from(i) * 1000))
                .collect();
            let plain = WriteRequest {
                timeseries: vec![series(&pairs, &samples)],
                metadata: Vec::new(),
            }
            .encode_to_vec();

            let response = remote_write(&url, snappy(&plain))
                .bearer_auth(raw_key)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let rows = imported_rows(&mut imports, 200).await;
            assert_eq!(rows["metrics_gauge"].len(), 200);

            let calls = drain_autumn_calls(&mut autumn).await;
            let billed = tracked(&calls);
            assert_eq!(billed.len(), 1, "{calls:?}");
            // The wire form is about 5 kB; what is stored, and billed, is over fifty times that.
            assert!(
                billed[0].1 > billable_gb(50 * plain.len() as u64),
                "billed {:?} for {} wire bytes",
                billed[0].1,
                plain.len()
            );
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn a_remote_write_is_forwarded_to_the_collector_as_otlp() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-forward");
            let raw_key = "maple_sk_test_prometheus_forward";
            let state =
                gateway_state(raw_key, "org_prometheus_forward", &queue_dir, forward_url).await;
            let url = serve(state).await;

            let response = remote_write(&url, snappy(&scrape().encode_to_vec()))
                .basic_auth("maple", Some(raw_key))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);

            let (headers, body) = tokio::time::timeout(Duration::from_secs(2), forwarded.recv())
                .await
                .expect("the batch is forwarded")
                .expect("the collector channel stays open");
            assert_eq!(headers[CONTENT_TYPE], "application/x-protobuf");
            assert!(
                !headers.contains_key(CONTENT_ENCODING),
                "the collector is sent OTLP, not the sender's snappy"
            );
            let request = ExportMetricsServiceRequest::decode(body).expect("OTLP metrics");
            assert_eq!(request.resource_metrics.len(), 1);
            let resource = string_attributes(
                &request.resource_metrics[0]
                    .resource
                    .as_ref()
                    .unwrap()
                    .attributes,
            );
            assert_eq!(resource["service.name"], "api");
            assert_eq!(resource["service.instance.id"], "10.0.0.1:9090");
            assert_eq!(resource["maple_org_id"], "org_prometheus_forward");
            assert_eq!(resource["maple_ingest_source"], "prometheus-remote-write");
            let metrics: Vec<_> = request.resource_metrics[0].scope_metrics[0]
                .metrics
                .iter()
                .map(|metric| {
                    let kind = match &metric.data {
                        Some(metric::Data::Sum(sum)) if sum.is_monotonic => "monotonic_sum",
                        Some(metric::Data::Gauge(_)) => "gauge",
                        other => panic!("{} became {other:?}", metric.name),
                    };
                    (metric.name.as_str(), kind)
                })
                .collect();
            assert_eq!(
                metrics,
                vec![
                    ("http_requests_total", "monotonic_sum"),
                    ("process_resident_memory_bytes", "gauge"),
                    ("rpc_duration_seconds_bucket", "monotonic_sum"),
                ]
            );
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn the_ingest_key_is_read_from_every_place_prometheus_can_put_it() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-auth");
            let raw_key = "maple_sk_test_prometheus_auth";
            let state =
                gateway_state(raw_key, "org_prometheus_auth", &queue_dir, forward_url).await;
            let url = serve(state).await;
            let body = || snappy(&scrape().encode_to_vec());
            let basic = |credentials: &str| format!("Basic {}", STANDARD.encode(credentials));

            // `authorization.credentials`, `basic_auth.password` under any username, and
            // the header OTLP senders use.
            let accepted = [
                remote_write(&url, body()).bearer_auth(raw_key),
                remote_write(&url, body()).basic_auth("maple", Some(raw_key)),
                remote_write(&url, body()).basic_auth("", Some(raw_key)),
                remote_write(&url, body()).header(
                    AUTHORIZATION,
                    format!("basic {}", STANDARD.encode(format!("x:{raw_key}"))),
                ),
                remote_write(&url, body()).header("x-maple-ingest-key", raw_key),
            ];
            for request in accepted {
                assert_eq!(outcome(request).await, (StatusCode::OK, String::new()));
                tokio::time::timeout(Duration::from_secs(2), forwarded.recv())
                    .await
                    .expect("an authenticated write is forwarded")
                    .expect("the collector channel stays open");
            }

            let refused = [
                ("no credential", remote_write(&url, body())),
                (
                    "an unknown bearer token",
                    remote_write(&url, body()).bearer_auth("maple_sk_test_unknown"),
                ),
                (
                    "an unknown password",
                    remote_write(&url, body()).basic_auth("maple", Some("maple_sk_test_unknown")),
                ),
                (
                    "the key as the username",
                    remote_write(&url, body()).basic_auth(raw_key, None::<&str>),
                ),
                (
                    "an empty password",
                    remote_write(&url, body()).basic_auth(raw_key, Some("")),
                ),
                (
                    "basic auth that is not base64",
                    remote_write(&url, body()).header(AUTHORIZATION, "Basic not base64!"),
                ),
                (
                    "basic auth without a colon",
                    remote_write(&url, body()).header(AUTHORIZATION, basic(raw_key)),
                ),
                (
                    "another scheme",
                    remote_write(&url, body()).header(AUTHORIZATION, format!("Digest {raw_key}")),
                ),
            ];
            for (case, request) in refused {
                assert_eq!(
                    outcome(request).await,
                    (StatusCode::UNAUTHORIZED, "ingest_unauthorized".to_owned()),
                    "{case}"
                );
            }
            assert!(
                forwarded.try_recv().is_err(),
                "an unauthenticated write stores nothing"
            );

            // The public test token looks accepted and stores nothing, as on OTLP.
            assert_eq!(
                outcome(remote_write(&url, body()).bearer_auth(SENTINEL_TOKEN)).await,
                (StatusCode::OK, String::new())
            );
            assert!(forwarded.try_recv().is_err());
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn a_source_token_is_held_to_its_signals_and_rate_like_otlp_metrics() {
            let (forward_url, _forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-source");
            let store = Arc::new(FakeKeyStore::default());
            let logs_only = "maple_src_prometheus_logs_only_00000000000000";
            let limited = "maple_src_prometheus_one_per_second_000000000";
            store.insert_source(
                logs_only,
                source_row(
                    "org_prometheus_source",
                    source_config(Some(r#"["logs"]"#), None, "[]"),
                ),
            );
            store.insert_source(
                limited,
                source_row(
                    "org_prometheus_source",
                    source_config(Some(r#"["metrics"]"#), Some(1), "[]"),
                ),
            );
            let state = test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_secs(30),
            )
            .await;
            let url = serve(state).await;
            let body = || snappy(&scrape().encode_to_vec());

            assert_eq!(
                outcome(remote_write(&url, body()).bearer_auth(logs_only)).await,
                (
                    StatusCode::FORBIDDEN,
                    "ingest_signal_not_allowed".to_owned()
                )
            );

            assert_eq!(
                outcome(remote_write(&url, body()).bearer_auth(limited)).await,
                (StatusCode::OK, String::new())
            );
            // Prometheus retries a 429 after the delay the gateway names.
            let throttled = remote_write(&url, body())
                .bearer_auth(limited)
                .send()
                .await
                .unwrap();
            assert_eq!(throttled.status(), StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(throttled.headers()[RETRY_AFTER], "1");
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn a_body_that_is_not_a_snappy_write_request_is_a_400() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-malformed");
            let raw_key = "maple_sk_test_prometheus_malformed";
            let state =
                gateway_state(raw_key, "org_prometheus_malformed", &queue_dir, forward_url).await;
            let url = serve(state).await;

            let plain = scrape().encode_to_vec();
            let valid = snappy(&plain);
            let mut framed = Vec::new();
            {
                let mut encoder = snap::write::FrameEncoder::new(&mut framed);
                encoder.write_all(&plain).unwrap();
                encoder.flush().unwrap();
            }
            let cases = [
                ("an empty body", Vec::new()),
                ("the protobuf uncompressed", plain.clone()),
                (
                    "a truncated snappy block",
                    valid[..valid.len() / 2].to_vec(),
                ),
                ("the snappy framed format", framed),
                ("a gzip body", gzip_bytes(&plain).to_vec()),
                ("snappy of something else", snappy(b"{\"timeseries\":[]}")),
                (
                    "snappy of a truncated request",
                    snappy(&plain[..plain.len() - 3]),
                ),
            ];
            for (case, body) in cases {
                assert_eq!(
                    outcome(remote_write(&url, body).bearer_auth(raw_key)).await,
                    (StatusCode::BAD_REQUEST, "ingest_bad_request".to_owned()),
                    "{case}"
                );
            }
            assert!(
                forwarded.try_recv().is_err(),
                "a refused body stores nothing"
            );

            // Without the header the body is still read as snappy.
            let unlabelled = Client::new().post(&url).bearer_auth(raw_key).body(valid);
            assert_eq!(outcome(unlabelled).await, (StatusCode::OK, String::new()));
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn version_2_and_other_encodings_are_a_415() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-unsupported");
            let raw_key = "maple_sk_test_prometheus_unsupported";
            let state = gateway_state(
                raw_key,
                "org_prometheus_unsupported",
                &queue_dir,
                forward_url,
            )
            .await;
            let url = serve(state).await;
            let plain = scrape().encode_to_vec();

            // Each sets its own `Content-Type`: `header` would add a second one.
            let typed = |content_type: &'static str| {
                Client::new()
                    .post(&url)
                    .bearer_auth(raw_key)
                    .header(CONTENT_ENCODING, "snappy")
                    .header(CONTENT_TYPE, content_type)
                    .body(snappy(&plain))
            };
            let v2 = typed("application/x-protobuf;proto=io.prometheus.write.v2.Request")
                .header("X-Prometheus-Remote-Write-Version", "2.0.0")
                .send()
                .await
                .unwrap();
            assert_eq!(v2.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
            let body: serde_json::Value = v2.json().await.unwrap();
            assert_eq!(
                body["error"]["message"],
                "Prometheus remote write 2.0 is not supported yet; send version 1.0 \
                 (prometheus.WriteRequest)"
            );

            // The parameter may be a quoted string.
            let quoted = typed("application/x-protobuf; proto=\"io.prometheus.write.v2.Request\"");
            assert_eq!(
                outcome(quoted).await,
                (
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "ingest_unsupported_media_type".to_owned()
                )
            );

            // The version 1.0 content type, spelled out, is accepted.
            let v1 = typed("application/x-protobuf;proto=prometheus.WriteRequest");
            assert_eq!(outcome(v1).await, (StatusCode::OK, String::new()));
            assert!(forwarded.recv().await.is_some());

            for encoding in ["gzip", "zstd"] {
                let request = Client::new()
                    .post(&url)
                    .bearer_auth(raw_key)
                    .header(CONTENT_ENCODING, encoding)
                    .body(gzip_bytes(&plain));
                assert_eq!(
                    outcome(request).await,
                    (
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        "ingest_unsupported_media_type".to_owned()
                    ),
                    "{encoding}"
                );
            }
            assert!(forwarded.try_recv().is_err());
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn a_write_that_inflates_or_decodes_past_the_limits_is_a_413() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-too-large");
            let raw_key = "maple_sk_test_prometheus_too_large";
            let mut state =
                gateway_state(raw_key, "org_prometheus_too_large", &queue_dir, forward_url).await;
            state.config.max_decoded_body_bytes = 64 * 1024;
            state.config.max_decode_heap_bytes = 4 * 1024 * 1024;
            let memory = state.decode_memory.clone();
            let url = serve(state).await;
            let too_large = (
                StatusCode::PAYLOAD_TOO_LARGE,
                "ingest_payload_too_large".to_owned(),
            );

            // Five bytes that declare 4 GiB: refused on the header, nothing inflated.
            let bomb = vec![0xff, 0xff, 0xff, 0xff, 0x0f];
            assert_eq!(
                outcome(remote_write(&url, bomb).bearer_auth(raw_key)).await,
                too_large
            );
            // A real block one byte past the ceiling.
            let over = snappy(&vec![0_u8; 64 * 1024 + 1]);
            assert!(over.len() < 8 * 1024, "{} compressed bytes", over.len());
            assert_eq!(
                outcome(remote_write(&url, over).bearer_auth(raw_key)).await,
                too_large
            );

            // Under the byte ceiling, but one series with 2,000 samples is 2,000 copies
            // of its labels: over the heap one request may decode into.
            let samples: Vec<_> = (0..2_000).map(|i| (1.0, T0 + i)).collect();
            let labels: Vec<(String, String)> = (0..40)
                .map(|i| (format!("label_{i}"), "v".repeat(32)))
                .collect();
            let mut all = vec![("__name__", "wide_total")];
            all.extend(
                labels
                    .iter()
                    .map(|(name, value)| (name.as_str(), value.as_str())),
            );
            let wide = WriteRequest {
                timeseries: vec![series(&all, &samples)],
                metadata: Vec::new(),
            }
            .encode_to_vec();
            assert!(wide.len() < 64 * 1024, "{} decoded bytes", wide.len());
            let refused = remote_write(&url, snappy(&wide))
                .bearer_auth(raw_key)
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
            let body: serde_json::Value = refused.json().await.unwrap();
            assert_eq!(
                body["error"]["message"],
                "Request decodes past the 4 MiB the gateway allows one request; send smaller batches"
            );

            // Inside both of those, but 300 samples of one series with 1 kB of labels map
            // to more OTLP than the 64 kB an OTLP request may carry here.
            let samples: Vec<_> = (0..300).map(|i| (1.0, T0 + i)).collect();
            let value = "v".repeat(1024);
            let fan_out = WriteRequest {
                timeseries: vec![series(
                    &[("__name__", "fan_out"), ("payload", value.as_str())],
                    &samples,
                )],
                metadata: Vec::new(),
            }
            .encode_to_vec();
            assert!(fan_out.len() < 8 * 1024, "{} decoded bytes", fan_out.len());
            let refused = remote_write(&url, snappy(&fan_out))
                .bearer_auth(raw_key)
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
            let body: serde_json::Value = refused.json().await.unwrap();
            assert_eq!(
                body["error"]["message"],
                "This remote write holds more metric data than one request may carry; send fewer \
                 samples per request"
            );

            assert!(
                forwarded.try_recv().is_err(),
                "a refused body stores nothing"
            );
            assert_eq!(memory.reserved_bytes(), 0, "every reservation was returned");
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn an_org_over_its_plan_limit_is_refused_before_the_body_is_read() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-billing");
            let raw_key = "maple_sk_test_prometheus_denied";
            let state = with_autumn_denying(
                gateway_state(raw_key, "org_prometheus_denied", &queue_dir, forward_url).await,
                "org_prometheus_denied",
            )
            .await;
            let url = serve(state).await;

            // Not a snappy body: the plan limit answers first, as on OTLP metrics.
            let request = remote_write(&url, b"not snappy".to_vec()).bearer_auth(raw_key);
            assert_eq!(
                outcome(request).await,
                (
                    StatusCode::PAYMENT_REQUIRED,
                    "ingest_plan_limit_reached".to_owned()
                )
            );
            assert!(forwarded.try_recv().is_err());
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn a_write_with_nothing_to_store_is_accepted_and_not_metered() {
            let (forward_url, mut forwarded) = spawn_metrics_collector().await;
            let queue_dir = unique_main_test_dir("prometheus-empty");
            let raw_key = "maple_sk_test_prometheus_empty";
            let state =
                gateway_state(raw_key, "org_prometheus_empty", &queue_dir, forward_url).await;
            let (state, mut autumn) = with_fake_autumn(state).await;
            let url = serve(state).await;

            // Prometheus sends metadata on its own, in requests without series.
            let metadata_only = WriteRequest {
                timeseries: Vec::new(),
                metadata: scrape().metadata,
            };
            let only_stale = WriteRequest {
                timeseries: vec![series(
                    &[("__name__", "up"), ("job", "api")],
                    &[(f64::from_bits(STALE_NAN_BITS), T0)],
                )],
                metadata: Vec::new(),
            };
            for request in [WriteRequest::default(), metadata_only, only_stale] {
                let body = snappy(&request.encode_to_vec());
                assert_eq!(
                    outcome(remote_write(&url, body).bearer_auth(raw_key)).await,
                    (StatusCode::OK, String::new())
                );
            }
            assert!(forwarded.try_recv().is_err(), "nothing is forwarded");
            let calls = drain_autumn_calls(&mut autumn).await;
            assert!(tracked(&calls).is_empty(), "nothing is metered: {calls:?}");
            drop(std::fs::remove_dir_all(&queue_dir));
        }
    }
    /// The retention policy read with a key, and the stamp it puts on every row.
    mod retention_stamps {
        use super::*;
        use std::collections::{BTreeMap, BTreeSet};

        const ORG: &str = "org_retention";
        const KEY: &str = "maple_sk_test_retention";
        /// An integration source of the org that sets no period of its own.
        const INHERITING_SOURCE_UUID: &str = "9d4f6a1b-2c3e-4d5f-8a7b-6c5d4e3f2a1b";

        /// An org with a private key, a default source and an integration source.
        fn org_store() -> Arc<FakeKeyStore> {
            let store = private_key_store(KEY, ORG, false);
            store.insert_source_row(ORG, DEFAULT_SOURCE_UUID, "default");
            store.insert_source_row(ORG, INTEGRATION_SOURCE_UUID, "integration");
            store
        }

        /// A gateway on `store` that writes every table to a fake Tinybird.
        async fn storing_state(
            store: &Arc<FakeKeyStore>,
            name: &str,
        ) -> (AppState, TinybirdImports, PathBuf) {
            let queue_dir = unique_main_test_dir(name);
            let (state, imports) = profiles_test_state(Arc::clone(store), queue_dir.clone()).await;
            (state, imports, queue_dir)
        }

        #[test]
        fn billed_bytes_split_by_the_items_each_period_keeps() {
            let resource = |source: Option<&str>, logs: usize| ResourceLogs {
                resource: Some(Resource {
                    attributes: source
                        .map(|id| vec![string_attribute(SOURCE_ID_ATTRIBUTE, id)])
                        .unwrap_or_default(),
                    ..Resource::default()
                }),
                scope_logs: vec![ScopeLogs {
                    log_records: vec![LogRecord::default(); logs],
                    ..ScopeLogs::default()
                }],
                ..ResourceLogs::default()
            };
            let decoded = DecodedPayload::Logs(ExportLogsServiceRequest {
                resource_logs: vec![resource(Some("src_long"), 3), resource(None, 1)],
            });
            let named = [("src_long".to_owned(), 90_u16)];
            assert_eq!(
                decoded.stamp_shares(SourceStamps::new(30, &named)),
                vec![(90, 3), (30, 1)]
            );
            // One period for the whole request: no resource is read.
            assert_eq!(decoded.stamp_shares(SourceStamps::uniform(30)), vec![(30, 1)]);
        }

        /// One `/v0/events` body: its datasource and rows.
        type Body = (String, Vec<serde_json::Value>);

        /// The bodies the fake Tinybird is sent until they hold `row_count` rows.
        async fn exported(imports: &mut TinybirdImports, row_count: usize) -> Vec<Body> {
            let mut bodies: Vec<Body> = Vec::new();
            while bodies.iter().map(|body| body.1.len()).sum::<usize>() < row_count {
                let (datasource, ndjson) =
                    tokio::time::timeout(Duration::from_secs(5), imports.recv())
                        .await
                        .expect("the rows should reach Tinybird")
                        .expect("the Tinybird channel should stay open");
                let rows = ndjson
                    .lines()
                    .filter(|line| !line.is_empty())
                    .map(|line| serde_json::from_str(line).expect("each line is a row"))
                    .collect();
                bodies.push((datasource, rows));
            }
            bodies
        }

        /// The distinct `retention_days` of each datasource's rows.
        fn stamps_by_datasource(bodies: &[Body]) -> BTreeMap<String, Vec<Option<u64>>> {
            let mut stamps: BTreeMap<String, BTreeSet<Option<u64>>> = BTreeMap::new();
            for (datasource, rows) in bodies {
                let seen = stamps.entry(datasource.clone()).or_default();
                seen.extend(rows.iter().map(|row| row["retention_days"].as_u64()));
            }
            stamps
                .into_iter()
                .map(|(datasource, seen)| (datasource, seen.into_iter().collect()))
                .collect()
        }

        fn periods(stamps: &RetentionStamps) -> [u16; 6] {
            RetentionSignal::ALL.map(|signal| stamps.get(signal))
        }

        async fn resolved(store: &Arc<FakeKeyStore>, raw_key: &str) -> ResolvedIngestKey {
            make_resolver(Arc::clone(store))
                .resolve_ingest_key(raw_key)
                .await
                .expect("the lookup succeeds")
                .expect("the key resolves")
        }

        #[tokio::test]
        async fn a_default_key_keeps_its_default_sources_period_else_its_orgs() {
            let store = org_store();
            store.set_org_retention(ORG, r#"{"traces": 45, "logs": 60, "events": 400}"#);
            store.set_source_retention(DEFAULT_SOURCE_UUID, r#"{"logs": 7}"#);
            // Another source's override is not this key's.
            store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"traces": 3}"#);

            let key = resolved(&store, KEY).await;
            // traces, logs, metrics, sessions, events, profiles
            assert_eq!(periods(&key.retention), [60, 7, 90, 30, 730, 14]);

            // Read with the key and cached with it: a second request asks nothing more.
            let resolver = make_resolver(Arc::clone(&store));
            let first = resolver.resolve_ingest_key(KEY).await.unwrap().unwrap();
            let fetches = store.ingest_key_fetches.load(Ordering::Relaxed);
            let second = resolver.resolve_ingest_key(KEY).await.unwrap().unwrap();
            assert_eq!(periods(&second.retention), periods(&first.retention));
            assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), fetches);
        }

        #[tokio::test]
        async fn an_org_that_set_nothing_keeps_every_signal_at_its_default() {
            let key = resolved(&org_store(), KEY).await;
            assert_eq!(periods(&key.retention), [30, 30, 90, 30, 365, 14]);
        }

        #[tokio::test]
        async fn a_source_token_keeps_its_own_period_over_its_orgs() {
            let store = org_store();
            let token = "maple_src_test_retention";
            store.insert_source(
                token,
                source_row(ORG, source_config(None, None, "[]")),
            );
            store.set_org_retention(ORG, r#"{"traces": 180, "metrics": 30}"#);
            store.set_source_retention(SOURCE_UUID, r#"{"traces": 14, "profiles": 60}"#);

            let key = resolved(&store, token).await;
            assert_eq!(periods(&key.retention), [14, 30, 30, 30, 365, 60]);
        }

        #[tokio::test]
        async fn a_stored_policy_that_does_not_read_never_fails_the_key() {
            let store = org_store();
            store.set_org_retention(ORG, r#"{"traces": 0, "logs": 9000, "metrics": "30"}"#);
            store.set_source_retention(DEFAULT_SOURCE_UUID, "not json");

            let key = resolved(&store, KEY).await;
            assert_eq!(periods(&key.retention), [30, 30, 90, 30, 365, 14]);
        }

        #[tokio::test]
        async fn the_static_key_store_keeps_every_signal_at_its_default() {
            let store = StaticKeyStore {
                org_id: "org_local".to_owned(),
            };
            let key = store
                .fetch_ingest_key("any", "private_key_hash")
                .await
                .unwrap()
                .expect("every key resolves");
            assert_eq!(periods(&key.retention.stamps()), [30, 30, 90, 30, 365, 14]);
            let token = store
                .fetch_source_by_token_hash("any")
                .await
                .unwrap()
                .expect("every token resolves");
            assert_eq!(periods(&token.retention.stamps()), [30, 30, 90, 30, 365, 14]);
        }

        #[tokio::test]
        async fn a_verified_claim_carries_its_sources_own_period_while_cached() {
            let store = org_store();
            store.insert_source_row(ORG, SOURCE_UUID, "integration");
            store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"logs": 7}"#);
            let resolver = make_resolver(Arc::clone(&store));
            let short = public_id(INTEGRATION_SOURCE_UUID);
            let claims = vec![short.clone(), public_id(SOURCE_UUID)];
            let overrides = RetentionOverrides::default().with(RetentionSignal::Logs, 7);

            for _ in 0..2 {
                let verified = resolver.verify_source_claims(ORG, claims.clone()).await;
                assert_eq!(verified.active, claims);
                // A source that sets nothing is still named: it inherits from the org.
                assert_eq!(
                    verified.retention,
                    vec![
                        (short.clone(), overrides),
                        (public_id(SOURCE_UUID), RetentionOverrides::default()),
                    ]
                );
            }
            assert_eq!(store.claim_lookups.lock().unwrap().len(), 1);
        }

        #[test]
        fn a_named_source_inherits_from_the_org_signal_by_signal() {
            let key = ResolvedIngestKey {
                org_retention: RetentionOverrides::default()
                    .with(RetentionSignal::Traces, 45)
                    .with(RetentionSignal::Metrics, 14),
                ..test_key()
            };
            let named = [(
                "src_named".to_owned(),
                RetentionOverrides::default().with(RetentionSignal::Traces, 3),
            )];
            let stamp = |signal| named_source_stamps(&key, &named, signal);
            assert_eq!(stamp(RetentionSignal::Traces), vec![("src_named".to_owned(), 3)]);
            assert_eq!(stamp(RetentionSignal::Metrics), vec![("src_named".to_owned(), 14)]);
            assert_eq!(stamp(RetentionSignal::Logs), vec![("src_named".to_owned(), 30)]);
        }

        #[test]
        fn trace_rows_take_each_named_sources_events_period_else_the_keys() {
            let key = test_key();
            let named = [
                (
                    "src_short".to_owned(),
                    RetentionOverrides::default().with(RetentionSignal::Events, 30),
                ),
                ("src_plain".to_owned(), RetentionOverrides::default()),
            ];
            // A source that sets nothing keeps the events default, as the key's own rows do.
            assert_eq!(
                events_stamps(&key, &named),
                EventsStamps::new(
                    365,
                    vec![("src_short".to_owned(), 30), ("src_plain".to_owned(), 365)]
                )
            );
        }

        #[tokio::test]
        async fn a_connector_keeps_its_sources_period_else_its_orgs() {
            let store = Arc::new(FakeKeyStore::default());
            let connector = |org_id: &str| ConnectorRow {
                org_id: org_id.to_owned(),
                service_name: "cloudflare/example.com".to_owned(),
                zone_name: "example.com".to_owned(),
                dataset: "http_requests".to_owned(),
                enabled: true,
                self_managed: false,
                clickhouse_ready: false,
                source: None,
                org_retention: RetentionOverrides::default(),
            };
            store.insert_connector("cf_with_source", "cf-secret", connector(ORG));
            store.insert_connector("cf_without_source", "cf-secret", connector(ORG));
            store.insert_source_row(ORG, INTEGRATION_SOURCE_UUID, "integration");
            store.link_connector_source("cf_with_source", INTEGRATION_SOURCE_UUID);
            store.insert_gcp_connector(
                "gcp_conn",
                "gcp-secret",
                GcpConnectorRow {
                    org_id: ORG.to_owned(),
                    project_id: "maple-test".to_owned(),
                    logs_enabled: true,
                    applied_logs_enabled: Some(true),
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
            store.link_connector_source("gcp_conn", INTEGRATION_SOURCE_UUID);
            store.insert_aws_connection(
                AWS_CONNECTION,
                AWS_STREAM_SECRET,
                AwsConnectionRow {
                    org_id: ORG.to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
            store.link_connector_source(AWS_CONNECTION, INTEGRATION_SOURCE_UUID);
            store.set_org_retention(ORG, r#"{"logs": 60, "metrics": 30}"#);
            store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"logs": 14, "metrics": 400}"#);
            let queue_dir = unique_main_test_dir("connector-retention");
            let state = test_app_state(
                Arc::clone(&store),
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(30),
            )
            .await;

            let logpush = |connector_id: &'static str| async {
                let resolved = state
                    .cloudflare_resolver
                    .resolve_connector(connector_id, "cf-secret")
                    .await
                    .unwrap()
                    .expect("the connector resolves");
                resolved.retention.stamps().get(RetentionSignal::Logs)
            };
            assert_eq!(logpush("cf_with_source").await, 14);
            assert_eq!(logpush("cf_without_source").await, 60);

            let gcp = state
                .gcp_resolver
                .resolve_connector("gcp_conn", "gcp-secret")
                .await
                .unwrap()
                .expect("the connector resolves");
            assert_eq!(gcp.key.retention.get(RetentionSignal::Logs), 14);
            let aws = state
                .aws_resolver
                .resolve_connection(AWS_CONNECTION, AWS_STREAM_SECRET)
                .await
                .unwrap()
                .expect("the connection resolves");
            assert_eq!(aws.key.retention.get(RetentionSignal::Metrics), 730);
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn every_gateway_written_table_is_stamped_whatever_the_sender_sent() {
            let store = org_store();
            store.set_org_retention(ORG, r#"{"sessions": 45, "events": 100, "profiles": 3}"#);
            store.set_source_retention(DEFAULT_SOURCE_UUID, r#"{"sessions": 7}"#);
            let (state, mut imports, queue_dir) = storing_state(&store, "stamped-tables").await;
            let headers = bearer_headers(KEY);

            // Each body tries to set the period itself.
            let meta = r#"{"session_id":"sess_1","version":1,"retention_days":800}"#;
            handle_replay_meta_inner(&state, &headers, Bytes::from_static(meta.as_bytes()))
                .await
                .expect("session metadata is accepted");
            let events = concat!(
                r#"{"type":"click","message":"a","retention_days":800,"events_retention_days":800}"#,
                "\n",
                r#"{"type":"custom","message":"signup","retention_days":"800","events_retention_days":"800"}"#,
            );
            handle_session_events_inner(&state, &headers, Bytes::from_static(events.as_bytes()))
                .await
                .expect("session events are accepted");
            let product = r#"{"name":"plan_started","retention_days":800}"#;
            handle_product_events_inner(&state, &headers, Bytes::from_static(product.as_bytes()))
                .await
                .expect("product events are accepted");
            handle_replay_blob_inner(
                &state,
                &replay_blob_headers(KEY, "sess_1", 0),
                gzip_bytes(r#"[{"type":2,"timestamp":1,"retention_days":800}]"#),
            )
            .await
            .expect("a replay chunk is accepted");
            let profiles = send_sdk_profiles(&state, KEY).await.expect("profiles are accepted");
            assert_eq!(profiles, PROFILES_SDK_ROWS);

            let bodies = exported(&mut imports, 5 + PROFILES_SDK_ROWS).await;
            let stamped = |datasource: &str, stamp: u64| (datasource.to_owned(), vec![Some(stamp)]);
            assert_eq!(
                stamps_by_datasource(&bodies),
                BTreeMap::from([
                    stamped("product_events", 180),
                    stamped("profiles", 3),
                    stamped("session_events", 7),
                    stamped("session_replay_events", 7),
                    stamped("session_replays", 7),
                ])
            );
            // A session event also carries the events period its `product_events` row keeps.
            let session_events = bodies
                .iter()
                .filter(|(datasource, _)| datasource == "session_events")
                .flat_map(|(_, rows)| rows);
            let events_periods: Vec<Option<u64>> = session_events
                .map(|row| row["events_retention_days"].as_u64())
                .collect();
            assert_eq!(events_periods, vec![Some(180), Some(180)]);
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn a_request_naming_an_integration_source_is_stored_under_that_sources_period() {
            let store = org_store();
            store.insert_source_row(ORG, INHERITING_SOURCE_UUID, "integration");
            store.insert_source_row("org_other", SOURCE_UUID, "integration");
            store.set_org_retention(ORG, r#"{"logs": 90}"#);
            store.set_source_retention(DEFAULT_SOURCE_UUID, r#"{"logs": 14}"#);
            store.set_source_retention(INTEGRATION_SOURCE_UUID, r#"{"logs": 7}"#);
            // Another org's source, and its policy, are not this org's to name.
            store.set_source_retention(SOURCE_UUID, r#"{"logs": 3}"#);
            let (state, mut imports, queue_dir) = storing_state(&store, "named-source").await;

            let integration = public_id(INTEGRATION_SOURCE_UUID);
            let inheriting = public_id(INHERITING_SOURCE_UUID);
            let default_source = public_id(DEFAULT_SOURCE_UUID);
            let resources = [
                ("a", Some(integration.clone())),
                ("b", None),
                ("c", Some(integration.clone())),
                ("d", Some(public_id(SOURCE_UUID))),
                ("e", Some(inheriting.clone())),
            ];
            let request = ExportLogsServiceRequest {
                resource_logs: resources
                    .iter()
                    .map(|(message, claim)| {
                        let mut resource_logs = test_log_request(message).resource_logs.remove(0);
                        // A sender's own attribute of that name decides nothing.
                        let mut attributes = vec![string_attribute("retention_days", "800")];
                        if let Some(claim) = claim {
                            attributes.push(string_attribute("maple_source_id", claim));
                        }
                        let resource = resource_logs.resource.as_mut().expect("a resource");
                        resource.attributes.extend(attributes);
                        resource_logs
                    })
                    .collect(),
            };
            let (response, ..) = handle_signal_inner(
                &state,
                &test_headers(KEY),
                Bytes::from(request.encode_to_vec()),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect("default key traffic is accepted");
            assert_eq!(response.status(), StatusCode::OK);

            // One body per period, each holding the rows of the sources that keep it.
            let mut bodies: Vec<Vec<(u64, String, String)>> = exported(&mut imports, 5)
                .await
                .into_iter()
                .map(|(datasource, rows)| {
                    assert_eq!(datasource, "logs");
                    let mut rows: Vec<_> = rows
                        .iter()
                        .map(|row| {
                            let text = |value: &serde_json::Value| {
                                value.as_str().unwrap_or_default().to_owned()
                            };
                            (
                                row["retention_days"].as_u64().expect("a stamp"),
                                text(&row["resource_attributes"]["maple_source_id"]),
                                text(&row["body"]),
                            )
                        })
                        .collect();
                    rows.sort();
                    rows
                })
                .collect();
            bodies.sort();
            let row = |stamp: u64, source: &String, body: &str| {
                (stamp, source.clone(), body.to_owned())
            };
            assert_eq!(
                bodies,
                vec![
                    vec![row(7, &integration, "a"), row(7, &integration, "c")],
                    // The key's own source, which also takes the claim that was not the org's.
                    vec![row(14, &default_source, "b"), row(14, &default_source, "d")],
                    // A source that sets nothing keeps the org's period, not the default source's.
                    vec![row(90, &inheriting, "e")],
                ]
            );
            drop(std::fs::remove_dir_all(&queue_dir));
        }
    }

    mod hardening_tests {
        use super::*;

        #[tokio::test]
        async fn read_body_limited_streams_enforces_cap_and_decode_memory() {
            // `DecodeMemory` rounds each reservation up to 1 KiB units; a multi-chunk
            // body temporarily holds both the chunk reservation and the contiguous copy
            // reservation (2 KiB peak) before releasing the chunk reservation.
            let decode_memory = DecodeMemory::new(2048);
            let stream = futures_util::stream::iter([
                Ok::<Bytes, std::io::Error>(Bytes::from_static(b"hello ")),
                Ok(Bytes::from_static(b"world")),
            ]);
            let (bytes, reservation) =
                read_body_limited(axum::body::Body::from_stream(stream), 32, &decode_memory)
                    .await
                    .expect("multi-chunk body within limits must succeed");
            assert_eq!(bytes, Bytes::from_static(b"hello world"));
            assert_eq!(decode_memory.reserved_bytes(), 1024);
            drop(reservation);
            assert_eq!(decode_memory.reserved_bytes(), 0);

            // When only 1 KiB is available, the multi-chunk overlapping copy sheds with 503
            // rather than exceeding DecodeMemory peak headroom.
            let tight_memory = DecodeMemory::new(1024);
            let tight_stream = futures_util::stream::iter([
                Ok::<Bytes, std::io::Error>(Bytes::from_static(b"hello ")),
                Ok(Bytes::from_static(b"world")),
            ]);
            let tight_err =
                read_body_limited(axum::body::Body::from_stream(tight_stream), 32, &tight_memory)
                    .await
                    .expect_err("multi-chunk copy exceeding peak decode memory must shed 503");
            assert_eq!(tight_err.status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(tight_memory.reserved_bytes(), 0);

            // Exceeding max_bytes rejects with 413 and releases reserved memory.
            let oversized = futures_util::stream::iter([
                Ok::<Bytes, std::io::Error>(Bytes::from(vec![b'a'; 16])),
                Ok(Bytes::from(vec![b'b'; 16])),
            ]);
            let err =
                read_body_limited(axum::body::Body::from_stream(oversized), 20, &decode_memory)
                    .await
                    .expect_err("oversized stream must return 413");
            assert_eq!(err.status, StatusCode::PAYLOAD_TOO_LARGE);
            assert_eq!(decode_memory.reserved_bytes(), 0);

            // Exhausted DecodeMemory sheds with 503.
            let mut hold = decode_memory.reservation();
            assert!(hold.try_add(2048));
            let shed = read_body_limited(
                axum::body::Body::from(Bytes::from_static(b"abc")),
                32,
                &decode_memory,
            )
            .await
            .expect_err("saturated decode memory must shed with 503");
            assert_eq!(shed.status, StatusCode::SERVICE_UNAVAILABLE);
            drop(hold);
        }

        #[test]
        fn shutdown_reserves_cover_every_downstream_stage() {
            assert_eq!(
                FINAL_FLUSH_RESERVE,
                BACKGROUND_TASK_SHUTDOWN_TIMEOUT + FINAL_DB_FLUSH_TIMEOUT + OTEL_SHUTDOWN_TIMEOUT
            );
            assert_eq!(
                POST_SHIP_FLUSH_RESERVE,
                AUTUMN_SHUTDOWN_DEADLINE + FINAL_FLUSH_RESERVE
            );
            assert_eq!(
                POST_WAL_FLUSH_RESERVE,
                WAL_SHIP_SHUTDOWN_TIMEOUT + POST_SHIP_FLUSH_RESERVE
            );
            assert!(WAL_DRAIN_RESERVE + POST_WAL_FLUSH_RESERVE < Duration::from_secs(90));
        }

        #[tokio::test]
        async fn unauthenticated_request_does_not_poll_or_buffer_body() {
            let queue_dir = unique_main_test_dir("unauth-no-buffer");
            let store = Arc::new(FakeKeyStore::default());
            let state = test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await;

            let polled = Arc::new(AtomicBool::new(false));
            let polled_in_stream = Arc::clone(&polled);
            let stream = futures_util::stream::once(async move {
                polled_in_stream.store(true, Ordering::SeqCst);
                Ok::<Bytes, std::io::Error>(Bytes::from(vec![b'x'; 2 * 1024 * 1024]))
            });

            let (err, _) = handle_signal_inner(
                &state,
                &HeaderMap::new(),
                axum::body::Body::from_stream(stream),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect_err("missing key must fail before body collection");
            assert_eq!(err.status, StatusCode::UNAUTHORIZED);
            assert!(
                !polled.load(Ordering::SeqCst),
                "unauthenticated request must never read or buffer the request body"
            );
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn cors_headers_present_on_503_timeout_and_concurrency_overload() {
            // 1. Timeout 503 must include Access-Control-Allow-Origin when CORS wraps timeout.
            let slow_app = Router::new()
                .route(
                    "/slow",
                    post(|| async {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        StatusCode::OK
                    }),
                )
                .layer(axum::middleware::from_fn_with_state(
                    Duration::from_millis(25),
                    request_timeout_middleware,
                ))
                .layer(cors_layer());
            let slow_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let slow_addr = slow_listener.local_addr().unwrap();
            let slow_task = tokio::spawn(async move {
                drop(axum::serve(slow_listener, slow_app).await);
            });
            let client = reqwest::Client::new();
            let timeout_resp = client
                .post(format!("http://{slow_addr}/slow"))
                .header("origin", "https://app.example.com")
                .send()
                .await
                .unwrap();
            assert_eq!(timeout_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(
                timeout_resp
                    .headers()
                    .contains_key("access-control-allow-origin"),
                "503 timeout response must carry CORS headers"
            );
            slow_task.abort();

            // 2. Process-wide concurrency limit 503 includes Retry-After + CORS, while
            //    /health and /ready remain exempt and return 200.
            let queue_dir = unique_main_test_dir("http-concurrency-cap");
            let store = Arc::new(FakeKeyStore::default());
            let mut state = test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await;
            state.config.max_concurrent_requests = 0;
            let app = build_http_app(Arc::new(state));
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let server_task = tokio::spawn(async move {
                drop(axum::serve(listener, app).await);
            });

            let overloaded = client
                .post(format!("http://{addr}/v1/logs"))
                .header("origin", "https://app.example.com")
                .send()
                .await
                .unwrap();
            assert_eq!(overloaded.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(overloaded.headers().contains_key("retry-after"));
            assert!(
                overloaded
                    .headers()
                    .contains_key("access-control-allow-origin"),
                "503 overload response must carry CORS headers"
            );

            let health = client
                .get(format!("http://{addr}/health"))
                .send()
                .await
                .unwrap();
            assert_eq!(health.status(), StatusCode::OK);
            let ready = client
                .get(format!("http://{addr}/ready"))
                .send()
                .await
                .unwrap();
            assert_eq!(ready.status(), StatusCode::OK);

            server_task.abort();
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn grpc_health_checks_gate_on_key_store_ready() {
            let queue_dir = unique_main_test_dir("grpc-health-ready");
            let store = Arc::new(FakeKeyStore::default());
            let state = test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await;
            state.key_store_ready.store(false, Ordering::Release);
            let state = Arc::new(state);

            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
            let grpc_task = tokio::spawn({
                let state = Arc::clone(&state);
                async move {
                    run_grpc_server(state, listener, async move {
                        wait_for_shutdown(&mut stop_rx).await;
                    })
                    .await
                }
            });

            let client = reqwest::Client::builder()
                .http2_prior_knowledge()
                .build()
                .unwrap();

            let probe = |path: &str| {
                let client = client.clone();
                let url = format!("http://{addr}{path}");
                async move {
                    let resp = client
                        .post(url)
                        .header("content-type", "application/grpc")
                        .send()
                        .await
                        .unwrap();
                    let status = resp
                        .headers()
                        .get("grpc-status")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    let body = resp.bytes().await.unwrap();
                    (status, body)
                }
            };

            // Before key_store_ready: both ALB and standard gRPC health check return UNAVAILABLE (14).
            assert_eq!(probe("/AWS.ALB/healthcheck").await.0.as_deref(), Some("14"));
            assert_eq!(
                probe("/grpc.health.v1.Health/Check").await.0.as_deref(),
                Some("14")
            );

            // Once ready: ALB gets UNIMPLEMENTED (12), standard gRPC health check gets OK (0)
            // with a framed HealthCheckResponse { status: SERVING }.
            state.key_store_ready.store(true, Ordering::Release);
            assert_eq!(probe("/AWS.ALB/healthcheck").await.0.as_deref(), Some("12"));
            let (health_status, health_body) = probe("/grpc.health.v1.Health/Check").await;
            assert_eq!(health_status.as_deref(), Some("0"));
            assert_eq!(health_body.as_ref(), GRPC_HEALTH_SERVING_FRAME);

            drop(stop_tx.send(true));
            let serve_result = tokio::time::timeout(Duration::from_secs(2), grpc_task)
                .await
                .expect("grpc server must exit promptly on shutdown")
                .expect("grpc task should not panic");
            assert!(serve_result.is_ok());
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn cf_gcp_aws_do_not_ack_mark_healthy_or_bill_on_collector_4xx_in_forward_mode() {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let refusing_app = Router::new()
                .route("/v1/logs", post(|| async { StatusCode::BAD_REQUEST }))
                .route("/v1/metrics", post(|| async { StatusCode::BAD_REQUEST }));
            let collector_task = tokio::spawn(async move {
                drop(axum::serve(listener, refusing_app).await);
            });
            let refusing_url = format!("http://{addr}");

            let queue_dir = unique_main_test_dir("connectors-4xx-forward");
            let store = Arc::new(FakeKeyStore::default());
            store.insert_connector(
                "cf_4xx_conn",
                "cf-secret",
                ConnectorRow {
                    org_id: "org_4xx".to_owned(),
                    service_name: "cloudflare/example.com".to_owned(),
                    zone_name: "example.com".to_owned(),
                    dataset: "http_requests".to_owned(),
                    enabled: true,
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
            store.insert_gcp_connector(
                "gcp_4xx_conn",
                "gcp-secret",
                GcpConnectorRow {
                    org_id: "org_4xx".to_owned(),
                    project_id: "acme-proj".to_owned(),
                    logs_enabled: true,
                    applied_logs_enabled: Some(true),
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
            let aws_conn_id = "6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e5f";
            store.insert_aws_connection(
                aws_conn_id,
                "aws-secret",
                AwsConnectionRow {
                    org_id: "org_4xx".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );

            let state = test_app_state(
                Arc::clone(&store),
                queue_dir.clone(),
                refusing_url,
                Duration::from_secs(5),
            )
            .await;
            let (state, mut autumn_rx) = with_fake_autumn(state).await;
            let state = Arc::new(state);

            // 1. Cloudflare Logpush
            let (cf_resp, _, _, cf_outcome) = handle_cloudflare_logpush_inner(
                &state,
                "cf_4xx_conn",
                Some("cf-secret"),
                &HeaderMap::new(),
                Bytes::from_static(CLOUDFLARE_BATCH),
            )
            .await
            .expect("4xx is relayed, not raised");
            assert_eq!(cf_resp.status(), StatusCode::BAD_REQUEST);
            assert_eq!(cf_outcome, LogpushOutcome::Rejected);
            assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);

            // 2. GCP Logpush
            let gcp_resp = gcp_push(&state, "gcp_4xx_conn", Some("gcp-secret"), GCP_LOG_ENTRY).await;
            assert_eq!(gcp_resp.status(), StatusCode::BAD_REQUEST);
            assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);
            let failures = store.connector_failures.lock().unwrap().clone();
            assert!(
                failures
                    .iter()
                    .any(|(table, err)| *table == "gcp_connectors" && !err.is_empty()),
                "GCP collector 4xx must record a gcp_connectors failure: {failures:?}"
            );

            // 3. AWS Firehose
            let (aws_status, _aws_json) = aws_deliver(
                &state,
                aws_conn_id,
                Some("aws-secret"),
                Bytes::from(firehose_body(&[&cloudwatch_record()])),
                false,
            )
            .await;
            assert_eq!(
                aws_status,
                StatusCode::BAD_REQUEST,
                "Firehose must not return 200 when collector rejects with 4xx in Forward mode"
            );
            let aws_health = store.aws_stream_health.lock().unwrap().clone();
            assert!(
                aws_health
                    .iter()
                    .any(|(id, err)| id == aws_conn_id && err.is_some()),
                "Firehose collector 4xx must record a failure for {aws_conn_id}: {aws_health:?}"
            );
            assert!(
                aws_health.iter().all(|(_, err)| err.is_some()),
                "Firehose collector 4xx must never record success: {aws_health:?}"
            );

            // None of the three refused deliveries may bill Autumn.
            let calls = drain_autumn_calls(&mut autumn_rx).await;
            assert!(
                tracked(&calls).is_empty(),
                "collector 4xx refusals in Forward mode must not bill org: {calls:?}"
            );

            collector_task.abort();
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn dual_mode_forward_error_does_not_claim_no_data_was_stored() {
            let queue_dir = unique_main_test_dir("dual-mode-msg");
            let store = Arc::new(FakeKeyStore::default());
            let mut state = test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await;
            state.config.write_mode = WriteMode::Dual;

            let err = forward_to_collector(
                &state,
                Signal::Logs,
                "application/x-protobuf",
                None,
                b"payload".to_vec(),
                &test_key(),
                true,
            )
            .await
            .expect_err("closed collector port must return 502/504");
            assert!(
                !err.message.contains("No data was stored"),
                "Dual mode error after WAL commit must not claim no data was stored: {}",
                err.message
            );
            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn cloudflare_connector_validates_id_accepts_header_secrets_and_caps_length() {
            let (forward_url, _forward_rx) = spawn_forward_collector().await;
            let queue_dir = unique_main_test_dir("cf-hardening");
            let store = Arc::new(FakeKeyStore::default());
            store.insert_connector(
                "cf_hdr_conn",
                "hdr-secret-value",
                ConnectorRow {
                    org_id: "org_cf_hdr".to_owned(),
                    service_name: "cloudflare/example.com".to_owned(),
                    zone_name: "example.com".to_owned(),
                    dataset: "http_requests".to_owned(),
                    enabled: true,
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
            let state = test_app_state(
                Arc::clone(&store),
                queue_dir.clone(),
                forward_url,
                Duration::from_secs(5),
            )
            .await;

            // Malformed connector_id rejected before any store query.
            for bad_id in ["../evil", "bad id", "a/b"] {
                let (err, _) = handle_cloudflare_logpush_inner(
                    &state,
                    bad_id,
                    Some("hdr-secret-value"),
                    &HeaderMap::new(),
                    Bytes::from_static(CLOUDFLARE_BATCH),
                )
                .await
                .expect_err("malformed connector_id must be rejected");
                assert_eq!(err.status, StatusCode::UNAUTHORIZED);
            }
            assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 0);

            // Oversized secret rejected before any store query.
            let huge_secret = "s".repeat(MAX_CONNECTOR_SECRET_LEN + 1);
            let (err, _) = handle_cloudflare_logpush_inner(
                &state,
                "cf_hdr_conn",
                Some(&huge_secret),
                &HeaderMap::new(),
                Bytes::from_static(CLOUDFLARE_BATCH),
            )
            .await
            .expect_err("oversized secret must be rejected");
            assert_eq!(err.status, StatusCode::UNAUTHORIZED);
            assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 0);

            // Header secret via x-maple-connector-secret works without query secret.
            let mut hdr_x = HeaderMap::new();
            hdr_x.insert(
                CONNECTOR_SECRET_HEADER,
                HeaderValue::from_static("hdr-secret-value"),
            );
            let (resp, ..) = handle_cloudflare_logpush_inner(
                &state,
                "cf_hdr_conn",
                None,
                &hdr_x,
                Bytes::from_static(CLOUDFLARE_BATCH),
            )
            .await
            .expect("x-maple-connector-secret must authenticate");
            assert_eq!(resp.status(), StatusCode::OK);

            // Header secret via Authorization: Bearer works without query secret.
            let mut hdr_bearer = HeaderMap::new();
            hdr_bearer.insert(
                AUTHORIZATION,
                HeaderValue::from_static("Bearer hdr-secret-value"),
            );
            let (resp, ..) = handle_cloudflare_logpush_inner(
                &state,
                "cf_hdr_conn",
                None,
                &hdr_bearer,
                Bytes::from_static(CLOUDFLARE_BATCH),
            )
            .await
            .expect("Authorization: Bearer must authenticate");
            assert_eq!(resp.status(), StatusCode::OK);

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[test]
        fn upsert_string_attribute_removes_all_prior_duplicates() {
            let mut attrs = vec![
                string_attribute("service.name", "spoofed-1"),
                string_attribute("other", "keep"),
                string_attribute("service.name", "spoofed-2"),
            ];
            upsert_string_attribute(&mut attrs, "service.name", "canonical");
            let matching: Vec<&KeyValue> = attrs
                .iter()
                .filter(|attr| attr.key == "service.name")
                .collect();
            assert_eq!(matching.len(), 1);
            assert_eq!(
                matching[0].value.as_ref().and_then(|v| v.value.as_ref()),
                Some(&any_value::Value::StringValue("canonical".to_owned()))
            );
            assert!(attrs.iter().any(|attr| attr.key == "other"));
        }

        #[test]
        fn parse_public_origin_and_gcp_audience_validation() {
            assert_eq!(parse_public_origin(None).unwrap(), None);
            assert_eq!(parse_public_origin(Some("  ".to_owned())).unwrap(), None);
            assert_eq!(
                parse_public_origin(Some("https://ingest.maple.dev:443/".to_owned())).unwrap(),
                Some("https://ingest.maple.dev".to_owned())
            );
            assert_eq!(
                parse_public_origin(Some("https://ingest.maple.dev:8443".to_owned())).unwrap(),
                Some("https://ingest.maple.dev:8443".to_owned())
            );
            assert!(parse_public_origin(Some("https://ingest.maple.dev/v1".to_owned())).is_err());
            assert!(parse_public_origin(Some("https://ingest.maple.dev?x=1".to_owned())).is_err());
            assert!(parse_public_origin(Some("https://user:pass@ingest.maple.dev".to_owned())).is_err());
            assert!(parse_public_origin(Some("ftp://ingest.maple.dev".to_owned())).is_err());

            let origin = Some("https://ingest.maple.dev");
            assert!(gcp_audience_matches(
                "https://ingest.maple.dev/v1/logpush/gcp/conn_1",
                "conn_1",
                origin,
                true,
            ));
            assert!(!gcp_audience_matches(
                "https://evil.example.com/v1/logpush/gcp/conn_1",
                "conn_1",
                origin,
                true,
            ));
            assert!(!gcp_audience_matches(
                "https://ingest.maple.dev:8443/v1/logpush/gcp/conn_1",
                "conn_1",
                origin,
                true,
            ));
            assert!(!gcp_audience_matches(
                "http://ingest.maple.dev/v1/logpush/gcp/conn_1",
                "conn_1",
                None,
                true,
            ));
            assert!(gcp_audience_matches(
                "http://localhost:4318/v1/logpush/gcp/conn_1",
                "conn_1",
                Some("http://localhost:4318"),
                false,
            ));
            assert!(!gcp_audience_matches(
                "https://ingest.maple.dev/v1/logpush/gcp/conn_1?extra=1",
                "conn_1",
                origin,
                true,
            ));
        }

        #[test]
        fn postgres_config_enforces_tls_and_sets_statement_timeout() {
            // Default sslmode=prefer and explicit sslmode=disable rejected when require_tls=true.
            assert!(parse_postgres_config("postgres://u:p@db.example.com:5432/maple", true).is_err());
            assert!(parse_postgres_config(
                "postgres://u:p@db.example.com:5432/maple?sslmode=disable",
                true
            )
            .is_err());
            assert!(parse_postgres_config(
                "postgres://u:p@db.example.com:5432/maple?sslmode=prefer",
                true
            )
            .is_err());

            // sslmode=require accepted and gets statement_timeout=5000.
            let cfg = parse_postgres_config(
                "postgres://u:p@db.example.com:5432/maple?sslmode=require",
                true,
            )
            .expect("sslmode=require must pass require_tls=true");
            assert_eq!(cfg.get_options(), Some(POSTGRES_STATEMENT_TIMEOUT_OPTION));

            // Existing options are preserved; custom statement_timeout is not overridden.
            let with_other = parse_postgres_config(
                "postgres://u:p@db.example.com:5432/maple?options=-c%20search_path%3Dpublic",
                false,
            )
            .unwrap();
            assert_eq!(
                with_other.get_options(),
                Some("-c search_path=public -c statement_timeout=5000")
            );
            let with_timeout = parse_postgres_config(
                "postgres://u:p@db.example.com:5432/maple?options=-c%20statement_timeout%3D2000",
                false,
            )
            .unwrap();
            assert_eq!(with_timeout.get_options(), Some("-c statement_timeout=2000"));
        }

        #[tokio::test]
        async fn resolvers_singleflight_hash_keys_fail_closed_and_skip_caching_errors() {
            // 1. Cold OrgRoutingResolver DB failure fails closed (Err).
            let store = Arc::new(FakeKeyStore::default());
            store.routing_errors.store(true, Ordering::Relaxed);
            let routing = make_routing_resolver(Arc::clone(&store), Duration::from_secs(60));
            assert!(
                routing.resolve_org_routing("org_cold_err").await.is_err(),
                "cold org routing lookup must fail closed on DB error"
            );

            // 2. IngestKeyResolver keys caches by hash (never plaintext) and singleflights misses.
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_singleflight_secret_000000000000";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_sf".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            store
                .ingest_key_lookup_delay_ms
                .store(40, Ordering::Relaxed);
            let resolver = Arc::new(make_resolver(Arc::clone(&store)));
            let mut tasks = Vec::new();
            for _ in 0..8 {
                let resolver = Arc::clone(&resolver);
                tasks.push(tokio::spawn(async move {
                    resolver.resolve_ingest_key(raw_key).await
                }));
            }
            for task in tasks {
                let resolved = task.await.unwrap().unwrap().unwrap();
                assert_eq!(resolved.org_id, "org_sf");
            }
            assert_eq!(
                store.ingest_key_fetches.load(Ordering::Relaxed),
                1,
                "concurrent cache misses for the same key must collapse via singleflight"
            );
            assert!(
                resolver.cache.get(raw_key).await.is_none(),
                "positive cache must not store plaintext key"
            );
            let expected_hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            assert!(
                resolver.cache.get(&expected_hash).await.is_some(),
                "positive cache must be keyed by HMAC hash"
            );

            // Unknown key negative cache also keyed by hash, not plaintext.
            let missing_key = "maple_sk_unknown_hash_only_000000000000";
            assert!(resolver.resolve_ingest_key(missing_key).await.unwrap().is_none());
            assert!(resolver.negative_cache.get(missing_key).await.is_none());
            let missing_hash = hash_ingest_key(missing_key, "test-hmac-key").unwrap();
            assert!(resolver.negative_cache.get(&missing_hash).await.is_some());

            // 3. Disabled Cloudflare connector is briefly cached in negative_cache.
            let cf_store = Arc::new(FakeKeyStore::default());
            cf_store.insert_connector(
                "cf_disabled",
                "cf-secret",
                ConnectorRow {
                    org_id: "org_cf_dis".to_owned(),
                    service_name: "cloudflare/example.com".to_owned(),
                    zone_name: "example.com".to_owned(),
                    dataset: "http_requests".to_owned(),
                    enabled: false,
                    self_managed: false,
                    clickhouse_ready: false,
                    source: None,
                    org_retention: RetentionOverrides::default(),
                },
            );
            let cf_key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&cf_store);
            let cf_resolver = CloudflareConnectorResolver::new(
                cf_key_store,
                "test-hmac-key".to_owned(),
                make_routing_resolver(Arc::clone(&cf_store), Duration::from_secs(60)),
                Duration::from_mins(1),
            );
            assert!(cf_resolver
                .resolve_connector("cf_disabled", "cf-secret")
                .await
                .unwrap()
                .is_none());
            assert!(cf_resolver
                .resolve_connector("cf_disabled", "cf-secret")
                .await
                .unwrap()
                .is_none());
            assert_eq!(
                cf_store.connector_fetches.load(Ordering::Relaxed),
                1,
                "disabled Cloudflare connector should be briefly negative-cached"
            );

            // 4. SamplingPolicyResolver & AttributeMappingResolver do not cache DB errors.
            let pol_store = Arc::new(FakeKeyStore::default());
            pol_store
                .sampling_policy_errors
                .store(true, Ordering::Relaxed);
            pol_store
                .attribute_mapping_errors
                .store(true, Ordering::Relaxed);
            pol_store.sampling_policies.lock().unwrap().insert(
                "org_pol".to_owned(),
                SamplingPolicyRow {
                    trace_sample_ratio: 0.25,
                    always_keep_error_spans: true,
                    always_keep_slow_spans_ms: Some(500),
                },
            );
            pol_store.attribute_mappings.lock().unwrap().insert(
                "org_pol".to_owned(),
                vec![AttributeMappingRow {
                    source_context: "span".to_owned(),
                    source_key: "old".to_owned(),
                    target_key: "new".to_owned(),
                    operation: "copy".to_owned(),
                }],
            );
            let pol_key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&pol_store);
            let sampling_resolver = SamplingPolicyResolver {
                store: Arc::clone(&pol_key_store),
                cache: Cache::builder()
                    .time_to_live(Duration::from_secs(30))
                    .max_capacity(16)
                    .build(),
            };
            let mapping_resolver = AttributeMappingResolver {
                store: pol_key_store,
                cache: Cache::builder()
                    .time_to_live(Duration::from_secs(30))
                    .max_capacity(16)
                    .build(),
            };
            let fallback_pol = sampling_resolver.resolve_policy("org_pol").await;
            assert!((fallback_pol.trace_sample_ratio - 1.0).abs() < f64::EPSILON);
            assert!(mapping_resolver.resolve_mappings("org_pol").await.is_empty());

            // Recover DB: next lookup must fetch real values immediately (error was not cached).
            pol_store
                .sampling_policy_errors
                .store(false, Ordering::Relaxed);
            pol_store
                .attribute_mapping_errors
                .store(false, Ordering::Relaxed);
            let real_pol = sampling_resolver.resolve_policy("org_pol").await;
            assert!((real_pol.trace_sample_ratio - 0.25).abs() < f64::EPSILON);
            assert_eq!(mapping_resolver.resolve_mappings("org_pol").await.len(), 1);

            // 5. OrgInFlightLimiter prunes zero-count entries on drop.
            let limiter = OrgInFlightLimiter::new(4);
            let permit = limiter.try_acquire("org_prune").expect("permit acquired");
            assert_eq!(limiter.counts.len(), 1);
            drop(permit);
            assert!(
                limiter.counts.is_empty(),
                "zero-count entry must be pruned from OrgInFlightLimiter on drop"
            );

            // 6. Synchronous deduplication of record_source_use before tokio::spawn.
            let use_store = Arc::new(FakeKeyStore::default());
            let use_resolver = make_resolver(Arc::clone(&use_store));
            for _ in 0..50 {
                use_resolver.record_source_use("src_burst", SOURCE_USE_WRITE_INTERVAL);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(
                use_store.source_uses.lock().unwrap().len(),
                1,
                "burst of synchronous record_source_use calls must deduplicate to one write"
            );
        }

        #[test]
        fn self_telemetry_gating_and_loopback_detection() {
            assert!(endpoint_loopback_to_self("http://[::1]:4318", 4318, None));
            assert!(endpoint_loopback_to_self("http://[::]:4318", 4318, None));
            assert!(endpoint_loopback_to_self(
                "http://[::ffff:127.0.0.1]:4318",
                4318,
                None
            ));
            assert!(endpoint_loopback_to_self(
                "http://127.0.0.2:4318",
                4318,
                None
            ));
            assert!(endpoint_loopback_to_self(
                "http://localhost:4318",
                4318,
                None
            ));
            assert!(endpoint_loopback_to_self(
                "http://0.0.0.0:4318",
                4318,
                None
            ));
            assert!(endpoint_loopback_to_self(
                "http://[::1]:4317",
                4318,
                Some(4317)
            ));
            assert!(!endpoint_loopback_to_self(
                "http://[::1]:4317",
                4318,
                None
            ));
            assert!(!endpoint_loopback_to_self(
                "https://collector.example.com:4318",
                4318,
                Some(4317)
            ));

            // Unset INGEST_FORWARD_OTLP_ENDPOINT disables self-telemetry regardless of URL.
            assert!(!should_export_self_telemetry(
                false,
                "https://collector.example.com",
                4318,
                Some(4317)
            ));
            assert!(!should_export_self_telemetry(
                true,
                "http://[::1]:4317",
                4318,
                Some(4317)
            ));
            assert!(should_export_self_telemetry(
                true,
                "https://collector.example.com",
                4318,
                Some(4317)
            ));
        }

        #[tokio::test]
        async fn shutdown_watch_stops_pruner_and_blocking_shutdown_is_bounded() {
            let store: Arc<dyn KeyStore> = Arc::new(FakeKeyStore::default());
            let cookieless = CookielessVisitors::new(store);
            let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
            let handle = cookieless.spawn_pruner(stop_rx);
            drop(stop_tx.send(true));
            tokio::time::timeout(Duration::from_secs(1), handle)
                .await
                .expect("cookieless pruner must exit promptly when shutdown watch fires")
                .expect("pruner task should not panic");

            let started = Instant::now();
            shutdown_blocking_with_timeout(
                "test_stalled_provider",
                Duration::from_millis(30),
                || {
                    std::thread::sleep(Duration::from_secs(5));
                },
            )
            .await;
            assert!(
                started.elapsed() < Duration::from_secs(1),
                "blocking shutdown helper must return within timeout budget"
            );

            let stalled = tokio::spawn(async {
                tokio::time::sleep(Duration::from_secs(10)).await;
            });
            let task_started = Instant::now();
            await_shutdown_task("test_stalled_task", stalled, Duration::from_millis(30)).await;
            assert!(
                task_started.elapsed() < Duration::from_secs(1),
                "await_shutdown_task must abort stalled tasks within budget"
            );
            assert_eq!(
                remaining_shutdown_budget(
                    Instant::now()
                        .checked_sub(Duration::from_secs(10))
                        .unwrap_or_else(Instant::now),
                    Duration::from_secs(1),
                ),
                Duration::ZERO
            );
        }

        #[test]
        fn grpc_status_and_error_kind_mapping_covers_collector_rejections() {
            assert_eq!(
                grpc_status_for_collector_rejection(StatusCode::TOO_MANY_REQUESTS).code(),
                tonic::Code::Unavailable
            );
            assert_eq!(
                grpc_status_for_collector_rejection(StatusCode::UNAUTHORIZED).code(),
                tonic::Code::Unauthenticated
            );
            assert_eq!(
                grpc_status_for_collector_rejection(StatusCode::FORBIDDEN).code(),
                tonic::Code::PermissionDenied
            );
            assert_eq!(
                grpc_status_for_collector_rejection(StatusCode::PAYLOAD_TOO_LARGE).code(),
                tonic::Code::ResourceExhausted
            );
            assert_eq!(
                grpc_status_for_collector_rejection(StatusCode::REQUEST_TIMEOUT).code(),
                tonic::Code::DeadlineExceeded
            );
            assert_eq!(
                grpc_status_for_collector_rejection(StatusCode::BAD_REQUEST).code(),
                tonic::Code::InvalidArgument
            );

            assert_eq!(grpc_error_kind(tonic::Code::Unauthenticated), "auth");
            assert_eq!(grpc_error_kind(tonic::Code::PermissionDenied), "forbidden");
            assert_eq!(grpc_error_kind(tonic::Code::ResourceExhausted), "throttle");
            assert_eq!(grpc_error_kind(tonic::Code::InvalidArgument), "bad_request");
            assert_eq!(
                grpc_error_kind(tonic::Code::Unimplemented),
                "unsupported_media"
            );
            assert_eq!(grpc_error_kind(tonic::Code::DeadlineExceeded), "timeout");
            assert_eq!(grpc_error_kind(tonic::Code::Unavailable), "unavailable");
            assert_eq!(grpc_error_kind(tonic::Code::Internal), "error");
        }

        #[test]
        fn org_in_flight_limiter_prunes_zero_count_entries_on_drop() {
            let limiter = OrgInFlightLimiter::new(2);
            let first = limiter.try_acquire("org_ephemeral").expect("first permit");
            let second = limiter.try_acquire("org_ephemeral").expect("second permit");
            assert!(limiter.try_acquire("org_ephemeral").is_none());
            assert_eq!(limiter.counts.len(), 1);
            drop(first);
            assert_eq!(limiter.counts.len(), 1);
            drop(second);
            assert_eq!(
                limiter.counts.len(),
                0,
                "dropping the final permit must prune the idle org entry"
            );
        }

        fn make_resolver_with_ttls(
            store: Arc<FakeKeyStore>,
            cache_ttl: Duration,
            stale_grace: Duration,
            refresh_backoff: Duration,
        ) -> IngestKeyResolver {
            let routing = make_routing_resolver(Arc::clone(&store), Duration::from_mins(1));
            let store: Arc<dyn KeyStore> = store;
            IngestKeyResolver {
                store,
                lookup_hmac_key: "test-hmac-key".to_owned(),
                cache: Cache::builder()
                    .time_to_live(cache_ttl)
                    .max_capacity(16)
                    .build(),
                last_known: ingest_key_last_known_cache(cache_ttl.saturating_add(stale_grace)),
                refresh_backoff: ingest_key_refresh_backoff_cache(refresh_backoff),
                negative_cache: Cache::builder()
                    .time_to_live(Duration::from_secs(30))
                    .max_capacity(16)
                    .build(),
                routing,
                recent_key_uses: recent_key_uses_cache(),
                recent_key_rejections: recent_key_rejections_cache(),
                in_flight_key_uses: Arc::new(DashMap::new()),
                in_flight_key_rejections: Arc::new(DashMap::new()),
                lookup_semaphore: key_lookup_semaphore(),
                refresh_lookup_semaphore: key_refresh_semaphore(),
                source_claims: source_claims_cache(Duration::from_mins(1)),
                blocked_keys: Arc::default(),
            }
        }

        #[tokio::test]
        async fn refresh_uses_dedicated_slots_while_cold_slots_are_flooded() {
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_legit_refresh_under_flood_000001";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_legit".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let resolver = make_resolver_with_ttls(
                Arc::clone(&store),
                Duration::from_millis(15),
                Duration::from_secs(60),
                Duration::from_secs(5),
            );

            // Warm the legitimate key into `cache` and `last_known`.
            let first = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("initial resolve should succeed")
                .expect("legit key should resolve");
            assert_eq!(first.org_id, "org_legit");
            assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);

            // Let positive cache TTL expire so the next request must refresh.
            tokio::time::sleep(Duration::from_millis(30)).await;

            // Saturate every cold lookup slot to simulate an unknown-key flood.
            let _held_cold_permits = resolver
                .lookup_semaphore
                .acquire_many(
                    u32::try_from(resolvers::MAX_CONCURRENT_COLD_KEY_LOOKUPS).unwrap(),
                )
                .await
                .expect("acquire all cold permits");
            assert_eq!(resolver.lookup_semaphore.available_permits(), 0);

            // Previously-valid key must refresh immediately via the dedicated refresh
            // semaphore rather than blocking on the flooded cold semaphore.
            let refreshed = tokio::time::timeout(
                Duration::from_millis(250),
                resolver.resolve_ingest_key(raw_key),
            )
            .await
            .expect("refresh must not wait behind flooded cold lookup slots")
            .expect("refresh should succeed")
            .expect("legit key should still resolve");
            assert_eq!(refreshed.org_id, "org_legit");
            assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 2);
        }

        #[tokio::test]
        async fn org_routing_read_deadline_serves_last_known_and_fails_closed_without_it() {
            let store = Arc::new(FakeKeyStore::default());
            store.routing_hangs.store(true, Ordering::Relaxed);
            let store: Arc<dyn KeyStore> = store;
            let resolver = OrgRoutingResolver {
                store,
                cache: Cache::builder().max_capacity(16).build(),
                last_known: org_routing_last_known_cache(),
                refresh_backoff: org_routing_refresh_backoff_cache(),
                read_timeout: Duration::from_millis(20),
            };
            let known = OrgRouting {
                self_managed: true,
                clickhouse_ready: true,
            };
            resolver
                .last_known
                .insert("org_known".to_owned(), known)
                .await;

            let served = tokio::time::timeout(
                Duration::from_secs(2),
                resolver.resolve_org_routing("org_known"),
            )
            .await
            .expect("a hung routing read must hit its deadline")
            .expect("last-known routing is served after the deadline");
            assert!(served.self_managed && served.clickhouse_ready);

            let error = tokio::time::timeout(
                Duration::from_secs(2),
                resolver.resolve_org_routing("org_unknown"),
            )
            .await
            .expect("a hung routing read must hit its deadline")
            .expect_err("no last-known routing fails closed, never shared routing");
            assert!(error.contains("timed out"), "{error}");
        }

        #[tokio::test]
        async fn stale_routing_failure_after_a_recorded_miss_is_a_rejection() {
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_recorded_miss_during_routing_0001";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_recorded_miss".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let resolver = make_resolver_with_ttls(
                Arc::clone(&store),
                Duration::from_mins(1),
                Duration::from_mins(1),
                Duration::from_mins(1),
            );
            resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("initial resolve should succeed")
                .expect("key should resolve");
            let key_hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            let stale = resolver
                .last_known
                .get(&key_hash)
                .await
                .expect("resolve records last-known identity");

            // No routing to fall back on, and the routing read fails.
            resolver.routing.cache.invalidate_all();
            resolver.routing.last_known.invalidate_all();
            store.routing_errors.store(true, Ordering::Relaxed);
            assert!(
                resolver.resolve_stale(&key_hash, stale.clone()).await.is_err(),
                "without a confirmed miss the routing error stays retryable"
            );

            // An authoritative miss recorded while routing was pending.
            resolver.last_known.invalidate(&key_hash).await;
            resolver.negative_cache.insert(key_hash.clone(), ()).await;
            assert!(
                resolver
                    .resolve_stale(&key_hash, stale)
                    .await
                    .expect("a recorded miss is a rejection, not a retryable error")
                    .is_none()
            );
        }

        /// Collects the names of span fields recorded as `true` on this thread.
        #[derive(Clone, Default)]
        struct TrueFieldCapture(Arc<std::sync::Mutex<Vec<String>>>);

        impl TrueFieldCapture {
            fn take(&self) -> Vec<String> {
                std::mem::take(&mut *self.0.lock().unwrap())
            }
        }

        impl tracing::field::Visit for TrueFieldCapture {
            fn record_bool(&mut self, field: &tracing::field::Field, value: bool) {
                if value {
                    self.0.lock().unwrap().push(field.name().to_owned());
                }
            }
            fn record_debug(&mut self, _: &tracing::field::Field, _: &dyn std::fmt::Debug) {}
        }

        impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for TrueFieldCapture {
            fn on_record(
                &self,
                _: &tracing::Id,
                values: &tracing::span::Record<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                values.record(&mut self.clone());
            }
        }

        #[tokio::test]
        async fn serving_last_known_identity_or_routing_marks_the_auth_span() {
            use tracing::Instrument;
            let capture = TrueFieldCapture::default();
            let _guard = tracing::subscriber::set_default(
                tracing_subscriber::registry().with(capture.clone()),
            );
            let stale_marks = |capture: &TrueFieldCapture| {
                capture
                    .take()
                    .iter()
                    .filter(|name| *name == "maple.ingest.auth.stale")
                    .count()
            };

            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_stale_span_marker_00000000000001";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_stale_span".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let resolver = make_resolver_with_ttls(
                Arc::clone(&store),
                Duration::from_millis(50),
                Duration::from_secs(5),
                Duration::from_secs(1),
            );
            resolver
                .resolve_ingest_key(raw_key)
                .instrument(auth_internal_span())
                .await
                .expect("initial resolve")
                .expect("found");
            assert_eq!(stale_marks(&capture), 0, "a fresh read is not stale");

            tokio::time::sleep(Duration::from_millis(100)).await;
            store.ingest_key_errors.store(true, Ordering::Relaxed);
            resolver
                .resolve_ingest_key(raw_key)
                .instrument(auth_internal_span())
                .await
                .expect("stale identity serves")
                .expect("key present");
            assert!(
                stale_marks(&capture) > 0,
                "stale identity must mark the span"
            );

            let routing = make_routing_resolver(Arc::clone(&store), Duration::from_millis(15));
            routing
                .resolve_org_routing("org_span")
                .await
                .expect("warm routing");
            tokio::time::sleep(Duration::from_millis(30)).await;
            store.routing_errors.store(true, Ordering::Relaxed);
            routing
                .resolve_org_routing("org_span")
                .instrument(auth_internal_span())
                .await
                .expect("last-known routing serves");
            assert_eq!(stale_marks(&capture), 1, "stale routing must mark the span");
        }

        #[tokio::test]
        async fn resolve_ingest_key_serves_bounded_stale_on_store_error_and_backs_off() {
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_stale_grace_test_00000000000001";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_stale".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let resolver = make_resolver_with_ttls(
                Arc::clone(&store),
                Duration::from_millis(50),
                Duration::from_secs(2),
                Duration::from_secs(1),
            );

            // Warm key. Wide TTL margins keep slow runners inside each phase.
            let warmed = Instant::now();
            let first = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("initial resolve")
                .expect("found");
            assert_eq!(first.org_id, "org_stale");
            assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);

            // Cold key must still fail closed on store error.
            store.ingest_key_errors.store(true, Ordering::Relaxed);
            assert!(
                resolver
                    .resolve_ingest_key("maple_sk_never_seen_cold_00000000000001")
                    .await
                    .is_err(),
                "cold key with no last_known must fail closed on store error"
            );

            // Wait for positive cache to expire while still inside stale grace.
            tokio::time::sleep(Duration::from_millis(100)).await;
            let fetches_before = store.ingest_key_fetches.load(Ordering::Relaxed);

            // First refresh hits the store, fails transiently, sets backoff, and serves stale.
            let stale = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("warm key must serve bounded stale on transient store error")
                .expect("stale key should be returned");
            assert_eq!(stale.org_id, "org_stale");
            assert_eq!(
                store.ingest_key_fetches.load(Ordering::Relaxed),
                fetches_before + 1
            );

            // Subsequent calls inside refresh backoff serve stale without hitting the store.
            for _ in 0..5 {
                let during_backoff = resolver
                    .resolve_ingest_key(raw_key)
                    .await
                    .expect("stale during backoff")
                    .expect("key present");
                assert_eq!(during_backoff.org_id, "org_stale");
            }
            assert_eq!(
                store.ingest_key_fetches.load(Ordering::Relaxed),
                fetches_before + 1,
                "refresh backoff must prevent hammering the store on every request"
            );

            // A late stale read at ~1.7s: a renewing deadline would now run to ~3.75s.
            tokio::time::sleep(Duration::from_millis(1_700).saturating_sub(warmed.elapsed())).await;
            let late = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("late stale read inside grace")
                .expect("key present");
            assert_eq!(late.org_id, "org_stale");

            // Between the fixed (~2.05s) and renewed deadlines, the fixed one must win.
            tokio::time::sleep(Duration::from_millis(2_400).saturating_sub(warmed.elapsed())).await;
            assert!(
                resolver.resolve_ingest_key(raw_key).await.is_err(),
                "stale reads must not extend the grace deadline"
            );
        }

        #[tokio::test]
        async fn failed_routing_read_backs_off_while_last_known_routing_serves() {
            let store = Arc::new(FakeKeyStore::default());
            let routing = make_routing_resolver(Arc::clone(&store), Duration::from_millis(15));
            routing.resolve_org_routing("org_backoff").await.expect("warm routing");
            assert_eq!(store.routing_fetches.load(Ordering::Relaxed), 1);

            tokio::time::sleep(Duration::from_millis(30)).await;
            store.routing_errors.store(true, Ordering::Relaxed);
            for _ in 0..3 {
                routing
                    .resolve_org_routing("org_backoff")
                    .await
                    .expect("last-known routing serves during the outage");
            }
            assert_eq!(
                store.routing_fetches.load(Ordering::Relaxed),
                2,
                "a failed routing read must back off instead of re-reading per request"
            );
        }

        #[tokio::test]
        async fn key_in_backoff_refreshes_when_stale_routing_cannot_resolve() {
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_backoff_routing_fallthrough_0001";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_fallthrough".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let resolver = make_resolver_with_ttls(
                Arc::clone(&store),
                Duration::from_millis(15),
                Duration::from_secs(60),
                Duration::from_secs(5),
            );
            resolver.resolve_ingest_key(raw_key).await.expect("warm").expect("found");

            // Key refresh fails once, putting the key in backoff.
            tokio::time::sleep(Duration::from_millis(30)).await;
            store.ingest_key_errors.store(true, Ordering::Relaxed);
            resolver.resolve_ingest_key(raw_key).await.expect("stale").expect("found");

            // Routing is gone and unreadable, but the store answers the joined key read.
            resolver.routing.cache.invalidate("org_fallthrough").await;
            resolver.routing.last_known.invalidate("org_fallthrough").await;
            store.routing_errors.store(true, Ordering::Relaxed);
            store.ingest_key_errors.store(false, Ordering::Relaxed);
            let fetches_before = store.ingest_key_fetches.load(Ordering::Relaxed);
            let resolved = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("the key read must supply routing")
                .expect("found");
            assert_eq!(resolved.org_id, "org_fallthrough");
            assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), fetches_before + 1);
        }

        #[tokio::test]
        async fn resolve_ingest_key_never_serves_stale_after_authoritative_revocation() {
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_revoked_key_test_00000000000001";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_revoked".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let resolver = make_resolver_with_ttls(
                Arc::clone(&store),
                Duration::from_millis(15),
                Duration::from_secs(60),
                Duration::from_secs(5),
            );

            let first = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("initial resolve")
                .expect("found");
            assert_eq!(first.org_id, "org_revoked");

            // Revoke key in store and let positive cache expire.
            store.remove_private(raw_key);
            tokio::time::sleep(Duration::from_millis(30)).await;

            // Authoritative NotFound must reject immediately and clear last_known.
            let after_revoke = resolver
                .resolve_ingest_key(raw_key)
                .await
                .expect("authoritative not-found is Ok(None), not 503");
            assert!(
                after_revoke.is_none(),
                "revoked key must never be served stale after an authoritative miss"
            );

            let key_hash = hash_ingest_key(raw_key, "test-hmac-key").unwrap();
            assert!(
                resolver.last_known.get(&key_hash).await.is_none(),
                "authoritative miss must invalidate last_known"
            );

            // Even if the store later suffers an outage and negative cache is cleared,
            // the revoked key must not resurrect from last_known.
            resolver.negative_cache.invalidate(&key_hash).await;
            store.ingest_key_errors.store(true, Ordering::Relaxed);
            assert!(
                resolver.resolve_ingest_key(raw_key).await.is_err(),
                "revoked key must fail closed rather than resurrecting stale identity"
            );
        }

        #[tokio::test]
        async fn malformed_ingest_keys_are_rejected_before_taking_a_store_slot() {
            let store = Arc::new(FakeKeyStore::default());
            let resolver = make_resolver(Arc::clone(&store));
            // Any path that tries to take a lookup slot now errors instead of Ok(None).
            resolver.lookup_semaphore.close();
            resolver.refresh_lookup_semaphore.close();

            let malformed = [
                "",
                "not_a_maple_key",
                "maple_pk_",
                "maple_sk_",
                "maple_src_",
                "maple_src_pk_",
                "maple_pk_has space",
                "maple_sk_bad/char",
                "maple_src_bad+char",
                "maple_sk_bad=pad",
                "maple_pk_unicode_\u{00e9}",
            ];
            for key in malformed {
                assert!(
                    infer_ingest_key_type(key).is_none(),
                    "malformed key {key:?} must be rejected by infer_ingest_key_type"
                );
                let resolved = resolver
                    .resolve_ingest_key(key)
                    .await
                    .expect("malformed key should return Ok(None)");
                assert!(resolved.is_none());
            }

            let oversized = format!("maple_pk_{}", "a".repeat(MAX_INGEST_KEY_LEN));
            assert!(infer_ingest_key_type(&oversized).is_none());
            assert!(resolver
                .resolve_ingest_key(&oversized)
                .await
                .expect("oversized key should return Ok(None)")
                .is_none());

            assert_eq!(
                store.ingest_key_fetches.load(Ordering::Relaxed),
                0,
                "malformed keys must never reach the store or take a lookup slot"
            );

            assert!(matches!(
                infer_ingest_key_type("maple_pk_AbCd0123_-xyz"),
                Some(IngestKeyType::Public)
            ));
            assert!(matches!(
                infer_ingest_key_type("maple_sk_AbCd0123_-xyz"),
                Some(IngestKeyType::Private)
            ));
            assert!(matches!(
                infer_ingest_key_type("maple_src_AbCd0123_-xyz"),
                Some(IngestKeyType::Source)
            ));
            assert!(matches!(
                infer_ingest_key_type("maple_src_pk_AbCd0123_-xyz"),
                Some(IngestKeyType::Source)
            ));
        }

        #[test]
        fn secret_bearing_configs_redact_credentials_in_debug() {
            let wal_secret = "wJalrXUtnFEMI/SECRET_WAL_KEY";
            let wal_settings = config::WalStoreSettings {
                store: maple_ingest::wal_store::WalStoreConfig {
                    endpoint: "https://s3.us-east-1.amazonaws.com".to_owned(),
                    bucket: "maple-wal".to_owned(),
                    region: "us-east-1".to_owned(),
                    prefix: "wal".to_owned(),
                    timeout: Duration::from_secs(10),
                    orphan_after: Duration::from_secs(600),
                    heartbeat_interval: Duration::from_secs(60),
                    ship_grace: Duration::from_secs(5),
                },
                access_key_id: Some("AKIAIOSFODNN7EXAMPLE".to_owned()),
                secret_access_key: Some(wal_secret.to_owned()),
            };
            let wal_debug = format!("{wal_settings:?}");
            assert!(!wal_debug.contains(wal_secret));
            assert!(wal_debug.contains("[REDACTED]"));

            let tb_secret = "p.eyJ0b2tlbiI6InNlY3JldF90aW55YmlyZCJ9";
            let tb_cfg = TinybirdConfig {
                endpoint: "https://api.tinybird.co".to_owned(),
                token: tb_secret.to_owned(),
                queue_dir: PathBuf::from("/tmp/wal"),
                queue_max_bytes: 1024,
                org_queue_max_bytes: 512,
                queue_channel_capacity: 16,
                wal_shards: 2,
                wal_segment_max_bytes: 1024,
                wal_store_heartbeat_interval: Duration::from_secs(60),
                queue_max_age: Duration::from_secs(300),
                batch_max_rows: 100,
                batch_max_bytes: 1024,
                batch_max_wait: Duration::from_millis(100),
                export_max_attempts: 3,
                clickhouse_export_timeout: Duration::from_secs(3),
                clickhouse_breaker: ClickHouseBreakerConfig::default(),
                clickhouse_allow_private_endpoints: false,
                datasources: DatasourceNames::defaults(),
                datasource_session_replays: "session_replays".to_owned(),
                datasource_session_replay_events: "session_replay_events".to_owned(),
                datasource_session_events: "session_events".to_owned(),
                datasource_product_events: "product_events".to_owned(),
                datasource_profiles: "profiles".to_owned(),
            };
            let tb_debug = format!("{tb_cfg:?}");
            assert!(!tb_debug.contains(tb_secret));
            assert!(tb_debug.contains("[REDACTED]"));

            let ch_secret = "ch_super_secret_password_99";
            let ch_target = maple_ingest::telemetry::ClickHouseTarget {
                endpoint: "https://ch.example.com".to_owned(),
                user: "maple".to_owned(),
                password: ch_secret.to_owned(),
                database: "default".to_owned(),
            };
            let ch_debug = format!("{ch_target:?}");
            assert!(!ch_debug.contains(ch_secret));
            assert!(ch_debug.contains("[REDACTED]"));

            let ecs_auth = "ecs_container_auth_token_secret";
            let provider = AwsCredentialsProvider::Container {
                #[expect(
                    clippy::useless_conversion,
                    reason = "identity in normal builds; under `--features hotpath` this wraps \
                              the client in the instrumented type"
                )]
                client: Client::new().into(),
                url: "http://169.254.170.2/v2/credentials/test".to_owned(),
                authorization: Some(ecs_auth.to_owned()),
                cached: tokio::sync::Mutex::new(None),
            };
            let provider_debug = format!("{provider:?}");
            assert!(!provider_debug.contains(ecs_auth));
            assert!(provider_debug.contains("[REDACTED]"));

            let rule_salt = "org_pii_hash_salt_secret";
            let rows = IngestRuleRows {
                rules: Vec::new(),
                hash_salt: rule_salt.to_owned(),
            };
            let rows_debug = format!("{rows:?}");
            assert!(!rows_debug.contains(rule_salt));
            assert!(rows_debug.contains("[REDACTED]"));

            let (compiled, _invalid) = ingest_rules::CompiledRules::compile(
                Vec::new(),
                rule_salt.to_owned(),
            )
            .expect("empty ruleset compiles");
            let compiled_debug = format!("{compiled:?}");
            assert!(!compiled_debug.contains(rule_salt));
            assert!(compiled_debug.contains("[REDACTED]"));
        }

        #[test]
        fn public_key_rate_limit_config_parses_default_disabled_and_positive_values() {
            assert_eq!(
                parse_public_key_rate_limit_rps(None),
                Ok(Some(DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS))
            );
            assert_eq!(
                parse_public_key_rate_limit_rps(Some("  ".to_owned())),
                Ok(Some(DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS))
            );
            assert_eq!(parse_public_key_rate_limit_rps(Some("0".to_owned())), Ok(None));
            assert_eq!(
                parse_public_key_rate_limit_rps(Some("250".to_owned())),
                Ok(Some(250))
            );
            assert!(parse_public_key_rate_limit_rps(Some("-1".to_owned())).is_err());
            assert!(parse_public_key_rate_limit_rps(Some("many".to_owned())).is_err());
        }

        #[tokio::test]
        async fn public_key_is_refused_on_prometheus_remote_write_and_vercel_drains_without_burning_quota(
        ) {
            let (forward_url, _forward_rx) = spawn_forward_collector().await;
            let queue_dir = unique_main_test_dir("pk-server-only-routes");
            let store = Arc::new(FakeKeyStore::default());
            let pk = "maple_pk_test_server_only";
            let sk = "maple_sk_test_server_only";
            let row = KeyRow {
                org_id: "org_pk_server_only".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            };
            store.insert_public(pk, row.clone());
            store.insert_private(sk, row);
            let mut state = test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_secs(30),
            )
            .await;
            // Tight budget: rejected server-only requests must not spend it.
            state.config.public_key_rate_limit_rps = Some(1);

            let server_only_ingresses = [
                ("prometheus remote write", Ingress::PrometheusRemoteWrite),
                ("vercel log drain", Ingress::VercelLogDrain),
                ("vercel ai gateway drain", Ingress::VercelAiGatewayDrain),
                (
                    "vercel speed insights drain",
                    Ingress::VercelEventDrain(EventDrain::SpeedInsights),
                ),
                (
                    "vercel web analytics drain",
                    Ingress::VercelEventDrain(EventDrain::WebAnalytics),
                ),
                (
                    "vercel audit log drain",
                    Ingress::VercelEventDrain(EventDrain::AuditLog),
                ),
            ];
            for (name, ingress) in server_only_ingresses {
                let (error, error_kind) = handle_signal_inner(
                    &state,
                    &test_headers(pk),
                    Bytes::from_static(b"[]"),
                    ingress,
                )
                .await
                .expect_err(name);
                assert_eq!(error.status, StatusCode::FORBIDDEN, "{name}");
                assert_eq!(error.kind.code, INGEST_SIGNAL_NOT_ALLOWED.code, "{name}");
                assert_eq!(error_kind, "forbidden", "{name}");
            }

            // A legitimate browser/OTLP request still has its full rate-limit token.
            let (response, ..) = handle_signal_inner(
                &state,
                &test_headers(pk),
                Bytes::from(test_log_request("after refused server-only").encode_to_vec()),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect("rejected server-only requests must not consume public key rate limit");
            assert_eq!(response.status(), StatusCode::OK);

            // Private key still works on Vercel drains.
            let (response, ..) = handle_signal_inner(
                &state,
                &test_headers(sk),
                Bytes::from_static(b"[]"),
                Ingress::VercelLogDrain,
            )
            .await
            .expect("private key remains accepted on Vercel drain");
            assert_eq!(response.status(), StatusCode::OK);

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn public_key_is_admitted_on_profiles() {
            // Server setup snippets carry `maple_pk_` when the viewer cannot read the private key.
            let (forward_url, _forward_rx) = spawn_forward_collector().await;
            let queue_dir = unique_main_test_dir("pk-profiles");
            let store = Arc::new(FakeKeyStore::default());
            let pk = "maple_pk_test_profiles_admitted";
            store.insert_public(
                pk,
                KeyRow {
                    org_id: "org_pk_profiles".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let state = test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_secs(30),
            )
            .await;

            let result =
                handle_profiles_inner(&state, &bearer_headers(pk), Bytes::from_static(b"{}")).await;
            if let Err(error) = &result {
                assert_ne!(error.status, StatusCode::FORBIDDEN, "{}", error.message);
                assert_ne!(error.kind.code, INGEST_SIGNAL_NOT_ALLOWED.code);
            }

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[test]
        fn header_source_claims_ignore_public_keys_while_accepting_private_keys() {
            let mut public_key = test_key();
            public_key.key_type = IngestKeyType::Public;
            assert!(!public_key.accepts_header_source_claims());
            assert!(public_key.accepts_source_claims());

            let private_key = test_key();
            assert!(private_key.accepts_header_source_claims());
            assert!(private_key.accepts_source_claims());

            let mut headers = HeaderMap::new();
            headers.insert(SOURCE_ID_HEADER, "src_vercel".parse().expect("header value"));

            let mut public_decoded = DecodedPayload::Logs(test_log_request("public header claim"));
            apply_header_source_claim(&mut public_decoded, &headers, &public_key);
            assert_eq!(resource_claims(&public_decoded), vec![None]);

            let mut private_decoded =
                DecodedPayload::Logs(test_log_request("private header claim"));
            apply_header_source_claim(&mut private_decoded, &headers, &private_key);
            assert_eq!(
                resource_claims(&private_decoded),
                vec![Some("src_vercel".to_owned())]
            );
        }

        #[tokio::test]
        async fn public_key_rate_limit_caps_public_keys_without_throttling_private_keys() {
            let (forward_url, _forward_rx) = spawn_forward_collector().await;
            let queue_dir = unique_main_test_dir("pk-rate-limit");
            let store = Arc::new(FakeKeyStore::default());
            let pk = "maple_pk_test_rate_limited";
            let sk = "maple_sk_test_rate_unlimited";
            let row = KeyRow {
                org_id: "org_pk_rate_limit".to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            };
            store.insert_public(pk, row.clone());
            store.insert_private(sk, row);
            let mut state = test_app_state(
                store,
                queue_dir.clone(),
                forward_url,
                Duration::from_secs(30),
            )
            .await;
            state.config.public_key_rate_limit_rps = Some(2);

            let body = || Bytes::from(test_log_request("rate-limit").encode_to_vec());
            for attempt in 0..2 {
                let (response, ..) = handle_signal_inner(
                    &state,
                    &test_headers(pk),
                    body(),
                    Ingress::Otlp(Signal::Logs),
                )
                .await
                .expect("within public key rate limit");
                assert_eq!(response.status(), StatusCode::OK, "attempt {attempt}");
            }

            // Third HTTP OTLP request in the same second is 429.
            let (error, error_kind) = handle_signal_inner(
                &state,
                &test_headers(pk),
                body(),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect_err("public key past its RPS cap must be throttled");
            assert_eq!(error.status, StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(error.kind.code, "ingest_key_rate_limited");
            assert_eq!(error.kind.retry_after_seconds, Some(1));
            assert_eq!(error_kind, "throttle");

            // Replay/event endpoints share the same public key bucket.
            let event_error =
                resolve_replay_key(&state, &bearer_headers(pk), &[SourceSignal::Events])
                    .await
                    .err()
                    .expect("events endpoint shares public key rate limit");
            assert_eq!(event_error.status, StatusCode::TOO_MANY_REQUESTS);
            assert_eq!(event_error.kind.code, "ingest_key_rate_limited");

            // gRPC OTLP maps the same refusal to ResourceExhausted.
            let grpc_status = admit_grpc_export(&state, &bearer_headers(pk), Signal::Logs)
                .await
                .err()
                .expect("gRPC shares public key rate limit");
            assert_eq!(grpc_status.code(), tonic::Code::ResourceExhausted);
            // RetryInfo makes OTLP exporters retry the batch instead of dropping it.
            let details = grpc_status.details();
            let needle = b"type.googleapis.com/google.rpc.RetryInfo";
            assert!(
                details.windows(needle.len()).any(|window| window == needle),
                "throttled gRPC export must carry RetryInfo"
            );

            // The MAPLE_TEST sentinel is a public key too, but its acked exports are never throttled.
            for attempt in 0..5 {
                let (resolved, admission) =
                    admit_grpc_export(&state, &bearer_headers(SENTINEL_TOKEN), Signal::Logs)
                        .await
                        .unwrap_or_else(|status| panic!("sentinel attempt {attempt}: {status}"));
                assert_eq!(resolved.org_id, SENTINEL_ORG_ID);
                assert_eq!(admission, KeyAdmission::Ingest);
            }

            // Private key for the same org is never capped by public_key_rate_limit_rps.
            for attempt in 0..5 {
                let (response, ..) = handle_signal_inner(
                    &state,
                    &test_headers(sk),
                    body(),
                    Ingress::Otlp(Signal::Logs),
                )
                .await
                .expect("private key must not be capped by public key rate limit");
                assert_eq!(response.status(), StatusCode::OK, "private attempt {attempt}");
            }

            // Disabling the cap (`None`) admits public key requests again immediately.
            state.config.public_key_rate_limit_rps = None;
            let (response, ..) = handle_signal_inner(
                &state,
                &test_headers(pk),
                body(),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect("disabled public key rate limit admits traffic");
            assert_eq!(response.status(), StatusCode::OK);

            drop(std::fs::remove_dir_all(&queue_dir));
        }
    }

    /// What OTLP says a receiver answers with: retryable throttles, permanent
    /// refusals, export responses and `Status` bodies.
    mod otlp_protocol {
        use super::*;
        use maple_ingest::rpc_status;

        /// The delay of the `RetryInfo` in a gRPC status's details, in seconds.
        fn grpc_retry_delay(status: &tonic::Status) -> Option<i64> {
            rpc_status::Status::decode(status.details())
                .ok()?
                .retry_delay_seconds()
        }

        /// An exporter retries `RESOURCE_EXHAUSTED` only when it carries a `RetryInfo`.
        #[tokio::test]
        async fn grpc_own_throttles_carry_retry_info() {
            use tonic::codegen::Service as _;

            let queue_dir = unique_main_test_dir("grpc-retry-info");
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_sk_test_grpc_retry_info";
            store.insert_private(
                raw_key,
                KeyRow {
                    org_id: "org_grpc_retry_info".to_owned(),
                    self_managed: false,
                    clickhouse_ready: false,
                },
            );
            let mut state = test_app_state(
                store,
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_millis(5),
            )
            .await;
            state.org_inflight_limiter = OrgInFlightLimiter::new(1);
            let state = Arc::new(state);
            let mut router = grpc_router(Arc::clone(&state));

            // The org's one in-flight slot is taken.
            let slot = state
                .org_inflight_limiter
                .try_acquire("org_grpc_retry_info")
                .unwrap();
            let frame = grpc_frame(&test_log_request("throttled").encode_to_vec());
            let refused = router
                .call(grpc_export_request(raw_key, frame))
                .await
                .unwrap();
            drop(slot);
            let status = tonic::Status::from_header_map(refused.headers()).unwrap();
            assert_eq!(status.code(), tonic::Code::ResourceExhausted);
            assert_eq!(grpc_retry_delay(&status), Some(1), "the HTTP path's Retry-After");

            // A source over its own requests/second limit.
            let status = grpc::grpc_status_for_key_rejection(&ApiError::tagged(
                StatusCode::TOO_MANY_REQUESTS,
                &admission::INGEST_KEY_RATE_LIMITED,
                "Ingest key rate limit reached",
            ));
            assert_eq!(status.code(), tonic::Code::ResourceExhausted);
            assert_eq!(grpc_retry_delay(&status), Some(1));

            // The org's queue is full, and an export lane is backed up.
            for (refusal, delay) in [
                (PipelineError::Throttled("org queue full"), 1),
                (PipelineError::Backpressure("lane full"), 2),
            ] {
                let status = grpc::grpc_status_for_refusal(api_error_from_pipeline(&refusal));
                assert_eq!(status.code(), tonic::Code::ResourceExhausted);
                assert_eq!(grpc_retry_delay(&status), Some(delay));
            }

            // A throttle with no known delay falls back to the code exporters always retry.
            let no_delay = ApiError::tagged(
                StatusCode::TOO_MANY_REQUESTS,
                &admission::INGEST_INTERNAL_ERROR,
                "throttled",
            );
            assert_eq!(
                grpc::grpc_status_for_throttle(&no_delay).code(),
                tonic::Code::Unavailable
            );

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// A batch that cannot be encoded fails the same way when resent, and the part
        /// of it already written is stored again: the reply must not invite a retry.
        #[test]
        fn a_profiles_encode_failure_is_counted_as_encode_not_decode() {
            let encode = ApiError::tagged(
                StatusCode::BAD_REQUEST,
                &INGEST_ENCODE_FAILED,
                "Maple could not encode these profiles for storage.",
            );
            assert_eq!(profiles_loss_kind(&encode), Some("encode"));
            // The other refusals keep the reason they had.
            let undecodable = invalid_payload("profiles", "protobuf", "bad varint");
            assert_eq!(profiles_loss_kind(&undecodable), Some("decode"));
            let expansion = profiles_row_expansion(1024);
            assert_eq!(
                profiles_loss_kind(&expansion),
                Some(INGEST_ROW_EXPANSION.error_kind)
            );
            assert_eq!(profiles_loss_kind(&decode_busy()), None);
        }

        #[test]
        fn a_permanent_encode_failure_is_not_retryable() {
            let encode = || api_error_from_pipeline(&PipelineError::Encode("bad row".into()));
            assert_eq!(encode().status, StatusCode::BAD_REQUEST);
            assert!(encode().into_response().headers().get(RETRY_AFTER).is_none());
            assert_eq!(
                grpc::grpc_status_for_refusal(encode()).code(),
                tonic::Code::Internal
            );
            // Still the gateway's failure on its own span, whatever the reply says.
            assert_eq!(process_error_kind(&encode()), "encode");
            assert_eq!(otel_status_for_rejection(400, "encode"), "Error");
            // Lost data is the gateway's error on every path that can lose it.
            assert_eq!(delivery_error_kind(&encode()), "encode");
            assert_eq!(grpc_otel_status_for_rejection(tonic::Code::Internal), "Error");

            // A queue failure is transient and stays retryable on both transports.
            let queue =
                || api_error_from_pipeline(&PipelineError::QueueUnavailable("wal io".into()));
            assert_eq!(queue().status, StatusCode::SERVICE_UNAVAILABLE);
            assert!(queue().into_response().headers().get(RETRY_AFTER).is_some());
            assert_eq!(
                grpc::grpc_status_for_refusal(queue()).code(),
                tonic::Code::Unavailable
            );
        }

        /// One OTLP/HTTP export: its status, content type and body.
        async fn export(
            state: &Arc<AppState>,
            raw_key: &str,
            content_type: &'static str,
            signal: Signal,
            body: Vec<u8>,
        ) -> (StatusCode, String, Bytes) {
            let mut headers = test_headers(raw_key);
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
            let ingress = Ingress::Otlp(signal);
            let response = handle_signal(Arc::clone(state), headers, body.into(), ingress).await;
            let status = response.status();
            let content_type = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, content_type, body)
        }

        /// The gateway's HTTP app on a local port: its base URL.
        async fn serve_http(state: AppState) -> String {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let app = build_http_app(Arc::new(state));
            tokio::spawn(async move {
                drop(axum::serve(listener, app).await);
            });
            base
        }

        /// An exporter whose endpoint ends in a slash posts to `/v1/traces/`. A 404 is
        /// permanent to it, so every batch would be dropped.
        #[tokio::test]
        async fn otlp_paths_accept_a_trailing_slash() {
            let queue_dir = unique_main_test_dir("trailing-slash");
            let state = test_app_state(
                Arc::new(FakeKeyStore::default()),
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await;
            let base = serve_http(state).await;
            let post = |path: &'static str| {
                let request = Client::new()
                    .post(format!("{base}{path}"))
                    .header(AUTHORIZATION, "Bearer MAPLE_TEST")
                    .header(CONTENT_TYPE, "application/json")
                    .body("{}");
                async move { request.send().await.unwrap().status() }
            };

            for path in [
                "/v1/traces/",
                "/v1/logs/",
                "/v1/metrics/",
                "/v1/profiles/",
                "/v1development/profiles/",
            ] {
                assert_eq!(post(path).await, StatusCode::OK, "{path}");
            }
            // The slash only: no prefix is guessed, and no other route gains one.
            for path in ["/v1/traces//", "/otlp/v1/traces", "/v1/sessionEvents/"] {
                assert_eq!(post(path).await, StatusCode::NOT_FOUND, "{path}");
            }

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// OTLP/JSON keys are lowerCamelCase. A payload written with the protobuf field
        /// names decoded as an empty request: 200, nothing stored.
        #[tokio::test]
        async fn snake_case_json_is_refused_by_name() {
            let queue_dir = unique_main_test_dir("snake-case-json");
            let raw_key = "maple_sk_test_snake_case";
            let (state, _imports) = native_test_state(raw_key, "org_snake_case", &queue_dir).await;
            let state = Arc::new(state);
            let json = "application/json";

            for (signal, body) in [
                (Signal::Traces, r#"{"resource_spans":[{"scope_spans":[{"spans":[{}]}]}]}"#),
                (Signal::Logs, r#"{"resource_logs":[{"scope_logs":[{"log_records":[{}]}]}]}"#),
                (Signal::Metrics, r#"{"resource_metrics":[{"scope_metrics":[]}]}"#),
            ] {
                let (status, _, reply) = export(&state, raw_key, json, signal, body.into()).await;
                assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
                let reply = String::from_utf8_lossy(&reply).into_owned();
                let (found, expected) = match signal {
                    Signal::Traces => ("resource_spans", "resourceSpans"),
                    Signal::Logs => ("resource_logs", "resourceLogs"),
                    Signal::Metrics => ("resource_metrics", "resourceMetrics"),
                };
                assert!(reply.contains(found) && reply.contains(expected), "{reply}");
            }

            // An empty export, and one with the right root, are still taken.
            for body in [r"{}", r#"{"resourceLogs":[],"resource_logs":[]}"#] {
                let (status, _, _) = export(&state, raw_key, json, Signal::Logs, body.into()).await;
                assert_eq!(status, StatusCode::OK, "{body}");
            }
            // Records under the snake_case root are not acknowledged behind an empty right one.
            for right in ["null", "[]"] {
                let record = r#"[{"scope_logs":[{"log_records":[{"body":{"stringValue":"x"}}]}]}]"#;
                let body = format!(r#"{{"resourceLogs":{right},"resource_logs":{record}}}"#);
                let (status, _, reply) =
                    export(&state, raw_key, json, Signal::Logs, body.clone().into()).await;
                assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
                assert!(String::from_utf8_lossy(&reply).contains("resource_logs"), "{body}");
            }

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// Two gauge points and three summary points.
        fn metrics_with_a_summary() -> ExportMetricsServiceRequest {
            let point = |value: f64| serde_json::json!({"timeUnixNano": "1", "asDouble": value});
            let summary = serde_json::json!({"timeUnixNano": "1", "count": "4", "sum": 2.5});
            serde_json::from_value(serde_json::json!({"resourceMetrics": [{"scopeMetrics": [{
                "metrics": [
                    {"name": "queue.depth", "gauge": {"dataPoints": [point(1.0), point(2.0)]}},
                    {"name": "latency", "summary": {"dataPoints": [summary, summary, summary]}},
                ],
            }]}]}))
            .unwrap()
        }

        /// One unary OTLP/gRPC export through the router: the response message's bytes.
        async fn grpc_export(state: &Arc<AppState>, service: &str, key: &str, message: &[u8]) -> Bytes {
            use tonic::codegen::Service as _;

            let request = Request::builder()
                .method(Method::POST)
                .uri(format!("/{service}/Export"))
                .header(CONTENT_TYPE, "application/grpc")
                .header(AUTHORIZATION, format!("Bearer {key}"))
                .body(axum::body::Body::from(grpc_frame(message)))
                .unwrap();
            let response = grpc_router(Arc::clone(state)).call(request).await.unwrap();
            assert_eq!(grpc_header_status(&response), None, "the export succeeded");
            let frame = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            frame.slice(5..)
        }

        /// Summary points are valid data, not a rejection: an export of them is plainly taken.
        #[tokio::test]
        async fn summary_points_are_not_a_partial_success() {
            let queue_dir = unique_main_test_dir("partial-summary");
            let raw_key = "maple_sk_test_partial_summary";
            let (state, _imports) =
                native_test_state(raw_key, "org_partial_summary", &queue_dir).await;
            let state = Arc::new(state);
            let metrics = metrics_with_a_summary();
            let (json, protobuf) = ("application/json", "application/x-protobuf");

            let (status, _, body) =
                export(&state, raw_key, protobuf, Signal::Metrics, metrics.encode_to_vec()).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(ExportMetricsServiceResponse::decode(body).unwrap().partial_success, None);

            let as_json = serde_json::to_vec(&metrics).unwrap();
            let (status, _, body) = export(&state, raw_key, json, Signal::Metrics, as_json).await;
            assert_eq!((status, body.as_ref()), (StatusCode::OK, b"{}".as_ref()));

            let reply =
                grpc_export(&state, grpc::GRPC_METRICS_SERVICE, raw_key, &metrics.encode_to_vec()).await;
            assert_eq!(ExportMetricsServiceResponse::decode(reply).unwrap().partial_success, None);

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// One item that does not decode costs that item, not the export around it.
        #[tokio::test]
        async fn malformed_json_items_are_a_partial_success() {
            let queue_dir = unique_main_test_dir("partial-malformed");
            let raw_key = "maple_sk_test_partial_malformed";
            let (state, _imports) =
                native_test_state(raw_key, "org_partial_malformed", &queue_dir).await;
            let state = Arc::new(state);
            let send = |signal: Signal, body: serde_json::Value| {
                let state = Arc::clone(&state);
                async move {
                    let body = serde_json::to_vec(&body).unwrap();
                    let (status, _, reply) =
                        export(&state, raw_key, "application/json", signal, body).await;
                    let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
                    (status, reply)
                }
            };
            let (good, bad) = (
                serde_json::json!({"timeUnixNano": "1"}),
                serde_json::json!({"timeUnixNano": "soon"}),
            );
            let counted = metrics::data_loss_count("decode_items");

            let logs = |records: serde_json::Value| {
                serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": records}]}]})
            };
            let (status, reply) =
                send(Signal::Logs, logs(serde_json::json!([good, bad, good]))).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
            assert_eq!(reply["partialSuccess"]["rejectedLogRecords"], "1");
            let message = reply["partialSuccess"]["errorMessage"].as_str().unwrap();
            assert!(message.contains("of the export's"), "{message}");
            assert!(message.contains("could not be decoded"), "{message}");

            let id = serde_json::json!({"traceId": "01".repeat(16), "spanId": "ab".repeat(8)});
            let mut late = id.clone();
            late["startTimeUnixNano"] = "soon".into();
            let spans = serde_json::json!({
                "resourceSpans": [{"scopeSpans": [{"spans": [id, late]}]}],
            });
            let (status, reply) = send(Signal::Traces, spans).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
            assert_eq!(reply["partialSuccess"]["rejectedSpans"], "1");

            // A metric whose data does not decode loses every point it carried.
            let point = serde_json::json!({"timeUnixNano": "1", "asDouble": 1.0});
            let metrics = |metrics: serde_json::Value| {
                serde_json::json!({"resourceMetrics": [{"scopeMetrics": [{"metrics": metrics}]}]})
            };
            let lost = serde_json::json!({"name": "b", "sum": {"dataPoints": [bad, bad, bad]}});
            let kept = serde_json::json!({"name": "a", "gauge": {"dataPoints": [point, point]}});
            let (status, reply) =
                send(Signal::Metrics, metrics(serde_json::json!([kept, lost]))).await;
            assert_eq!(status, StatusCode::OK, "{reply}");
            assert_eq!(reply["partialSuccess"]["rejectedDataPoints"], "3");
            // Each of the three is on the org's data-loss count, not only in the reply.
            assert!(metrics::data_loss_count("decode_items") >= counted + 3);

            // Nothing left to take, or a fault outside the items: the export is refused.
            let mut outside = logs(serde_json::json!([good]));
            outside["resourceLogs"][0]["resource"] = serde_json::json!({"attributes": "none"});
            for (signal, body) in [
                (Signal::Logs, logs(serde_json::json!([bad, bad]))),
                (Signal::Logs, outside),
                (Signal::Metrics, metrics(serde_json::json!([lost]))),
            ] {
                let (status, reply) = send(signal, body.clone()).await;
                assert_eq!(status, StatusCode::BAD_REQUEST, "{body} -> {reply}");
            }

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// What the org's own sampling or ingest rules drop was not rejected.
        /// A forwarding collector never sees the items the gateway left out, so its reply cannot
        /// report them: the gateway answers for them itself, and relays the reply otherwise.
        #[tokio::test]
        async fn items_left_out_before_a_collector_are_reported_by_the_gateway() {
            let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
            let queue_dir = unique_main_test_dir("partial-relayed");
            let store = Arc::new(FakeKeyStore::default());
            let raw_key = "maple_src_partial_relayed_key_000000000000000";
            let source = source_config(Some(r#"["logs"]"#), None, "[]");
            store.insert_source(raw_key, source_row("org_partial_relayed", source));
            let state =
                test_app_state(Arc::clone(&store), queue_dir.clone(), forward_url, Duration::from_secs(30))
                    .await;
            let state = Arc::new(state);
            let logs = |records: serde_json::Value| {
                let body =
                    serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": records}]}]});
                serde_json::to_vec(&body).unwrap()
            };
            let (good, bad) = (
                serde_json::json!({"timeUnixNano": "1"}),
                serde_json::json!({"timeUnixNano": "soon"}),
            );
            // A JSON export is forwarded as JSON, without the record that did not decode.
            let forwarded_records = |body: Bytes| {
                let request: serde_json::Value = serde_json::from_slice(&body).expect("forwarded JSON");
                let records = &request["resourceLogs"][0]["scopeLogs"][0]["logRecords"];
                records.as_array().map_or(0, Vec::len)
            };

            let body = logs(serde_json::json!([good, bad, good]));
            let (status, _, reply) =
                export(&state, raw_key, "application/json", Signal::Logs, body).await;
            assert_eq!(status, StatusCode::OK);
            let reply: serde_json::Value = serde_json::from_slice(&reply).unwrap();
            assert_eq!(reply["partialSuccess"]["rejectedLogRecords"], "1", "{reply}");
            let forwarded = forward_rx.recv().await.expect("the rest is forwarded");
            assert_eq!(forwarded_records(forwarded), 2);

            // Nothing left out: the collector's own answer (an empty 200 here) is relayed.
            let body = logs(serde_json::json!([good]));
            let (status, _, reply) =
                export(&state, raw_key, "application/json", Signal::Logs, body).await;
            assert_eq!(status, StatusCode::OK);
            assert!(reply.is_empty(), "{reply:?}");
            assert_eq!(forwarded_records(forward_rx.recv().await.unwrap()), 1);

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        #[tokio::test]
        async fn chosen_drops_are_not_a_partial_success() {
            let queue_dir = unique_main_test_dir("partial-chosen");
            let (raw_key, org) = ("maple_sk_test_partial_chosen", "org_partial_chosen");
            let store = Arc::new(FakeKeyStore::default());
            let row = KeyRow {
                org_id: org.to_owned(),
                self_managed: false,
                clickhouse_ready: false,
            };
            store.insert_private(raw_key, row);
            let never = SamplingPolicyRow {
                trace_sample_ratio: 0.0,
                always_keep_error_spans: false,
                always_keep_slow_spans_ms: None,
            };
            store.sampling_policies.lock().unwrap().insert(org.to_owned(), never);
            store.set_ingest_rules(org, &[drop_debug_logs_rule()]);
            let (state, mut imports) =
                native_test_state_on(Arc::clone(&store), &queue_dir, 1 << 30).await;
            let state = Arc::new(with_ingest_rules(state, &store));
            let protobuf = "application/x-protobuf";

            let span = |id: &str| serde_json::json!({"traceId": id.repeat(16), "spanId": "ab".repeat(8)});
            let spans: ExportTraceServiceRequest = serde_json::from_value(serde_json::json!({
                "resourceSpans": [{"scopeSpans": [{"spans": [span("01"), span("02"), span("03")]}]}],
            }))
            .unwrap();
            let (status, _, body) =
                export(&state, raw_key, protobuf, Signal::Traces, spans.encode_to_vec()).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(ExportTraceServiceResponse::decode(body).unwrap().partial_success, None);

            let logs = log_request_at("noisy debug line", 5);
            let (status, _, body) =
                export(&state, raw_key, protobuf, Signal::Logs, logs.encode_to_vec()).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(ExportLogsServiceResponse::decode(body).unwrap().partial_success, None);

            // They were dropped, not stored: a kept record is all the warehouse is sent.
            let kept = log_request_at("kept info line", 9).encode_to_vec();
            export(&state, raw_key, protobuf, Signal::Logs, kept).await;
            let rows = exported_rows(&mut imports, 1).await;
            assert_eq!(rows.len(), 1, "{rows:?}");
            assert!(rows[0].1.to_string().contains("kept info line"), "{rows:?}");
            assert!(nothing_is_exported(&mut imports).await);

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// The gateway's own errors on the OTLP paths are a `google.rpc.Status` in the
        /// request's encoding; the JSON one keeps the gateway's envelope beside it.
        #[tokio::test]
        async fn otlp_errors_are_an_rpc_status() {
            use maple_ingest::rpc_status::{Status as RpcStatus, RETRY_INFO_TYPE_URL};

            let queue_dir = unique_main_test_dir("rpc-status");
            let raw_key = "maple_sk_test_rpc_status";
            let (state, _imports) = native_test_state(raw_key, "org_rpc_status", &queue_dir).await;
            let (protobuf, json) = ("application/x-protobuf", "application/json");
            let client = Client::new();
            let post = |base: &str, path: &str, content_type: &'static str, key: &str| {
                let request = client.post(format!("{base}{path}")).bearer_auth(key);
                request.header(CONTENT_TYPE, content_type).body("not an export").send()
            };

            let base = serve_http(state).await;
            for path in ["/v1/traces", "/v1/logs/", "/v1/profiles"] {
                let refused = post(&base, path, protobuf, raw_key).await.unwrap();
                assert_eq!(refused.status(), StatusCode::BAD_REQUEST, "{path}");
                assert_eq!(refused.headers()[CONTENT_TYPE], protobuf, "{path}");
                let status = RpcStatus::decode(refused.bytes().await.unwrap()).unwrap();
                assert_eq!(status.code, 3, "INVALID_ARGUMENT on {path}");
                assert!(status.message.contains("Invalid"), "{}", status.message);
            }
            let unknown = post(&base, "/v1/metrics", protobuf, "maple_sk_nobody").await.unwrap();
            assert_eq!(unknown.status(), StatusCode::UNAUTHORIZED);
            let status = RpcStatus::decode(unknown.bytes().await.unwrap()).unwrap();
            assert_eq!(status.code, 16, "UNAUTHENTICATED");
            // No content type is decoded as protobuf, so it is answered in protobuf.
            let bare = client.post(format!("{base}/v1/logs")).bearer_auth(raw_key);
            let bare = bare.body("not an export").send().await.unwrap();
            assert_eq!(bare.headers()[CONTENT_TYPE], protobuf);
            assert_eq!(RpcStatus::decode(bare.bytes().await.unwrap()).unwrap().code, 3);

            let refused = post(&base, "/v1/logs", json, raw_key).await.unwrap();
            assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
            assert_eq!(refused.headers()[CONTENT_TYPE], json);
            let body: serde_json::Value = refused.json().await.unwrap();
            assert_eq!(body["code"], 3);
            assert_eq!(body["message"], body["error"]["message"]);
            assert_eq!(body["error"]["_tag"], "@maple/ingest/BadRequest");
            assert_eq!(body.get("details"), None);

            // Not OTLP: a remote write keeps the envelope alone, whatever it sends.
            let write = post(&base, "/v1/prometheus/write", protobuf, "maple_sk_nobody");
            let write = write.await.unwrap();
            assert_eq!(write.headers()[CONTENT_TYPE], json);
            let body: serde_json::Value = write.json().await.unwrap();
            assert!(body.get("code").is_none() && body["error"]["_tag"].is_string(), "{body}");

            // A retryable refusal says when to retry, as `RetryInfo`.
            let shed_dir = unique_main_test_dir("rpc-status-shed");
            let (mut state, _imports) = native_test_state(raw_key, "org_rpc_shed", &shed_dir).await;
            state.config.max_concurrent_requests = 0;
            let base = serve_http(state).await;
            let shed = post(&base, "/v1/traces", protobuf, raw_key).await.unwrap();
            assert_eq!(shed.status(), StatusCode::SERVICE_UNAVAILABLE);
            let after: i64 = shed.headers()[RETRY_AFTER].to_str().unwrap().parse().unwrap();
            let status = RpcStatus::decode(shed.bytes().await.unwrap()).unwrap();
            assert_eq!((status.code, status.retry_delay_seconds()), (14, Some(after)));
            let shed = post(&base, "/v1/traces", json, raw_key).await.unwrap();
            let body: serde_json::Value = shed.json().await.unwrap();
            assert_eq!(body["code"], 14);
            assert_eq!(body["details"][0]["@type"], RETRY_INFO_TYPE_URL);
            assert_eq!(body["details"][0]["retryDelay"], format!("{after}s"));
            assert_eq!(body["error"]["retry_after_seconds"], after);

            drop(std::fs::remove_dir_all(&queue_dir));
            drop(std::fs::remove_dir_all(&shed_dir));
        }

        /// A browser SDK reads only the response headers CORS exposes.
        #[tokio::test]
        async fn cors_exposes_retry_after() {
            let queue_dir = unique_main_test_dir("cors-retry-after");
            let mut state = test_app_state(
                Arc::new(FakeKeyStore::default()),
                queue_dir.clone(),
                "http://127.0.0.1:1".to_owned(),
                Duration::from_secs(5),
            )
            .await;
            // Every request is shed, with a `Retry-After`.
            state.config.max_concurrent_requests = 0;
            let base = serve_http(state).await;
            let shed = Client::new()
                .post(format!("{base}/v1/logs"))
                .header("origin", "https://app.example.com")
                .send()
                .await
                .unwrap();
            assert_eq!(shed.status(), StatusCode::SERVICE_UNAVAILABLE);
            assert!(shed.headers().contains_key(RETRY_AFTER));
            let exposed = shed.headers()["access-control-expose-headers"]
                .to_str()
                .unwrap()
                .to_ascii_lowercase();
            assert!(exposed.split(',').any(|name| name.trim() == "retry-after"));

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// A gzip body of several members is one stream (RFC 1952), and some senders
        /// compress in chunks. Every member is stored, inside the same decoded ceiling.
        #[tokio::test]
        async fn multi_member_gzip_is_one_body() {
            let queue_dir = unique_main_test_dir("multi-member-gzip");
            let raw_key = "maple_sk_test_multi_member";
            let (mut state, _imports) =
                native_test_state(raw_key, "org_multi_member", &queue_dir).await;
            let mut headers = test_headers(raw_key);
            headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
            // Concatenated protobuf messages merge, so the two members are two records.
            // The last member is the smaller one: its trailer is not the body's size.
            let large = gzip_bytes(test_log_request(&"first ".repeat(200)).encode_to_vec());
            let small = gzip_bytes(test_log_request("second").encode_to_vec());
            let body = [large.as_ref(), small.as_ref()].concat();

            let ingress = Ingress::Otlp(Signal::Logs);
            let (response, item_count, ..) =
                handle_signal_inner(&state, &headers, Bytes::from(body.clone()), ingress)
                    .await
                    .expect("both members are read");
            assert_eq!((response.status(), item_count), (StatusCode::OK, 2));
            assert_eq!(state.decode_memory.reserved_bytes(), 0);

            // Bytes after the last member are still not a gzip body. (They are read as
            // the size trailer, so zeroes: anything large is refused on that size alone.)
            let mut trailing = body.clone();
            trailing.extend_from_slice(&[0; 4]);
            let (error, kind) =
                handle_signal_inner(&state, &headers, Bytes::from(trailing), ingress)
                    .await
                    .expect_err("trailing bytes");
            assert_eq!((error.status, kind), (StatusCode::BAD_REQUEST, "decode"));

            // The ceiling is on the whole body, not on one member.
            state.config.max_decoded_body_bytes = 1_000;
            let (error, kind) = handle_signal_inner(&state, &headers, Bytes::from(body), ingress)
                .await
                .expect_err("past the decoded ceiling");
            assert_eq!(error.status, StatusCode::PAYLOAD_TOO_LARGE);
            assert_eq!(kind, "payload_too_large");
            assert_eq!(state.decode_memory.reserved_bytes(), 0);

            // The profiles paths read a body of several members too: here, two empty exports.
            let empty = gzip_bytes(b"");
            let members = [empty.as_ref(), empty.as_ref()].concat();
            let base = serve_http(state).await;
            let profiles = Client::new().post(format!("{base}/v1/profiles")).bearer_auth(raw_key);
            let profiles = profiles.header(CONTENT_ENCODING, "gzip").body(members);
            assert_eq!(profiles.send().await.unwrap().status(), StatusCode::OK);

            drop(std::fs::remove_dir_all(&queue_dir));
        }

        /// A success is the signal's `Export*ServiceResponse` in the encoding the request
        /// used. A JSON exporter parses the body, so an empty one is an error to it.
        #[tokio::test]
        async fn accepted_exports_answer_with_an_export_response() {
            let queue_dir = unique_main_test_dir("export-response");
            let raw_key = "maple_sk_test_export_response";
            let (state, _imports) =
                native_test_state(raw_key, "org_export_response", &queue_dir).await;
            let state = Arc::new(state);
            let logs = test_log_request("answered");
            let (json, protobuf) = ("application/json", "application/x-protobuf");

            let (status, content_type, body) =
                export(&state, raw_key, protobuf, Signal::Logs, logs.encode_to_vec()).await;
            assert_eq!((status, content_type.as_str()), (StatusCode::OK, protobuf));
            let reply = ExportLogsServiceResponse::decode(body).unwrap();
            assert_eq!(reply.partial_success, None);

            let as_json = serde_json::to_vec(&logs).unwrap();
            let (status, content_type, body) =
                export(&state, raw_key, json, Signal::Logs, as_json).await;
            assert_eq!((status, content_type.as_str()), (StatusCode::OK, json));
            assert_eq!(body.as_ref(), b"{}");

            // Every signal, and a request the gateway answers before storing anything.
            let empty_traces = br#"{"resourceSpans":[]}"#.to_vec();
            let (status, content_type, body) =
                export(&state, raw_key, json, Signal::Traces, empty_traces.clone()).await;
            assert_eq!((status, content_type.as_str()), (StatusCode::OK, json));
            assert_eq!(body.as_ref(), b"{}");
            let (_, content_type, body) =
                export(&state, raw_key, protobuf, Signal::Traces, Vec::new()).await;
            assert_eq!(content_type, protobuf);
            assert!(ExportTraceServiceResponse::decode(body).is_ok());
            let (_, content_type, body) =
                export(&state, raw_key, protobuf, Signal::Metrics, Vec::new()).await;
            assert_eq!(content_type, protobuf);
            assert!(ExportMetricsServiceResponse::decode(body).is_ok());
            let (status, content_type, body) =
                export(&state, "MAPLE_TEST", json, Signal::Traces, empty_traces).await;
            assert_eq!((status, content_type.as_str()), (StatusCode::OK, json));
            assert_eq!(body.as_ref(), b"{}");

            drop(std::fs::remove_dir_all(&queue_dir));
        }
    }
}
