use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use maple_ingest::clickhouse_insert_mappings::SCHEMA_VERSION as CLICKHOUSE_SCHEMA_VERSION;
use maple_ingest::gcp_logging;
use maple_ingest::retention::{RetentionOverrides, RetentionStamps};
use tracing::{error, info, warn, Instrument, Span};

use crate::autumn::BillingOrgLookup;
use crate::config::{AppConfig, KeyStoreBackend};
use crate::rules_gateway::{IngestRuleRows, IngestRuleStatRow};
use crate::self_telemetry::wait_for_shutdown;
use crate::sources::{PauseWindow, SourceConfigRow, SourcePolicy, SourceRef};
use crate::storage_ledger::{self, LedgerWriteError, StorageLedgerRow};
use crate::{
    IngestKeyType, ResolvedAwsConnection, ResolvedCloudflareConnector, ResolvedGcpConnector,
    ResolvedIngestKey,
};

pub(crate) const CLOUDFLARE_CONNECTORS_TABLE: &str = "cloudflare_logpush_connectors";
pub(crate) const GCP_CONNECTORS_TABLE: &str = "gcp_connectors";

pub(crate) const AWS_CONNECTIONS_TABLE: &str = "aws_connections";

/// Database-agnostic surface used by the resolvers. Implementations:
/// `StaticKeyStore` (local dev / single-tenant) and `PostgresKeyStore`
/// (PlanetScale Postgres in production, where the API service writes ingest-key
/// rows). Both back the same operations.
#[async_trait::async_trait]
pub(crate) trait KeyStore: Send + Sync {
    /// A public/private key by hash, with its org's default source in the same row.
    async fn fetch_ingest_key(
        &self,
        key_hash: &str,
        hash_column: &'static str,
    ) -> Result<Option<OrgKeyRow>, String>;

    /// A `maple_src_` key by hash, paused or not; unknown keys are `None`.
    async fn fetch_source_by_token_hash(&self, key_hash: &str)
        -> Result<Option<SourceRow>, String>;

    /// Stamps `last_used_at` on a source whose data the gateway just accepted.
    async fn record_source_used(&self, key_id: &str, now_ms: i64) -> Result<(), String>;

    /// Stamps `last_rejected_at` and the reason on a token source whose request was refused.
    async fn record_source_rejected(
        &self,
        key_id: &str,
        now_ms: i64,
        reason: &str,
    ) -> Result<(), String>;

    /// The subset of `source_ids` (uuids) that are the org's `kind = 'integration'`
    /// sources, the only ones a default-key sender may claim. One round trip.
    async fn claimable_source_ids(
        &self,
        org_id: &str,
        source_ids: &[String],
    ) -> Result<Vec<PullSourceRow>, String>;

    async fn fetch_connector(
        &self,
        connector_id: &str,
        secret_hash: &str,
    ) -> Result<Option<ConnectorRow>, String>;

    async fn fetch_gcp_connector(
        &self,
        connector_id: &str,
        secret_hash: &str,
    ) -> Result<Option<GcpConnectorRow>, String>;

    /// For a push signed by Google: the caller checks the signing account.
    async fn fetch_gcp_connector_by_id(
        &self,
        connector_id: &str,
    ) -> Result<Option<GcpConnectorRow>, String>;

    async fn fetch_sampling_policy(
        &self,
        org_id: &str,
    ) -> Result<Option<SamplingPolicyRow>, String>;

    async fn fetch_attribute_mappings(
        &self,
        org_id: &str,
    ) -> Result<Vec<AttributeMappingRow>, String>;

    /// `(project_id, name)` of the org's Vercel projects.
    async fn fetch_vercel_project_names(
        &self,
        _org_id: &str,
    ) -> Result<Vec<(String, String)>, String> {
        Ok(Vec::new())
    }

    /// The org's enabled ingest rules in `position` order, and its hash salt.
    async fn fetch_ingest_rules(&self, org_id: &str) -> Result<IngestRuleRows, String>;

    /// Adds per-rule counts into `org_ingest_rule_stats`, one statement for all `rows`.
    async fn record_ingest_rule_stats(&self, rows: &[IngestRuleStatRow]) -> Result<(), String>;

    /// Adds stored bytes into `ingest_storage_ledger`, one statement for all `rows`.
    async fn record_storage_ledger(&self, rows: &[StorageLedgerRow]) -> Result<(), LedgerWriteError>;

    async fn fetch_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTargetRow>, String>;

    async fn fetch_org_routing(&self, org_id: &str) -> Result<Option<OrgRouting>, String>;

    /// The org that pays for `org_id` (`org_billing_links`); `None` bills as itself.
    async fn fetch_billing_org_id(&self, org_id: &str) -> Result<Option<String>, String>;

    /// `table` is one of the `*_CONNECTORS_TABLE` constants, never user input.
    async fn record_connector_success(
        &self,
        table: &'static str,
        connector_id: &str,
        now_ms: i64,
    ) -> Result<(), String>;

    async fn record_connector_failure(
        &self,
        table: &'static str,
        connector_id: &str,
        error: &str,
        now_ms: i64,
    ) -> Result<(), String>;

    /// What a Google Cloud setup script run reported it applied.
    async fn record_gcp_setup_report(
        &self,
        connector_id: &str,
        report: gcp_logging::SetupReport,
        now_ms: i64,
    ) -> Result<(), String>;

    /// An AWS connection by id and metric stream secret hash.
    async fn fetch_aws_connection(
        &self,
        connection_id: &str,
        secret_hash: &str,
    ) -> Result<Option<AwsConnectionRow>, String>;

    /// Stamps `stream_last_received_at` and clears `stream_last_error`
    /// (`error == None`), or writes `stream_last_error`.
    async fn record_aws_stream_health(
        &self,
        connection_id: &str,
        error: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String>;

    /// The cookieless salt for `day`, stored as `candidate` unless another task stored one
    /// first. `None`: the store keeps no shared salts, so the process uses its own.
    async fn cookieless_salt(
        &self,
        _day: &str,
        _candidate: &str,
    ) -> Result<Option<String>, String> {
        Ok(None)
    }

    /// Deletes salts for days before `keep_from_day` and visit claims idle for a day.
    async fn prune_cookieless(&self, _keep_from_day: &str) -> Result<(), String> {
        Ok(())
    }

    /// Extends an open cookieless visit from a heartbeat. False: no shared visits here.
    async fn touch_cookieless_visit(
        &self,
        _org_id: &str,
        _visitor_id: &str,
        _idle_ms: i64,
    ) -> Result<bool, String> {
        Ok(false)
    }

    /// Whether a cookieless session start opens a new visit, extending the visit either way.
    /// `None`: the store keeps no shared visits, so the process keeps its own.
    async fn claim_cookieless_visit(
        &self,
        _org_id: &str,
        _visitor_id: &str,
        _idle_ms: i64,
    ) -> Result<Option<bool>, String> {
        Ok(None)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct KeyRow {
    pub(crate) org_id: String,
    pub(crate) self_managed: bool,
    pub(crate) clickhouse_ready: bool,
}

/// The retention overrides read with a key or a connector: its org's
/// (`org_retention_policies`) and its source's own (`sources.retention_days`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct RetentionRow {
    pub(crate) org: RetentionOverrides,
    pub(crate) source: RetentionOverrides,
}

impl RetentionRow {
    /// What the source's rows are stamped with, per signal.
    pub(crate) fn stamps(&self) -> RetentionStamps {
        RetentionStamps::resolve(&self.org, &self.source)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct OrgKeyRow {
    pub(crate) key: KeyRow,
    /// `sources.id` of the org's default source; `None` if it has none.
    pub(crate) default_source_id: Option<String>,
    /// The org's overrides and its default source's.
    pub(crate) retention: RetentionRow,
}

/// An integration ("pull") source, its pause window and its retention overrides.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PullSourceRow {
    /// The `sources.id` uuid.
    pub(crate) id: String,
    pub(crate) pause: PauseWindow,
    pub(crate) retention: RetentionOverrides,
}

impl PullSourceRow {
    /// What a connector's rows are stamped with: its source's overrides, else the
    /// org's. A connector with no source keeps what the org keeps.
    pub(crate) fn retention(row: Option<&Self>, org: RetentionOverrides) -> RetentionRow {
        RetentionRow {
            org,
            source: row.map(|row| row.retention).unwrap_or_default(),
        }
    }

    /// A connector's source to stamp and its pause window; none is never paused.
    pub(crate) fn stamped(row: Option<Self>) -> (Option<SourceRef>, PauseWindow) {
        row.and_then(|row| Some((SourceRef::from_id(row.id)?, row.pause)))
            .map_or((None, PauseWindow::default()), |(source, pause)| {
                (Some(source), pause)
            })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct SourceRow {
    pub(crate) key: KeyRow,
    /// `None` when the store has no sources table (static backend).
    pub(crate) config: Option<SourceConfigRow>,
    /// The org's overrides and the token source's own.
    pub(crate) retention: RetentionRow,
}

#[derive(Clone, Debug)]
pub(crate) struct ConnectorRow {
    pub(crate) org_id: String,
    pub(crate) service_name: String,
    pub(crate) zone_name: String,
    pub(crate) dataset: String,
    pub(crate) enabled: bool,
    pub(crate) self_managed: bool,
    pub(crate) clickhouse_ready: bool,
    /// The connector's `sources` row, joined through `source_id`.
    pub(crate) source: Option<PullSourceRow>,
    pub(crate) org_retention: RetentionOverrides,
}

#[derive(Clone, Debug)]
pub(crate) struct GcpConnectorRow {
    pub(crate) org_id: String,
    /// The host project: its push service account signs the connector's pushes.
    pub(crate) project_id: String,
    pub(crate) logs_enabled: bool,
    /// What a setup run last reported; `None` before any report.
    pub(crate) applied_logs_enabled: Option<bool>,
    pub(crate) self_managed: bool,
    pub(crate) clickhouse_ready: bool,
    /// The connector's `sources` row, joined through `source_id`.
    pub(crate) source: Option<PullSourceRow>,
    pub(crate) org_retention: RetentionOverrides,
}

#[derive(Clone, Debug)]
pub(crate) struct AwsConnectionRow {
    pub(crate) org_id: String,
    pub(crate) self_managed: bool,
    pub(crate) clickhouse_ready: bool,
    /// The connection's `sources` row, joined through `source_id`.
    pub(crate) source: Option<PullSourceRow>,
    pub(crate) org_retention: RetentionOverrides,
}

#[derive(Clone, Debug)]
pub(crate) struct SamplingPolicyRow {
    pub(crate) trace_sample_ratio: f64,
    pub(crate) always_keep_error_spans: bool,
    pub(crate) always_keep_slow_spans_ms: Option<u64>,
}

#[derive(Clone, Debug)]
pub(crate) struct AttributeMappingRow {
    pub(crate) source_context: String,
    pub(crate) source_key: String,
    pub(crate) target_key: String,
    pub(crate) operation: String,
}

#[derive(Clone)]
pub(crate) struct IngestKeyIdentity {
    pub(crate) org_id: String,
    pub(crate) key_type: IngestKeyType,
    pub(crate) key_id: String,
    pub(crate) source: Option<Arc<SourcePolicy>>,
    pub(crate) default_source: Option<SourceRef>,
    /// Read with the key and cached with it, like the source.
    pub(crate) retention: RetentionRow,
}

impl IngestKeyIdentity {
    pub(crate) fn into_resolved(self, routing: &OrgRouting) -> ResolvedIngestKey {
        ResolvedIngestKey {
            org_id: self.org_id,
            key_type: self.key_type,
            key_id: self.key_id,
            self_managed: routing.self_managed,
            clickhouse_ready: routing.clickhouse_ready,
            source: self.source,
            default_source: self.default_source,
            org_retention: self.retention.org,
            retention: self.retention.stamps(),
        }
    }
}

#[derive(Clone)]
pub(crate) struct CloudflareConnectorIdentity {
    pub(crate) connector_id: String,
    pub(crate) org_id: String,
    pub(crate) service_name: String,
    pub(crate) zone_name: String,
    pub(crate) dataset: String,
    pub(crate) secret_key_id: String,
    /// The connector's source, stamped on its logs.
    pub(crate) source: Option<SourceRef>,
    /// That source's pause window, judged per push so a timed pause ends on time.
    pub(crate) source_pause: PauseWindow,
    pub(crate) retention: RetentionRow,
}

impl CloudflareConnectorIdentity {
    pub(crate) fn into_resolved(self, routing: &OrgRouting) -> ResolvedCloudflareConnector {
        ResolvedCloudflareConnector {
            connector_id: self.connector_id,
            org_id: self.org_id,
            service_name: self.service_name,
            zone_name: self.zone_name,
            dataset: self.dataset,
            secret_key_id: self.secret_key_id,
            self_managed: routing.self_managed,
            clickhouse_ready: routing.clickhouse_ready,
            source: self.source,
            source_pause: self.source_pause,
            retention: self.retention,
        }
    }
}

#[derive(Clone)]
pub(crate) struct GcpConnectorIdentity {
    pub(crate) org_id: String,
    pub(crate) secret_key_id: String,
    pub(crate) logs_enabled: bool,
    pub(crate) confirms_log_forwarding: bool,
    /// The connector's integration source, stamped on its logs.
    pub(crate) source: Option<SourceRef>,
    /// That source's pause window, judged per push so a timed pause ends on time.
    pub(crate) source_pause: PauseWindow,
    pub(crate) retention: RetentionRow,
}

impl GcpConnectorIdentity {
    pub(crate) fn into_resolved(self, routing: &OrgRouting) -> ResolvedGcpConnector {
        ResolvedGcpConnector {
            logs_enabled: self.logs_enabled,
            confirms_log_forwarding: self.confirms_log_forwarding,
            source_pause: self.source_pause,
            key: ResolvedIngestKey {
                org_id: self.org_id,
                key_type: IngestKeyType::Connector,
                key_id: self.secret_key_id,
                self_managed: routing.self_managed,
                clickhouse_ready: routing.clickhouse_ready,
                source: None,
                default_source: self.source,
                org_retention: self.retention.org,
                retention: self.retention.stamps(),
            },
        }
    }
}

#[derive(Clone)]
pub(crate) struct AwsConnectionIdentity {
    pub(crate) org_id: String,
    pub(crate) secret_key_id: String,
    /// The connection's integration source, stamped on its metrics.
    pub(crate) source: Option<SourceRef>,
    /// That source's pause window, judged per delivery so a timed pause ends on time.
    pub(crate) source_pause: PauseWindow,
    pub(crate) retention: RetentionRow,
}

impl AwsConnectionIdentity {
    pub(crate) fn into_resolved(self, routing: &OrgRouting) -> ResolvedAwsConnection {
        ResolvedAwsConnection {
            source_pause: self.source_pause,
            key: ResolvedIngestKey {
                org_id: self.org_id,
                key_type: IngestKeyType::Connector,
                key_id: self.secret_key_id,
                self_managed: routing.self_managed,
                clickhouse_ready: routing.clickhouse_ready,
                source: None,
                default_source: self.source,
                org_retention: self.retention.org,
                retention: self.retention.stamps(),
            },
        }
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct OrgRouting {
    pub(crate) self_managed: bool,
    pub(crate) clickhouse_ready: bool,
}

impl OrgRouting {
    pub(crate) fn from_key_row(row: &KeyRow) -> Self {
        Self {
            self_managed: row.self_managed,
            clickhouse_ready: row.clickhouse_ready,
        }
    }

    pub(crate) fn from_connector_row(row: &ConnectorRow) -> Self {
        Self {
            self_managed: row.self_managed,
            clickhouse_ready: row.clickhouse_ready,
        }
    }
}

/// What a DENIED Autumn entitlement means for the batch in flight.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum OnDenied {
    /// 402 the request: the metered feature IS the payload, so an exhausted
    /// allowance is a reason not to accept it (session starts, `/v1/events`).
    Reject,
    /// Keep the batch and record the usage fail-open. For a feature that is only
    /// PART of the payload — the `type == "custom"` rows of a session-events
    /// batch — a rejection would also drop the clicks, navigations and errors
    /// beside them, which is the incoherent outcome the `browser_sessions` gate
    /// exists to avoid. Autumn also answers `allowed: false` for a customer that
    /// simply has no balance for the feature yet (a plan item not pushed, or not
    /// granted to a live subscription), so denial here must never break ingest.
    MeterAnyway,
}

#[derive(Clone, Debug)]
pub(crate) struct ClickHouseTargetRow {
    pub(crate) ch_url: String,
    pub(crate) ch_user: String,
    pub(crate) ch_password_ciphertext: Option<String>,
    pub(crate) ch_password_iv: Option<String>,
    pub(crate) ch_password_tag: Option<String>,
    pub(crate) ch_database: String,
    pub(crate) schema_version: String,
}

/// The schema revision this binary needs an org's ClickHouse to be at, as a
/// number. Non-numeric (legacy hash) revisions parse to 0, which is older than
/// every real migration — the same "not ready" answer they get today.
pub(crate) fn required_schema_revision() -> i32 {
    CLICKHOUSE_SCHEMA_VERSION.parse().unwrap_or(0)
}

/// Is an org's stamped schema revision new enough for this binary to write to?
///
/// Deliberately `>=` rather than `==`. Migrations only ever add columns or widen
/// types, and every INSERT names its columns explicitly, so an older binary
/// writing into a newer schema is safe — the columns it doesn't know about take
/// their DEFAULT. Equality instead made *any* skew a routing change: between
/// stamping an org at the new revision and rolling out the matching binary, the
/// org fell back to Tinybird and its own ClickHouse silently missed that window.
/// With `>=` the org keeps writing to its own cluster throughout the rollout.
///
/// The comparison is numeric on purpose: these are stored as text, and as text
/// "12" sorts before "9", so a string `>=` would strand every org.
pub(crate) fn schema_revision_is_compatible(stamped: &str) -> bool {
    schema_revision_at_least(stamped, required_schema_revision())
}

/// The comparison itself, with `needed` passed in so it is testable without
/// depending on whatever revision this binary happens to be pinned to.
pub(crate) fn schema_revision_at_least(stamped: &str, needed: i32) -> bool {
    stamped.parse::<i32>().unwrap_or(-1) >= needed
}

/// SQL predicate matching `schema_revision_is_compatible`, for the routing
/// queries. Kept next to it so the two can never drift — if they disagree,
/// routing sends frames down the ClickHouse path that the target resolver then
/// refuses, and the export worker drops the batch.
///
/// `CASE` rather than `regex AND cast`: legacy revisions were content hashes,
/// and `'2967fa9b'::int` raises rather than returning false. Postgres does not
/// promise to evaluate `AND` left-to-right — it may reorder on cost, and a
/// regex match costs more than a cast — so the guard has to be `CASE`, which
/// *is* defined to short-circuit. Getting this wrong fails the whole query,
/// which would take down every ingest-key lookup, not just one org's routing.
pub(crate) const SCHEMA_REVISION_COMPATIBLE_SQL: &str =
    "(CASE WHEN s.schema_version ~ '^[0-9]+$' THEN s.schema_version::int ELSE -1 END >= $1)";

/// A `GcpConnectorRow`'s columns over `gcp_connectors c` joined to
/// `org_clickhouse_settings s`, with the schema revision as `$1`.
pub(crate) fn gcp_connector_columns() -> String {
    format!(
        "c.org_id, c.project_id, c.logs_enabled, c.applied_logs_enabled, \
         COALESCE(s.sync_status = 'connected', false) AS self_managed, \
         COALESCE(s.sync_status = 'connected' AND {SCHEMA_REVISION_COMPATIBLE_SQL}, false) AS clickhouse_ready, \
         {CONNECTOR_SOURCE_COLUMNS}"
    )
}

/// A connector `c`'s own source, read in the connector's query: all null without one.
/// The org's retention policy rides the same query; an org that set none has no row.
pub(crate) const CONNECTOR_SOURCE_JOIN: &str =
    "LEFT JOIN sources src ON src.id = c.source_id AND src.org_id = c.org_id \
     LEFT JOIN org_retention_policies rp ON rp.org_id = c.org_id";
pub(crate) const CONNECTOR_SOURCE_COLUMNS: &str = "src.id AS source_id, \
    (EXTRACT(EPOCH FROM src.paused_at) * 1000)::bigint AS source_paused_at_ms, \
    (EXTRACT(EPOCH FROM src.paused_until) * 1000)::bigint AS source_paused_until_ms, \
    src.retention_days::text AS source_retention_days, \
    rp.retention_days::text AS org_retention_days";

pub(crate) fn connector_source(row: &tokio_postgres::Row) -> Result<Option<PullSourceRow>, String> {
    let decode_error = |error: tokio_postgres::Error| {
        format!("postgres connector source row decode failed: {error}")
    };
    let id: Option<String> = row.try_get("source_id").map_err(decode_error)?;
    match id {
        Some(id) => Ok(Some(PullSourceRow {
            id,
            pause: PauseWindow {
                paused_at_ms: row.try_get("source_paused_at_ms").map_err(decode_error)?,
                paused_until_ms: row.try_get("source_paused_until_ms").map_err(decode_error)?,
            },
            retention: retention_column(row, "source_retention_days"),
        })),
        None => Ok(None),
    }
}

/// A `retention_days` jsonb column selected as text. A null (no joined row) or a
/// value that does not read sets nothing: a bad policy never fails a lookup.
pub(crate) fn retention_column(row: &tokio_postgres::Row, column: &str) -> RetentionOverrides {
    let stored: Option<String> = row.try_get(column).unwrap_or_else(|error| {
        warn!(column, %error, "Unreadable retention policy column; using no overrides");
        None
    });
    RetentionOverrides::parse(stored.as_deref())
}

/// The org's (`rp`) and the source's own overrides, read with a key.
pub(crate) fn retention_row(row: &tokio_postgres::Row) -> RetentionRow {
    RetentionRow {
        org: retention_column(row, "org_retention_days"),
        source: retention_column(row, "source_retention_days"),
    }
}

/// A `PullSourceRow`'s columns over `sources`.
pub(crate) const PULL_SOURCE_COLUMNS: &str = "id, \
    (EXTRACT(EPOCH FROM paused_at) * 1000)::bigint AS paused_at_ms, \
    (EXTRACT(EPOCH FROM paused_until) * 1000)::bigint AS paused_until_ms, \
    retention_days::text AS source_retention_days";

pub(crate) fn pull_source_row(row: &tokio_postgres::Row) -> Result<PullSourceRow, String> {
    let decode_error =
        |error: tokio_postgres::Error| format!("postgres pull source row decode failed: {error}");
    Ok(PullSourceRow {
        id: row.try_get("id").map_err(decode_error)?,
        pause: PauseWindow {
            paused_at_ms: row.try_get("paused_at_ms").map_err(decode_error)?,
            paused_until_ms: row.try_get("paused_until_ms").map_err(decode_error)?,
        },
        retention: retention_column(row, "source_retention_days"),
    })
}

pub(crate) fn gcp_connector_row(row: &tokio_postgres::Row) -> Result<GcpConnectorRow, String> {
    let decode_error =
        |error: tokio_postgres::Error| format!("postgres gcp connector row decode failed: {error}");
    Ok(GcpConnectorRow {
        org_id: row.try_get("org_id").map_err(decode_error)?,
        project_id: row.try_get("project_id").map_err(decode_error)?,
        logs_enabled: row.try_get("logs_enabled").map_err(decode_error)?,
        applied_logs_enabled: row.try_get("applied_logs_enabled").map_err(decode_error)?,
        self_managed: row.try_get("self_managed").map_err(decode_error)?,
        clickhouse_ready: row.try_get("clickhouse_ready").map_err(decode_error)?,
        source: connector_source(row)?,
        org_retention: retention_column(row, "org_retention_days"),
    })
}

/// PlanetScale Postgres-backed KeyStore. A pooled direct connection (PSBouncer
/// 6432, no Hyperdrive — the ECS fleet dials PlanetScale). Uses `$N` placeholders,
/// native booleans, and `to_timestamp()` for the epoch-ms connector timestamps
/// (those columns are `timestamptz`). A 60s in-process cache and HMAC
/// fingerprinting sit upstream.
pub(crate) struct PostgresKeyStore {
    /// Dedicated pool for latency-sensitive auth/routing/policy reads.
    pub(crate) read_pool: deadpool_postgres::Pool,
    /// Separate pool for background telemetry/health/usage/cookieless writes so
    /// write bursts cannot starve auth reads.
    pub(crate) write_pool: deadpool_postgres::Pool,
    /// Target identity for the DB client spans, read off the parsed connection
    /// string once at startup. Without a `db.namespace` these spans collapse
    /// into the per-system generic node on the service map instead of naming
    /// the database they actually hit.
    pub(crate) target: PostgresTarget,
}

/// The `db.namespace` / `server.address` / `server.port` of the configured
/// origin. Derived from `MAPLE_PG_URL` rather than hardcoded so self-hosted and
/// local deployments report the database they really talk to.
#[derive(Clone, Debug, Default)]
pub(crate) struct PostgresTarget {
    pub(crate) namespace: String,
    pub(crate) address: String,
    pub(crate) port: u16,
}

impl PostgresTarget {
    pub(crate) fn from_config(config: &tokio_postgres::Config) -> Self {
        let address = match config.get_hosts().first() {
            Some(tokio_postgres::config::Host::Tcp(host)) => host.clone(),
            Some(tokio_postgres::config::Host::Unix(path)) => path.to_string_lossy().into_owned(),
            None => String::new(),
        };
        Self {
            namespace: config.get_dbname().unwrap_or_default().to_owned(),
            address,
            port: config.get_ports().first().copied().unwrap_or_default(),
        }
    }
}

/// One multi-row upsert adding counts into `org_ingest_rule_stats`; 9 parameters per row.
/// Rows must have distinct keys, or Postgres refuses to update a row twice.
pub(crate) fn ingest_rule_stats_upsert_sql(rows: usize) -> String {
    let mut sql = String::from(
        "INSERT INTO org_ingest_rule_stats \
         (org_id, rule_id, bucket, signal, matched, dropped, dropped_bytes, redacted_values, parse_failed) VALUES ",
    );
    for row in 0..rows {
        let p = row * 9;
        if row > 0 {
            sql.push_str(", ");
        }
        sql.push_str(&format!(
            "(${}, ${}, to_timestamp(${}::bigint / 1000.0), ${}, ${}::bigint, ${}::bigint, ${}::bigint, ${}::bigint, ${}::bigint)",
            p + 1,
            p + 2,
            p + 3,
            p + 4,
            p + 5,
            p + 6,
            p + 7,
            p + 8,
            p + 9
        ));
    }
    sql.push_str(
        " ON CONFLICT (org_id, rule_id, bucket, signal) DO UPDATE SET \
         matched = org_ingest_rule_stats.matched + EXCLUDED.matched, \
         dropped = org_ingest_rule_stats.dropped + EXCLUDED.dropped, \
         dropped_bytes = org_ingest_rule_stats.dropped_bytes + EXCLUDED.dropped_bytes, \
         redacted_values = org_ingest_rule_stats.redacted_values + EXCLUDED.redacted_values, \
         parse_failed = org_ingest_rule_stats.parse_failed + EXCLUDED.parse_failed",
    );
    sql
}

/// One Postgres client span.
///
/// `operation`/`collection` are the SQL verb and primary table, NOT the Rust
/// method name: `db.operation.name` composes with `db.collection.name` into the
/// query-shape label the warehouse groups on, so a method name there produces a
/// label like "fetch_ingest_key" that no SQL-shaped view can line up with the
/// same table hit from the API. The method name rides on `code.function.name`,
/// which keeps existing log/dashboard filters working.
pub(crate) fn postgres_client_span(
    method: &'static str,
    operation: &'static str,
    collection: &'static str,
    target: &PostgresTarget,
) -> Span {
    tracing::info_span!(
        "postgres.query",
        otel.kind = "client",
        "db.system.name" = "postgresql",
        "db.operation.name" = operation,
        "db.collection.name" = collection,
        "db.namespace" = %target.namespace,
        "server.address" = %target.address,
        "server.port" = target.port,
        "code.function.name" = method,
        "peer.service" = "planetscale-postgres",
    )
}

/// Flatten an error's source chain into one line.
///
/// `tokio_postgres::Error`'s `Display` is the bare string "db error" — the
/// SQLSTATE, the pooler's rejection reason, the TLS failure all live in
/// `source()`. During the 2026-08-09 outage every log line read
/// `fetch_ingest_key failed: db error`, which could not distinguish a refused
/// connection from exhausted pooler slots from rejected credentials.
pub(crate) fn error_chain(error: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = error.source();
    while let Some(inner) = source {
        parts.push(inner.to_string());
        source = inner.source();
    }
    parts.join(": ")
}

pub(crate) const POSTGRES_STATEMENT_TIMEOUT_OPTION: &str = "-c statement_timeout=5000";
pub(crate) const POSTGRES_READ_POOL_MAX_SIZE: usize = 8;
pub(crate) const POSTGRES_WRITE_POOL_MAX_SIZE: usize = 4;

pub(crate) fn parse_postgres_config(
    url: &str,
    require_tls: bool,
) -> Result<tokio_postgres::Config, String> {
    let mut pg_config = url
        .parse::<tokio_postgres::Config>()
        .map_err(|error| format!("invalid MAPLE_PG_URL: {error}"))?;
    if require_tls
        && matches!(
            pg_config.get_ssl_mode(),
            tokio_postgres::config::SslMode::Disable | tokio_postgres::config::SslMode::Prefer
        )
    {
        return Err(
            "MAPLE_PG_URL must enforce TLS (e.g. sslmode=require) when INGEST_REQUIRE_TLS=true"
                .to_owned(),
        );
    }
    match pg_config.get_options() {
        None => {
            pg_config.options(POSTGRES_STATEMENT_TIMEOUT_OPTION);
        }
        Some(existing) if !existing.contains("statement_timeout") => {
            let merged = format!("{existing} {POSTGRES_STATEMENT_TIMEOUT_OPTION}");
            pg_config.options(merged.as_str());
        }
        Some(_) => {}
    }
    Ok(pg_config)
}

pub(crate) fn build_postgres_tls() -> Result<tokio_postgres_rustls::MakeRustlsConnect, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("rustls config failed: {error}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(tls_config))
}

pub(crate) fn build_postgres_pool(
    pg_config: tokio_postgres::Config,
    max_size: usize,
) -> Result<deadpool_postgres::Pool, String> {
    let tls = build_postgres_tls()?;
    let mgr = deadpool_postgres::Manager::from_config(
        pg_config,
        tls,
        deadpool_postgres::ManagerConfig {
            recycling_method: deadpool_postgres::RecyclingMethod::Verified,
        },
    );
    deadpool_postgres::Pool::builder(mgr)
        .max_size(max_size)
        .runtime(deadpool_postgres::Runtime::Tokio1)
        .timeouts(deadpool_postgres::Timeouts {
            wait: Some(Duration::from_secs(5)),
            create: Some(Duration::from_secs(5)),
            recycle: Some(Duration::from_secs(5)),
        })
        .build()
        .map_err(|error| format!("postgres pool build failed: {error}"))
}

impl PostgresKeyStore {
    pub(crate) fn new(url: &str, require_tls: bool) -> Result<Self, String> {
        let pg_config = parse_postgres_config(url, require_tls)?;

        // Read the target identity before the config is moved into the managers.
        let target = PostgresTarget::from_config(&pg_config);

        let read_pool = build_postgres_pool(pg_config.clone(), POSTGRES_READ_POOL_MAX_SIZE)?;
        let write_pool = build_postgres_pool(pg_config, POSTGRES_WRITE_POOL_MAX_SIZE)?;

        Ok(Self {
            read_pool,
            write_pool,
            target,
        })
    }

    pub(crate) async fn read_client(&self) -> Result<deadpool_postgres::Object, String> {
        self.read_pool
            .get()
            .await
            .map_err(|error| format!("postgres read pool checkout failed: {}", error_chain(&error)))
    }

    pub(crate) async fn write_client(&self) -> Result<deadpool_postgres::Object, String> {
        self.write_pool
            .get()
            .await
            .map_err(|error| {
                format!("postgres write pool checkout failed: {}", error_chain(&error))
            })
    }

    /// Startup gate — runs the production lookup query with a stub hash so any
    /// auth/schema/network/TLS issue exits the process instead of 503'ing every
    /// request.
    pub(crate) async fn probe(&self) -> Result<(), String> {
        let client = self.read_client().await?;
        client
            .query(
                // Exercises the routing and retention joins used by production lookups,
                // so a gateway ahead of their migration or grant never goes ready.
                "SELECT k.org_id, \
                        COALESCE(s.sync_status = 'connected', false) AS self_managed, \
                        ds.retention_days::text AS source_retention_days, \
                        rp.retention_days::text AS org_retention_days \
                 FROM org_ingest_keys k \
                 LEFT JOIN org_clickhouse_settings s ON s.org_id = k.org_id \
                 LEFT JOIN sources ds ON ds.org_id = k.org_id AND ds.kind = 'default' \
                 LEFT JOIN org_retention_policies rp ON rp.org_id = k.org_id \
                 WHERE k.private_key_hash = $1 LIMIT 1",
                &[&"__ingest_probe_no_match__"],
            )
            .instrument(postgres_client_span(
                "probe",
                "SELECT",
                "org_ingest_keys",
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|error| format!("postgres probe query failed: {}", error_chain(&error)))
    }
}

#[async_trait::async_trait]
impl KeyStore for PostgresKeyStore {
    async fn fetch_ingest_key(
        &self,
        key_hash: &str,
        hash_column: &'static str,
    ) -> Result<Option<OrgKeyRow>, String> {
        // hash_column is a compile-time constant chosen by the resolver, never
        // user input, so safe to interpolate. The default source rides the same row.
        let revision = required_schema_revision();
        let sql = format!(
            "SELECT k.org_id, \
                    COALESCE(s.sync_status = 'connected', false) AS self_managed, \
                    COALESCE(s.sync_status = 'connected' AND {SCHEMA_REVISION_COMPATIBLE_SQL}, false) AS clickhouse_ready, \
                    ds.id AS default_source_id, \
                    ds.retention_days::text AS source_retention_days, \
                    rp.retention_days::text AS org_retention_days \
             FROM org_ingest_keys k \
             LEFT JOIN org_clickhouse_settings s ON s.org_id = k.org_id \
             LEFT JOIN sources ds ON ds.org_id = k.org_id AND ds.kind = 'default' \
             LEFT JOIN org_retention_policies rp ON rp.org_id = k.org_id \
             WHERE k.{hash_column} = $2 LIMIT 1"
        );
        let client = self.read_client().await?;
        let rows = client
            .query(&sql, &[&revision, &key_hash])
            .instrument(postgres_client_span(
                "fetch_ingest_key",
                "SELECT",
                "org_ingest_keys",
                &self.target,
            ))
            .await
            .map_err(|error| {
                format!("postgres fetch_ingest_key failed: {}", error_chain(&error))
            })?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(None);
        };
        let decode_error =
            |error: tokio_postgres::Error| format!("postgres ingest key row decode failed: {error}");
        Ok(Some(OrgKeyRow {
            key: KeyRow {
                org_id: row.try_get("org_id").map_err(decode_error)?,
                self_managed: row.try_get("self_managed").map_err(decode_error)?,
                clickhouse_ready: row.try_get("clickhouse_ready").map_err(decode_error)?,
            },
            default_source_id: row.try_get("default_source_id").map_err(decode_error)?,
            retention: retention_row(&row),
        }))
    }

    async fn fetch_source_by_token_hash(
        &self,
        key_hash: &str,
    ) -> Result<Option<SourceRow>, String> {
        // jsonb read as text: tokio-postgres here has no serde feature.
        let revision = required_schema_revision();
        let sql = format!(
            "SELECT k.id, k.org_id, \
                    k.allowed_signals::text AS allowed_signals, \
                    k.rate_limit_rps, \
                    k.resource_attributes::text AS resource_attributes, \
                    (EXTRACT(EPOCH FROM k.expires_at) * 1000)::bigint AS expires_at_ms, \
                    (EXTRACT(EPOCH FROM k.paused_at) * 1000)::bigint AS paused_at_ms, \
                    (EXTRACT(EPOCH FROM k.paused_until) * 1000)::bigint AS paused_until_ms, \
                    COALESCE(s.sync_status = 'connected', false) AS self_managed, \
                    COALESCE(s.sync_status = 'connected' AND {SCHEMA_REVISION_COMPATIBLE_SQL}, false) AS clickhouse_ready, \
                    k.retention_days::text AS source_retention_days, \
                    rp.retention_days::text AS org_retention_days \
             FROM sources k \
             LEFT JOIN org_clickhouse_settings s ON s.org_id = k.org_id \
             LEFT JOIN org_retention_policies rp ON rp.org_id = k.org_id \
             WHERE k.key_hash = $2 AND k.key_hash IS NOT NULL LIMIT 1"
        );
        let client = self.read_client().await?;
        let rows = client
            .query(&sql, &[&revision, &key_hash])
            .instrument(postgres_client_span(
                "fetch_source_by_token_hash",
                "SELECT",
                "sources",
                &self.target,
            ))
            .await
            .map_err(|error| {
                format!(
                    "postgres fetch_source_by_token_hash failed: {}",
                    error_chain(&error)
                )
            })?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(None);
        };
        let decode_error =
            |error: tokio_postgres::Error| format!("postgres source row decode failed: {error}");
        let config = SourceConfigRow {
            id: row.try_get("id").map_err(decode_error)?,
            allowed_signals_json: row.try_get("allowed_signals").map_err(decode_error)?,
            rate_limit_rps: row.try_get("rate_limit_rps").map_err(decode_error)?,
            resource_attributes_json: row
                .try_get::<_, Option<String>>("resource_attributes")
                .map_err(decode_error)?
                .unwrap_or_default(),
            expires_at_ms: row.try_get("expires_at_ms").map_err(decode_error)?,
            paused_at_ms: row.try_get("paused_at_ms").map_err(decode_error)?,
            paused_until_ms: row.try_get("paused_until_ms").map_err(decode_error)?,
        };
        Ok(Some(SourceRow {
            key: KeyRow {
                org_id: row.try_get("org_id").map_err(decode_error)?,
                self_managed: row.try_get("self_managed").map_err(decode_error)?,
                clickhouse_ready: row.try_get("clickhouse_ready").map_err(decode_error)?,
            },
            config: Some(config),
            retention: retention_row(&row),
        }))
    }

    async fn fetch_connector(
        &self,
        connector_id: &str,
        secret_hash: &str,
    ) -> Result<Option<ConnectorRow>, String> {
        let revision = required_schema_revision();
        let client = self.read_client().await?;
        let sql = format!(
            "SELECT c.org_id, c.service_name, c.zone_name, c.dataset, c.enabled, \
                    COALESCE(s.sync_status = 'connected', false) AS self_managed, \
                    COALESCE(s.sync_status = 'connected' AND {SCHEMA_REVISION_COMPATIBLE_SQL}, false) AS clickhouse_ready, \
                    {CONNECTOR_SOURCE_COLUMNS} \
             FROM cloudflare_logpush_connectors c \
             LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id \
             {CONNECTOR_SOURCE_JOIN} \
             WHERE c.id = $2 AND c.secret_hash = $3 LIMIT 1"
        );
        let rows = client
            .query(&sql, &[&revision, &connector_id, &secret_hash])
            .instrument(postgres_client_span(
                "fetch_connector",
                "SELECT",
                "cloudflare_logpush_connectors",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_connector failed: {error}"))?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(None);
        };
        let decode_error =
            |error: tokio_postgres::Error| format!("postgres connector row decode failed: {error}");
        Ok(Some(ConnectorRow {
            org_id: row.try_get("org_id").map_err(decode_error)?,
            service_name: row.try_get("service_name").map_err(decode_error)?,
            zone_name: row.try_get("zone_name").map_err(decode_error)?,
            dataset: row.try_get("dataset").map_err(decode_error)?,
            enabled: row.try_get("enabled").map_err(decode_error)?,
            self_managed: row.try_get("self_managed").map_err(decode_error)?,
            clickhouse_ready: row.try_get("clickhouse_ready").map_err(decode_error)?,
            source: connector_source(&row)?,
            org_retention: retention_column(&row, "org_retention_days"),
        }))
    }

    async fn fetch_gcp_connector(
        &self,
        connector_id: &str,
        secret_hash: &str,
    ) -> Result<Option<GcpConnectorRow>, String> {
        let revision = required_schema_revision();
        let client = self.read_client().await?;
        // No `enabled` column: deleting the row is how a connector is turned off.
        let columns = gcp_connector_columns();
        let sql = format!(
            "SELECT {columns} \
             FROM gcp_connectors c \
             LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id \
             {CONNECTOR_SOURCE_JOIN} \
             WHERE c.id = $2 AND c.secret_hash = $3 LIMIT 1"
        );
        let rows = client
            .query(&sql, &[&revision, &connector_id, &secret_hash])
            .instrument(postgres_client_span(
                "fetch_gcp_connector",
                "SELECT",
                GCP_CONNECTORS_TABLE,
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_gcp_connector failed: {error}"))?;
        rows.first().map(gcp_connector_row).transpose()
    }

    async fn fetch_gcp_connector_by_id(
        &self,
        connector_id: &str,
    ) -> Result<Option<GcpConnectorRow>, String> {
        let revision = required_schema_revision();
        let client = self.read_client().await?;
        let columns = gcp_connector_columns();
        let sql = format!(
            "SELECT {columns} \
             FROM gcp_connectors c \
             LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id \
             {CONNECTOR_SOURCE_JOIN} \
             WHERE c.id = $2 LIMIT 1"
        );
        let rows = client
            .query(&sql, &[&revision, &connector_id])
            .instrument(postgres_client_span(
                "fetch_gcp_connector_by_id",
                "SELECT",
                GCP_CONNECTORS_TABLE,
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_gcp_connector_by_id failed: {error}"))?;
        rows.first().map(gcp_connector_row).transpose()
    }

    async fn fetch_sampling_policy(
        &self,
        org_id: &str,
    ) -> Result<Option<SamplingPolicyRow>, String> {
        let client = self.read_client().await?;
        let rows = client
            .query(
                "SELECT trace_sample_ratio, always_keep_error_spans, always_keep_slow_spans_ms \
                 FROM org_ingest_sampling_policies WHERE org_id = $1 LIMIT 1",
                &[&org_id],
            )
            .instrument(postgres_client_span(
                "fetch_sampling_policy",
                "SELECT",
                "org_ingest_sampling_policies",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_sampling_policy failed: {error}"))?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(None);
        };
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres sampling policy row decode failed: {error}")
        };
        let slow_ms: Option<i32> = row
            .try_get("always_keep_slow_spans_ms")
            .map_err(decode_error)?;
        Ok(Some(SamplingPolicyRow {
            trace_sample_ratio: row.try_get("trace_sample_ratio").map_err(decode_error)?,
            always_keep_error_spans: row
                .try_get("always_keep_error_spans")
                .map_err(decode_error)?,
            always_keep_slow_spans_ms: slow_ms.and_then(|v| u64::try_from(v).ok()),
        }))
    }

    async fn fetch_attribute_mappings(
        &self,
        org_id: &str,
    ) -> Result<Vec<AttributeMappingRow>, String> {
        let client = self.read_client().await?;
        let rows = client
            .query(
                "SELECT source_context, source_key, target_key, operation \
                 FROM org_ingest_attribute_mappings WHERE org_id = $1 AND enabled = true \
                 ORDER BY created_at, id",
                &[&org_id],
            )
            .instrument(postgres_client_span(
                "fetch_attribute_mappings",
                "SELECT",
                "org_ingest_attribute_mappings",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_attribute_mappings failed: {error}"))?;
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres attribute mapping row decode failed: {error}")
        };
        rows.into_iter()
            .map(|row| {
                Ok(AttributeMappingRow {
                    source_context: row.try_get("source_context").map_err(decode_error)?,
                    source_key: row.try_get("source_key").map_err(decode_error)?,
                    target_key: row.try_get("target_key").map_err(decode_error)?,
                    operation: row.try_get("operation").map_err(decode_error)?,
                })
            })
            .collect()
    }

    async fn fetch_vercel_project_names(
        &self,
        org_id: &str,
    ) -> Result<Vec<(String, String)>, String> {
        let client = self.read_client().await?;
        let rows = client
            .query(
                "SELECT project_id, name FROM vercel_projects WHERE org_id = $1",
                &[&org_id],
            )
            .instrument(postgres_client_span(
                "fetch_vercel_project_names",
                "SELECT",
                "vercel_projects",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_vercel_project_names failed: {error}"))?;
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres vercel project row decode failed: {error}")
        };
        rows.into_iter()
            .map(|row| {
                Ok((
                    row.try_get("project_id").map_err(decode_error)?,
                    row.try_get("name").map_err(decode_error)?,
                ))
            })
            .collect()
    }

    async fn fetch_ingest_rules(&self, org_id: &str) -> Result<IngestRuleRows, String> {
        let client = self.read_client().await?;
        // `spec_json::text`: tokio-postgres has no serde_json feature here, so it is parsed later.
        let rows = client
            .query(
                "SELECT r.id, r.spec_json::text AS spec_json, s.hash_salt \
                 FROM org_ingest_rules r \
                 LEFT JOIN org_ingest_rule_settings s ON s.org_id = r.org_id \
                 WHERE r.org_id = $1 AND r.enabled \
                 ORDER BY r.position, r.created_at, r.id",
                &[&org_id],
            )
            .instrument(postgres_client_span(
                "fetch_ingest_rules",
                "SELECT",
                "org_ingest_rules",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_ingest_rules failed: {error}"))?;
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres ingest rule row decode failed: {error}")
        };
        // NULL until the org's first hash rule is created, so nothing can hash with it yet.
        let hash_salt = rows
            .first()
            .map(|row| row.try_get::<_, Option<String>>("hash_salt").map_err(decode_error))
            .transpose()?
            .flatten()
            .unwrap_or_default();
        let rules = rows
            .iter()
            .map(|row| {
                Ok((
                    row.try_get("id").map_err(decode_error)?,
                    row.try_get("spec_json").map_err(decode_error)?,
                ))
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(IngestRuleRows { rules, hash_salt })
    }

    async fn record_ingest_rule_stats(&self, rows: &[IngestRuleStatRow]) -> Result<(), String> {
        if rows.is_empty() {
            return Ok(());
        }
        let numbers: Vec<[i64; 6]> = rows
            .iter()
            .map(|row| {
                let count = |value: u64| i64::try_from(value).unwrap_or(i64::MAX);
                [
                    row.bucket_ms,
                    count(row.counts.matched),
                    count(row.counts.dropped),
                    count(row.counts.dropped_bytes),
                    count(row.counts.redacted_values),
                    count(row.counts.parse_failed),
                ]
            })
            .collect();
        let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
            Vec::with_capacity(rows.len() * 9);
        for (row, values) in rows.iter().zip(&numbers) {
            params.push(&row.org_id);
            params.push(&row.rule_id);
            params.push(&values[0]);
            params.push(&row.signal);
            params.extend(values[1..].iter().map(|value| value as &(dyn tokio_postgres::types::ToSql + Sync)));
        }
        let client = self.write_client().await?;
        client
            .execute(ingest_rule_stats_upsert_sql(rows.len()).as_str(), &params)
            .instrument(postgres_client_span(
                "record_ingest_rule_stats",
                "INSERT",
                "org_ingest_rule_stats",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres record_ingest_rule_stats failed: {error}"))?;
        Ok(())
    }

    async fn record_storage_ledger(&self, rows: &[StorageLedgerRow]) -> Result<(), LedgerWriteError> {
        if rows.is_empty() {
            return Ok(());
        }
        let numbers: Vec<(i64, i32, i64)> = rows
            .iter()
            .map(|row| {
                (
                    row.day_ms,
                    i32::from(row.retention_days),
                    i64::try_from(row.bytes).unwrap_or(i64::MAX),
                )
            })
            .collect();
        let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
            Vec::with_capacity(rows.len() * 5);
        for (row, (day_ms, retention_days, bytes)) in rows.iter().zip(&numbers) {
            params.push(&row.org_id);
            params.push(&row.signal);
            params.push(day_ms);
            params.push(retention_days);
            params.push(bytes);
        }
        let client = self.write_client().await.map_err(LedgerWriteError::NotWritten)?;
        client
            .execute(
                storage_ledger::storage_ledger_upsert_sql(rows.len()).as_str(),
                &params,
            )
            .instrument(postgres_client_span(
                "record_storage_ledger",
                "INSERT",
                "ingest_storage_ledger",
                &self.target,
            ))
            .await
            .map_err(|error| {
                let message = format!("postgres record_storage_ledger failed: {error}");
                // Postgres answered with an error, so the statement rolled back; anything else
                // (a dropped connection) may have come after it committed.
                if error.as_db_error().is_some() {
                    LedgerWriteError::NotWritten(message)
                } else {
                    LedgerWriteError::Unknown(message)
                }
            })?;
        Ok(())
    }

    async fn fetch_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTargetRow>, String> {
        let revision = required_schema_revision();
        let client = self.read_client().await?;
        let rows = client
            .query(
                "SELECT ch_url, ch_user, ch_password_ciphertext, ch_password_iv, ch_password_tag, \
                        ch_database, schema_version \
                 FROM org_clickhouse_settings \
                 WHERE org_id = $1 AND sync_status = 'connected' \
                   AND CASE WHEN schema_version ~ '^[0-9]+$' \
                            THEN schema_version::int ELSE -1 END >= $2 LIMIT 1",
                &[&org_id, &revision],
            )
            .instrument(postgres_client_span(
                "fetch_clickhouse_target",
                "SELECT",
                "org_clickhouse_settings",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_clickhouse_target failed: {error}"))?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(None);
        };
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres clickhouse target row decode failed: {error}")
        };
        Ok(Some(ClickHouseTargetRow {
            ch_url: row.try_get("ch_url").map_err(decode_error)?,
            ch_user: row.try_get("ch_user").map_err(decode_error)?,
            ch_password_ciphertext: row.try_get("ch_password_ciphertext").map_err(decode_error)?,
            ch_password_iv: row.try_get("ch_password_iv").map_err(decode_error)?,
            ch_password_tag: row.try_get("ch_password_tag").map_err(decode_error)?,
            ch_database: row.try_get("ch_database").map_err(decode_error)?,
            schema_version: row.try_get("schema_version").map_err(decode_error)?,
        }))
    }

    async fn fetch_org_routing(&self, org_id: &str) -> Result<Option<OrgRouting>, String> {
        let revision = required_schema_revision();
        let client = self.read_client().await?;
        let rows = client
            .query(
                // Anchored on a one-row scalar subquery so an org without a
                // BYO-ClickHouse config still resolves to shared routing.
                &format!(
                    "SELECT COALESCE(s.sync_status = 'connected', false) AS self_managed, \
                            COALESCE(s.sync_status = 'connected' AND {SCHEMA_REVISION_COMPATIBLE_SQL}, false) AS clickhouse_ready \
                     FROM (SELECT $2::text AS org_id) o \
                     LEFT JOIN org_clickhouse_settings s ON s.org_id = o.org_id LIMIT 1"
                ),
                &[&revision, &org_id],
            )
            .instrument(postgres_client_span("fetch_org_routing", "SELECT", "org_clickhouse_settings", &self.target))
            .await
            .map_err(|error| format!("postgres fetch_org_routing failed: {error}"))?;
        let Some(row) = rows.into_iter().next() else {
            return Ok(None);
        };
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres org routing row decode failed: {error}")
        };
        Ok(Some(OrgRouting {
            self_managed: row.try_get("self_managed").map_err(decode_error)?,
            clickhouse_ready: row.try_get("clickhouse_ready").map_err(decode_error)?,
        }))
    }

    async fn fetch_billing_org_id(&self, org_id: &str) -> Result<Option<String>, String> {
        let client = self.read_client().await?;
        let row = client
            .query_opt(
                "SELECT billing_org_id FROM org_billing_links WHERE org_id = $1",
                &[&org_id],
            )
            .instrument(postgres_client_span(
                "fetch_billing_org_id",
                "SELECT",
                "org_billing_links",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_billing_org_id failed: {error}"))?;
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres billing org row decode failed: {error}")
        };
        row.map(|row| row.try_get("billing_org_id").map_err(decode_error))
            .transpose()
    }

    async fn cookieless_salt(&self, day: &str, candidate: &str) -> Result<Option<String>, String> {
        let client = self.write_client().await?;
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres cookieless salt row decode failed: {error}")
        };
        let row = client
            .query_opt(
                "WITH inserted AS ( \
                     INSERT INTO cookieless_salts (day, salt) VALUES ($1, $2) \
                     ON CONFLICT (day) DO NOTHING RETURNING salt \
                 ) \
                 SELECT salt FROM inserted \
                 UNION ALL SELECT salt FROM cookieless_salts WHERE day = $1 \
                 LIMIT 1",
                &[&day, &candidate],
            )
            .instrument(postgres_client_span(
                "cookieless_salt",
                "INSERT",
                "cookieless_salts",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres cookieless_salt failed: {error}"))?;
        if let Some(row) = row {
            return Ok(Some(row.try_get("salt").map_err(decode_error)?));
        }
        // A concurrent first writer committed after this statement's snapshot: read it now.
        let row = client
            .query_opt(
                "SELECT salt FROM cookieless_salts WHERE day = $1",
                &[&day],
            )
            .instrument(postgres_client_span(
                "cookieless_salt",
                "SELECT",
                "cookieless_salts",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres cookieless_salt failed: {error}"))?;
        let Some(row) = row else {
            return Err(format!("no cookieless salt stored for {day}"));
        };
        Ok(Some(row.try_get("salt").map_err(decode_error)?))
    }

    async fn prune_cookieless(&self, keep_from_day: &str) -> Result<(), String> {
        let client = self.write_client().await?;
        client
            .execute(
                "DELETE FROM cookieless_salts WHERE day < $1",
                &[&keep_from_day],
            )
            .instrument(postgres_client_span(
                "prune_cookieless_salts",
                "DELETE",
                "cookieless_salts",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres prune cookieless_salts failed: {error}"))?;
        client
            .execute(
                "DELETE FROM cookieless_visits WHERE last_seen_at < now() - interval '1 day'",
                &[],
            )
            .instrument(postgres_client_span(
                "prune_cookieless_visits",
                "DELETE",
                "cookieless_visits",
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|error| format!("postgres prune cookieless_visits failed: {error}"))
    }

    async fn touch_cookieless_visit(
        &self,
        org_id: &str,
        visitor_id: &str,
        idle_ms: i64,
    ) -> Result<bool, String> {
        let client = self.write_client().await?;
        // A heartbeat only extends a visit still open: a delayed one never reopens it.
        client
            .execute(
                "UPDATE cookieless_visits SET last_seen_at = now() \
                 WHERE org_id = $1 AND visitor_id = $2 \
                 AND last_seen_at >= now() - $3::bigint * interval '1 millisecond'",
                &[&org_id, &visitor_id, &idle_ms],
            )
            .instrument(postgres_client_span(
                "touch_cookieless_visit",
                "UPDATE",
                "cookieless_visits",
                &self.target,
            ))
            .await
            .map(|_| true)
            .map_err(|error| format!("postgres touch_cookieless_visit failed: {error}"))
    }

    async fn claim_cookieless_visit(
        &self,
        org_id: &str,
        visitor_id: &str,
        idle_ms: i64,
    ) -> Result<Option<bool>, String> {
        let client = self.write_client().await?;
        // Each claim offers a fresh token; it is stored only when the claim opens a visit.
        let token = uuid::Uuid::new_v4().to_string();
        let row = client
            .query_one(
                "INSERT INTO cookieless_visits AS v (org_id, visitor_id, visit_token, last_seen_at) \
                 VALUES ($1, $2, $3, now()) \
                 ON CONFLICT (org_id, visitor_id) DO UPDATE SET \
                     visit_token = CASE \
                         WHEN v.last_seen_at < now() - $4::bigint * interval '1 millisecond' \
                         THEN EXCLUDED.visit_token ELSE v.visit_token END, \
                     last_seen_at = now() \
                 RETURNING visit_token = $3 AS new_visit",
                &[&org_id, &visitor_id, &token, &idle_ms],
            )
            .instrument(postgres_client_span(
                "claim_cookieless_visit",
                "INSERT",
                "cookieless_visits",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres claim_cookieless_visit failed: {error}"))?;
        let new_visit = row.try_get("new_visit").map_err(|error| {
            format!("postgres cookieless visit row decode failed: {error}")
        })?;
        Ok(Some(new_visit))
    }

    async fn record_source_used(&self, key_id: &str, now_ms: i64) -> Result<(), String> {
        let client = self.write_client().await?;
        client
            .execute(
                "UPDATE sources \
                 SET last_used_at = to_timestamp($1::bigint / 1000.0) \
                 WHERE id = $2",
                &[&now_ms, &key_id],
            )
            .instrument(postgres_client_span(
                "record_source_used",
                "UPDATE",
                "sources",
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|error| format!("postgres record_source_used failed: {error}"))
    }

    async fn record_source_rejected(
        &self,
        key_id: &str,
        now_ms: i64,
        reason: &str,
    ) -> Result<(), String> {
        let client = self.write_client().await?;
        client
            .execute(
                "UPDATE sources \
                 SET last_rejected_at = to_timestamp($1::bigint / 1000.0), last_rejection = $2 \
                 WHERE id = $3",
                &[&now_ms, &reason, &key_id],
            )
            .instrument(postgres_client_span(
                "record_source_rejected",
                "UPDATE",
                "sources",
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|error| format!("postgres record_source_rejected failed: {error}"))
    }

    async fn claimable_source_ids(
        &self,
        org_id: &str,
        source_ids: &[String],
    ) -> Result<Vec<PullSourceRow>, String> {
        let client = self.read_client().await?;
        let rows = client
            .query(
                &format!(
                    "SELECT {PULL_SOURCE_COLUMNS} FROM sources \
                     WHERE org_id = $1 AND id = ANY($2) AND kind = 'integration'"
                ),
                &[&org_id, &source_ids],
            )
            .instrument(postgres_client_span(
                "claimable_source_ids",
                "SELECT",
                "sources",
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres claimable_source_ids failed: {error}"))?;
        rows.iter().map(pull_source_row).collect()
    }

    async fn record_connector_success(
        &self,
        table: &'static str,
        connector_id: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let client = self.write_client().await?;
        client
            .execute(
                &format!(
                    "UPDATE {table} \
                     SET last_received_at = to_timestamp($1::bigint / 1000.0), \
                         last_error = NULL, \
                         updated_at = to_timestamp($1::bigint / 1000.0) \
                     WHERE id = $2"
                ),
                &[&now_ms, &connector_id],
            )
            .instrument(postgres_client_span(
                "record_connector_success",
                "UPDATE",
                table,
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|error| format!("postgres record_connector_success failed: {error}"))
    }

    async fn record_connector_failure(
        &self,
        table: &'static str,
        connector_id: &str,
        error: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        let client = self.write_client().await?;
        client
            .execute(
                &format!(
                    "UPDATE {table} \
                     SET last_error = $1, updated_at = to_timestamp($2::bigint / 1000.0) \
                     WHERE id = $3"
                ),
                &[&error, &now_ms, &connector_id],
            )
            .instrument(postgres_client_span(
                "record_connector_failure",
                "UPDATE",
                table,
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|err| format!("postgres record_connector_failure failed: {err}"))
    }

    async fn record_gcp_setup_report(
        &self,
        connector_id: &str,
        report: gcp_logging::SetupReport,
        now_ms: i64,
    ) -> Result<(), String> {
        let client = self.write_client().await?;
        // A capability the run did not report keeps what an earlier run said.
        // Log forwarding set up again answers whatever the last push failed on.
        client
            .execute(
                "UPDATE gcp_connectors \
                 SET applied_logs_enabled = COALESCE($1::boolean, applied_logs_enabled), \
                     applied_metrics_enabled = COALESCE($2::boolean, applied_metrics_enabled), \
                     setup_reported_at = to_timestamp($3::bigint / 1000.0), \
                     last_error = CASE WHEN $1::boolean THEN NULL ELSE last_error END, \
                     updated_at = to_timestamp($3::bigint / 1000.0) \
                 WHERE id = $4",
                &[&report.logs, &report.metrics, &now_ms, &connector_id],
            )
            .instrument(postgres_client_span(
                "record_gcp_setup_report",
                "UPDATE",
                GCP_CONNECTORS_TABLE,
                &self.target,
            ))
            .await
            .map(|_| ())
            .map_err(|error| format!("postgres record_gcp_setup_report failed: {error}"))
    }

    async fn fetch_aws_connection(
        &self,
        connection_id: &str,
        secret_hash: &str,
    ) -> Result<Option<AwsConnectionRow>, String> {
        let revision = required_schema_revision();
        let client = self.read_client().await?;
        let sql = format!(
            "SELECT c.org_id, \
             COALESCE(s.sync_status = 'connected', false) AS self_managed, \
             COALESCE(s.sync_status = 'connected' AND {SCHEMA_REVISION_COMPATIBLE_SQL}, false) AS clickhouse_ready, \
             {CONNECTOR_SOURCE_COLUMNS} \
             FROM aws_connections c \
             LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id \
             {CONNECTOR_SOURCE_JOIN} \
             WHERE c.id = $2 AND c.stream_secret_hash = $3 LIMIT 1"
        );
        let rows = client
            .query(&sql, &[&revision, &connection_id, &secret_hash])
            .instrument(postgres_client_span(
                "fetch_aws_connection",
                "SELECT",
                AWS_CONNECTIONS_TABLE,
                &self.target,
            ))
            .await
            .map_err(|error| format!("postgres fetch_aws_connection failed: {error}"))?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let decode_error = |error: tokio_postgres::Error| {
            format!("postgres aws connection row decode failed: {error}")
        };
        Ok(Some(AwsConnectionRow {
            org_id: row.try_get("org_id").map_err(decode_error)?,
            self_managed: row.try_get("self_managed").map_err(decode_error)?,
            clickhouse_ready: row.try_get("clickhouse_ready").map_err(decode_error)?,
            source: connector_source(row)?,
            org_retention: retention_column(row, "org_retention_days"),
        }))
    }

    async fn record_aws_stream_health(
        &self,
        connection_id: &str,
        error: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let client = self.write_client().await?;
        // `updated_at` is left alone: it tracks the connection's settings, not its traffic.
        let written = match error {
            None => {
                client
                    .execute(
                        "UPDATE aws_connections \
                         SET stream_last_received_at = to_timestamp($1::bigint / 1000.0), \
                             stream_last_error = NULL \
                         WHERE id = $2",
                        &[&now_ms, &connection_id],
                    )
                    .instrument(postgres_client_span(
                        "record_aws_stream_health",
                        "UPDATE",
                        AWS_CONNECTIONS_TABLE,
                        &self.target,
                    ))
                    .await
            }
            Some(error) => {
                client
                    .execute(
                        "UPDATE aws_connections SET stream_last_error = $1 WHERE id = $2",
                        &[&error, &connection_id],
                    )
                    .instrument(postgres_client_span(
                        "record_aws_stream_health",
                        "UPDATE",
                        AWS_CONNECTIONS_TABLE,
                        &self.target,
                    ))
                    .await
            }
        };
        written
            .map(|_| ())
            .map_err(|err| format!("postgres record_aws_stream_health failed: {err}"))
    }
}

/// Feeds the Autumn billing resolver from the key store.
pub(crate) struct KeyStoreBillingLookup(pub(crate) Arc<dyn KeyStore>);

#[async_trait::async_trait]
impl BillingOrgLookup for KeyStoreBillingLookup {
    async fn fetch_billing_org_id(&self, org_id: &str) -> Result<Option<String>, String> {
        self.0.fetch_billing_org_id(org_id).await
    }
}

// Local-dev / single-tenant KeyStore: every well-formed ingest key resolves to
// the configured org. No DB, no network. Connector flows are no-ops since
// the logpush receivers need connector rows, which only Postgres holds.
pub(crate) struct StaticKeyStore {
    pub(crate) org_id: String,
}

#[async_trait::async_trait]
impl KeyStore for StaticKeyStore {
    async fn fetch_ingest_key(
        &self,
        _key_hash: &str,
        _hash_column: &'static str,
    ) -> Result<Option<OrgKeyRow>, String> {
        Ok(Some(OrgKeyRow {
            key: KeyRow {
                org_id: self.org_id.clone(),
                self_managed: false,
                clickhouse_ready: false,
            },
            default_source_id: None,
            retention: RetentionRow::default(),
        }))
    }

    async fn fetch_source_by_token_hash(
        &self,
        _key_hash: &str,
    ) -> Result<Option<SourceRow>, String> {
        Ok(Some(SourceRow {
            key: KeyRow {
                org_id: self.org_id.clone(),
                self_managed: false,
                clickhouse_ready: false,
            },
            config: None,
            retention: RetentionRow::default(),
        }))
    }

    async fn fetch_connector(
        &self,
        _connector_id: &str,
        _secret_hash: &str,
    ) -> Result<Option<ConnectorRow>, String> {
        Ok(None)
    }

    async fn fetch_gcp_connector(
        &self,
        _connector_id: &str,
        _secret_hash: &str,
    ) -> Result<Option<GcpConnectorRow>, String> {
        Ok(None)
    }

    async fn fetch_gcp_connector_by_id(
        &self,
        _connector_id: &str,
    ) -> Result<Option<GcpConnectorRow>, String> {
        Ok(None)
    }

    async fn fetch_sampling_policy(
        &self,
        _org_id: &str,
    ) -> Result<Option<SamplingPolicyRow>, String> {
        Ok(None)
    }

    async fn fetch_attribute_mappings(
        &self,
        _org_id: &str,
    ) -> Result<Vec<AttributeMappingRow>, String> {
        Ok(Vec::new())
    }

    async fn fetch_ingest_rules(&self, _org_id: &str) -> Result<IngestRuleRows, String> {
        Ok(IngestRuleRows::default())
    }

    async fn record_ingest_rule_stats(&self, _rows: &[IngestRuleStatRow]) -> Result<(), String> {
        Ok(())
    }

    async fn record_storage_ledger(&self, _rows: &[StorageLedgerRow]) -> Result<(), LedgerWriteError> {
        Ok(())
    }

    async fn fetch_clickhouse_target(
        &self,
        _org_id: &str,
    ) -> Result<Option<ClickHouseTargetRow>, String> {
        Ok(None)
    }

    async fn fetch_org_routing(&self, _org_id: &str) -> Result<Option<OrgRouting>, String> {
        Ok(None)
    }

    async fn fetch_billing_org_id(&self, _org_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    async fn record_source_used(&self, _key_id: &str, _now_ms: i64) -> Result<(), String> {
        Ok(())
    }

    async fn record_source_rejected(
        &self,
        _key_id: &str,
        _now_ms: i64,
        _reason: &str,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn claimable_source_ids(
        &self,
        _org_id: &str,
        _source_ids: &[String],
    ) -> Result<Vec<PullSourceRow>, String> {
        Ok(Vec::new())
    }

    async fn record_connector_success(
        &self,
        _table: &'static str,
        _connector_id: &str,
        _now_ms: i64,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn record_connector_failure(
        &self,
        _table: &'static str,
        _connector_id: &str,
        _error: &str,
        _now_ms: i64,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn record_gcp_setup_report(
        &self,
        _connector_id: &str,
        _report: gcp_logging::SetupReport,
        _now_ms: i64,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn fetch_aws_connection(
        &self,
        _connection_id: &str,
        _secret_hash: &str,
    ) -> Result<Option<AwsConnectionRow>, String> {
        Ok(None)
    }

    async fn record_aws_stream_health(
        &self,
        _connection_id: &str,
        _error: Option<&str>,
        _now_ms: i64,
    ) -> Result<(), String> {
        Ok(())
    }
}

/// Build the KeyStore for this process. The `Static` variant resolves any
/// well-formed ingest key to a single configured org — used for single-tenant
/// local dev so contributors don't need database credentials to boot the service.
/// The `Postgres` variant reads `org_ingest_keys` from PlanetScale through
/// PSBouncer (the API service writes to the same database); a probe query runs at
/// startup so any auth/schema/network issue surfaces here instead of 503'ing
/// every request.
#[expect(
    clippy::cognitive_complexity,
    reason = "one arm per key-store backend, each fully configured in place"
)]
pub(crate) async fn build_key_store(
    config: &AppConfig,
    ready: Arc<AtomicBool>,
    shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(Arc<dyn KeyStore>, Option<tokio::task::JoinHandle<()>>), String> {
    match &config.key_store_backend {
        KeyStoreBackend::Static { org_id } => {
            info!(
                backend = "static",
                org_id = %org_id,
                "Key store backend selected"
            );
            ready.store(true, Ordering::Release);
            Ok((
                Arc::new(StaticKeyStore {
                    org_id: org_id.clone(),
                }),
                None,
            ))
        }
        KeyStoreBackend::Postgres { url } => {
            info!(
                backend = "planetscale-postgres",
                "Key store backend selected"
            );
            // A malformed MAPLE_PG_URL or missing TLS mode is operator error,
            // fixable in seconds, and can never resolve on its own — fatal.
            let store = Arc::new(PostgresKeyStore::new(url, config.require_tls)?);

            // A failing probe is NOT fatal. It used to `exit(1)`, which turned any
            // transient Postgres/PSBouncer fault into a restart loop: every boot
            // reopened pool connections against the very component that was
            // struggling, and each restart wiped the in-memory key + routing
            // caches, so nothing could serve stale and nothing could recover
            // without an operator. Boot degraded and re-probe in the background
            // instead — auth 503s until Postgres returns, then heals by itself.
            let reprobe = match store.probe().await {
                Ok(()) => {
                    info!("Postgres startup probe succeeded");
                    ready.store(true, Ordering::Release);
                    None
                }
                Err(error) => {
                    error!(
                        %error,
                        "Postgres startup probe failed; booting DEGRADED (ingest auth will 503 until Postgres recovers). /ready stays false; /health stays OK so the platform does not restart-loop this task."
                    );
                    Some(spawn_key_store_reprobe(
                        Arc::clone(&store),
                        ready,
                        shutdown_rx,
                    ))
                }
            };

            Ok((store, reprobe))
        }
    }
}

/// Re-probe Postgres until it answers, then flip the readiness flag.
///
/// Backoff is capped and jittered: an un-jittered fleet retrying in lockstep is
/// how a recovering pooler gets knocked straight back over.
pub(crate) fn spawn_key_store_reprobe(
    store: Arc<PostgresKeyStore>,
    ready: Arc<AtomicBool>,
    mut stop: tokio::sync::watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut delay_ms: u64 = 1_000;
        loop {
            // Cheap per-iteration jitter without pulling in `rand`; recomputed
            // each pass so replicas that booted together drift apart.
            let jitter_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| u64::from(elapsed.subsec_nanos()) % 1_000);
            tokio::select! {
                () = wait_for_shutdown(&mut stop) => return,
                () = tokio::time::sleep(Duration::from_millis(delay_ms + jitter_ms)) => {}
            }

            tokio::select! {
                () = wait_for_shutdown(&mut stop) => return,
                probe = store.probe() => match probe {
                    Ok(()) => {
                        info!("Postgres reachable again; key store READY");
                        ready.store(true, Ordering::Release);
                        return;
                    }
                    Err(error) => {
                        warn!(%error, delay_ms, "Postgres re-probe failed; still degraded");
                        delay_ms = (delay_ms * 2).min(30_000);
                    }
                }
            }
        }
    })
}
