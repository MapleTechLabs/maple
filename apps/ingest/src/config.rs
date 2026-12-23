use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use hmac::{Hmac, Mac};
use maple_ingest::profiles;
use maple_ingest::row_budget::ROW_PIECE_BYTES;
use maple_ingest::telemetry::{
    ClickHouseBreakerConfig, DatasourceNames, ExportDestination, TinybirdConfig,
};
use sha2::Sha256;

pub(crate) type HmacSha256 = Hmac<Sha256>;

/// Credentials for the S3-compatible endpoint that holds replay chunk payloads.
#[derive(Clone)]
pub(crate) struct ReplayBlobStoreConfig {
    pub(crate) endpoint: String,
    pub(crate) bucket: String,
    pub(crate) access_key_id: String,
    pub(crate) secret_access_key: String,
    pub(crate) region: String,
    pub(crate) timeout: Duration,
}

/// Where sealed WAL segments are shipped so a task that dies without draining
/// does not take its backlog with it. Unset means the WAL is local-only, which
/// is what self-hosted and local runs use.
#[derive(Clone)]
pub(crate) struct WalStoreSettings {
    pub(crate) store: maple_ingest::wal_store::WalStoreConfig,
    /// Static credentials, when the deployment supplies them instead of relying
    /// on the task role.
    pub(crate) access_key_id: Option<String>,
    pub(crate) secret_access_key: Option<String>,
}

/// Hand-written so `secret_access_key` is not one `{:?}` away from a log line.
impl std::fmt::Debug for WalStoreSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WalStoreSettings")
            .field("store", &self.store)
            .field("access_key_id", &self.access_key_id)
            .field(
                "secret_access_key",
                &self.secret_access_key.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

#[derive(Clone)]
pub(crate) struct AppConfig {
    pub(crate) port: u16,
    pub(crate) otlp_grpc_port: Option<u16>,
    pub(crate) forward_endpoint: String,
    /// Whether `INGEST_FORWARD_OTLP_ENDPOINT` was explicitly configured in the
    /// environment. Self-telemetry OTLP exporters stay disabled whenever unset.
    pub(crate) forward_endpoint_configured: bool,
    /// A second home for the per-org usage counters, on another region's gateway.
    pub(crate) usage_mirror: Option<UsageMirror>,
    pub(crate) forward_timeout: Duration,
    /// Head-sampling ratio for the gateway's own traces, in (0, 1].
    pub(crate) self_trace_sample_ratio: f64,
    pub(crate) write_mode: WriteMode,
    pub(crate) tinybird: TinybirdConfig,
    pub(crate) max_request_body_bytes: usize,
    /// Ceiling on a gzip body after decompression; past it the request is a 413.
    pub(crate) max_decoded_body_bytes: usize,
    /// Ceiling on what decoding one OTLP payload may allocate, estimated before
    /// decoding (`decode_budget`); past it the request is a 413.
    pub(crate) max_decode_heap_bytes: u64,
    /// `INGEST_MAX_ROW_EXPANSION`: how many times its metered bytes a request's rows
    /// may come to; past it the request is a 413. 0 turns the ceiling off.
    pub(crate) max_row_expansion: u64,
    /// Row bytes a request's rows are built and written in at a time (`ROW_PIECE_BYTES`).
    pub(crate) row_piece_bytes: u64,
    /// Process-wide memory for request bodies being decoded, shared by every
    /// request; past it a request is shed with a retryable 503.
    pub(crate) decode_memory_bytes: u64,
    /// Process-wide cap on concurrent HTTP requests (excluding `/health` and `/ready`).
    pub(crate) max_concurrent_requests: usize,
    pub(crate) org_max_in_flight: u64,
    /// Gateway instances sharing each source's requests/second limit.
    pub(crate) rate_limit_fleet_size: u32,
    /// `INGEST_PUBLIC_KEY_RATE_LIMIT_RPS`: requests/second cap, split across `rate_limit_fleet_size`, for
    /// each org's default public ingest key (`maple_pk_`). `None` (set via `0`) disables
    /// the cap; private keys (`maple_sk_`) and source tokens (`maple_src_`) are unaffected.
    pub(crate) public_key_rate_limit_rps: Option<u32>,
    /// Per-org cap on concurrent GCP Pub/Sub pushes, inside `org_max_in_flight`.
    pub(crate) gcp_org_max_in_flight: u64,
    /// Wall-clock deadline for one HTTP request, or `Duration::ZERO` to run
    /// without one. See `request_timeout_middleware`.
    pub(crate) request_timeout: Duration,
    pub(crate) require_tls: bool,
    pub(crate) key_store_backend: KeyStoreBackend,
    pub(crate) clickhouse_secret_keyring: Option<SecretKeyring>,
    pub(crate) lookup_hmac_key: String,
    pub(crate) autumn_secret_key: Option<String>,
    pub(crate) autumn_api_url: String,
    pub(crate) autumn_flush_interval_secs: u64,
    pub(crate) autumn_allow_ttl_secs: u64,
    pub(crate) autumn_deny_ttl_secs: u64,
    pub(crate) ingest_key_cache_ttl_secs: u64,
    pub(crate) org_routing_cache_ttl_secs: u64,
    /// `INGEST_RULES_ENABLED` (default on): apply customer drop/redact rules. Off reads nothing and costs nothing.
    pub(crate) ingest_rules_enabled: bool,
    /// `INGEST_AUDIT_TRAIL_ENABLED` (default off): keep provider audit events in
    /// the audit trail instead of as logs. See `stores_audit_trail`.
    pub(crate) audit_trail_enabled: bool,
    /// `INGEST_RULES_CACHE_TTL_SECS`: how long an org's compiled rules are reused.
    pub(crate) ingest_rules_cache_ttl_secs: u64,
    /// Ceiling on the total decompressed rrweb payload a single replay session
    /// may accumulate. 0 disables the cap. See `ReplaySessionBudget`.
    pub(crate) replay_max_session_bytes: u64,
    /// Where replay chunk payloads are stored. `None` — the default, and the
    /// only option for self-hosted and BYO-ClickHouse deployments — keeps the
    /// rrweb JSON inline in the `session_replay_events` row. `Some` diverts the
    /// payload to R2 and writes a thin index row with an empty `events`.
    pub(crate) replay_blob_store: Option<ReplayBlobStoreConfig>,
    /// The org Maple's own telemetry is filed under (`maple_org_id` on every
    /// self-telemetry resource, which the downstream collector writes into
    /// `OrgId`). Required, with no default: the old `"internal"` fallback was a
    /// string no org has, so an unset value did not disable self-telemetry — it
    /// wrote a full stream of traces, logs and metrics into the warehouse under
    /// an id nothing can read. Failing at boot is the only honest option.
    pub(crate) internal_org_id: String,
    /// Whether `Cf-IPCountry` on an inbound request can be believed.
    ///
    /// Off by default, and that default is the safe one: container deployments
    /// can expose a direct origin where any client can set the header itself.
    /// Enable it only on deployments where every path to the process is
    /// terminated by Cloudflare. Off simply writes `''`, which is what the
    /// column held before this existed — it cannot regress anything.
    pub(crate) trust_proxy_geo: bool,
    /// How long a graceful shutdown may spend exporting the WAL backlog before
    /// exiting anyway. Must fit inside the ECS `stopTimeout` (SIGTERM → SIGKILL
    /// window) or the drain is cut off mid-flight.
    pub(crate) shutdown_drain_secs: u64,
    pub(crate) wal_store: Option<WalStoreSettings>,
    /// The 401 body for a key this instance does not know. See
    /// `invalid_ingest_key_message`.
    pub(crate) invalid_key_message: &'static str,
    /// `INGEST_BLOCKED_KEYS`: keys refused at origin whatever header spelling carries them.
    pub(crate) blocked_ingest_keys: Arc<HashSet<String>>,
    /// `MAPLE_INGEST_PUBLIC_ORIGIN`: expected public `scheme://host[:port]` for
    /// GCP Pub/Sub OIDC audience verification.
    pub(crate) public_origin: Option<String>,
}

/// Decode memory one request holds at every ceiling at once: its body, the
/// inflated body and its decode heap, a KiB per part for rounding, and room for
/// a piece of its rows twice over.
pub(crate) fn largest_decode_request_bytes(
    max_request_body_bytes: usize,
    max_decoded_body_bytes: usize,
    max_decode_heap_bytes: u64,
) -> u64 {
    (max_request_body_bytes as u64)
        .saturating_add(max_decoded_body_bytes as u64)
        .saturating_add(max_decode_heap_bytes)
        .saturating_add(3 * 1024)
        .saturating_add(2 * ROW_PIECE_BYTES)
}

/// The default `INGEST_MAX_ROW_EXPANSION`.
pub(crate) const DEFAULT_MAX_ROW_EXPANSION: u64 = 512;

/// Default fleet-wide requests/second ceiling for an org's public ingest key (`maple_pk_`).
/// Sized as an absurdity guard (0 disables it) so leaked browser keys cannot sustain
/// unbounded request floods while normal RUM fleets and shared pollers stay unthrottled.
pub(crate) const DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS: u32 = 1_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WriteMode {
    Tinybird,
    Forward,
    Dual,
}

impl WriteMode {
    pub(crate) fn from_env() -> Result<Self, String> {
        let raw = std::env::var("INGEST_WRITE_MODE")
            .unwrap_or_else(|_| "tinybird".to_owned())
            .trim()
            .to_ascii_lowercase();
        match raw.as_str() {
            "tinybird" | "native" => Ok(Self::Tinybird),
            "forward" | "collector" => Ok(Self::Forward),
            "dual" | "dual_write" => Ok(Self::Dual),
            _ => Err("INGEST_WRITE_MODE must be tinybird, forward, or dual".to_owned()),
        }
    }

    pub(crate) fn uses_tinybird(self) -> bool {
        matches!(self, Self::Tinybird | Self::Dual)
    }

    pub(crate) fn uses_forward(self) -> bool {
        matches!(self, Self::Forward | Self::Dual)
    }
}

pub(crate) fn uses_native_pipeline_for(write_mode: WriteMode, destination: ExportDestination) -> bool {
    write_mode.uses_tinybird() || destination == ExportDestination::ClickHouse
}

pub(crate) fn uses_forward_path_for(write_mode: WriteMode, destination: ExportDestination) -> bool {
    write_mode.uses_forward() && destination != ExportDestination::ClickHouse
}

/// Whether a request left rows behind: the collector took it, or the native
/// pipeline had already accepted it before the forward (dual mode).
pub(crate) fn batch_was_stored(
    forwarded_ok: bool,
    write_mode: WriteMode,
    destination: ExportDestination,
) -> bool {
    forwarded_ok || uses_native_pipeline_for(write_mode, destination)
}

#[derive(Clone)]
pub(crate) enum KeyStoreBackend {
    // No-DB local backend: every well-formed ingest key resolves to a single
    // override org. Selected for single-tenant local dev so contributors don't
    // need database credentials to boot the service.
    Static { org_id: String },
    // PlanetScale Postgres backend used in multi-tenant / production deploys.
    // `url` is the standard pg connection string (PSBouncer port 6432, sslmode
    // require); the API service writes ingest-key rows to the same database.
    Postgres { url: String },
}

impl AppConfig {
    /// Whether provider audit events go to the audit trail. Off, or on a gateway
    /// that only forwards and so has no such table, they stay logs.
    pub(crate) fn stores_audit_trail(&self) -> bool {
        self.audit_trail_enabled && self.write_mode.uses_tinybird()
    }

    #[expect(
        clippy::too_many_lines,
        reason = "one branch per environment variable, read in the order the deployment docs list \
                  them"
    )]
    pub(crate) fn from_env() -> Result<Self, String> {
        let port = parse_u16(
            "INGEST_PORT",
            std::env::var("INGEST_PORT")
                .ok()
                .or_else(|| std::env::var("PORT").ok()),
            3474,
        )?;
        let otlp_grpc_port = parse_optional_u16(
            "INGEST_OTLP_GRPC_PORT",
            std::env::var("INGEST_OTLP_GRPC_PORT").ok(),
        )?;
        let write_mode = WriteMode::from_env()?;

        let forward_endpoint_env = std::env::var("INGEST_FORWARD_OTLP_ENDPOINT").ok();
        let forward_endpoint_configured = forward_endpoint_env.is_some();
        let forward_endpoint = forward_endpoint_env
            .unwrap_or_else(|| "http://127.0.0.1:4318".to_owned())
            .trim()
            .trim_end_matches('/')
            .to_owned();

        if forward_endpoint.is_empty() {
            return Err("INGEST_FORWARD_OTLP_ENDPOINT is required".to_owned());
        }
        let usage_mirror = parse_usage_mirror(
            std::env::var("INGEST_USAGE_MIRROR_ENDPOINT").ok(),
            std::env::var("INGEST_USAGE_MIRROR_KEY").ok(),
        )?;
        // The mirror is a second reader on the regional exporter's provider, which these skip.
        if usage_mirror.is_some()
            && !crate::self_telemetry::should_export_self_telemetry(
                forward_endpoint_configured,
                &forward_endpoint,
                port,
                otlp_grpc_port,
            )
        {
            return Err(
                "INGEST_USAGE_MIRROR_ENDPOINT needs INGEST_FORWARD_OTLP_ENDPOINT set to another process"
                    .to_owned(),
            );
        }
        let self_trace_sample_ratio = parse_sample_ratio(
            "INGEST_SELF_TRACE_SAMPLE_RATIO",
            std::env::var("INGEST_SELF_TRACE_SAMPLE_RATIO").ok(),
            1.0,
        )?;

        let internal_org_id = std::env::var("MAPLE_INTERNAL_ORG_ID")
            .unwrap_or_default()
            .trim()
            .to_owned();

        if internal_org_id.is_empty() {
            return Err("MAPLE_INTERNAL_ORG_ID is required".to_owned());
        }

        let forward_timeout_ms = parse_u64(
            "INGEST_FORWARD_TIMEOUT_MS",
            std::env::var("INGEST_FORWARD_TIMEOUT_MS").ok(),
            10_000,
        )?;

        // Shared by the pipeline (which runs the heartbeat task) and the store
        // config (which decides how stale a heartbeat has to be).
        let heartbeat_secs = parse_u64(
            "INGEST_WAL_S3_HEARTBEAT_SECS",
            std::env::var("INGEST_WAL_S3_HEARTBEAT_SECS").ok(),
            maple_ingest::wal_store::DEFAULT_HEARTBEAT_INTERVAL.as_secs(),
        )?;

        let tinybird = TinybirdConfig {
            endpoint: std::env::var("TINYBIRD_HOST")
                .unwrap_or_default()
                .trim()
                .trim_end_matches('/')
                .to_owned(),
            token: std::env::var("TINYBIRD_TOKEN")
                .unwrap_or_default()
                .trim()
                .to_owned(),
            queue_dir: PathBuf::from(
                std::env::var("INGEST_QUEUE_DIR")
                    .unwrap_or_else(|_| "/var/lib/maple-ingest/wal".to_owned()),
            ),
            queue_max_bytes: parse_u64(
                "INGEST_QUEUE_MAX_BYTES",
                std::env::var("INGEST_QUEUE_MAX_BYTES").ok(),
                20 * 1024 * 1024 * 1024,
            )?,
            org_queue_max_bytes: parse_u64(
                "INGEST_ORG_QUEUE_MAX_BYTES",
                std::env::var("INGEST_ORG_QUEUE_MAX_BYTES").ok(),
                1024 * 1024 * 1024,
            )?,
            queue_channel_capacity: parse_usize(
                "INGEST_QUEUE_CHANNEL_CAPACITY",
                std::env::var("INGEST_QUEUE_CHANNEL_CAPACITY").ok(),
                100_000,
            )?,
            wal_shards: parse_usize(
                "INGEST_WAL_SHARDS",
                std::env::var("INGEST_WAL_SHARDS").ok(),
                (num_cpus::get().max(1) * 2).max(2),
            )?,
            wal_segment_max_bytes: parse_u64(
                "INGEST_WAL_SEGMENT_MAX_BYTES",
                std::env::var("INGEST_WAL_SEGMENT_MAX_BYTES").ok(),
                maple_ingest::telemetry::WAL_SEGMENT_MAX_BYTES,
            )?,
            wal_store_heartbeat_interval: Duration::from_secs(heartbeat_secs),
            // 5 minutes. Telemetry that has waited this long has already missed
            // the dashboards and alerts it was collected for, and exporting it
            // competes with the fresh rows trying to catch up. 0 disables the
            // bound, restoring the previous behaviour of queueing until the byte
            // caps or the channel slots run out.
            queue_max_age: Duration::from_secs(parse_u64(
                "INGEST_QUEUE_MAX_AGE_SECS",
                std::env::var("INGEST_QUEUE_MAX_AGE_SECS").ok(),
                300,
            )?),
            batch_max_rows: parse_usize(
                "INGEST_BATCH_MAX_ROWS",
                std::env::var("INGEST_BATCH_MAX_ROWS").ok(),
                5_000,
            )?,
            batch_max_bytes: parse_usize(
                "INGEST_BATCH_MAX_BYTES",
                std::env::var("INGEST_BATCH_MAX_BYTES").ok(),
                4 * 1024 * 1024,
            )?,
            batch_max_wait: Duration::from_millis(parse_u64(
                "INGEST_BATCH_MAX_WAIT_MS",
                std::env::var("INGEST_BATCH_MAX_WAIT_MS").ok(),
                100,
            )?),
            export_max_attempts: parse_u32(
                "INGEST_EXPORT_MAX_ATTEMPTS",
                std::env::var("INGEST_EXPORT_MAX_ATTEMPTS").ok(),
                20,
            )?,
            clickhouse_export_timeout: Duration::from_millis(parse_u64(
                "INGEST_CLICKHOUSE_EXPORT_TIMEOUT_MS",
                std::env::var("INGEST_CLICKHOUSE_EXPORT_TIMEOUT_MS").ok(),
                3_000,
            )?),
            clickhouse_breaker: ClickHouseBreakerConfig {
                // 0 disables the breaker (full retry budget on every batch).
                failure_threshold: parse_u32(
                    "INGEST_CLICKHOUSE_BREAKER_FAILURE_THRESHOLD",
                    std::env::var("INGEST_CLICKHOUSE_BREAKER_FAILURE_THRESHOLD").ok(),
                    ClickHouseBreakerConfig::default().failure_threshold,
                )?,
                cooldown: Duration::from_millis(parse_u64(
                    "INGEST_CLICKHOUSE_BREAKER_COOLDOWN_MS",
                    std::env::var("INGEST_CLICKHOUSE_BREAKER_COOLDOWN_MS").ok(),
                    duration_millis(ClickHouseBreakerConfig::default().cooldown),
                )?),
            },
            clickhouse_allow_private_endpoints: clickhouse_allow_private_endpoints(
                std::env::var("INGEST_CLICKHOUSE_ALLOW_PRIVATE_ENDPOINTS").ok(),
                std::env::var("MAPLE_SELF_HOSTED_MODE").ok(),
            )?,
            datasources: DatasourceNames::from_env(),
            datasource_session_replays: std::env::var("INGEST_TINYBIRD_DATASOURCE_SESSION_REPLAYS")
                .unwrap_or_else(|_| "session_replays".to_owned()),
            datasource_session_replay_events: std::env::var(
                "INGEST_TINYBIRD_DATASOURCE_SESSION_REPLAY_EVENTS",
            )
            .unwrap_or_else(|_| "session_replay_events".to_owned()),
            datasource_session_events: std::env::var("INGEST_TINYBIRD_DATASOURCE_SESSION_EVENTS")
                .unwrap_or_else(|_| "session_events".to_owned()),
            datasource_product_events: std::env::var("INGEST_TINYBIRD_DATASOURCE_PRODUCT_EVENTS")
                .unwrap_or_else(|_| "product_events".to_owned()),
            datasource_profiles: std::env::var("INGEST_TINYBIRD_DATASOURCE_PROFILES")
                .unwrap_or_else(|_| profiles::DATASOURCE.to_owned()),
        };
        if write_mode.uses_tinybird() {
            tinybird.validate()?;
        } else {
            tinybird.validate_for_pipeline(false)?;
        }

        let max_request_body_bytes = parse_usize(
            "INGEST_MAX_REQUEST_BODY_BYTES",
            std::env::var("INGEST_MAX_REQUEST_BODY_BYTES").ok(),
            20 * 1024 * 1024,
        )?;
        let max_decoded_body_bytes = parse_usize(
            "INGEST_MAX_DECODED_BODY_BYTES",
            std::env::var("INGEST_MAX_DECODED_BODY_BYTES").ok(),
            max_request_body_bytes.saturating_mul(8),
        )?;
        if max_decoded_body_bytes < max_request_body_bytes {
            return Err(
                "INGEST_MAX_DECODED_BODY_BYTES must be at least INGEST_MAX_REQUEST_BODY_BYTES"
                    .to_owned(),
            );
        }
        // Real protobuf telemetry is estimated at 5-13x its size: this admits the largest
        // batches seen in prd (~50 MB) while one request stays well inside the task.
        let max_decode_heap_bytes = parse_u64(
            "INGEST_MAX_DECODE_HEAP_BYTES",
            std::env::var("INGEST_MAX_DECODE_HEAP_BYTES").ok(),
            768 * 1024 * 1024,
        )?;
        // A row repeats its resource, scope and metric strings, so a request can store
        // far more than it is metered on. Real telemetry stores 3 to 13 times its
        // decoded size, and up to 200 times with a JVM command line on every row.
        let max_row_expansion = parse_u64(
            "INGEST_MAX_ROW_EXPANSION",
            std::env::var("INGEST_MAX_ROW_EXPANSION").ok(),
            DEFAULT_MAX_ROW_EXPANSION,
        )?;
        // Raised to at least one request at every ceiling, so one always gets through.
        let largest_request = largest_decode_request_bytes(
            max_request_body_bytes,
            max_decoded_body_bytes,
            max_decode_heap_bytes,
        );
        let decode_memory_bytes = parse_u64(
            "INGEST_DECODE_MEMORY_BYTES",
            std::env::var("INGEST_DECODE_MEMORY_BYTES").ok(),
            1024 * 1024 * 1024,
        )?
        .max(largest_request);
        let max_concurrent_requests = parse_usize(
            "INGEST_MAX_CONCURRENT_REQUESTS",
            std::env::var("INGEST_MAX_CONCURRENT_REQUESTS").ok(),
            4_096,
        )?;
        if max_concurrent_requests == 0 {
            return Err("INGEST_MAX_CONCURRENT_REQUESTS must be greater than 0".to_owned());
        }
        let org_max_in_flight = parse_u64(
            "INGEST_ORG_MAX_IN_FLIGHT",
            std::env::var("INGEST_ORG_MAX_IN_FLIGHT").ok(),
            1_000,
        )?;
        if org_max_in_flight == 0 {
            return Err("INGEST_ORG_MAX_IN_FLIGHT must be greater than 0".to_owned());
        }
        let rate_limit_fleet_size =
            parse_fleet_size(std::env::var("INGEST_RATE_LIMIT_FLEET_SIZE").ok())?;
        let public_key_rate_limit_rps = parse_public_key_rate_limit_rps(
            std::env::var("INGEST_PUBLIC_KEY_RATE_LIMIT_RPS").ok(),
        )?;
        // Pub/Sub pushes one log entry per request, and every request is its own
        // WAL fsync on the org's lane. This bounds how deep one org's pushes can
        // queue on that lane, ahead of every other request sharing it. Pub/Sub
        // slows down on the 429.
        let gcp_org_max_in_flight = parse_u64(
            "INGEST_GCP_ORG_MAX_IN_FLIGHT",
            std::env::var("INGEST_GCP_ORG_MAX_IN_FLIGHT").ok(),
            32,
        )?;
        if gcp_org_max_in_flight == 0 {
            return Err("INGEST_GCP_ORG_MAX_IN_FLIGHT must be greater than 0".to_owned());
        }

        // 30s. Comfortably above a healthy p99 (single-digit ms) and below the
        // load balancer idle timeout, so the gateway answers rather than having
        // the connection cut out from under it. 0 disables the deadline.
        let request_timeout = Duration::from_secs(parse_u64(
            "INGEST_REQUEST_TIMEOUT_SECS",
            std::env::var("INGEST_REQUEST_TIMEOUT_SECS").ok(),
            30,
        )?);

        let require_tls = parse_bool(
            "INGEST_REQUIRE_TLS",
            std::env::var("INGEST_REQUIRE_TLS").ok(),
            false,
        )?;

        if require_tls && !forward_endpoint.starts_with("https://") {
            return Err(
                "INGEST_REQUIRE_TLS=true requires an https INGEST_FORWARD_OTLP_ENDPOINT".to_owned(),
            );
        }

        let key_store_backend = resolve_key_store_backend()?;
        let clickhouse_secret_keyring = match &key_store_backend {
            // The Postgres key store decrypts BYO-ClickHouse credentials from
            // org_clickhouse_settings, so it needs the encryption keys.
            KeyStoreBackend::Postgres { .. } => Some(SecretKeyring::from_env_values(
                std::env::var(CH_PASSWORD_SLOT_KEYS_ENV).ok().as_deref(),
                std::env::var("MAPLE_INGEST_KEY_ENCRYPTION_KEY").ok().as_deref(),
                std::env::var("MAPLE_INGEST_KEY_DECRYPTION_KEYS").ok().as_deref(),
            )?),
            KeyStoreBackend::Static { .. } => None,
        };

        let lookup_hmac_key = std::env::var("MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY")
            .map_err(|_| "MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY is required".to_owned())?
            .trim()
            .to_owned();

        if lookup_hmac_key.is_empty() {
            return Err("MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY is required".to_owned());
        }

        let autumn_secret_key = std::env::var("AUTUMN_SECRET_KEY")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        let autumn_api_url = std::env::var("AUTUMN_API_URL")
            .unwrap_or_else(|_| "https://api.useautumn.com".to_owned())
            .trim()
            .trim_end_matches('/')
            .to_owned();

        let autumn_flush_interval_secs = parse_u64(
            "AUTUMN_FLUSH_INTERVAL_SECS",
            std::env::var("AUTUMN_FLUSH_INTERVAL_SECS").ok(),
            1,
        )?;

        // How long an entitlement decision is reused. Allows are cached long
        // enough to take Autumn off the hot path; denials briefly, so an org
        // that has just paid is not held at 402 for a full allow window.
        let autumn_allow_ttl_secs = parse_u64(
            "AUTUMN_ENTITLEMENT_ALLOW_TTL_SECS",
            std::env::var("AUTUMN_ENTITLEMENT_ALLOW_TTL_SECS").ok(),
            60,
        )?;
        let autumn_deny_ttl_secs = parse_u64(
            "AUTUMN_ENTITLEMENT_DENY_TTL_SECS",
            std::env::var("AUTUMN_ENTITLEMENT_DENY_TTL_SECS").ok(),
            5,
        )?;
        if autumn_deny_ttl_secs == 0 {
            return Err("AUTUMN_ENTITLEMENT_DENY_TTL_SECS must be positive".to_owned());
        }

        let ingest_key_cache_ttl_secs = parse_u64(
            "INGEST_KEY_CACHE_TTL_SECS",
            std::env::var("INGEST_KEY_CACHE_TTL_SECS").ok(),
            60,
        )?;

        // Routing (self-managed + ClickHouse-readiness flags) is re-read per
        // ingest request on a cache miss. A 1s TTL made that ~11 QPS against
        // org_clickhouse_settings — 961k statements a day, a quarter of ALL
        // traffic on the application database — to observe a value that changes
        // when an operator finishes a schema apply. 30s matches the sampling and
        // attribute-mapping caches; the only cost is that an org flipping to
        // ClickHouse-ready keeps routing to Tinybird for up to another 30s.
        let org_routing_cache_ttl_secs = parse_u64(
            "INGEST_ORG_ROUTING_CACHE_TTL_SECS",
            std::env::var("INGEST_ORG_ROUTING_CACHE_TTL_SECS").ok(),
            30,
        )?;

        // On by default, so a self-hosted gateway applies the rules its dashboard lets admins save;
        // the managed deploy sets it explicitly per stage.
        let ingest_rules_enabled = parse_bool(
            "INGEST_RULES_ENABLED",
            std::env::var("INGEST_RULES_ENABLED").ok(),
            true,
        )?;
        // Off by default. Turn it on once the table exists and every running task
        // is a build that reads the audit trail's WAL frames: an older build that
        // recovers one drops the rest of that segment.
        let audit_trail_enabled = parse_bool(
            "INGEST_AUDIT_TRAIL_ENABLED",
            std::env::var("INGEST_AUDIT_TRAIL_ENABLED").ok(),
            false,
        )?;
        let ingest_rules_cache_ttl_secs = parse_u64(
            "INGEST_RULES_CACHE_TTL_SECS",
            std::env::var("INGEST_RULES_CACHE_TTL_SECS").ok(),
            30,
        )?;

        // 1 GiB of decompressed rrweb per session. Sized as an absurdity guard,
        // not a product tier: the observed p99 session is ~594 MB, so this only
        // trips on runaway recordings (canvas capture, unmasked media, a page
        // that never stops mutating) while leaving genuinely heavy sessions
        // untouched.
        let replay_max_session_bytes = parse_u64(
            "INGEST_REPLAY_MAX_SESSION_BYTES",
            std::env::var("INGEST_REPLAY_MAX_SESSION_BYTES").ok(),
            1024 * 1024 * 1024,
        )?;

        // Replay payload storage. An unset endpoint is the signal for "keep the
        // rrweb JSON inline in ClickHouse" — that is what self-hosted and
        // BYO-ClickHouse deployments run, and it is also how this ships dark on
        // the managed path until the credentials are set. Anything half-set is a
        // misconfiguration we refuse to boot on rather than silently falling
        // back to inline, which would look identical in metrics until someone
        // noticed the warehouse bill hadn't moved.
        let replay_blob_store = {
            let endpoint = std::env::var("INGEST_REPLAY_R2_ENDPOINT")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty());
            match endpoint {
                None => None,
                Some(endpoint) => {
                    let required = |name: &str| -> Result<String, String> {
                        std::env::var(name)
                            .ok()
                            .map(|v| v.trim().to_owned())
                            .filter(|v| !v.is_empty())
                            .ok_or_else(|| {
                                format!("{name} is required when INGEST_REPLAY_R2_ENDPOINT is set")
                            })
                    };
                    let timeout_ms = parse_u64(
                        "INGEST_REPLAY_R2_TIMEOUT_MS",
                        std::env::var("INGEST_REPLAY_R2_TIMEOUT_MS").ok(),
                        5_000,
                    )?;
                    Some(ReplayBlobStoreConfig {
                        endpoint,
                        bucket: required("INGEST_REPLAY_R2_BUCKET")?,
                        access_key_id: required("INGEST_REPLAY_R2_ACCESS_KEY_ID")?,
                        secret_access_key: required("INGEST_REPLAY_R2_SECRET_ACCESS_KEY")?,
                        region: std::env::var("INGEST_REPLAY_R2_REGION")
                            .ok()
                            .map(|v| v.trim().to_owned())
                            .filter(|v| !v.is_empty())
                            .unwrap_or_else(|| "auto".to_owned()),
                        timeout: Duration::from_millis(timeout_ms),
                    })
                }
            }
        };

        // Default off — see the field doc. Set it on services that are only
        // reachable through Cloudflare.
        let trust_proxy_geo = parse_bool(
            "MAPLE_INGEST_TRUST_PROXY_GEO",
            std::env::var("MAPLE_INGEST_TRUST_PROXY_GEO").ok(),
            false,
        )?;

        // 90s fits inside the deployed 120s stopTimeout with margin for the
        // in-flight-request drain that runs before it.
        // WAL durability tier. An unset bucket keeps the WAL local-only, which
        // is the self-hosted and local-dev shape; on ECS the task role signs the
        // requests, so credentials are optional here.
        let wal_store = match std::env::var("INGEST_WAL_S3_BUCKET")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
        {
            None => None,
            Some(bucket) => {
                let region = std::env::var("INGEST_WAL_S3_REGION")
                    .ok()
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty())
                    .or_else(|| std::env::var("AWS_REGION").ok())
                    .ok_or_else(|| {
                        "INGEST_WAL_S3_REGION is required when INGEST_WAL_S3_BUCKET is set"
                            .to_owned()
                    })?;
                let endpoint = std::env::var("INGEST_WAL_S3_ENDPOINT")
                    .ok()
                    .map(|v| v.trim().to_owned())
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| format!("https://s3.{region}.amazonaws.com"));
                let store = maple_ingest::wal_store::WalStoreConfig {
                    endpoint,
                    bucket,
                    region,
                    prefix: std::env::var("INGEST_WAL_S3_PREFIX")
                        .ok()
                        .map(|v| v.trim().to_owned())
                        .filter(|v| !v.is_empty())
                        .unwrap_or_else(|| "wal".to_owned()),
                    timeout: Duration::from_millis(parse_u64(
                        "INGEST_WAL_S3_TIMEOUT_MS",
                        std::env::var("INGEST_WAL_S3_TIMEOUT_MS").ok(),
                        10_000,
                    )?),
                    orphan_after: Duration::from_secs(parse_u64(
                        "INGEST_WAL_S3_ORPHAN_AFTER_SECS",
                        std::env::var("INGEST_WAL_S3_ORPHAN_AFTER_SECS").ok(),
                        maple_ingest::wal_store::DEFAULT_ORPHAN_AFTER.as_secs(),
                    )?),
                    heartbeat_interval: Duration::from_secs(heartbeat_secs),
                    ship_grace: Duration::from_millis(parse_u64(
                        "INGEST_WAL_S3_SHIP_GRACE_MS",
                        std::env::var("INGEST_WAL_S3_SHIP_GRACE_MS").ok(),
                        u64::try_from(maple_ingest::wal_store::DEFAULT_SHIP_GRACE.as_millis())
                            .unwrap_or(u64::MAX),
                    )?),
                };
                store.validate()?;
                Some(WalStoreSettings {
                    store,
                    access_key_id: std::env::var("INGEST_WAL_S3_ACCESS_KEY_ID").ok(),
                    secret_access_key: std::env::var("INGEST_WAL_S3_SECRET_ACCESS_KEY").ok(),
                })
            }
        };

        let invalid_key_message =
            invalid_ingest_key_message(std::env::var("MAPLE_REGION").ok().as_deref())?;

        let shutdown_drain_secs = parse_u64(
            "INGEST_SHUTDOWN_DRAIN_SECS",
            std::env::var("INGEST_SHUTDOWN_DRAIN_SECS").ok(),
            90,
        )?;
        let public_origin = parse_public_origin(
            std::env::var("MAPLE_INGEST_PUBLIC_URL")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .or_else(|| std::env::var("MAPLE_INGEST_PUBLIC_ORIGIN").ok()),
        )?;

        Ok(Self {
            port,
            otlp_grpc_port,
            forward_endpoint,
            forward_endpoint_configured,
            usage_mirror,
            forward_timeout: Duration::from_millis(forward_timeout_ms),
            self_trace_sample_ratio,
            write_mode,
            tinybird,
            max_request_body_bytes,
            max_decoded_body_bytes,
            max_decode_heap_bytes,
            max_row_expansion,
            row_piece_bytes: ROW_PIECE_BYTES,
            decode_memory_bytes,
            max_concurrent_requests,
            org_max_in_flight,
            rate_limit_fleet_size,
            public_key_rate_limit_rps,
            gcp_org_max_in_flight,
            request_timeout,
            require_tls,
            key_store_backend,
            clickhouse_secret_keyring,
            lookup_hmac_key,
            autumn_secret_key,
            autumn_api_url,
            autumn_flush_interval_secs,
            autumn_allow_ttl_secs,
            autumn_deny_ttl_secs,
            ingest_key_cache_ttl_secs,
            org_routing_cache_ttl_secs,
            ingest_rules_enabled,
            audit_trail_enabled,
            ingest_rules_cache_ttl_secs,
            replay_max_session_bytes,
            replay_blob_store,
            internal_org_id,
            trust_proxy_geo,
            shutdown_drain_secs,
            wal_store,
            invalid_key_message,
            blocked_ingest_keys: Arc::new(parse_blocked_ingest_keys(
                std::env::var("INGEST_BLOCKED_KEYS").ok().as_deref(),
            )),
            public_origin,
        })
    }
}

// Pick a KeyStore backend from env. `INGEST_KEY_STORE_BACKEND`
// (static|postgres) wins when set; otherwise `MAPLE_SELF_HOSTED_MODE=
// single_tenant` implies static; in all other cases we use Postgres (the
// production backend).
pub(crate) fn resolve_key_store_backend() -> Result<KeyStoreBackend, String> {
    let backend_override = std::env::var("INGEST_KEY_STORE_BACKEND")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty());

    let self_hosted_mode = std::env::var("MAPLE_SELF_HOSTED_MODE")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty());

    #[derive(PartialEq)]
    enum Want {
        Static,
        Postgres,
    }

    let want = match backend_override.as_deref() {
        Some("static") => Want::Static,
        Some("postgres" | "pg") => Want::Postgres,
        Some(other) => {
            return Err(format!(
                "INGEST_KEY_STORE_BACKEND must be `static` or `postgres`, got `{other}`"
            ));
        }
        None => {
            if self_hosted_mode.as_deref() == Some("single_tenant") {
                Want::Static
            } else {
                Want::Postgres
            }
        }
    };

    if want == Want::Static {
        let org_id = std::env::var("MAPLE_ORG_ID_OVERRIDE")
            .map_err(|_| {
                "MAPLE_ORG_ID_OVERRIDE is required for the static key store backend".to_owned()
            })?
            .trim()
            .to_owned();
        if org_id.is_empty() {
            return Err(
                "MAPLE_ORG_ID_OVERRIDE is required for the static key store backend".to_owned(),
            );
        }
        return Ok(KeyStoreBackend::Static { org_id });
    }

    let url = std::env::var("MAPLE_PG_URL")
        .map_err(|_| "MAPLE_PG_URL is required for the postgres key store backend".to_owned())?
        .trim()
        .to_owned();
    if url.is_empty() {
        return Err("MAPLE_PG_URL is required for the postgres key store backend".to_owned());
    }

    Ok(KeyStoreBackend::Postgres { url })
}

/// Parses and canonicalizes `MAPLE_INGEST_PUBLIC_ORIGIN` (`scheme://host[:port]`).
/// Rejects URLs with paths, query strings, fragments, userinfo, or non-HTTP(S) schemes.
pub(crate) fn parse_public_origin(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|error| format!("MAPLE_INGEST_PUBLIC_ORIGIN is not a valid URL: {error}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("MAPLE_INGEST_PUBLIC_ORIGIN must use http or https".to_owned());
    }
    if parsed.host_str().is_none() {
        return Err("MAPLE_INGEST_PUBLIC_ORIGIN must include a host".to_owned());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("MAPLE_INGEST_PUBLIC_ORIGIN must not include credentials".to_owned());
    }
    if (!parsed.path().is_empty() && parsed.path() != "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "MAPLE_INGEST_PUBLIC_ORIGIN must be an origin only (scheme://host[:port])".to_owned(),
        );
    }
    Ok(Some(parsed.origin().ascii_serialization()))
}

/// Same comma-separated `INGEST_BLOCKED_KEYS` the edge WAF rule is built from.
pub(crate) fn parse_blocked_ingest_keys(raw: Option<&str>) -> HashSet<String> {
    raw.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(crate) fn hash_ingest_key(raw_key: &str, lookup_hmac_key: &str) -> Result<String, String> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(lookup_hmac_key.as_bytes())
        .map_err(|error| format!("Invalid HMAC key: {error}"))?;
    mac.update(raw_key.as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

pub(crate) fn parse_base64_aes256_gcm_key(raw: &str) -> Result<[u8; 32], String> {
    let decoded = STANDARD
        .decode(raw.trim())
        .map_err(|_| "MAPLE_INGEST_KEY_ENCRYPTION_KEY must be base64".to_owned())?;
    decoded.try_into().map_err(|bytes: Vec<u8>| {
        format!(
            "MAPLE_INGEST_KEY_ENCRYPTION_KEY must be base64 for exactly 32 bytes, got {} bytes",
            bytes.len()
        )
    })
}

/// HKDF-SHA256 (RFC 5869) with an empty salt, first output block only.
/// Mirrors `hkdfSha256` in `packages/backend/src/platform/SecretBox.ts`.
pub(crate) fn hkdf_sha256_block(input_key: &[u8], info: &[u8]) -> Result<[u8; 32], String> {
    let hmac_error = |error| format!("Invalid HKDF key: {error}");
    let mut extract = <HmacSha256 as Mac>::new_from_slice(&[0_u8; 32]).map_err(hmac_error)?;
    extract.update(input_key);
    let pseudo_random_key = extract.finalize().into_bytes();
    let mut expand = <HmacSha256 as Mac>::new_from_slice(&pseudo_random_key).map_err(hmac_error)?;
    expand.update(info);
    expand.update(&[1]);
    Ok(expand.finalize().into_bytes().into())
}

/// Length-prefixed parts, the same bytes as `secretAad` in `SecretBox.ts`.
pub(crate) fn secret_aad(parts: &[&str]) -> Vec<u8> {
    let mut aad = Vec::new();
    for part in parts {
        aad.extend_from_slice(format!("{}:{part},", part.len()).as_bytes());
    }
    aad
}

/// The slot name of the BYO ClickHouse password: its subkey label and first AAD part.
pub(crate) const CLICKHOUSE_PASSWORD_SLOT: &str = "org_clickhouse_settings.ch_password";
/// The ClickHouse password slot's subkeys, `<keyId>:<base64 subkey>` comma-separated, primary
/// first. Derived at deploy (`packages/infra/src/secret-slot-keys.ts`) so the task holds no master key.
pub(crate) const CH_PASSWORD_SLOT_KEYS_ENV: &str = "MAPLE_INGEST_CH_PASSWORD_SLOT_KEYS";
/// Separates row from destination in the v3 AAD, as `DESTINATION_AAD_MARKER` in `SecretBox.ts`.
pub(crate) const DESTINATION_AAD_MARKER: &str = "destination";

#[derive(Clone)]
pub(crate) struct SecretKey {
    /// Fingerprint the v2 envelope names its sealing key by.
    pub(crate) id: String,
    pub(crate) clickhouse_password_subkey: [u8; 32],
}

/// The keys stored secrets may be sealed under: the primary first, then the
/// decrypt-only ones kept across a rotation (docs/secret-encryption.md).
#[derive(Clone)]
pub(crate) struct SecretKeyring {
    pub(crate) keys: Vec<SecretKey>,
}

impl SecretKeyring {
    /// Slot keys when the deploy set them; else the master keys (self-hosted, local dev,
    /// and a task definition from before slot keys). Neither set refuses to start.
    pub(crate) fn from_env_values(
        slot_keys: Option<&str>,
        primary: Option<&str>,
        decrypt_only: Option<&str>,
    ) -> Result<Self, String> {
        if let Some(slot_keys) = slot_keys.filter(|raw| !raw.trim().is_empty()) {
            return Self::parse_slot_keys(slot_keys);
        }
        let primary = primary.ok_or_else(|| {
            format!("{CH_PASSWORD_SLOT_KEYS_ENV} or MAPLE_INGEST_KEY_ENCRYPTION_KEY is required")
        })?;
        Self::parse(primary, decrypt_only)
    }

    /// Parses `MAPLE_INGEST_CH_PASSWORD_SLOT_KEYS`. These keys open the ClickHouse password slot
    /// only: no other slot's subkey can be derived from them.
    pub(crate) fn parse_slot_keys(raw: &str) -> Result<Self, String> {
        let malformed = || {
            format!(
                "{CH_PASSWORD_SLOT_KEYS_ENV} must be comma-separated <keyId>:<base64 32-byte key> entries"
            )
        };
        let mut keys: Vec<SecretKey> = Vec::new();
        for entry in raw.split(',') {
            let entry = entry.trim();
            if entry.is_empty() {
                continue;
            }
            let (id, subkey) = entry.split_once(':').ok_or_else(malformed)?;
            let id_is_valid = URL_SAFE_NO_PAD
                .decode(id)
                .is_ok_and(|decoded| decoded.len() == 6);
            if !id_is_valid {
                return Err(malformed());
            }
            let subkey: [u8; 32] = STANDARD
                .decode(subkey)
                .ok()
                .and_then(|decoded| decoded.try_into().ok())
                .ok_or_else(malformed)?;
            if keys.iter().all(|known| known.id != id) {
                keys.push(SecretKey {
                    id: id.to_owned(),
                    clickhouse_password_subkey: subkey,
                });
            }
        }
        if keys.is_empty() {
            return Err(malformed());
        }
        Ok(Self { keys })
    }

    pub(crate) fn parse(primary: &str, decrypt_only: Option<&str>) -> Result<Self, String> {
        let mut keys = vec![SecretKey::new(parse_base64_aes256_gcm_key(primary)?)?];
        for raw in decrypt_only.unwrap_or_default().split(',') {
            if raw.trim().is_empty() {
                continue;
            }
            let master: [u8; 32] = STANDARD
                .decode(raw.trim())
                .ok()
                .and_then(|decoded| decoded.try_into().ok())
                .ok_or_else(|| {
                    "MAPLE_INGEST_KEY_DECRYPTION_KEYS must be comma-separated base64 keys of exactly 32 bytes"
                        .to_owned()
                })?;
            let key = SecretKey::new(master)?;
            if keys.iter().all(|known| known.id != key.id) {
                keys.push(key);
            }
        }
        Ok(Self { keys })
    }

    /// Opens `org_clickhouse_settings.ch_password_*` for `org_id`. Only `v3.<keyId>.<base64>`,
    /// bound to the org and to `ch_url` exactly as stored, is accepted: a row pointed at
    /// another host does not open.
    pub(crate) fn open_clickhouse_password(
        &self,
        org_id: &str,
        ch_url: &str,
        ciphertext: &str,
        iv: &str,
        tag: &str,
    ) -> Result<String, String> {
        let parts: Vec<&str> = ciphertext.split('.').collect();
        let ["v3", key_id, sealed] = parts.as_slice() else {
            return Err("Stored value is not bound to its destination".to_owned());
        };
        let aad = secret_aad(&[CLICKHOUSE_PASSWORD_SLOT, org_id, DESTINATION_AAD_MARKER, ch_url]);
        let key = self
            .keys
            .iter()
            .find(|key| key.id == *key_id)
            .ok_or_else(|| "Sealed with a key this deployment does not hold".to_owned())?;
        decrypt_aes256_gcm(
            sealed,
            iv,
            tag,
            &key.clickhouse_password_subkey,
            &aad,
        )
    }
}

impl SecretKey {
    pub(crate) fn new(master: [u8; 32]) -> Result<Self, String> {
        let id_block = hkdf_sha256_block(&master, b"maple/secret-box/v2/key-id")?;
        let info = format!("maple/secret-box/v2/slot/{CLICKHOUSE_PASSWORD_SLOT}");
        Ok(Self {
            id: URL_SAFE_NO_PAD.encode(&id_block[..6]),
            clickhouse_password_subkey: hkdf_sha256_block(&master, info.as_bytes())?,
        })
    }
}

pub(crate) fn decrypt_aes256_gcm(
    ciphertext: &str,
    iv: &str,
    tag: &str,
    key: &[u8; 32],
    aad: &[u8],
) -> Result<String, String> {
    let ciphertext = STANDARD
        .decode(ciphertext)
        .map_err(|_| "ClickHouse password ciphertext is not base64".to_owned())?;
    let iv = STANDARD
        .decode(iv)
        .map_err(|_| "ClickHouse password iv is not base64".to_owned())?;
    let tag = STANDARD
        .decode(tag)
        .map_err(|_| "ClickHouse password tag is not base64".to_owned())?;
    if iv.len() != 12 {
        return Err(format!(
            "ClickHouse password iv must be 12 bytes for AES-GCM, got {} bytes",
            iv.len()
        ));
    }
    if tag.len() != 16 {
        return Err(format!(
            "ClickHouse password tag must be 16 bytes for AES-GCM, got {} bytes",
            tag.len()
        ));
    }

    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|error| format!("Invalid AES-256-GCM key: {error}"))?;
    let mut sealed = ciphertext;
    sealed.extend_from_slice(&tag);
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: sealed.as_ref(),
                aad,
            },
        )
        .map_err(|_| "Decryption failed".to_owned())?;
    String::from_utf8(plaintext).map_err(|_| "Decrypted password was not UTF-8".to_owned())
}

/// Milliseconds of a measured duration. Every caller is timing an in-process
/// operation, so the saturating conversion only has to be total — the ceiling
/// it saturates at is half a billion years.
pub(crate) fn duration_millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Keys live in one region's database, so a valid key sent to the other
/// region's ingest is indistinguishable from a bogus one here. `MAPLE_REGION`
/// is set only on the hosted prd fleets; unset (self-hosted, local, previews)
/// keeps the plain message, since there is no sibling instance to point at.
pub(crate) fn invalid_ingest_key_message(region: Option<&str>) -> Result<&'static str, String> {
    let region = region.unwrap_or_default().trim().to_ascii_lowercase();
    match region.as_str() {
        "" => Ok("Invalid ingest key"),
        "us" => Ok(concat!(
            "Invalid ingest key. Keys are region-specific: if your Maple org is in the EU, ",
            "send to https://ingest.eu.maple.dev."
        )),
        "eu" => Ok(concat!(
            "Invalid ingest key. Keys are region-specific: if your Maple org is in the US, ",
            "send to https://ingest.maple.dev."
        )),
        other => Err(format!("MAPLE_REGION must be us or eu, got {other:?}")),
    }
}

/// Whether BYO ClickHouse exports may reach private addresses. Off for the
/// managed deployment, whose tenants share its network; on by default for a
/// self-hosted install, where ClickHouse usually sits on an internal name.
pub(crate) fn clickhouse_allow_private_endpoints(
    raw: Option<String>,
    self_hosted_mode: Option<String>,
) -> Result<bool, String> {
    // Same reading as the key store backend: only `single_tenant` is self-hosted.
    let self_hosted = self_hosted_mode.as_deref() == Some("single_tenant");
    parse_bool(
        "INGEST_CLICKHOUSE_ALLOW_PRIVATE_ENDPOINTS",
        raw,
        self_hosted,
    )
}

pub(crate) fn parse_bool(name: &str, raw: Option<String>, default: bool) -> Result<bool, String> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.trim().to_ascii_lowercase();
    if value.is_empty() {
        return Ok(default);
    }

    match value.as_str() {
        "1" | "true" => Ok(true),
        "0" | "false" => Ok(false),
        _ => Err(format!("{name} must be true/false or 1/0")),
    }
}

pub(crate) fn parse_u16(name: &str, raw: Option<String>, default: u16) -> Result<u16, String> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.trim();
    if value.is_empty() {
        return Ok(default);
    }

    value
        .parse::<u16>()
        .map_err(|_| format!("{name} must be a valid u16"))
}

pub(crate) fn parse_optional_u16(name: &str, raw: Option<String>) -> Result<Option<u16>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let value = raw.trim();
    if value.is_empty() || value == "0" {
        return Ok(None);
    }
    value
        .parse::<u16>()
        .map(Some)
        .map_err(|_| format!("{name} must be a valid u16"))
}

pub(crate) fn parse_u64(name: &str, raw: Option<String>, default: u64) -> Result<u64, String> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.trim();
    if value.is_empty() {
        return Ok(default);
    }

    value
        .parse::<u64>()
        .map_err(|_| format!("{name} must be a positive integer"))
}

/// A sampling ratio in (0, 1]. Zero is refused rather than read as "off": it
/// would silence the gateway's traces while every other signal keeps flowing.
pub(crate) fn parse_sample_ratio(name: &str, raw: Option<String>, default: f64) -> Result<f64, String> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.trim();
    if value.is_empty() {
        return Ok(default);
    }

    value
        .parse::<f64>()
        .ok()
        .filter(|ratio| *ratio > 0.0 && *ratio <= 1.0)
        .ok_or_else(|| format!("{name} must be a number in (0, 1]"))
}

pub(crate) fn parse_u32(name: &str, raw: Option<String>, default: u32) -> Result<u32, String> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.trim();
    if value.is_empty() {
        return Ok(default);
    }

    value
        .parse::<u32>()
        .map_err(|_| format!("{name} must be a positive integer"))
}

pub(crate) fn parse_usize(name: &str, raw: Option<String>, default: usize) -> Result<usize, String> {
    let Some(raw) = raw else {
        return Ok(default);
    };

    let value = raw.trim();
    if value.is_empty() {
        return Ok(default);
    }

    value
        .parse::<usize>()
        .map_err(|_| format!("{name} must be a positive integer"))
}

pub(crate) fn parse_fleet_size(raw: Option<String>) -> Result<u32, String> {
    let fleet_size = parse_u64("INGEST_RATE_LIMIT_FLEET_SIZE", raw, 1)?;
    match u32::try_from(fleet_size) {
        Ok(fleet_size) if fleet_size > 0 => Ok(fleet_size),
        _ => Err("INGEST_RATE_LIMIT_FLEET_SIZE must be a positive integer".to_owned()),
    }
}

pub(crate) fn parse_public_key_rate_limit_rps(raw: Option<String>) -> Result<Option<u32>, String> {
    let rps = parse_u32(
        "INGEST_PUBLIC_KEY_RATE_LIMIT_RPS",
        raw,
        DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS,
    )?;
    Ok((rps > 0).then_some(rps))
}

/// Where the per-org usage counters are also sent, and the ingest key that files them there.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct UsageMirror {
    pub(crate) endpoint: String,
    pub(crate) ingest_key: String,
}

impl std::fmt::Debug for UsageMirror {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UsageMirror")
            .field("endpoint", &self.endpoint)
            .field("ingest_key", &"[redacted]")
            .finish()
    }
}

/// Both or neither: half a mirror would silently leave a region out of the cross-org view.
pub(crate) fn parse_usage_mirror(
    endpoint: Option<String>,
    ingest_key: Option<String>,
) -> Result<Option<UsageMirror>, String> {
    let clean = |raw: Option<String>| raw.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
    match (clean(endpoint), clean(ingest_key)) {
        (None, None) => Ok(None),
        (Some(endpoint), Some(_))
            if !url::Url::parse(&endpoint)
                .is_ok_and(|url| url.scheme() == "https" && url.has_host()) =>
        {
            Err("INGEST_USAGE_MIRROR_ENDPOINT must be an https URL".to_owned())
        }
        (Some(endpoint), Some(ingest_key)) => Ok(Some(UsageMirror {
            endpoint: endpoint.trim_end_matches('/').to_owned(),
            ingest_key,
        })),
        _ => Err(
            "INGEST_USAGE_MIRROR_ENDPOINT and INGEST_USAGE_MIRROR_KEY must be set together"
                .to_owned(),
        ),
    }
}

#[cfg(test)]
mod usage_mirror_tests {
    use super::*;

    fn parse(endpoint: &str, key: &str) -> Result<Option<UsageMirror>, String> {
        parse_usage_mirror(Some(endpoint.to_owned()), Some(key.to_owned()))
    }

    #[test]
    fn needs_both_values_and_https() {
        assert_eq!(parse_usage_mirror(None, None), Ok(None));
        assert_eq!(parse(" ", ""), Ok(None));
        assert_eq!(
            parse("https://ingest.example.com/ ", " key "),
            Ok(Some(UsageMirror {
                endpoint: "https://ingest.example.com".to_owned(),
                ingest_key: "key".to_owned(),
            }))
        );
        assert!(parse("https://ingest.example.com", "").is_err());
        assert!(parse("", "key").is_err());
        assert!(parse("http://ingest.example.com", "key").is_err());
        assert!(parse("https://not a host", "key").is_err());
    }

    #[test]
    fn debug_output_hides_the_key() {
        let mirror = parse("https://ingest.example.com", "maple_sk_secret").unwrap();
        assert!(!format!("{mirror:?}").contains("maple_sk_secret"));
    }
}
