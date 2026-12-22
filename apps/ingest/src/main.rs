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
mod audit_trail_ingest;
mod autumn;
mod aws_firehose;
mod cloudflare_logpush;
mod config;
mod cookieless_visitors;
mod credentials;
mod delivery;
mod enrichment;
mod gcp_logpush;
mod grpc;
mod key_store;
mod otlp_ingest;
mod payload;
mod product_events;
mod profile_ingest;
mod replay_blob;
mod replay_meta;
mod resolvers;
mod row_ingest;
mod rules_gateway;
mod self_telemetry;
mod session_events;
mod sources;
mod storage_ledger;
mod task_protection;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{DefaultBodyLimit, MatchedPath, Request, State};
use axum::http::header::{
    HeaderName, AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use dashmap::DashMap;
use maple_ingest::aws::CredentialsProvider as AwsCredentialsProvider;
use maple_ingest::decode_budget::{DecodeMemory, OtlpSignal};
use maple_ingest::gcp_push_auth::GooglePushAuth;
use maple_ingest::host_identity;
use maple_ingest::ingest_rules::IngestSignal;
use maple_ingest::metrics;
use maple_ingest::otel::rejection_loses_data;
use maple_ingest::prometheus_remote_write;
use maple_ingest::r2::ReplayBlobStore;
use maple_ingest::retention::{RetentionOverrides, RetentionStamps};
use maple_ingest::rpc_status::Status as RpcStatus;
use maple_ingest::telemetry::{ClickHouseTargetProvider, HttpClient, TelemetryPipeline};
use maple_ingest::usage_metrics::UsageMetrics;
use maple_ingest::wal_store::WalSegmentStore;
use moka::future::Cache;
use prost::Message;
use reqwest::Client;
use tower_http::cors::{Any, CorsLayer};
use tracing::{info, warn, Span};

use crate::admission::{
    concurrency_limit_middleware, ApiError, OrgInFlightLimiter, INGEST_REQUEST_TIMEOUT,
};
use crate::autumn::{AutumnEntitlements, AutumnTracker, BillingOrgResolver};
use crate::aws_firehose::handle_aws_firehose;
use crate::cloudflare_logpush::handle_cloudflare_logpush_http_requests;
use crate::config::{hash_ingest_key, AppConfig, KeyStoreBackend};
use crate::cookieless_visitors::CookielessVisitors;
use crate::gcp_logpush::handle_gcp_logpush;
use crate::grpc::run_grpc_server;
use crate::key_store::{build_key_store, KeyStoreBillingLookup, RetentionRow};
use crate::otlp_ingest::{
    handle_logs, handle_metrics, handle_prometheus_write, handle_traces, handle_vercel_ai_gateway,
    handle_vercel_event_drain, handle_vercel_logpush, ExportKind,
};
use crate::payload::{detect_payload_format, PayloadFormat};
use crate::product_events::handle_product_events;
use crate::profile_ingest::{with_profiles_routes, PROFILES_ROUTES};
use crate::replay_blob::{handle_replay_blob, ReplaySessionBudget, REPLAY_EXHAUSTED};
use crate::replay_meta::handle_replay_meta;
use crate::resolvers::{
    ingest_key_last_known_cache, ingest_key_refresh_backoff_cache, key_lookup_semaphore,
    key_refresh_semaphore, org_routing_last_known_cache, org_routing_refresh_backoff_cache,
    recent_key_rejections_cache, recent_key_uses_cache, source_claims_cache,
    AttributeMappingResolver, AwsConnectionResolver, ClickHouseTargetResolver,
    CloudflareConnectorResolver, GcpConnectorResolver, IngestKeyResolver, OrgRoutingResolver,
    SamplingPolicyResolver, VercelProjectNameResolver, INGEST_KEY_REFRESH_BACKOFF,
    INGEST_KEY_STALE_GRACE, ORG_ROUTING_READ_TIMEOUT, VERCEL_PROJECT_NAMES_TTL,
};
use crate::rules_gateway::{IngestRuleResolver, IngestRuleStatsSink};
use crate::self_telemetry::{
    await_shutdown_task, init_metrics, init_org_metrics, init_tracing, init_usage_metrics,
    remaining_shutdown_budget, resolve_deployment_env, shutdown_blocking_with_timeout,
    wait_for_shutdown, BACKGROUND_TASK_SHUTDOWN_TIMEOUT, FINAL_DB_FLUSH_TIMEOUT,
    FINAL_FLUSH_RESERVE, OTEL_SHUTDOWN_TIMEOUT, POST_SHIP_FLUSH_RESERVE, POST_WAL_FLUSH_RESERVE,
    WAL_DRAIN_RESERVE, WAL_SHIP_SHUTDOWN_TIMEOUT,
};
use crate::session_events::handle_session_events;
use crate::sources::{PauseWindow, SourcePolicy, SourceRateLimiter, SourceRef, SourceSignal};
use crate::storage_ledger::StorageLedgerSink;

const INGEST_SOURCE: &str = "maple-ingest-gateway";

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
        // Expose both signals so a browser SDK can honor a retry delay and
        // distinguish an exhausted replay session from one oversized request.
        .expose_headers([RETRY_AFTER, REPLAY_EXHAUSTED])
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

fn replay_header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn current_time_unix_nano() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_nanos()).unwrap_or(u64::MAX)
        })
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
mod tests;
