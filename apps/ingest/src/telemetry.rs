use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::clickhouse_insert_mappings::{self, InsertMapping};
use crate::metrics;
use crate::otel::{
    encode_rows_internal_span, export_client_span, record_stage_error, wal_commit_internal_span,
    wal_replay_internal_span,
};
use crate::outbound;
use crate::retention::{RetentionSignal, MAX_RETENTION_DAYS};
use crate::row_budget::{self, json_len, RowEstimate, RowPiece, RowPlan};
use crate::wal_store::{
    ClaimRelease, OrphanedSegment, OwnerClaim, PutSegmentError, SegmentFence, WalSegmentStore,
};
use bytes::Bytes;
use chrono::Utc;
use crc32fast::Hasher as Crc32;
use dashmap::DashMap;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt as _;
use opentelemetry::trace::{SpanContext, TraceContextExt};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::LogRecord;
use opentelemetry_proto::tonic::metrics::v1::{
    metric, number_data_point, Exemplar, ExponentialHistogramDataPoint, HistogramDataPoint,
    NumberDataPoint,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{span, status, Span};
#[cfg(test)]
use reqwest::Client;

/// How much of an export error body is kept for logs and spans; the rest is never read.
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

/// The shared outbound HTTP client type: plain `reqwest::Client` in normal
/// builds, hotpath's instrumented wrapper (same request API) under
/// `--features hotpath`.
pub use hotpath::wrap::reqwest::Client as HttpClient;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, watch};
use tokio::time::sleep;
use tracing::{error, info, warn, Instrument};
use tracing_opentelemetry::OpenTelemetrySpanExt;

/// Size at which the active segment is sealed and a new one opened.
///
/// Small enough that a sealed segment is a cheap object to ship and to delete,
/// and that a corrupt one costs little; large enough that sealing (an `open` and
/// a directory fsync) stays far off the per-append path. A production lane is a
/// gibibyte, so this is ~128 segments per full lane.
pub const WAL_SEGMENT_MAX_BYTES: u64 = 8 * 1024 * 1024;

const WAL_MAGIC: &[u8; 4] = b"MTW1";
const WAL_V1_HEADER_LEN: usize = 20;
const WAL_V2_HEADER_LEN: usize = 22;
const WAL_V3_HEADER_LEN: usize = 23;
/// Most a frame read reserves before any payload byte arrives. The declared
/// length is unverified until the checksum, so a corrupt one must not size it.
const WAL_PAYLOAD_PREALLOC_MAX: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ExportDestination {
    Tinybird,
    ClickHouse,
}

impl ExportDestination {
    /// Every export destination, in lane order. A frame's lane within its WAL
    /// shard is `shard * LANES_PER_SHARD + destination.lane_ordinal()`, so the
    /// position in this slice is load-bearing — do not reorder. Appending is
    /// safe (existing ordinals keep their value); inserting is not.
    pub const ALL: [Self; 2] = [Self::Tinybird, Self::ClickHouse];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tinybird => "tinybird",
            Self::ClickHouse => "clickhouse",
        }
    }

    /// Offset of this destination's lane within a shard. Must match `ALL`.
    fn lane_ordinal(self) -> usize {
        match self {
            Self::Tinybird => 0,
            Self::ClickHouse => 1,
        }
    }
}

/// Number of independent export lanes per WAL shard — one per destination. Each
/// lane has its own WAL file, cursor, bounded channel, and worker so a stalled
/// destination (e.g. a slow BYO-ClickHouse target) can only back-pressure its
/// own lane and never head-of-line-blocks a co-sharded org on the other
/// destination.
const LANES_PER_SHARD: usize = ExportDestination::ALL.len();

/// Flat lane index for `(shard, destination)`. Lanes are laid out shard-major:
/// `[shard0:tinybird, shard0:clickhouse, shard1:tinybird, ...]`.
fn lane_index(shard: usize, destination: ExportDestination) -> usize {
    shard * LANES_PER_SHARD + destination.lane_ordinal()
}

/// The OTel SDK's default `max_links_per_span`. A single batch can carry
/// thousands of frames, so links are capped here rather than silently dropped
/// by the SDK; `maple.ingest.source_trace_count` reports what was truncated.
const MAX_EXPORT_BATCH_LINKS: usize = 128;

/// Distinct source trace contexts in a batch, deduped by trace id and capped.
/// Returns the links to attach plus the total distinct count before truncation.
fn collect_source_links(frames: &[QueuedFrame]) -> (Vec<SpanContext>, usize) {
    let mut seen = std::collections::HashSet::new();
    let mut links = Vec::new();
    for frame in frames {
        let Some(ctx) = frame.source_span.as_ref() else {
            continue;
        };
        if !seen.insert(ctx.trace_id()) {
            continue;
        }
        if links.len() < MAX_EXPORT_BATCH_LINKS {
            links.push(ctx.clone());
        }
    }
    (links, seen.len())
}

/// Host portion of a URL for the `server.address` span attribute, so the service
/// map attributes a self-hosted or local endpoint to the right host instead of a
/// hardcoded vendor domain. Falls back to `"unknown"` on an unparseable URL —
/// this only feeds telemetry and must never fail the export.
fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "unknown".to_owned())
}

/// One `clickhouse.export` attempt span. Built in several places in the retry
/// loop because a ClickHouse batch can terminate before any HTTP call is made
/// (circuit shed, unresolvable target, rejected endpoint) and those drops still
/// need to be visible.
fn clickhouse_export_span(
    org_id: &str,
    datasource: &str,
    attempt: u32,
    rows: usize,
    compressed: &Bytes,
) -> tracing::Span {
    let span = export_client_span(
        "clickhouse.export",
        "clickhouse",
        datasource,
        attempt,
        rows,
        compressed.len(),
    );
    span.record("maple.org_id", org_id);
    span.record("db.system.name", "clickhouse");
    span.record("db.operation.name", "INSERT");
    // The datasource IS the destination table; the span-detail database panel
    // and the query-shape label both read `db.collection.name` for it.
    span.record("db.collection.name", datasource);
    span
}

/// Pin the frame that failed onto the current `ingest.wal_commit` span. A commit
/// fans out across shards, so only the failing frame's coordinates are useful.
fn record_failing_frame(shard: usize, lane: usize, datasource: &str) {
    let span = tracing::Span::current();
    span.record("maple.ingest.shard", shard);
    span.record("maple.ingest.lane", lane);
    span.record("maple.ingest.datasource", datasource);
}

/// Fill in the deferred fields on an `ingest.encode_rows` span. Shared by the
/// three OTLP accept paths, which differ only in which encoder they call.
fn record_encode_stats(
    span: &tracing::Span,
    frames: &[EncodedFrame],
    stats: &AcceptStats,
    rows: &RowEstimate,
) {
    span.record("maple.ingest.row_bytes_estimate", rows.row_bytes());
    span.record("maple.ingest.row_count", stats.rows);
    span.record("maple.ingest.frame_count", frames.len());
    span.record("maple.ingest.sampled_dropped", stats.dropped);
    span.record(
        "maple.ingest.payload_bytes",
        frames
            .iter()
            .map(|frame| frame.payload.len())
            .sum::<usize>(),
    );
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ClickHouseTarget {
    pub endpoint: String,
    pub user: String,
    pub password: String,
    pub database: String,
}

#[async_trait::async_trait]
pub trait ClickHouseTargetProvider: Send + Sync {
    async fn resolve_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTarget>, String>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ClickHouseExportOutcome {
    Delivered,
    Dropped,
}

/// Upper bound on how long one batch waits on an open breaker before shedding.
/// Kept well below the 30s default cooldown so a newly opened breaker defers
/// briefly and sheds cleanly instead of colliding with the half-open probe window.
const MAX_BREAKER_DEFERRAL: Duration = Duration::from_secs(10);

/// Consecutive config-class faults (4xx, redirects, blocked addresses, invalid
/// or insecure URLs) before a tenant's ClickHouse target enters fast-shed cooldown.
const CONFIG_FAULT_THRESHOLD: u32 = 3;

/// Number of breaker map entries above which idle pruning triggers automatically.
const BREAKER_PRUNE_THRESHOLD: usize = 1024;

/// Bounded concurrency for exporting distinct target groups within one batch.
const EXPORT_GROUP_CONCURRENCY: usize = 4;

/// Tuning for the per-org ClickHouse circuit breaker.
#[derive(Clone, Copy, Debug)]
pub struct ClickHouseBreakerConfig {
    /// Consecutive export failures that trip the breaker into the open state.
    /// `0` disables the breaker entirely (every batch is allowed to run its
    /// full retry budget).
    pub failure_threshold: u32,
    /// How long the breaker stays open (deferring batches without calling the
    /// target) before it lets a single probe batch through to re-test it.
    pub cooldown: Duration,
}

impl Default for ClickHouseBreakerConfig {
    fn default() -> Self {
        Self {
            // Trip after 2 consecutive failures (not 4) so a stalled BYO-ClickHouse
            // target stops being hammered quickly instead of each batch burning the
            // retry budget against it.
            failure_threshold: 2,
            cooldown: Duration::from_secs(30),
        }
    }
}

/// Identifies one admitted half-open probe, so only that probe's outcome settles it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ProbeTicket {
    id: u64,
    started_at: Instant,
}

/// Per-org breaker state. Each variant carries only the fields that mean something
/// in it, so a probe on a closed breaker or a spent deferral without an outage cannot exist.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum BreakerState {
    Closed {
        failures: u32,
    },
    /// Shedding; past the cooldown the next admission becomes the probe.
    /// `deferral_spent`: a batch already waited out a full window in this outage,
    /// so later batches shed at once instead of each holding the lane again.
    Open {
        opened_at: Instant,
        deferral_spent: bool,
    },
    /// Open, with exactly one probe in flight.
    HalfOpen {
        opened_at: Instant,
        deferral_spent: bool,
        probe: ProbeTicket,
    },
}

/// Tracks persistent config-class faults (4xx, redirects, blocked addresses,
/// bad/insecure URLs) separately from transient outages so a single malformed
/// batch does not trip the breaker, while a misconfigured or tarpit endpoint
/// sheds immediately for `cooldown` instead of stalling co-sharded tenants.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ConfigFaultState {
    consecutive: u32,
    shed_until: Option<Instant>,
    last_updated: Instant,
}

/// The pure result of one admission check.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AdmitStep {
    /// Attempt the export; `Some` when this attempt is the half-open probe.
    Attempt { probe: Option<u64> },
    /// Open, and this batch still has deferral window left: wait, cursor held.
    Defer,
    /// Open, and the window is spent (by this batch or an earlier one): shed.
    Shed,
}

impl BreakerState {
    /// Admission under the lock. Takes `now` rather than reading the clock so the
    /// state machine is unit-testable with a synthetic one.
    fn admit(
        &mut self,
        cfg: ClickHouseBreakerConfig,
        now: Instant,
        window_spent: bool,
        next_probe_id: impl FnOnce() -> u64,
    ) -> AdmitStep {
        let (opened_at, deferral_spent, probe_free) = match *self {
            Self::Closed { .. } => return AdmitStep::Attempt { probe: None },
            Self::Open {
                opened_at,
                deferral_spent,
            } => (
                opened_at,
                deferral_spent,
                now.saturating_duration_since(opened_at) >= cfg.cooldown,
            ),
            // A probe silent for a whole cooldown is treated as abandoned, so a worker
            // that dies mid-probe cannot wedge the breaker open forever.
            Self::HalfOpen {
                opened_at,
                deferral_spent,
                probe,
            } => (
                opened_at,
                deferral_spent,
                now.saturating_duration_since(probe.started_at) >= cfg.cooldown,
            ),
        };
        if probe_free {
            // One probe at a time: every lane worker consults this state, and an
            // ungated half-open sends all of them at the recovering target at once.
            // If this caller's deferral window already ran out, carry `deferral_spent`
            // into `HalfOpen` so a failed probe sheds subsequent batches immediately.
            let id = next_probe_id();
            *self = Self::HalfOpen {
                opened_at,
                deferral_spent: deferral_spent || window_spent,
                probe: ProbeTicket {
                    id,
                    started_at: now,
                },
            };
            return AdmitStep::Attempt { probe: Some(id) };
        }
        if !(deferral_spent || window_spent) {
            return AdmitStep::Defer;
        }
        if let Self::Open { deferral_spent, .. } | Self::HalfOpen { deferral_spent, .. } = self {
            *deferral_spent = true;
        }
        AdmitStep::Shed
    }

    /// A delivery proves the target healthy, whichever attempt made it.
    fn succeed(&mut self) {
        *self = Self::Closed { failures: 0 };
    }

    fn fail(
        &mut self,
        cfg: ClickHouseBreakerConfig,
        probe: Option<u64>,
        now: Instant,
        mark_deferral_spent: bool,
    ) {
        match *self {
            Self::Closed { failures } => {
                let failures = failures.saturating_add(1);
                *self = if failures >= cfg.failure_threshold {
                    Self::Open {
                        opened_at: now,
                        deferral_spent: false,
                    }
                } else {
                    Self::Closed { failures }
                };
            }
            // The probe failed: back off for another cooldown. Preserve or set
            // `deferral_spent` when the probing batch already deferred so later
            // batches shed immediately instead of stalling another full window.
            Self::HalfOpen {
                deferral_spent,
                probe: ticket,
                ..
            } if probe == Some(ticket.id) => {
                *self = Self::Open {
                    opened_at: now,
                    deferral_spent: deferral_spent || mark_deferral_spent,
                };
            }
            // A late attempt admitted before the breaker opened, or a superseded probe:
            // the breaker already knows, and the running probe must keep its slot.
            Self::Open { .. } | Self::HalfOpen { .. } => {}
        }
    }

    /// The probe ended without a verdict on the target: free the slot so the
    /// next admission probes at once.
    fn release(&mut self, probe: Option<u64>) {
        if let Self::HalfOpen {
            opened_at,
            deferral_spent,
            probe: ticket,
        } = *self
        {
            if probe == Some(ticket.id) {
                *self = Self::Open {
                    opened_at,
                    deferral_spent,
                };
            }
        }
    }
}

/// What the export loop does next for one org.
enum Admission<'a> {
    Attempt(ExportPermit<'a>),
    Defer,
    Shed,
}

/// One admitted export attempt. Settle it with `succeed`, `fail`,
/// `fail_with_deferral`, or `fail_config`; dropping it unsettled (e.g. a
/// cancelled future) releases a half-open probe without a target health verdict.
#[must_use]
struct ExportPermit<'a> {
    registry: &'a ClickHouseBreakerRegistry,
    org_id: &'a str,
    datasource: &'a str,
    probe: Option<u64>,
    settled: bool,
}

impl ExportPermit<'_> {
    fn succeed(mut self) {
        self.settled = true;
        if !self.registry.config_faults.is_empty() {
            self.registry
                .config_faults
                .remove(&(self.org_id.to_owned(), self.datasource.to_owned()));
        }
        self.registry.last_activity.remove(self.org_id);
        self.registry.states.remove_if(self.org_id, |_, state| {
            let mut guard = lock_state(state);
            guard.succeed();
            matches!(*guard, BreakerState::Closed { failures: 0 })
        });
    }

    #[cfg(test)]
    fn fail(self, now: Instant) {
        self.fail_with_deferral(now, false);
    }

    fn fail_with_deferral(mut self, now: Instant, deferred: bool) {
        self.settled = true;
        if !self.registry.enabled() {
            return;
        }
        {
            let state = self
                .registry
                .states
                .entry(self.org_id.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(BreakerState::Closed { failures: 0 })));
            lock_state(&state).fail(self.registry.cfg, self.probe, now, deferred);
        }
        self.registry
            .last_activity
            .insert(self.org_id.to_owned(), now);
        self.registry.maybe_prune_idle(now);
    }

    /// Record a persistent config-class drop (4xx, redirect, blocked address,
    /// invalid/insecure URL). Frees any half-open probe slot on the transient
    /// breaker and advances the per-`(org_id, datasource)` config-fault counter
    /// so a misconfigured table enters fast-shed cooldown without silencing
    /// healthy tables for the same org.
    fn fail_config(mut self, now: Instant) {
        self.settled = true;
        if let Some(probe) = self.probe {
            if let Some(state) = self.registry.states.get(self.org_id) {
                lock_state(&state).release(Some(probe));
            }
        }
        if !self.registry.enabled() {
            return;
        }
        {
            let mut fault = self
                .registry
                .config_faults
                .entry((self.org_id.to_owned(), self.datasource.to_owned()))
                .or_insert(ConfigFaultState {
                    consecutive: 0,
                    shed_until: None,
                    last_updated: now,
                });
            fault.consecutive = fault.consecutive.saturating_add(1);
            fault.last_updated = now;
            if fault.consecutive >= CONFIG_FAULT_THRESHOLD {
                fault.shed_until = Some(now + self.registry.cfg.cooldown);
            }
        }
        self.registry.maybe_prune_idle(now);
    }
}

impl Drop for ExportPermit<'_> {
    fn drop(&mut self) {
        if self.settled || self.probe.is_none() {
            return;
        }
        if let Some(state) = self.registry.states.get(self.org_id) {
            lock_state(&state).release(self.probe);
        }
    }
}

fn lock_state(state: &Mutex<BreakerState>) -> std::sync::MutexGuard<'_, BreakerState> {
    state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Per-org ClickHouse circuit breakers. An org's CH frames may span several
/// shards (traces shard by trace id), so breaker state is shared across all
/// lane workers rather than living inside one worker; the first worker to
/// observe an unhealthy target trips it for the rest.
struct ClickHouseBreakerRegistry {
    cfg: ClickHouseBreakerConfig,
    states: DashMap<String, Arc<Mutex<BreakerState>>>,
    last_activity: DashMap<String, Instant>,
    config_faults: DashMap<(String, String), ConfigFaultState>,
    next_probe_id: AtomicU64,
}

impl ClickHouseBreakerRegistry {
    fn new(cfg: ClickHouseBreakerConfig) -> Self {
        Self {
            cfg,
            states: DashMap::new(),
            last_activity: DashMap::new(),
            config_faults: DashMap::new(),
            next_probe_id: AtomicU64::new(0),
        }
    }

    fn enabled(&self) -> bool {
        self.cfg.failure_threshold > 0
    }

    /// How long one batch may wait on an open breaker before it sheds.
    ///
    /// When `queue_max_age` is set, strictly bounded below `cooldown`
    /// (`cooldown / 2`, capped at `min(MAX_BREAKER_DEFERRAL, queue_max_age / 4)`)
    /// so a newly opened breaker sheds cleanly instead of waiting out the full
    /// cooldown and immediately colliding with the half-open probe window.
    fn deferral_window(&self, queue_max_age: Duration) -> Duration {
        if queue_max_age.is_zero() {
            self.cfg.cooldown.min(MAX_BREAKER_DEFERRAL)
        } else {
            (self.cfg.cooldown / 2)
                .min(MAX_BREAKER_DEFERRAL)
                .min(queue_max_age / 4)
        }
    }

    /// How often a breaker-deferred batch re-checks for a half-open probe slot.
    fn poll_interval(&self) -> Duration {
        self.cfg
            .cooldown
            .min(Duration::from_secs(1))
            .max(Duration::from_millis(10))
    }

    fn idle_ttl(&self) -> Duration {
        self.cfg
            .cooldown
            .saturating_mul(10)
            .max(Duration::from_secs(300))
    }

    fn maybe_prune_idle(&self, now: Instant) {
        if self.states.len() > BREAKER_PRUNE_THRESHOLD
            || self.config_faults.len() > BREAKER_PRUNE_THRESHOLD
        {
            self.prune_idle(now);
        }
    }

    fn prune_idle(&self, now: Instant) {
        let ttl = self.idle_ttl();
        let stale_orgs: Vec<String> = self
            .last_activity
            .iter()
            .filter(|entry| now.saturating_duration_since(*entry.value()) >= ttl)
            .map(|entry| entry.key().clone())
            .collect();
        for org_id in stale_orgs {
            let removed = self
                .last_activity
                .remove_if(&org_id, |_, updated| {
                    now.saturating_duration_since(*updated) >= ttl
                })
                .is_some();
            if removed {
                self.states.remove(&org_id);
            }
        }
        self.config_faults
            .retain(|_, state| now.saturating_duration_since(state.last_updated) < ttl);
    }

    /// Admit, defer or shed one attempt for `(org_id, datasource)`, deciding and
    /// recording any spent deferral under one lock. `window_spent` is this
    /// batch's own deferral running out. Never allocates state for an org that
    /// has only ever succeeded.
    fn admit<'a>(
        &'a self,
        org_id: &'a str,
        datasource: &'a str,
        now: Instant,
        window_spent: bool,
    ) -> Admission<'a> {
        if self.enabled() && !self.config_faults.is_empty() {
            let key = (org_id.to_owned(), datasource.to_owned());
            if let Some(mut fault) = self.config_faults.get_mut(&key) {
                if let Some(until) = fault.shed_until {
                    if now < until {
                        return Admission::Shed;
                    }
                    // Cooldown elapsed: admit one probe attempt and re-arm the
                    // shed window so concurrent batches on other lanes shed while
                    // the probe runs. A successful delivery clears the entry.
                    fault.shed_until = Some(now + self.cfg.cooldown);
                    fault.consecutive = CONFIG_FAULT_THRESHOLD.saturating_sub(1);
                    fault.last_updated = now;
                }
            }
        }
        let step = match self.states.get(org_id) {
            Some(state) if self.enabled() => {
                lock_state(&state).admit(self.cfg, now, window_spent, || {
                    self.next_probe_id.fetch_add(1, Ordering::Relaxed)
                })
            }
            _ => AdmitStep::Attempt { probe: None },
        };
        match step {
            AdmitStep::Attempt { probe } => Admission::Attempt(ExportPermit {
                registry: self,
                org_id,
                datasource,
                probe,
                settled: false,
            }),
            AdmitStep::Defer => Admission::Defer,
            AdmitStep::Shed => Admission::Shed,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum TelemetrySignal {
    Traces,
    Logs,
    Metrics,
    /// Session-replay metadata + rrweb event chunks (NDJSON written directly by
    /// the ingest gateway, not derived from OTLP). Events land in ClickHouse.
    SessionReplays,
    /// Distilled session-event rows (NDJSON written directly by the gateway).
    /// Carried separately from `SessionReplays` so per-signal metrics label it
    /// as `session_events` (matching its `maple.signal` span attribute).
    SessionEvents,
    /// Product events posted directly by backends and mobile apps via
    /// `POST /v1/events` (NDJSON, gateway-written). Lands in `product_events`
    /// next to the browser rows the `session_events` MV materializes there.
    ProductEvents,
    /// Audit events from provider feeds (a Vercel audit drain, GCP audit logs),
    /// gateway-written into `audit_trail_events`, never as OTLP logs.
    AuditTrail,
    /// OTLP profiles, flattened by the gateway into rows of `profiles`
    /// (see `crate::profiles`).
    Profiles,
}

impl TelemetrySignal {
    /// Canonical lowercase label for metric/log dimensions, matching the HTTP
    /// `Signal::path()` vocabulary ("traces"/"logs"/"metrics") and the
    /// `maple.signal` span attribute ("session_replays"/"session_events") so
    /// per-signal metrics correlate across the codebase. Prefer this over the
    /// `Debug` derive, which yields PascalCase.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Traces => "traces",
            Self::Logs => "logs",
            Self::Metrics => "metrics",
            Self::SessionReplays => "session_replays",
            Self::SessionEvents => "session_events",
            Self::ProductEvents => "product_events",
            Self::AuditTrail => "audit_trail",
            Self::Profiles => "profiles",
        }
    }

    /// The retention policy its rows are kept under. The audit trail has none:
    /// its table is not one a policy reaches, and its rows carry no stamp.
    pub const fn retention_signal(self) -> Option<RetentionSignal> {
        match self {
            Self::Traces => Some(RetentionSignal::Traces),
            Self::Logs => Some(RetentionSignal::Logs),
            Self::Metrics => Some(RetentionSignal::Metrics),
            Self::SessionReplays | Self::SessionEvents => Some(RetentionSignal::Sessions),
            Self::ProductEvents => Some(RetentionSignal::Events),
            Self::Profiles => Some(RetentionSignal::Profiles),
            Self::AuditTrail => None,
        }
    }
}

/// Datasource (ClickHouse/Tinybird table) names the OTLP→NDJSON encoders write
/// to. This is the entire config surface the encoders depend on — kept separate
/// so the local chDB path can encode without fabricating a full pipeline config.
/// Session-replay datasources live on `TinybirdConfig`, not here: they're written
/// by the gateway's direct NDJSON path, not derived from OTLP.
#[derive(Clone, Debug)]
pub struct DatasourceNames {
    pub traces: String,
    pub logs: String,
    pub metrics_sum: String,
    pub metrics_gauge: String,
    pub metrics_histogram: String,
    pub metrics_exponential_histogram: String,
}

impl DatasourceNames {
    /// The longest name, which bounds a WAL frame head.
    fn longest(&self) -> usize {
        [
            &self.traces,
            &self.logs,
            &self.metrics_sum,
            &self.metrics_gauge,
            &self.metrics_histogram,
            &self.metrics_exponential_histogram,
        ]
        .iter()
        .map(|name| name.len())
        .max()
        .unwrap_or(0)
    }

    /// Canonical datasource names (match the deployed Tinybird datasources and
    /// the embedded chDB schema). Single source of truth for local + tests.
    pub fn defaults() -> Self {
        Self {
            traces: "traces".into(),
            logs: "logs".into(),
            metrics_sum: "metrics_sum".into(),
            metrics_gauge: "metrics_gauge".into(),
            metrics_histogram: "metrics_histogram".into(),
            metrics_exponential_histogram: "metrics_exponential_histogram".into(),
        }
    }

    /// Read overrides from `INGEST_TINYBIRD_DATASOURCE_*`, falling back to defaults.
    pub fn from_env() -> Self {
        let d = Self::defaults();
        Self {
            traces: std::env::var("INGEST_TINYBIRD_DATASOURCE_TRACES").unwrap_or(d.traces),
            logs: std::env::var("INGEST_TINYBIRD_DATASOURCE_LOGS").unwrap_or(d.logs),
            metrics_sum: std::env::var("INGEST_TINYBIRD_DATASOURCE_METRICS_SUM")
                .unwrap_or(d.metrics_sum),
            metrics_gauge: std::env::var("INGEST_TINYBIRD_DATASOURCE_METRICS_GAUGE")
                .unwrap_or(d.metrics_gauge),
            metrics_histogram: std::env::var("INGEST_TINYBIRD_DATASOURCE_METRICS_HISTOGRAM")
                .unwrap_or(d.metrics_histogram),
            metrics_exponential_histogram: std::env::var(
                "INGEST_TINYBIRD_DATASOURCE_METRICS_EXPONENTIAL_HISTOGRAM",
            )
            .unwrap_or(d.metrics_exponential_histogram),
        }
    }
}

#[derive(Clone, Debug)]
pub struct TinybirdConfig {
    pub endpoint: String,
    pub token: String,
    pub queue_dir: PathBuf,
    pub queue_max_bytes: u64,
    pub org_queue_max_bytes: u64,
    pub queue_channel_capacity: usize,
    pub wal_shards: usize,
    /// Size at which a lane seals its active segment. Defaults to
    /// `WAL_SEGMENT_MAX_BYTES`; exposed so the object size the S3 tier ships can
    /// be tuned without a rebuild.
    pub wal_segment_max_bytes: u64,
    /// How often this task refreshes its owner marker in the durability tier.
    pub wal_store_heartbeat_interval: Duration,
    /// How long a frame may sit in its lane's channel before the export worker
    /// sheds it instead of exporting it. `Duration::ZERO` disables the bound.
    ///
    /// The byte and slot caps alone do not bound this. A lane holds
    /// `queue_channel_capacity` frames (100k by default) and the WAL holds
    /// `queue_max_bytes`, so a stalled downstream target absorbs minutes of
    /// traffic before either cap is reached — and the accept path queues behind
    /// it the whole time rather than shedding. Telemetry that old has missed the
    /// dashboards and alerts it existed for, so exporting it costs the same
    /// downstream capacity that fresh rows need in order to catch up.
    pub queue_max_age: Duration,
    pub batch_max_rows: usize,
    pub batch_max_bytes: usize,
    pub batch_max_wait: Duration,
    pub export_max_attempts: u32,
    /// Per-attempt timeout for a direct ClickHouse export POST. Kept short and
    /// separate from `forward_timeout` so a hanging BYO-ClickHouse target fails
    /// fast and the breaker trips quickly — otherwise the single-threaded lane
    /// worker holds the batch through the retry budget while new frames back the
    /// bounded channel up into accept-path backpressure.
    pub clickhouse_export_timeout: Duration,
    pub clickhouse_breaker: ClickHouseBreakerConfig,
    /// Export to loopback/private endpoint addresses. Off for the managed deployment,
    /// where a BYO endpoint is tenant-controlled and this process sits in a private
    /// network; self-hosted installs opt in (`INGEST_CLICKHOUSE_ALLOW_PRIVATE_ENDPOINTS`).
    pub clickhouse_allow_private_endpoints: bool,
    pub datasources: DatasourceNames,
    pub datasource_session_replays: String,
    pub datasource_session_replay_events: String,
    pub datasource_session_events: String,
    pub datasource_product_events: String,
    pub datasource_profiles: String,
}

impl TinybirdConfig {
    pub fn validate(&self) -> Result<(), String> {
        self.validate_for_pipeline(true)
    }

    /// Endpoint, token, retry budget and per-attempt timeout for one Tinybird
    /// destination.
    pub(crate) fn tinybird_target(
        &self,
        destination: ExportDestination,
    ) -> Option<(&str, &str, u32)> {
        match destination {
            ExportDestination::Tinybird => Some((
                self.endpoint.as_str(),
                self.token.as_str(),
                self.export_max_attempts,
            )),
            ExportDestination::ClickHouse => None,
        }
    }

    pub fn validate_for_pipeline(&self, require_tinybird_credentials: bool) -> Result<(), String> {
        if self.endpoint.is_empty() && require_tinybird_credentials {
            return Err(
                "TINYBIRD_HOST is required when INGEST_WRITE_MODE uses tinybird".to_owned(),
            );
        }
        if self.token.is_empty() && require_tinybird_credentials {
            return Err(
                "TINYBIRD_TOKEN is required when INGEST_WRITE_MODE uses tinybird".to_owned(),
            );
        }
        if self.wal_shards == 0 {
            return Err("INGEST_WAL_SHARDS must be greater than 0".to_owned());
        }
        if self.wal_segment_max_bytes == 0 {
            return Err("INGEST_WAL_SEGMENT_MAX_BYTES must be greater than 0".to_owned());
        }
        if self.batch_max_rows == 0 || self.batch_max_bytes == 0 {
            return Err(
                "INGEST_BATCH_MAX_ROWS and INGEST_BATCH_MAX_BYTES must be greater than 0"
                    .to_owned(),
            );
        }
        if self.queue_max_bytes == 0 {
            return Err("INGEST_QUEUE_MAX_BYTES must be greater than 0".to_owned());
        }
        if self.org_queue_max_bytes == 0 {
            return Err("INGEST_ORG_QUEUE_MAX_BYTES must be greater than 0".to_owned());
        }
        // `mpsc::channel(0)` panics, so a zero capacity is refused at boot instead.
        if self.queue_channel_capacity == 0 {
            return Err("INGEST_QUEUE_CHANNEL_CAPACITY must be greater than 0".to_owned());
        }
        if self.export_max_attempts == 0 {
            return Err("INGEST_EXPORT_MAX_ATTEMPTS must be greater than 0".to_owned());
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct SamplingPolicy {
    pub trace_sample_ratio: f64,
    pub always_keep_error_spans: bool,
    pub always_keep_slow_spans_ms: Option<u64>,
}

impl Default for SamplingPolicy {
    fn default() -> Self {
        Self {
            trace_sample_ratio: 1.0,
            always_keep_error_spans: true,
            always_keep_slow_spans_ms: None,
        }
    }
}

impl SamplingPolicy {
    /// Whether any span can be dropped: below a ratio of one.
    pub(crate) fn samples(&self) -> bool {
        self.clamped_ratio() < 1.0
    }

    fn clamped_ratio(&self) -> f64 {
        if !self.trace_sample_ratio.is_finite() {
            return 1.0;
        }
        self.trace_sample_ratio.clamp(0.000_001, 1.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MappingSourceContext {
    Span,
    Resource,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MappingOperation {
    Move,
    Copy,
}

/// One org-configured attribute remapping rule. The target is always a span
/// attribute; `source_context` selects whether the value is read from the
/// span's own attributes or from its resource attributes.
#[derive(Clone, Debug)]
pub struct AttributeMappingRule {
    pub source_context: MappingSourceContext,
    pub source_key: String,
    pub target_key: String,
    pub operation: MappingOperation,
}

/// Rewrites a single span's attribute map per the org's mapping rules. Rules
/// apply in order; an existing target key is never overwritten so customer-set
/// values win. `Move` deletes the source only when the source is a span
/// attribute — a resource attribute is shared across every span in the batch,
/// so deleting it per-span is ill-defined and is treated as `Copy`.
fn apply_attribute_mappings(
    rules: &[AttributeMappingRule],
    resource_attrs: &Map<String, Value>,
    span_attrs: &mut Map<String, Value>,
) {
    for rule in rules {
        if span_attrs.contains_key(&rule.target_key) {
            continue;
        }
        match rule.source_context {
            MappingSourceContext::Span => {
                let Some(value) = span_attrs.get(&rule.source_key).cloned() else {
                    continue;
                };
                span_attrs.insert(rule.target_key.clone(), value);
                if rule.operation == MappingOperation::Move {
                    span_attrs.remove(&rule.source_key);
                }
            }
            MappingSourceContext::Resource => {
                if let Some(value) = resource_attrs.get(&rule.source_key) {
                    span_attrs.insert(rule.target_key.clone(), value.clone());
                }
            }
        }
    }
}

#[derive(Debug)]
pub enum PipelineError {
    Backpressure(&'static str),
    Throttled(&'static str),
    QueueUnavailable(String),
    Encode(String),
    /// A request whose rows could never be queued whole: more than the org queue
    /// cap, its WAL lane's cap or its channel holds. Resending fails the same way.
    TooLarge(String),
}

impl std::fmt::Display for PipelineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Backpressure(message) | Self::Throttled(message) => f.write_str(message),
            Self::QueueUnavailable(message) | Self::Encode(message) | Self::TooLarge(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for PipelineError {}

impl PipelineError {
    /// Stable label for the `error.type` span attribute and log fields.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Backpressure(_) => "backpressure",
            Self::Throttled(_) => "throttle",
            Self::QueueUnavailable(_) => "queue_unavailable",
            Self::Encode(_) => "encode",
            Self::TooLarge(_) => "rows_exceed_queue",
        }
    }

    /// Whether this is the gateway's fault rather than the caller's.
    ///
    /// Must stay in lockstep with `api_error_from_pipeline` in main.rs, which
    /// maps the same split to 503 vs 429 — the two are asserted to agree in
    /// `pipeline_error_fault_split_matches_http_status`.
    pub fn is_server_fault(&self) -> bool {
        match self {
            Self::Backpressure(_) | Self::Throttled(_) | Self::TooLarge(_) => false,
            Self::QueueUnavailable(_) | Self::Encode(_) => true,
        }
    }
}

/// A commit that stopped part way. Frames commit in order, so the ones before
/// the refused one are stored and will be exported: `frames_committed` of them.
#[derive(Debug)]
struct CommitError {
    error: PipelineError,
    frames_committed: usize,
}

impl From<CommitError> for PipelineError {
    fn from(refused: CommitError) -> Self {
        refused.error
    }
}

/// `accept_row_batches_to` refused part way: `committed_rows` of the request's
/// rows, the batches before the refused one, are stored and will be exported.
#[derive(Debug)]
pub struct RowBatchesError {
    pub error: PipelineError,
    pub committed_rows: usize,
}

#[derive(Clone, Debug, Default)]
pub struct AcceptStats {
    pub rows: usize,
    pub dropped: usize,
}

impl AcceptStats {
    fn add(&mut self, other: &Self) {
        self.rows += other.rows;
        self.dropped += other.dropped;
    }
}

/// The resource attribute naming the source a batch came from, set by the gateway.
pub const SOURCE_ID_ATTRIBUTE: &str = "maple_source_id";

/// What each resource's rows are stamped with: the period of the source the gateway
/// attributed the resource to, by the `maple_source_id` it set there.
#[derive(Clone, Copy, Debug)]
pub struct SourceStamps<'a> {
    /// The period of the request's own source: its key's, or its org's default.
    own: u16,
    /// The `maple_source_id` and period of each source a resource may name instead.
    named: &'a [(String, u16)],
}

impl<'a> SourceStamps<'a> {
    pub const fn new(own: u16, named: &'a [(String, u16)]) -> Self {
        Self { own, named }
    }

    /// Every resource stored for `own`.
    pub const fn uniform(own: u16) -> Self {
        Self { own, named: &[] }
    }

    /// The period `resource`'s rows are stored for.
    pub fn of(&self, resource: Option<&Resource>) -> u16 {
        // Only a request naming several sources reads the attribute.
        if self.is_uniform() {
            return self.own;
        }
        let named = resource
            .and_then(|resource| {
                resource
                    .attributes
                    .iter()
                    .find(|attribute| attribute.key == SOURCE_ID_ATTRIBUTE)
            })
            .and_then(|attribute| attribute.value.as_ref())
            .and_then(|value| match value.value.as_ref() {
                Some(any_value::Value::StringValue(id)) => Some(id.as_str()),
                _ => None,
            });
        named
            .and_then(|id| self.named.iter().find(|(source, _)| source == id))
            .map_or(self.own, |(_, stamp)| *stamp)
    }

    /// Whether every resource is stored for the same period.
    pub fn is_uniform(&self) -> bool {
        self.named.iter().all(|(_, stamp)| *stamp == self.own)
    }
}

/// The `events_retention_days` each resource's trace rows carry: its source's events
/// period, which the `product_events` rows views derive from a span are kept for.
/// Resolved like `SourceStamps`; a value the sender wrote is never read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventsStamps {
    own: u16,
    named: Vec<(String, u16)>,
}

impl EventsStamps {
    pub fn new(own: u16, named: Vec<(String, u16)>) -> Self {
        Self { own, named }
    }

    /// The events period of `resource`'s source.
    pub fn of(&self, resource: Option<&Resource>) -> u16 {
        SourceStamps::new(self.own, &self.named).of(resource)
    }
}

/// Nothing resolved: every row at the events default.
impl Default for EventsStamps {
    fn default() -> Self {
        Self::new(RetentionSignal::Events.default_stamp(), Vec::new())
    }
}

/// A decoded request, with what its rows are built with.
#[derive(Clone, Copy, Debug)]
pub enum RowSource<'a> {
    Traces {
        request: &'a ExportTraceServiceRequest,
        policy: &'a SamplingPolicy,
        mappings: &'a [AttributeMappingRule],
    },
    Logs(&'a ExportLogsServiceRequest),
    Metrics(&'a ExportMetricsServiceRequest),
}

impl RowSource<'_> {
    /// The request's rows, in pieces of about `piece_bytes` each, every row stored
    /// for the signal's default period.
    pub fn plan(&self, org_id: &str, piece_bytes: u64) -> RowPlan {
        let stamps = SourceStamps::uniform(self.retention_signal().default_stamp());
        self.plan_stamped(org_id, piece_bytes, stamps)
    }

    /// `plan`, each resource's rows stored for the period `stamps` gives its source.
    /// A piece holds rows of one period, so its frames do.
    pub fn plan_stamped(&self, org_id: &str, piece_bytes: u64, stamps: SourceStamps<'_>) -> RowPlan {
        match *self {
            Self::Traces {
                request,
                policy,
                mappings,
            } => row_budget::trace_plan(org_id, request, policy, mappings, piece_bytes, stamps),
            Self::Logs(request) => row_budget::log_plan(org_id, request, piece_bytes, stamps),
            Self::Metrics(request) => {
                row_budget::metric_plan(org_id, request, piece_bytes, stamps)
            }
        }
    }

    /// The retention policy the request's rows are kept under.
    pub const fn retention_signal(&self) -> RetentionSignal {
        match self {
            Self::Traces { .. } => RetentionSignal::Traces,
            Self::Logs(_) => RetentionSignal::Logs,
            Self::Metrics(_) => RetentionSignal::Metrics,
        }
    }

    const fn signal_path(&self) -> &'static str {
        match self {
            Self::Traces { .. } => "traces",
            Self::Logs(_) => "logs",
            Self::Metrics(_) => "metrics",
        }
    }

    const fn signal(&self) -> TelemetrySignal {
        match self {
            Self::Traces { .. } => TelemetrySignal::Traces,
            Self::Logs(_) => TelemetrySignal::Logs,
            Self::Metrics(_) => TelemetrySignal::Metrics,
        }
    }

    fn encode(
        &self,
        datasources: &DatasourceNames,
        org_id: &str,
        plan: &RowPlan,
        piece: &RowPiece,
    ) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
        let routing_key = plan.routing_key;
        match *self {
            Self::Traces {
                request,
                policy,
                mappings,
            } => encode_traces(
                datasources,
                org_id,
                request,
                policy,
                mappings,
                plan,
                piece,
            ),
            Self::Logs(request) => encode_logs(datasources, org_id, request, routing_key, piece),
            Self::Metrics(request) => {
                encode_metrics(datasources, org_id, request, routing_key, piece)
            }
        }
    }
}

#[derive(Clone)]
pub struct TelemetryPipeline {
    inner: Arc<PipelineInner>,
}
/// The pipeline is a handle around channels, files and an export task, none of
/// which say anything useful in a `{:?}`.
impl std::fmt::Debug for TelemetryPipeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TelemetryPipeline").finish_non_exhaustive()
    }
}

/// Process-wide heap cap on inline frame payloads held across all export lane
/// channels. Once reached, new and replayed frames drop their in-memory `Bytes`
/// and carry only their WAL coordinates (`FramePayload::OnDisk`), preventing
/// large WAL backlogs (up to tens of GiB) from OOM-killing small gateway hosts.
const DEFAULT_EXPORT_QUEUE_PAYLOAD_MAX_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug)]
struct ExportQueuePayloadBudget {
    used: AtomicU64,
    max_bytes: u64,
}

impl ExportQueuePayloadBudget {
    const fn new(max_bytes: u64) -> Self {
        Self {
            used: AtomicU64::new(0),
            max_bytes,
        }
    }

    #[cfg(test)]
    fn used_bytes(&self) -> u64 {
        self.used.load(Ordering::Acquire)
    }

    fn try_reserve(&self, bytes: u64) -> bool {
        if bytes == 0 {
            return true;
        }
        let mut current = self.used.load(Ordering::Relaxed);
        loop {
            let Some(next) = current.checked_add(bytes) else {
                return false;
            };
            if next > self.max_bytes {
                return false;
            }
            match self.used.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    metrics::export_queue_payload_bytes(next);
                    return true;
                }
                Err(observed) => current = observed,
            }
        }
    }

    fn release(&self, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let prev = self
            .used
            .fetch_update(Ordering::AcqRel, Ordering::Relaxed, |current| {
                Some(current.saturating_sub(bytes))
            })
            .unwrap_or_default();
        metrics::export_queue_payload_bytes(prev.saturating_sub(bytes));
    }
}

#[derive(Debug)]
struct InlinePayload {
    bytes: Bytes,
    budget: Option<Arc<ExportQueuePayloadBudget>>,
    reserved_bytes: u64,
}

impl Drop for InlinePayload {
    fn drop(&mut self) {
        if let Some(budget) = &self.budget {
            budget.release(self.reserved_bytes);
        }
    }
}

#[derive(Debug)]
enum FramePayload {
    /// Resident in RAM and accounted against `ExportQueuePayloadBudget`.
    Inline(InlinePayload),
    /// Payload bytes were dropped to stay under the heap budget; `ExportWorker`
    /// reloads them lazily from `(segment, start, end)` in the WAL segment file.
    OnDisk,
}

impl FramePayload {
    fn from_bytes(bytes: Bytes, budget: Option<&Arc<ExportQueuePayloadBudget>>) -> Self {
        let len = bytes.len() as u64;
        match budget {
            Some(budget) => {
                if budget.try_reserve(len) {
                    Self::Inline(InlinePayload {
                        bytes,
                        budget: Some(Arc::clone(budget)),
                        reserved_bytes: len,
                    })
                } else {
                    Self::OnDisk
                }
            }
            None => Self::inline_untracked(bytes),
        }
    }

    fn inline_untracked(bytes: Bytes) -> Self {
        Self::Inline(InlinePayload {
            bytes,
            budget: None,
            reserved_bytes: 0,
        })
    }

    #[cfg(test)]
    fn as_inline(&self) -> Option<&Bytes> {
        match self {
            Self::Inline(inline) => Some(&inline.bytes),
            Self::OnDisk => None,
        }
    }

    #[cfg(test)]
    const fn is_on_disk(&self) -> bool {
        matches!(self, Self::OnDisk)
    }
}

struct PipelineInner {
    cfg: Arc<TinybirdConfig>,
    wal: Arc<ShardedWal>,
    /// One bounded channel per lane (`shard × destination`), indexed by
    /// `lane_index`. A full ClickHouse lane can no longer back-pressure the
    /// co-sharded Tinybird lane.
    lane_senders: Vec<mpsc::Sender<QueuedFrame>>,
    /// Per-lane flag set while a background boot replay task is streaming
    /// backlog into `lane_senders[lane]`. Rejects live accepts on that lane
    /// until replay finishes so newer frames in `active_seq` never enter the
    /// channel ahead of older replayed segments and advance the cursor past them.
    lane_replaying: Vec<Arc<AtomicBool>>,
    org_queue_bytes: Arc<DashMap<String, Arc<AtomicU64>>>,
    export_queue_payload_budget: Arc<ExportQueuePayloadBudget>,
    /// Spawned export worker and background replay tasks, joined on shutdown
    /// before S3 retirement.
    worker_handles: tokio::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

#[derive(Debug)]
struct QueuedFrame {
    /// WAL shard the frame routed to (for metric labelling). The lane it belongs
    /// to is implied by the worker draining it (one worker per lane).
    shard: usize,
    /// Segment this frame was appended to, and its byte range inside that
    /// segment. `(segment, end)` is what the lane's export cursor advances to.
    segment: u64,
    start: u64,
    end: u64,
    org_id: String,
    queued_bytes: u64,
    signal: TelemetrySignal,
    destination: ExportDestination,
    datasource: String,
    /// The `retention_days` every row in the frame carries, so an export batch holds
    /// one. In-memory only: replay reads it back from the frame's first row.
    retention_days: Option<u16>,
    row_count: usize,
    /// Inline while within `ExportQueuePayloadBudget`, or `OnDisk` when the
    /// heap cap is reached (reloaded lazily by `ExportWorker` from the WAL).
    payload: FramePayload,
    /// Trace context of the request that enqueued this frame, so the export
    /// batch can link back to it. In-memory only — deliberately not part of the
    /// WAL frame, because a frame replayed after a restart belongs to a trace
    /// that ended long ago. Replayed frames carry `None`.
    source_span: Option<SpanContext>,
    /// When this frame entered its lane's channel, for the `queue_max_age`
    /// bound. In-memory like `source_span`: a replayed frame's original commit
    /// time did not survive the restart, so replay stamps `Instant::now()` and a
    /// recovered backlog gets a full max-age window to export in rather than
    /// being shed on sight for having been written before the restart.
    enqueued_at: Instant,
}

impl QueuedFrame {
    fn payload_len(&self) -> usize {
        usize::try_from(self.queued_bytes).unwrap_or(usize::MAX)
    }
}

#[derive(Debug)]
struct EncodedFrame {
    routing_key: u64,
    org_id: String,
    signal: TelemetrySignal,
    destination: ExportDestination,
    datasource: String,
    /// What every row in `payload` is stamped with; `None` for unstamped rows.
    retention_days: Option<u16>,
    row_count: usize,
    payload: Bytes,
}

/// Grace period `run_segment_shipper` gives an in-flight S3 PUT on shutdown
/// before returning so `retire()` does not race it.
const SHIPPER_SHUTDOWN_SETTLE_TIMEOUT: Duration = Duration::from_secs(5);
/// Timeout `stop_background_workers` gives export and shipper tasks to exit
/// cleanly before aborting them; exceeds `SHIPPER_SHUTDOWN_SETTLE_TIMEOUT` so
/// the shipper's PUT grace and delete drain can finish.
const BACKGROUND_WORKER_JOIN_TIMEOUT: Duration = Duration::from_secs(8);

impl TelemetryPipeline {
    // `HttpClient` is the raw `reqwest::Client` in normal builds and the
    // hotpath-instrumented wrapper under `--features hotpath`; `impl Into<_>`
    // lets callers (and tests) keep handing in a plain `reqwest::Client`.
    pub async fn new(cfg: TinybirdConfig, http: impl Into<HttpClient>) -> Result<Self, String> {
        Self::new_with_clickhouse(cfg, http, None).await
    }

    pub async fn new_with_clickhouse(
        cfg: TinybirdConfig,
        http: impl Into<HttpClient>,
        clickhouse_targets: Option<Arc<dyn ClickHouseTargetProvider>>,
    ) -> Result<Self, String> {
        Self::new_with_clickhouse_validation(cfg, http, clickhouse_targets, true).await
    }

    pub async fn new_with_clickhouse_validation(
        cfg: TinybirdConfig,
        http: impl Into<HttpClient>,
        clickhouse_targets: Option<Arc<dyn ClickHouseTargetProvider>>,
        require_tinybird_credentials: bool,
    ) -> Result<Self, String> {
        Self::new_with_object_store(
            cfg,
            http,
            clickhouse_targets,
            require_tinybird_credentials,
            None,
        )
        .await
    }

    /// The full constructor. `segment_store` adds the durability tier: sealed
    /// segments are shipped to it as they close, and on startup this task claims
    /// and replays whatever a dead one left behind.
    pub async fn new_with_object_store(
        cfg: TinybirdConfig,
        http: impl Into<HttpClient>,
        clickhouse_targets: Option<Arc<dyn ClickHouseTargetProvider>>,
        require_tinybird_credentials: bool,
        segment_store: Option<Arc<WalSegmentStore>>,
    ) -> Result<Self, String> {
        Self::new_with_object_store_and_payload_budget(
            cfg,
            http,
            clickhouse_targets,
            require_tinybird_credentials,
            segment_store,
            DEFAULT_EXPORT_QUEUE_PAYLOAD_MAX_BYTES,
        )
        .await
    }

    async fn new_with_object_store_and_payload_budget(
        cfg: TinybirdConfig,
        http: impl Into<HttpClient>,
        clickhouse_targets: Option<Arc<dyn ClickHouseTargetProvider>>,
        require_tinybird_credentials: bool,
        segment_store: Option<Arc<WalSegmentStore>>,
        export_queue_payload_max_bytes: u64,
    ) -> Result<Self, String> {
        let http: HttpClient = http.into();
        // A second client, for tenant-controlled destinations only.
        //
        // The shared one carries reqwest's default redirect policy, which is
        // right for Tinybird and R2 but not for a BYO-ClickHouse endpoint: that
        // URL is org-configured, and the API validates it when it is saved, not
        // when it is used. A target that passes validation and then answers an
        // export with `307 Location: http://169.254.169.254/` had the whole
        // batch — and the request — follow it into the internal network.
        // Refusing redirects outright is the fix; a ClickHouse endpoint has no
        // legitimate reason to bounce an INSERT somewhere else.
        // Its resolver also refuses names that resolve to non-public addresses,
        // so a name validated at save time cannot later be rebound inward,
        // unless the deployment opted into private ClickHouse endpoints.
        let resolver =
            (!cfg.clickhouse_allow_private_endpoints).then(outbound::PublicOnlyResolver::system);
        let clickhouse_http: HttpClient = outbound::tenant_client_builder(resolver)
            .pool_max_idle_per_host(64)
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| format!("ClickHouse export HTTP client init: {error}"))?
            .into();
        cfg.validate_for_pipeline(require_tinybird_credentials)?;
        std::fs::create_dir_all(&cfg.queue_dir)
            .map_err(|error| format!("create ingest WAL dir: {error}"))?;
        let cfg = Arc::new(cfg);
        let wal = Arc::new(ShardedWal::open(&cfg)?);
        // Relocate any single-file-per-shard WAL left by a pre-lanes binary into
        // the new per-destination lanes before workers start draining them.
        wal.migrate_legacy_files(&cfg).await;
        // Relocated frames land in the active segment, which replay skips.
        wal.seal_all_async().await;
        if let Some(store) = &segment_store {
            // Started before orphan recovery so long recoveries keep the owner
            // heartbeat fresh and never trip the upload fence mid-reship.
            tokio::spawn(run_owner_heartbeat(
                Arc::clone(store),
                cfg.wal_store_heartbeat_interval,
            ));
            wal.recover_orphans(&cfg, store).await;
            // Attached after recovery so the shipper starts from a settled set
            // of segments, and before any request is accepted so no lane ever
            // seals a segment the shipper cannot see.
            wal.attach_object_store(store);
        }
        let org_queue_bytes = Arc::new(DashMap::new());
        let export_queue_payload_budget =
            Arc::new(ExportQueuePayloadBudget::new(export_queue_payload_max_bytes));
        let clickhouse_breakers = Arc::new(ClickHouseBreakerRegistry::new(cfg.clickhouse_breaker));
        let num_lanes = cfg.wal_shards * LANES_PER_SHARD;
        let mut lane_senders = Vec::with_capacity(num_lanes);
        let mut lane_replaying = Vec::with_capacity(num_lanes);
        let mut worker_handles = Vec::with_capacity(num_lanes);

        for shard in 0..cfg.wal_shards {
            for destination in ExportDestination::ALL {
                // Deliberately not `hotpath::channel!`-wrapped: commit_frames
                // relies on `try_reserve_owned` permits (reserve before the WAL
                // append), which the profiler's Sender wrapper does not expose.
                let (sender, receiver) = mpsc::channel(cfg.queue_channel_capacity);
                debug_assert_eq!(lane_senders.len(), lane_index(shard, destination));
                lane_senders.push(sender);
                lane_replaying.push(Arc::new(AtomicBool::new(false)));
                let worker = ExportWorker {
                    lane: lane_index(shard, destination),
                    shard,
                    destination,
                    cfg: Arc::clone(&cfg),
                    wal: Arc::clone(&wal),
                    org_queue_bytes: Arc::clone(&org_queue_bytes),
                    clickhouse_breakers: Arc::clone(&clickhouse_breakers),
                    clickhouse_targets: clickhouse_targets.clone(),
                    http: http.clone(),
                    clickhouse_http: clickhouse_http.clone(),
                    receiver,
                    shutdown: wal.subscribe_shutdown(),
                    #[cfg(test)]
                    fail_gzip: false,
                };
                worker_handles.push(tokio::spawn(worker.run()));
            }
        }

        let pipeline = Self {
            inner: Arc::new(PipelineInner {
                cfg,
                wal,
                lane_senders,
                lane_replaying,
                org_queue_bytes,
                export_queue_payload_budget,
                worker_handles: tokio::sync::Mutex::new(worker_handles),
            }),
        };
        pipeline.replay_committed_frames().await?;
        Ok(pipeline)
    }

    /// Seal and ship every segment the lanes still owe, and stop advertising
    /// this task as alive.
    ///
    /// Shutdown calls this once the drain has done what it can: whatever did not
    /// export is now in the object store under a retired owner, which the next
    /// task to boot claims without waiting out the staleness window. A clean
    /// drain ships nothing. Returns the bytes shipped.
    pub async fn flush_wal_to_object_store(&self) -> u64 {
        self.stop_background_workers().await;
        let shipped = self.inner.wal.flush_to_object_store().await;
        if let Some(store) = self.inner.wal.store.get() {
            if let Err(error) = store.retire().await {
                warn!(error = %error, "Failed to retire the WAL owner heartbeat");
            }
        }
        shipped
    }

    async fn stop_background_workers(&self) {
        self.inner.wal.signal_shutdown();
        let mut handles = {
            let mut workers = self.inner.worker_handles.lock().await;
            std::mem::take(&mut *workers)
        };
        handles.extend(self.inner.wal.take_shipper_handles());
        if handles.is_empty() {
            return;
        }
        let abort_handles: Vec<_> = handles
            .iter()
            .map(tokio::task::JoinHandle::abort_handle)
            .collect();
        if tokio::time::timeout(
            BACKGROUND_WORKER_JOIN_TIMEOUT,
            futures_util::future::join_all(handles),
        )
        .await
        .is_err()
        {
            for handle in abort_handles {
                handle.abort();
            }
        }
    }

    /// Bytes committed to the primary WAL lanes and not yet exported.
    pub fn wal_backlog_bytes(&self) -> u64 {
        self.inner.wal.backlog_bytes()
    }

    /// Wait for the primary lanes to export everything they hold, up to
    /// `deadline`. The export workers run until process exit, so this only
    /// watches the backlog shrink; it returns the bytes still unexported
    /// (0 means the WAL drained clean).
    pub async fn drain_wal(&self, deadline: Duration) -> u64 {
        let started = Instant::now();
        loop {
            let backlog = self.wal_backlog_bytes();
            if backlog == 0 || started.elapsed() >= deadline {
                return backlog;
            }
            sleep(Duration::from_millis(250)).await;
        }
    }

    /// Tests and benches only: skips the request memory budget the gateway admits on.
    #[doc(hidden)]
    pub async fn accept_traces(
        &self,
        org_id: &str,
        request: &ExportTraceServiceRequest,
        sampling_policy: &SamplingPolicy,
        attribute_mappings: &[AttributeMappingRule],
    ) -> Result<AcceptStats, PipelineError> {
        self.accept_traces_to(
            org_id,
            request,
            sampling_policy,
            attribute_mappings,
            ExportDestination::Tinybird,
        )
        .await
    }

    /// Tests and benches only: skips the request memory budget the gateway admits on.
    #[doc(hidden)]
    pub async fn accept_traces_to(
        &self,
        org_id: &str,
        request: &ExportTraceServiceRequest,
        sampling_policy: &SamplingPolicy,
        attribute_mappings: &[AttributeMappingRule],
        destination: ExportDestination,
    ) -> Result<AcceptStats, PipelineError> {
        let source = RowSource::Traces {
            request,
            policy: sampling_policy,
            mappings: attribute_mappings,
        };
        self.accept_rows(org_id, source, destination).await
    }

    /// Tests and benches only: skips the request memory budget the gateway admits on.
    #[doc(hidden)]
    pub async fn accept_logs(
        &self,
        org_id: &str,
        request: &ExportLogsServiceRequest,
    ) -> Result<AcceptStats, PipelineError> {
        self.accept_logs_to(org_id, request, ExportDestination::Tinybird)
            .await
    }

    /// Tests and benches only: skips the request memory budget the gateway admits on.
    #[doc(hidden)]
    pub async fn accept_logs_to(
        &self,
        org_id: &str,
        request: &ExportLogsServiceRequest,
        destination: ExportDestination,
    ) -> Result<AcceptStats, PipelineError> {
        self.accept_rows(org_id, RowSource::Logs(request), destination)
            .await
    }

    /// Tests and benches only: skips the request memory budget the gateway admits on.
    #[doc(hidden)]
    pub async fn accept_metrics(
        &self,
        org_id: &str,
        request: &ExportMetricsServiceRequest,
    ) -> Result<AcceptStats, PipelineError> {
        self.accept_metrics_to(org_id, request, ExportDestination::Tinybird)
            .await
    }

    /// Tests and benches only: skips the request memory budget the gateway admits on.
    #[doc(hidden)]
    pub async fn accept_metrics_to(
        &self,
        org_id: &str,
        request: &ExportMetricsServiceRequest,
        destination: ExportDestination,
    ) -> Result<AcceptStats, PipelineError> {
        self.accept_rows(org_id, RowSource::Metrics(request), destination)
            .await
    }

    /// Every piece of the request, in order, outside the memory budget the gateway
    /// admits on; for tests and benches only.
    #[doc(hidden)]
    pub async fn accept_rows(
        &self,
        org_id: &str,
        source: RowSource<'_>,
        destination: ExportDestination,
    ) -> Result<AcceptStats, PipelineError> {
        let plan = source.plan(org_id, row_budget::ROW_PIECE_BYTES);
        self.accept_planned(org_id, source, destination, &plan)
            .await
            .map_err(|failure| failure.error)
    }

    /// Every piece of `plan`, in order, each written to the WAL before the next is
    /// built. The whole plan's queue room is reserved first, so a full queue, lane or
    /// org cap refuses the request before anything is written.
    pub async fn accept_planned(
        &self,
        org_id: &str,
        source: RowSource<'_>,
        destination: ExportDestination,
        plan: &RowPlan,
    ) -> Result<AcceptStats, PlannedFailure> {
        let mut grant = self
            .reserve_plan(org_id, source.signal(), destination, plan)
            .map_err(|error| PlannedFailure {
                error,
                pieces_written: 0,
                frames_written: 0,
            })?;
        let mut progress = PieceProgress::new(
            source.signal_path(),
            plan.pieces.len(),
            Arc::clone(&grant.frames_written),
        );
        let mut stats = AcceptStats::default();
        for piece in &plan.pieces {
            let piece_stats = self
                .accept_piece(org_id, source, destination, plan, piece, &mut grant)
                .await
                .map_err(|error| progress.failed(error))?;
            progress.written += 1;
            stats.add(&piece_stats);
        }
        progress.finished();
        Ok(stats)
    }

    /// Reserves everything `plan`'s pieces will queue before the first is built:
    /// the org's queue bytes, room under the WAL lane cap and a channel slot per
    /// frame. A plan that could never fit is `TooLarge`; one that does not fit now
    /// is the retryable error the per-frame check would have given.
    fn reserve_plan(
        &self,
        org_id: &str,
        signal: TelemetrySignal,
        destination: ExportDestination,
        plan: &RowPlan,
    ) -> Result<PlanGrant, PipelineError> {
        let frames: usize = plan
            .pieces
            .iter()
            .map(|piece| {
                piece
                    .estimate
                    .payload_bytes
                    .iter()
                    .filter(|bytes| **bytes > 0)
                    .count()
            })
            .sum();
        let reserve = PlanReserve {
            routing_key: plan.routing_key,
            frames,
            row_bytes: plan.total.row_bytes(),
            longest_datasource: self.inner.cfg.datasources.longest(),
        };
        self.reserve_frames(org_id, signal, destination, &reserve)
    }

    /// Reserves `reserve`'s frames on one lane before the first is written; see
    /// `reserve_plan`.
    fn reserve_frames(
        &self,
        org_id: &str,
        signal: TelemetrySignal,
        destination: ExportDestination,
        reserve: &PlanReserve,
    ) -> Result<PlanGrant, PipelineError> {
        let cfg = &self.inner.cfg;
        let PlanReserve {
            routing_key,
            frames,
            row_bytes,
            longest_datasource,
        } = *reserve;
        #[expect(
            clippy::cast_possible_truncation,
            reason = "routing_key is a hash; commit_frames routes it the same way"
        )]
        let shard = (routing_key as usize) % cfg.wal_shards;
        let lane = lane_index(shard, destination);
        let wal_lane = self
            .inner
            .wal
            .lane(lane)
            .map_err(PipelineError::QueueUnavailable)?;
        let head_bytes = (WAL_V3_HEADER_LEN + org_id.len() + longest_datasource) as u64;
        let wal_bytes = row_bytes.saturating_add((frames as u64).saturating_mul(head_bytes));
        let never_fits = if row_bytes > cfg.org_queue_max_bytes {
            Some(format!(
                "rows of {row_bytes} bytes exceed the org queue limit of {} bytes",
                cfg.org_queue_max_bytes
            ))
        } else if wal_bytes > wal_lane.max_bytes {
            Some(format!(
                "rows of {wal_bytes} bytes exceed the WAL lane limit of {} bytes",
                wal_lane.max_bytes
            ))
        } else if frames > cfg.queue_channel_capacity {
            Some(format!(
                "{frames} frames exceed the lane channel capacity of {}",
                cfg.queue_channel_capacity
            ))
        } else {
            None
        };
        if let Some(detail) = never_fits {
            return Err(PipelineError::TooLarge(detail));
        }
        if self.inner.lane_replaying[lane].load(Ordering::Acquire) {
            metrics::backpressure_shed(org_id, destination.as_str(), signal.as_str());
            return Err(PipelineError::Backpressure(
                "Telemetry WAL replay in progress",
            ));
        }

        self.reserve_org_queue_bytes(org_id, row_bytes)?;
        let org = OrgBytesReservation {
            counters: Arc::clone(&self.inner.org_queue_bytes),
            org_id: org_id.to_owned(),
            bytes: row_bytes,
            committed: false,
        };
        let mut permits = Vec::with_capacity(frames);
        for _ in 0..frames {
            let Ok(permit) = self.inner.lane_senders[lane].clone().try_reserve_owned() else {
                metrics::backpressure_shed(org_id, destination.as_str(), signal.as_str());
                return Err(PipelineError::Backpressure("Telemetry queue is full"));
            };
            permits.push(permit);
        }
        if !wal_lane.try_reserve(wal_bytes) {
            metrics::wal_shard_full(shard, destination.as_str());
            return Err(PipelineError::QueueUnavailable(
                "Telemetry WAL lane is full".to_owned(),
            ));
        }
        Ok(PlanGrant {
            lane,
            org,
            wal_lane,
            wal_bytes,
            permits,
            frames_written: Arc::new(AtomicUsize::new(0)),
        })
    }

    /// Builds one piece of `plan`'s rows into buffers sized from its estimate and
    /// commits them from `grant`. `plan` is `source.plan` of the same org.
    #[hotpath::measure]
    async fn accept_piece(
        &self,
        org_id: &str,
        source: RowSource<'_>,
        destination: ExportDestination,
        plan: &RowPlan,
        piece: &RowPiece,
        grant: &mut PlanGrant,
    ) -> Result<AcceptStats, PipelineError> {
        let (frames, stats) = {
            let span = encode_rows_internal_span(source.signal_path());
            let _guard = span.enter();
            let (frames, stats) =
                source.encode(&self.inner.cfg.datasources, org_id, plan, piece)?;
            record_encode_stats(&span, &frames, &stats, &piece.estimate);
            (frames, stats)
        };
        self.commit_frames(frames, destination, Some(grant)).await?;
        Ok(stats)
    }

    /// Accept pre-serialized NDJSON rows for an arbitrary datasource. Used by
    /// the session-replay ingest path, whose rows are built directly by the
    /// gateway (not derived from OTLP). Routes by org so a session's metadata
    /// and chunk-index rows land on the same shard in order. `retention_days` is
    /// what the caller stamped on every row, `None` for rows that carry no stamp.
    #[hotpath::measure]
    pub async fn accept_rows_to(
        &self,
        org_id: &str,
        datasource: String,
        rows: Vec<Vec<u8>>,
        signal: TelemetrySignal,
        destination: ExportDestination,
        retention_days: Option<u16>,
    ) -> Result<AcceptStats, PipelineError> {
        let stats = AcceptStats {
            rows: rows.len(),
            dropped: 0,
        };
        let stamp = FrameStamp {
            signal,
            retention_days,
        };
        let frames = rows_to_frames(org_id, hash64(org_id), stamp, datasource, &rows);
        // The rows are copied into the frame payload above; free them before the
        // WAL append rather than holding both across the await.
        drop(rows);
        self.commit_frames(frames, destination, None).await?;
        Ok(stats)
    }

    /// Accept pre-serialized NDJSON rows too many for one export batch: each of
    /// `batches` is a frame, and they commit through one `commit_frames` call like
    /// the frames of an OTLP request, with the same outcome when one is refused.
    /// `retention_days` is what the caller stamped on every row.
    #[hotpath::measure]
    pub async fn accept_row_batches_to(
        &self,
        org_id: &str,
        datasource: &str,
        batches: Vec<Vec<Vec<u8>>>,
        signal: TelemetrySignal,
        destination: ExportDestination,
        retention_days: Option<u16>,
    ) -> Result<AcceptStats, RowBatchesError> {
        let routing_key = hash64(org_id);
        let stamp = FrameStamp {
            signal,
            retention_days,
        };
        let mut frames = Vec::with_capacity(batches.len());
        // Each batch is freed once its frame holds a copy, not held across the commit.
        for rows in batches {
            frames.extend(rows_to_frames(
                org_id,
                routing_key,
                stamp,
                datasource.to_owned(),
                &rows,
            ));
        }
        let frame_rows: Vec<usize> = frames.iter().map(|frame| frame.row_count).collect();
        let stats = AcceptStats {
            rows: frame_rows.iter().sum(),
            dropped: 0,
        };
        // Reserved whole first, like a planned request: a full queue, lane or org cap
        // refuses the export before any frame is written, so a retry stores nothing twice.
        let reserve = PlanReserve {
            routing_key,
            frames: frames.len(),
            row_bytes: frames.iter().map(|frame| frame.payload.len() as u64).sum(),
            longest_datasource: datasource.len(),
        };
        let mut grant = self
            .reserve_frames(org_id, signal, destination, &reserve)
            .map_err(|error| RowBatchesError {
                error,
                committed_rows: 0,
            })?;
        self.commit_frames(frames, destination, Some(&mut grant))
            .await
            .map_err(|refused| RowBatchesError {
                committed_rows: frame_rows.iter().take(refused.frames_committed).sum(),
                error: refused.error,
            })?;
        Ok(stats)
    }

    #[hotpath::measure]
    async fn commit_frames(
        &self,
        frames: Vec<EncodedFrame>,
        destination: ExportDestination,
        mut grant: Option<&mut PlanGrant>,
    ) -> Result<(), CommitError> {
        if frames.is_empty() {
            return Ok(());
        }

        let span = wal_commit_internal_span(destination.as_str());
        let span_handle = span.clone();
        let frame_count = frames.len();
        let mut committed_bytes = 0u64;
        let mut frames_committed = 0usize;
        let mut batch_frames = 0u64;
        let mut lock_wait = Duration::ZERO;
        let mut sync_wait = Duration::ZERO;
        // Captured before entering the WAL span so the link points at the
        // request's server span, not at `ingest.wal_commit` itself. An unsampled
        // context would produce a link to a span that was never exported.
        let source_span = tracing::Span::current()
            .context()
            .span()
            .span_context()
            .clone();
        let source_span = source_span.is_sampled().then_some(source_span);

        let result = async {
            for mut frame in frames {
                frame.destination = destination;
                #[expect(
                    clippy::cast_possible_truncation,
                    reason = "routing_key is a hash; a truncated hash still spreads uniformly across shards"
                )]
                let shard = (frame.routing_key as usize) % self.inner.cfg.wal_shards;
                // Route to the destination's own lane so a stalled ClickHouse export
                // cannot fill the Tinybird channel for the same shard (and vice versa).
                let lane = lane_index(shard, destination);
                if self.inner.lane_replaying[lane].load(Ordering::Acquire) {
                    metrics::backpressure_shed(
                        &frame.org_id,
                        frame.destination.as_str(),
                        frame.signal.as_str(),
                    );
                    record_failing_frame(shard, lane, &frame.datasource);
                    return Err(PipelineError::Backpressure(
                        "Telemetry WAL replay in progress",
                    ));
                }
                // A planned request's frames draw on what it reserved up front.
                let mut grant = grant.as_deref_mut().filter(|grant| grant.lane == lane);
                let granted = grant.as_mut().and_then(|grant| grant.permits.pop());
                let sender = self.inner.lane_senders[lane].clone();
                let Some(permit) = granted.or_else(|| sender.try_reserve_owned().ok()) else {
                    metrics::backpressure_shed(
                        &frame.org_id,
                        frame.destination.as_str(),
                        frame.signal.as_str(),
                    );
                    // Which lane is full is the whole question when debugging
                    // a 429: a stalled BYO-ClickHouse target backs up only its
                    // own lane, and this is what shows that.
                    record_failing_frame(shard, lane, &frame.datasource);
                    return Err(PipelineError::Backpressure("Telemetry queue is full"));
                };
                let queued_bytes = frame.payload.len() as u64;
                // The delivery owns the reservation: it commits when the frame
                // reaches the lane, and dropping it instead (a failed encode, or a
                // refused or failed append) releases it.
                let reservation = self
                    .frame_org_bytes(&frame, grant.as_deref_mut())
                    .inspect_err(|_| record_failing_frame(shard, lane, &frame.datasource))?;
                let datasource = frame.datasource.clone();
                let head = wal_frame_head(&frame).map_err(|error| {
                    record_failing_frame(shard, lane, &datasource);
                    PipelineError::QueueUnavailable(error)
                })?;
                let added = (head.len() + frame.payload.len()) as u64;
                // Room the plan reserved under the lane cap is already counted there,
                // and moves into the append so a dropped request cannot return it early.
                let hold = grant.as_deref_mut().map(|grant| grant.hold_frame(added));
                let reserved = hold.as_ref().is_some_and(|hold| hold.wal_bytes > 0);
                // The append writes the rows from the frame's own buffer.
                let payload = frame.payload.clone();
                let deliver = queued_delivery(
                    frame,
                    shard,
                    permit,
                    reservation,
                    source_span.clone(),
                    hold,
                    Arc::clone(&self.inner.export_queue_payload_budget),
                );
                let appended = self
                    .inner
                    .wal
                    .append_delivering(lane, head, payload, !reserved, deliver)
                    .await;
                let appended = appended.map_err(|error| {
                    record_failing_frame(shard, lane, &datasource);
                    PipelineError::QueueUnavailable(error)
                })?;
                committed_bytes += queued_bytes;
                frames_committed += 1;
                batch_frames = batch_frames.max(appended.batch_frames);
                lock_wait += appended.lock_wait;
                sync_wait += appended.sync_wait;
            }

            Ok(())
        }
        .instrument(span)
        .await;

        span_handle.record("maple.ingest.frame_count", frame_count);
        span_handle.record("maple.ingest.frames_committed", frames_committed);
        span_handle.record("maple.ingest.queued_bytes", committed_bytes);
        if frames_committed > 0 {
            span_handle.record("maple.ingest.wal_batch_frames", batch_frames);
            span_handle.record(
                "maple.ingest.wal_lock_wait_ms",
                lock_wait.as_secs_f64() * 1e3,
            );
            span_handle.record(
                "maple.ingest.wal_sync_wait_ms",
                sync_wait.as_secs_f64() * 1e3,
            );
        }
        if let Err(error) = &result {
            record_stage_error(
                &span_handle,
                error.kind(),
                &error.to_string(),
                error.is_server_fault(),
            );
        }
        result.map_err(|error| CommitError {
            error,
            frames_committed,
        })
    }

    /// `frame`'s org queue bytes, taken from `grant` where it reserved them.
    fn frame_org_bytes(
        &self,
        frame: &EncodedFrame,
        grant: Option<&mut PlanGrant>,
    ) -> Result<OrgBytesReservation, PipelineError> {
        let bytes = frame.payload.len() as u64;
        let mut reservation = OrgBytesReservation {
            counters: Arc::clone(&self.inner.org_queue_bytes),
            org_id: frame.org_id.clone(),
            bytes: grant.map_or(0, |grant| grant.org.split(bytes)),
            committed: false,
        };
        // Dropped on a refusal, which returns the granted part too.
        self.reserve_org_queue_bytes(&frame.org_id, bytes - reservation.bytes)?;
        reservation.bytes = bytes;
        Ok(reservation)
    }

    fn reserve_org_queue_bytes(&self, org_id: &str, bytes: u64) -> Result<(), PipelineError> {
        self.reserve_org_bytes_in(&self.inner.org_queue_bytes, org_id, bytes)
    }

    fn reserve_org_bytes_in(
        &self,
        counters: &Arc<DashMap<String, Arc<AtomicU64>>>,
        org_id: &str,
        bytes: u64,
    ) -> Result<(), PipelineError> {
        if org_id.is_empty() || bytes == 0 {
            return Ok(());
        }

        let counter = counters
            .entry(org_id.to_owned())
            .or_insert_with(|| Arc::new(AtomicU64::new(0)))
            .clone();
        loop {
            let current = counter.load(Ordering::Relaxed);
            if current.saturating_add(bytes) > self.inner.cfg.org_queue_max_bytes {
                metrics::org_throttled(org_id, "queue_bytes");
                // Recorded on `ingest.wal_commit`: how far over the cap this org
                // actually was, so a throttle can be told apart from a cap that
                // is simply set too low.
                let span = tracing::Span::current();
                span.record("maple.ingest.org_queue_bytes", current);
                span.record(
                    "maple.ingest.org_queue_limit_bytes",
                    self.inner.cfg.org_queue_max_bytes,
                );
                return Err(PipelineError::Throttled(
                    "Telemetry org queue byte limit exceeded",
                ));
            }
            if counter
                .compare_exchange(
                    current,
                    current + bytes,
                    Ordering::AcqRel,
                    Ordering::Relaxed,
                )
                .is_ok()
            {
                metrics::org_queue_bytes(org_id, current + bytes);
                return Ok(());
            }
        }
    }

    #[hotpath::measure]
    async fn replay_committed_frames(&self) -> Result<(), String> {
        let lanes = (0..self.inner.lane_senders.len()).map(|lane| self.replay_lane_on_boot(lane));
        if let Err(error) = futures_util::future::try_join_all(lanes).await {
            self.stop_background_workers().await;
            return Err(error);
        }
        Ok(())
    }

    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: the branches are the recovery cases, and each needs the others' \
                  context to be readable"
    )]
    async fn replay_lane_on_boot(&self, lane: usize) -> Result<(), String> {
        let (cursor, segments) = match self.inner.wal.replay_segments(lane).await {
            Ok(plan) => plan,
            Err(error) => {
                error!(lane, error = %error, "Failed to list ingest WAL replay segments");
                return Err(error);
            }
        };
        let active_seq = self
            .inner
            .wal
            .lanes
            .get(lane)
            .map_or(0, |lane_ref| lane_ref.active_seq.load(Ordering::Acquire));
        let mut total_replayed = 0usize;
        let mut seg_iter = segments.into_iter();
        while let Some(seq) = seg_iter.next() {
            let start_offset = if seq == cursor.seq { cursor.offset } else { 0 };
            let frames = match self
                .inner
                .wal
                .replay_segment(
                    lane,
                    seq,
                    start_offset,
                    Some(Arc::clone(&self.inner.export_queue_payload_budget)),
                )
                .await
            {
                Ok(frames) => frames,
                Err(error) => {
                    error!(
                        lane,
                        segment = seq,
                        error = %error,
                        "Failed to replay ingest WAL segment; refusing to open lane with skipped backlog"
                    );
                    return Err(error);
                }
            };
            if frames.is_empty() {
                if seq < active_seq {
                    if let Err(error) = self
                        .inner
                        .wal
                        .reclaim_empty_replayed(lane, seq, start_offset)
                        .await
                    {
                        warn!(
                            lane,
                            segment = seq,
                            %error,
                            "Failed to advance WAL cursor past empty replayed segment"
                        );
                    }
                }
                continue;
            }
            let mut frame_iter = frames.into_iter();
            while let Some(frame) = frame_iter.next() {
                match self.inner.lane_senders[lane].try_reserve() {
                    Ok(permit) => {
                        add_org_queue_bytes(
                            &self.inner.org_queue_bytes,
                            &frame.org_id,
                            frame.queued_bytes,
                        );
                        permit.send(frame);
                        total_replayed += 1;
                    }
                    Err(mpsc::error::TrySendError::Full(())) => {
                        // The lane has more committed frames than its channel
                        // holds: stream the rest in a background task so boot
                        // never deadlocks or blocks `/ready`.
                        let remaining_frames: Vec<QueuedFrame> =
                            std::iter::once(frame).chain(frame_iter).collect();
                        let remaining_segments: Vec<u64> = seg_iter.collect();
                        self.spawn_background_replay(
                            lane,
                            active_seq,
                            cursor,
                            remaining_frames,
                            remaining_segments,
                            total_replayed,
                        )
                        .await;
                        return Ok(());
                    }
                    Err(mpsc::error::TrySendError::Closed(())) => {
                        error!(lane, "Ingest WAL replay worker stopped");
                        return Ok(());
                    }
                }
            }
        }
        if total_replayed > 0 {
            info!(
                lane,
                frames = total_replayed,
                "Replaying committed ingest WAL frames"
            );
        }
        Ok(())
    }

    async fn spawn_background_replay(
        &self,
        lane: usize,
        active_seq: u64,
        cursor: SegmentCursor,
        remaining_frames: Vec<QueuedFrame>,
        remaining_segments: Vec<u64>,
        total_replayed: usize,
    ) {
        let replaying = Arc::clone(&self.inner.lane_replaying[lane]);
        replaying.store(true, Ordering::Release);
        let background = BackgroundReplay {
            lane,
            active_seq,
            cursor,
            remaining_frames,
            remaining_segments,
            wal: Arc::clone(&self.inner.wal),
            sender: self.inner.lane_senders[lane].clone(),
            org_queue_bytes: Arc::clone(&self.inner.org_queue_bytes),
            payload_budget: Arc::clone(&self.inner.export_queue_payload_budget),
            total_replayed,
            replaying,
            shutdown: self.inner.wal.subscribe_shutdown(),
        };
        let span = wal_replay_internal_span(lane);
        let handle = tokio::spawn(background.run().instrument(span));
        self.inner.worker_handles.lock().await.push(handle);
    }
}

struct ReplayFlagGuard(Arc<AtomicBool>);

impl Drop for ReplayFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct BackgroundReplay {
    lane: usize,
    active_seq: u64,
    cursor: SegmentCursor,
    remaining_frames: Vec<QueuedFrame>,
    remaining_segments: Vec<u64>,
    wal: Arc<ShardedWal>,
    sender: mpsc::Sender<QueuedFrame>,
    org_queue_bytes: Arc<DashMap<String, Arc<AtomicU64>>>,
    payload_budget: Arc<ExportQueuePayloadBudget>,
    total_replayed: usize,
    replaying: Arc<AtomicBool>,
    shutdown: watch::Receiver<bool>,
}

impl BackgroundReplay {
    async fn run(mut self) {
        let _guard = ReplayFlagGuard(Arc::clone(&self.replaying));
        let remaining_frames = std::mem::take(&mut self.remaining_frames);
        for frame in remaining_frames {
            if !self.send_frame(frame).await {
                return;
            }
        }
        let remaining_segments = std::mem::take(&mut self.remaining_segments);
        for seq in remaining_segments {
            if *self.shutdown.borrow() {
                return;
            }
            let start_offset = if seq == self.cursor.seq {
                self.cursor.offset
            } else {
                0
            };
            let frames = match self
                .wal
                .replay_segment(
                    self.lane,
                    seq,
                    start_offset,
                    Some(Arc::clone(&self.payload_budget)),
                )
                .await
            {
                Ok(frames) => frames,
                Err(error) => {
                    record_stage_error(&tracing::Span::current(), "wal_replay", &error, true);
                    error!(
                        lane = self.lane,
                        segment = seq,
                        error = %error,
                        "Failed to replay ingest WAL segment in background"
                    );
                    break;
                }
            };
            if frames.is_empty() {
                if seq < self.active_seq {
                    if let Err(error) = self
                        .wal
                        .reclaim_empty_replayed(self.lane, seq, start_offset)
                        .await
                    {
                        warn!(
                            lane = self.lane,
                            segment = seq,
                            %error,
                            "Failed to advance WAL cursor past empty replayed segment"
                        );
                    }
                }
                continue;
            }
            for frame in frames {
                if !self.send_frame(frame).await {
                    return;
                }
            }
        }
        tracing::Span::current().record("maple.ingest.replayed_frames", self.total_replayed);
        if self.total_replayed > 0 {
            info!(
                lane = self.lane,
                frames = self.total_replayed,
                "Replaying committed ingest WAL frames"
            );
        }
    }

    async fn send_frame(&mut self, frame: QueuedFrame) -> bool {
        let permit = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut self.shutdown) => return false,
            reserved = self.sender.reserve() => match reserved {
                Ok(permit) => permit,
                Err(_) => {
                    error!(lane = self.lane, "Ingest WAL replay worker stopped");
                    return false;
                }
            },
        };
        add_org_queue_bytes(&self.org_queue_bytes, &frame.org_id, frame.queued_bytes);
        permit.send(frame);
        self.total_replayed += 1;
        true
    }
}

struct ShardedWal {
    /// One segment directory per lane (`shard × destination`), indexed by
    /// `lane_index`.
    lanes: Vec<Arc<WalLane>>,
    /// The durability tier, when one is configured. Set once during startup,
    /// before any traffic is accepted.
    store: OnceLock<Arc<WalSegmentStore>>,
    /// Shutdown signal observed by export and shipper workers before S3
    /// flush/retire.
    shutdown: watch::Sender<bool>,
    /// Spawned segment shipper tasks, joined on shutdown before S3 retirement.
    shipper_handles: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

/// Shipper tasks. Lanes are assigned `lane % SEGMENT_SHIPPER_WORKERS`, so one
/// lane's events stay ordered — a segment can never be deleted from the bucket
/// by an event that overtakes its own upload — while different lanes still ship
/// concurrently.
const SEGMENT_SHIPPER_WORKERS: usize = 4;

/// Events one shipper task will hold before it starts dropping them. Generous:
/// the alternative to a drop is stalling an append on S3.
const SEGMENT_SHIPPER_QUEUE: usize = 1024;

/// One lane's log: a directory of sealed segments plus the single segment
/// appends currently land in.
///
/// Appends and exports touch disjoint segments, so they take different locks
/// and an export can never stall a commit. That is the point of the layout: the
/// file-per-lane WAL it replaces reclaimed space by rewriting the lane's tail
/// *while holding the append mutex*, which is what made `wal_commit` p95 swing
/// between 145ms and 998ms against a flat 3ms p50.
struct WalLane {
    shard: usize,
    destination: ExportDestination,
    /// This lane's index, and the `shard-NNN-<destination>` name its segments
    /// are stored under — the object key has to survive the task that wrote it,
    /// so it cannot be a process-local index.
    index: usize,
    lane_key: String,
    dir: PathBuf,
    cursor_path: PathBuf,
    max_bytes: u64,
    /// Size at which the active segment is sealed.
    segment_max_bytes: u64,
    /// Segment the appender is writing to. Stored with `Release` under
    /// `append`, so a thread that reads a newer sequence with `Acquire` also
    /// sees the sealed segment at its final length.
    active_seq: AtomicU64,
    /// Bytes held by every segment on disk, the exported prefix included. Drives
    /// the lane cap and the `wal_shard_bytes` gauge.
    live_bytes: AtomicU64,
    /// Bytes requests have reserved for frames not yet appended (`PlanGrant`); the
    /// cap counts them so a planned request is never refused part way through.
    reserved_bytes: AtomicU64,
    /// Cumulative bytes handed to export and marked exported since this lane
    /// was opened. Their difference is the backlog, and it stays exact across
    /// rotation and deletion, which nothing derived from file sizes does.
    committed_bytes: AtomicU64,
    exported_bytes: AtomicU64,
    append: Mutex<LaneAppend>,
    /// Signalled whenever a sync finishes, so waiters re-check their batch.
    synced: Condvar,
    export: Mutex<LaneExport>,
    /// Set once, if a durability tier is configured, before any traffic is
    /// accepted. Segments are announced to it as they seal and as they are
    /// unlinked.
    shipper: OnceLock<mpsc::Sender<SegmentEvent>>,
    /// Makes written bytes durable. `File::sync_data` outside the WAL benchmark,
    /// which injects a device with a fixed fsync latency.
    sync: WalSync,
    /// Segments holding a partial write that could not be cut off, by sequence: where
    /// their frames end. A cursor there has consumed the segment, stray bytes and all.
    torn_ends: Mutex<BTreeMap<u64, u64>>,
    /// Non-zero: the next frame write stops after this many bytes and fails, as
    /// a full or failing disk would.
    #[cfg(test)]
    torn_write_after: AtomicU64,
    /// Set: discarding a partial write fails too.
    #[cfg(test)]
    fail_truncate: AtomicBool,
}

/// How a lane makes its written bytes durable.
#[doc(hidden)]
pub type WalSync = Arc<dyn Fn(&File) -> std::io::Result<()> + Send + Sync>;

fn sync_data_wal() -> WalSync {
    Arc::new(File::sync_data)
}

/// Cleared when the append's caller is dropped, so an append that has not
/// written to disk yet can abort before touching the segment file.
struct WaitingCaller(Arc<AtomicBool>);

impl WaitingCaller {
    fn new() -> (Self, Arc<AtomicBool>) {
        let waiting = Arc::new(AtomicBool::new(true));
        (Self(Arc::clone(&waiting)), waiting)
    }
}

impl Drop for WaitingCaller {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// What `reserve_frames` reserves: `frames` frames on `routing_key`'s lane holding
/// `row_bytes` of rows, each headed by a datasource name of at most
/// `longest_datasource` bytes.
#[derive(Clone, Copy)]
struct PlanReserve {
    routing_key: u64,
    frames: usize,
    row_bytes: u64,
    longest_datasource: usize,
}

/// What a request reserved for its whole plan before its first piece: the org's
/// queue bytes, room under its WAL lane's cap and a channel slot per frame. Its
/// pieces draw on it, and dropping it returns what they did not use.
struct PlanGrant {
    lane: usize,
    org: OrgBytesReservation,
    wal_lane: Arc<WalLane>,
    wal_bytes: u64,
    permits: Vec<mpsc::OwnedPermit<QueuedFrame>>,
    /// Frames of the plan already durable, shared with its `PieceProgress`.
    frames_written: Arc<AtomicUsize>,
}

impl PlanGrant {
    /// Moves one frame's lane room (when the plan still holds it) into a hold that
    /// lives as long as the frame's append, wherever that ends.
    fn hold_frame(&mut self, bytes: u64) -> FrameHold {
        let wal_bytes = if self.wal_bytes >= bytes { bytes } else { 0 };
        self.wal_bytes -= wal_bytes;
        FrameHold {
            frames_written: Arc::clone(&self.frames_written),
            wal_lane: Arc::clone(&self.wal_lane),
            wal_bytes,
        }
    }
}

/// A planned frame's share of its grant, carried by the frame's delivery: it counts
/// the frame when delivered and returns its lane room once the append is done.
struct FrameHold {
    frames_written: Arc<AtomicUsize>,
    wal_lane: Arc<WalLane>,
    wal_bytes: u64,
}

impl Drop for FrameHold {
    fn drop(&mut self) {
        self.wal_lane.release_reserved(self.wal_bytes);
    }
}

impl Drop for PlanGrant {
    fn drop(&mut self) {
        self.wal_lane.release_reserved(self.wal_bytes);
    }
}

/// A planned request that failed, and how much of it was already durable and will
/// be exported. Any frame written means a resend stores that part again.
#[derive(Debug)]
pub struct PlannedFailure {
    pub error: PipelineError,
    pub pieces_written: usize,
    /// Frames written, counting those of a piece that failed part way.
    pub frames_written: usize,
}

impl PlannedFailure {
    pub const fn stored_any(&self) -> bool {
        self.frames_written > 0
    }
}

impl std::fmt::Display for PlannedFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} ({} pieces, {} frames written)",
            self.error, self.pieces_written, self.frames_written
        )
    }
}

impl std::error::Error for PlannedFailure {}

/// Counts a request that stops after any of its frames were written, including
/// one dropped mid-way (a request timeout or a closed connection).
struct PieceProgress {
    signal: &'static str,
    pieces: usize,
    written: usize,
    frames: Arc<AtomicUsize>,
    done: bool,
}

impl PieceProgress {
    const fn new(signal: &'static str, pieces: usize, frames: Arc<AtomicUsize>) -> Self {
        Self {
            signal,
            pieces,
            written: 0,
            frames,
            done: false,
        }
    }

    fn frames_written(&self) -> usize {
        self.frames.load(Ordering::Relaxed)
    }

    fn failed(&mut self, error: PipelineError) -> PlannedFailure {
        self.done = true;
        let frames_written = self.frames_written();
        if frames_written > 0 {
            self.record(error.kind());
        }
        PlannedFailure {
            error,
            pieces_written: self.written,
            frames_written,
        }
    }

    fn finished(&mut self) {
        self.done = true;
    }

    fn record(&self, reason: &str) {
        warn!(
            signal = self.signal,
            pieces = self.pieces,
            pieces_written = self.written,
            frames_written = self.frames_written(),
            reason,
            "Request stopped after part of it was written"
        );
        tracing::Span::current().record("maple.ingest.row_pieces_written", self.written);
        metrics::partial_write(self.signal, reason);
    }
}

impl Drop for PieceProgress {
    fn drop(&mut self) {
        if !self.done && self.frames_written() > 0 {
            self.record("cancelled");
        }
    }
}

/// Hands a durable frame to its lane's export channel, committing its org
/// reservation. Dropped unrun, the reservation releases instead.
fn queued_delivery(
    frame: EncodedFrame,
    shard: usize,
    permit: mpsc::OwnedPermit<QueuedFrame>,
    reservation: OrgBytesReservation,
    source_span: Option<SpanContext>,
    hold: Option<FrameHold>,
    payload_budget: Arc<ExportQueuePayloadBudget>,
) -> Delivery {
    Box::new(move |segment, start, end| {
        if let Some(hold) = &hold {
            hold.frames_written.fetch_add(1, Ordering::Relaxed);
        }
        let queued_bytes = reservation.bytes;
        reservation.commit();
        let payload = FramePayload::from_bytes(frame.payload, Some(&payload_budget));
        permit.send(QueuedFrame {
            shard,
            segment,
            start,
            end,
            org_id: frame.org_id,
            queued_bytes,
            signal: frame.signal,
            destination: frame.destination,
            datasource: frame.datasource,
            retention_days: frame.retention_days,
            row_count: frame.row_count,
            payload,
            source_span,
            enqueued_at: Instant::now(),
        });
    })
}

/// A segment's lifecycle as the object-store shipper sees it. Events for one
/// lane are processed in order, so a segment is never deleted from the bucket
/// before the upload that put it there.
#[derive(Clone, Copy, Debug)]
enum SegmentEvent {
    /// Sealed and final. Shipped unless the exporter gets there first.
    Sealed { lane: usize, seq: u64 },
    /// Exported and unlinked locally; the object is now dead weight.
    Exported { lane: usize, seq: u64 },
}

struct LaneAppend {
    seq: u64,
    /// Shared so a batch leader can fsync it with the lane lock released.
    file: Arc<File>,
    /// Bytes written to `file`. The handle is append-only and nothing else
    /// writes it, so this is the offset every frame in it is addressed by.
    len: u64,
    /// Furthest byte offset in `file` known to be durable via fsync.
    synced_len: u64,
    /// Set when a failed truncation left stray bytes on disk so the segment
    /// rotates on the next opportunity without inflating physical `len`.
    force_seal: bool,
    /// A sync is in flight. Appends that land meanwhile join `open`.
    syncing: bool,
    /// Frames written since the in-flight sync started, waiting for the next.
    open: Option<SyncBatch>,
}

/// Runs once its frame is durable, with the position it landed at.
type Delivery = Box<dyn FnOnce(u64, u64, u64) + Send>;

/// Frames that share one sync. Every appender in it holds `outcome` and waits
/// until the leader that synced them sets it to the batch's frame count.
#[derive(Default)]
struct SyncBatch {
    outcome: Arc<OnceLock<Result<u64, String>>>,
    /// In write order. Run under the lane lock after the sync, so frames reach
    /// the export channel in the order they sit in the segment.
    deliveries: Vec<Box<dyn FnOnce() + Send>>,
    frames: u64,
    bytes: u64,
    /// End byte offset of the last frame in this batch.
    end_offset: u64,
}

/// What a durable append waited on. Where it landed goes to its `Delivery`.
struct Appended {
    /// Frames made durable by the same sync as this one.
    batch_frames: u64,
    lock_wait: Duration,
    sync_wait: Duration,
}

type AppendGuard<'a> = std::sync::MutexGuard<'a, LaneAppend>;

struct LaneExport {
    /// Oldest segment still on disk. Sequences are contiguous, so this and the
    /// cursor are the whole delete list.
    next_delete: u64,
    cursor: SegmentCursor,
}

/// How far the exporter has drained a lane: a byte offset inside one segment.
/// Ordered by `(seq, offset)`, which is the order frames leave the lane in.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
struct SegmentCursor {
    seq: u64,
    offset: u64,
}

fn segment_path(dir: &Path, seq: u64) -> PathBuf {
    dir.join(format!("{seq:012}.seg"))
}

/// Sequence numbers of the segments in `dir`, ascending. Anything that is not a
/// segment file is ignored — the lane's cursor lives in the same directory.
fn list_segments(dir: &Path) -> Result<Vec<u64>, String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|error| format!("read WAL lane {}: {error}", dir.display()))?;
    let mut seqs = Vec::new();
    for entry in entries {
        let path = entry
            .map_err(|error| format!("read WAL lane entry: {error}"))?
            .path();
        let seq = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".seg"))
            .and_then(|seq| seq.parse::<u64>().ok());
        if let Some(seq) = seq {
            seqs.push(seq);
        }
    }
    seqs.sort_unstable();
    Ok(seqs)
}

fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map_or(0, |meta| meta.len())
}

fn open_segment(dir: &Path, seq: u64) -> Result<File, String> {
    let path = segment_path(dir, seq);
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("open WAL segment {}: {error}", path.display()))?;
    // Without this the directory entry can be lost across a power failure while
    // the frames inside it are durable, which reads back as a truncated lane.
    if let Err(error) = File::open(dir).and_then(|handle| handle.sync_all()) {
        warn!(dir = %dir.display(), %error, "Failed to fsync WAL lane directory after opening a segment");
    }
    Ok(file)
}

impl WalLane {
    fn open(
        shard: usize,
        destination: ExportDestination,
        queue_dir: &Path,
        segment_max_bytes: u64,
        max_bytes: u64,
        sync: WalSync,
    ) -> Result<Self, String> {
        let lane_key = format!("shard-{shard:03}-{}", destination.as_str());
        let dir = queue_dir.join(&lane_key);
        std::fs::create_dir_all(&dir)
            .map_err(|error| format!("create ingest WAL lane {}: {error}", dir.display()))?;
        let cursor_path = dir.join("lane.cursor");
        let mut cursor = read_cursor(&cursor_path);

        let mut live = Vec::new();
        for seq in list_segments(&dir)? {
            let path = segment_path(&dir, seq);
            // Segments below the cursor are fully exported, and an empty one is
            // the segment a previous boot opened and never wrote to. Both are
            // removed here rather than left to accumulate: a crash between the
            // cursor write and the delete is expected, not exceptional.
            if seq < cursor.seq || file_len(&path) == 0 {
                drop(std::fs::remove_file(&path));
                continue;
            }
            live.push(seq);
        }
        // A cursor that names a segment which is no longer on disk (its file was
        // lost, or the cursor file was) resumes at the oldest segment that
        // survived: replaying an exported frame is at-least-once, which the
        // export path already tolerates, while skipping one is silent loss.
        if live.first() != Some(&cursor.seq) {
            cursor = SegmentCursor {
                seq: live.first().copied().unwrap_or(cursor.seq),
                offset: 0,
            };
        }

        // Always start a fresh segment rather than re-opening the newest one:
        // it keeps "sealed" meaning "will never grow again", which is what lets
        // a sealed segment be shipped or deleted without coordinating with the
        // appender.
        let next_seq = live.last().map_or(cursor.seq, |last| last + 1);
        let file = open_segment(&dir, next_seq)?;
        let on_disk: u64 = live
            .iter()
            .map(|seq| file_len(&segment_path(&dir, *seq)))
            .sum();

        Ok(Self {
            shard,
            destination,
            index: lane_index(shard, destination),
            lane_key,
            dir,
            cursor_path,
            max_bytes,
            segment_max_bytes,
            active_seq: AtomicU64::new(next_seq),
            live_bytes: AtomicU64::new(on_disk),
            reserved_bytes: AtomicU64::new(0),
            // Whatever survived the last boot is backlog this lane still owes.
            committed_bytes: AtomicU64::new(on_disk.saturating_sub(cursor.offset)),
            exported_bytes: AtomicU64::new(0),
            append: Mutex::new(LaneAppend {
                seq: next_seq,
                file: Arc::new(file),
                len: 0,
                synced_len: 0,
                force_seal: false,
                syncing: false,
                open: None,
            }),
            synced: Condvar::new(),
            export: Mutex::new(LaneExport {
                next_delete: cursor.seq,
                cursor,
            }),
            shipper: OnceLock::new(),
            sync,
            torn_ends: Mutex::new(BTreeMap::new()),
            #[cfg(test)]
            torn_write_after: AtomicU64::new(0),
            #[cfg(test)]
            fail_truncate: AtomicBool::new(false),
        })
    }

    /// How far into segment `seq` a cursor must be to have consumed it.
    fn consumed_len(&self, seq: u64) -> u64 {
        self.torn_ends
            .lock()
            .ok()
            .and_then(|ends| ends.get(&seq).copied())
            .unwrap_or_else(|| file_len(&segment_path(&self.dir, seq)))
    }

    /// Cut the active segment back to `len`, dropping a partial write's bytes.
    fn discard_partial_write(&self, file: &File, len: u64) -> std::io::Result<()> {
        #[cfg(test)]
        if self.fail_truncate.load(Ordering::SeqCst) {
            return Err(std::io::Error::other("injected truncate failure"));
        }
        file.set_len(len)
    }

    /// Write one frame at the end of the active segment.
    fn write_frame(&self, file: &File, head: &[u8], payload: &[u8]) -> std::io::Result<()> {
        #[cfg(test)]
        {
            let after = self.torn_write_after.swap(0, Ordering::SeqCst);
            if after > 0 {
                let frame = [head, payload].concat();
                let cut = frame
                    .len()
                    .min(usize::try_from(after).unwrap_or(usize::MAX));
                (&*file).write_all(&frame[..cut])?;
                return Err(std::io::Error::other("injected torn write"));
            }
        }
        (&*file)
            .write_all(head)
            .and_then(|()| (&*file).write_all(payload))
    }

    /// Append one encoded frame and return once a sync covers it. `enforce_cap`
    /// is false only for frames being relocated from an older WAL layout, which
    /// were already accepted and must not be rejected now.
    ///
    /// Group commit: frames written while a sync is in flight share the next
    /// one, so a slow fsync costs each append about two syncs, not one per
    /// append queued ahead of it. `deliver` runs once the frame is durable.
    ///
    /// The frame is `head` then `payload`, written in turn so its rows are
    /// never copied into one buffer first.
    fn append_blocking(
        &self,
        head: &[u8],
        payload: &[u8],
        enforce_cap: bool,
        deliver: Delivery,
    ) -> Result<Appended, String> {
        self.append_blocking_if_waiting(head, payload, enforce_cap, None, deliver)
    }

    fn append_blocking_if_waiting(
        &self,
        head: &[u8],
        payload: &[u8],
        enforce_cap: bool,
        caller_still_waiting: Option<&AtomicBool>,
        deliver: Delivery,
    ) -> Result<Appended, String> {
        if caller_still_waiting.is_some_and(|waiting| !waiting.load(Ordering::Acquire)) {
            return Err("WAL append cancelled before write".to_owned());
        }
        let added = (head.len() + payload.len()) as u64;
        let append_started = Instant::now();
        let state = self.lock_append()?;
        // Everything before this point was queueing behind other appenders on
        // this lane; everything after is this append's own work.
        let lock_wait = append_started.elapsed();
        let mut state = self.wait_for_room(state)?;
        if caller_still_waiting.is_some_and(|waiting| !waiting.load(Ordering::Acquire)) {
            return Err("WAL append cancelled before write".to_owned());
        }
        if enforce_cap
            && self
                .live_bytes
                .load(Ordering::Relaxed)
                .saturating_add(self.reserved_bytes.load(Ordering::Relaxed))
                .saturating_add(added)
                > self.max_bytes
        {
            metrics::wal_shard_full(self.shard, self.destination.as_str());
            // A torn segment the exporter already finished may be all that fills the
            // lane, and only an export reclaims it. No export comes while appends are
            // refused, so reclaim it here, off the append lock.
            let torn = self.torn_ends.lock().is_ok_and(|ends| !ends.is_empty());
            drop(state);
            if torn {
                if let Err(error) = self.reclaim_consumed() {
                    warn!(shard = self.shard, %error, "Failed to reclaim a torn WAL segment");
                }
            }
            return Err("Telemetry WAL lane is full".to_owned());
        }
        if let Err(error) = self.write_frame(&state.file, head, payload) {
            // A partial write leaves bytes no frame accounts for. Every later frame would
            // be addressed short of where it sits and replay would stop at the stray
            // bytes, losing acknowledged frames, so they are cut off. If that fails too,
            // the segment is retired: nothing more is written after them.
            if let Err(truncate) = self.discard_partial_write(&state.file, state.len) {
                error!(
                    shard = self.shard,
                    destination = self.destination.as_str(),
                    %truncate,
                    "Failed to discard a partial WAL write; sealing the segment"
                );
                // The stray bytes stay on disk, so they count toward the lane's bytes: the
                // segment's whole length is deducted when it is reclaimed. Unknown, they
                // are at most the frame.
                let on_disk = state
                    .file
                    .metadata()
                    .map_or(state.len + added, |meta| meta.len());
                let stray = on_disk.saturating_sub(state.len);
                let live = self.live_bytes.fetch_add(stray, Ordering::Relaxed) + stray;
                metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
                if let Ok(mut ends) = self.torn_ends.lock() {
                    ends.insert(state.seq, state.len);
                }
                state.force_seal = true;
            }
            return Err(format!("write WAL: {error}"));
        }
        let seq = state.seq;
        let start = state.len;
        let end = start + added;
        state.len = end;
        let live = self.live_bytes.fetch_add(added, Ordering::Relaxed) + added;
        let batch = state.open.get_or_insert_with(SyncBatch::default);
        batch.frames += 1;
        batch.bytes += added;
        batch.end_offset = end;
        batch
            .deliveries
            .push(Box::new(move || deliver(seq, start, end)));
        let outcome = Arc::clone(&batch.outcome);
        let written = Instant::now();

        let batch_frames = loop {
            if let Some(result) = outcome.get() {
                break result.clone()?;
            }
            // Not syncing means no batch is in flight, so ours is the open one.
            state = if state.syncing {
                self.wait_synced(state)?
            } else {
                self.sync_open_batch(state)?
            };
        };
        drop(state);

        let sync_wait = written.elapsed();
        metrics::wal_commit_bytes(self.shard, self.destination.as_str(), added);
        metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        // Recorded after the lock is released: holding it to emit metrics
        // would make the very contention this measures worse.
        metrics::wal_append_durations(
            self.shard,
            self.destination.as_str(),
            lock_wait.as_secs_f64(),
            sync_wait.as_secs_f64(),
            append_started.elapsed().as_secs_f64(),
        );
        Ok(Appended {
            batch_frames,
            lock_wait,
            sync_wait,
        })
    }

    fn lock_append(&self) -> Result<AppendGuard<'_>, String> {
        self.append
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())
    }

    fn wait_synced<'a>(&'a self, state: AppendGuard<'a>) -> Result<AppendGuard<'a>, String> {
        self.synced
            .wait(state)
            .map_err(|_| "WAL lane mutex poisoned".to_owned())
    }

    /// A segment at its seal threshold takes no more frames: it is synced and
    /// sealed first, which keeps the overshoot to one frame, as before.
    fn wait_for_room<'a>(&'a self, mut state: AppendGuard<'a>) -> Result<AppendGuard<'a>, String> {
        while state.force_seal || state.len >= self.segment_max_bytes {
            if state.syncing {
                state = self.wait_synced(state)?;
            } else if state.open.is_some() {
                state = self.sync_open_batch(state)?;
            } else {
                self.seal(&mut state)?;
            }
        }
        Ok(state)
    }

    /// Lead one sync: take the open batch, fsync with the lock released, then
    /// deliver its frames in order and wake everyone waiting on it. A failed
    /// sync drops the deliveries, which releases their reservations.
    fn sync_open_batch<'a>(
        &'a self,
        mut state: AppendGuard<'a>,
    ) -> Result<AppendGuard<'a>, String> {
        // Callers lead only when no sync is in flight and frames are waiting,
        // so a missing batch is a bug; failing beats spinning on it.
        let Some(batch) = state.open.take() else {
            return Err("WAL sync batch missing".to_owned());
        };
        state.syncing = true;
        let file = Arc::clone(&state.file);
        drop(state);

        let fsync_started = Instant::now();
        let synced = (self.sync)(&file).map_err(|error| format!("sync WAL: {error}"));
        let fsync = fsync_started.elapsed();

        let mut state = self.lock_append()?;
        state.syncing = false;
        let SyncBatch {
            outcome,
            deliveries,
            frames,
            bytes,
            end_offset,
        } = batch;
        match synced {
            Ok(()) => {
                state.synced_len = end_offset;
                self.committed_bytes.fetch_add(bytes, Ordering::Relaxed);
                for deliver in deliveries {
                    deliver();
                }
                // Sealed now rather than by the next append, so a quiet lane still
                // ships its full segment.
                if state.open.is_none()
                    && (state.force_seal || state.len >= self.segment_max_bytes)
                {
                    if let Err(error) = self.seal(&mut state) {
                        warn!(shard = self.shard, %error, "Failed to seal a full WAL segment");
                    }
                }
                drop(outcome.set(Ok(frames)));
            }
            Err(error) => {
                drop(deliveries);
                // Any batch written after this failed sync sits behind unsynced
                // bytes in the same file, so fail it too before truncating/retiring.
                if let Some(pending) = state.open.take() {
                    drop(pending.deliveries);
                    drop(pending.outcome.set(Err(error.clone())));
                }
                self.cleanup_unsynced_tail(&mut state);
                drop(outcome.set(Err(error)));
            }
        }
        self.synced.notify_all();
        metrics::wal_sync(
            self.shard,
            self.destination.as_str(),
            fsync.as_secs_f64(),
            frames,
        );
        Ok(state)
    }

    /// Remove or isolate unsynced bytes past `state.synced_len` after a failed
    /// `sync_data()`, keeping `live_bytes` exact and preventing unsynced bytes
    /// from ever being shipped to S3.
    fn cleanup_unsynced_tail(&self, state: &mut LaneAppend) {
        let unsynced = state.len.saturating_sub(state.synced_len);
        if unsynced == 0 {
            return;
        }
        if let Err(truncate) = self.discard_partial_write(&state.file, state.synced_len) {
            error!(
                shard = self.shard,
                destination = self.destination.as_str(),
                segment = state.seq,
                %truncate,
                "Failed to truncate unsynced WAL bytes after sync error; retiring segment"
            );
            if let Ok(mut ends) = self.torn_ends.lock() {
                ends.insert(state.seq, state.synced_len);
            }
            state.force_seal = true;
            if let Err(error) = self.seal(state) {
                warn!(
                    shard = self.shard,
                    %error,
                    "Failed to seal WAL segment after sync error"
                );
            }
        } else {
            state.len = state.synced_len;
            state.force_seal = false;
            if let Ok(mut ends) = self.torn_ends.lock() {
                ends.remove(&state.seq);
            }
            let live = self
                .live_bytes
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |live| {
                    Some(live.saturating_sub(unsynced))
                })
                .unwrap_or_default()
                .saturating_sub(unsynced);
            metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        }
    }

    /// Append relocated frames with one fsync per local segment instead of one
    /// per frame. Bypasses `max_bytes` (the caller enforces recovery disk cap).
    fn append_relocated_batch_blocking(&self, encoded_frames: &[Vec<u8>]) -> Result<usize, String> {
        if encoded_frames.is_empty() {
            return Ok(0);
        }
        let mut state = self.lock_append()?;
        while state.syncing || state.open.is_some() {
            state = if state.syncing {
                self.wait_synced(state)?
            } else {
                self.sync_open_batch(state)?
            };
        }

        let mut committed_frames = 0usize;
        let mut pending_frames = 0usize;
        let mut pending_bytes = 0u64;

        for frame in encoded_frames {
            if state.force_seal || state.len >= self.segment_max_bytes {
                if pending_bytes > 0 {
                    self.sync_relocated_segment(&mut state, pending_bytes)?;
                    committed_frames += pending_frames;
                    pending_frames = 0;
                    pending_bytes = 0;
                }
                self.seal(&mut state)?;
            }
            let added = frame.len() as u64;
            if let Err(error) = self.write_frame(&state.file, frame, &[]) {
                let valid_end = state.len;
                let mut torn_stray = false;
                if let Err(truncate) = self.discard_partial_write(&state.file, valid_end) {
                    error!(
                        shard = self.shard,
                        destination = self.destination.as_str(),
                        %truncate,
                        "Failed to discard a partial relocated WAL write; sealing the segment"
                    );
                    let on_disk = state
                        .file
                        .metadata()
                        .map_or(valid_end + added, |meta| meta.len());
                    let stray = on_disk.saturating_sub(valid_end);
                    let live = self.live_bytes.fetch_add(stray, Ordering::Relaxed) + stray;
                    metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
                    if let Ok(mut ends) = self.torn_ends.lock() {
                        ends.insert(state.seq, valid_end);
                    }
                    torn_stray = true;
                }
                if pending_bytes > 0 {
                    if let Err(sync_err) = self.sync_relocated_segment(&mut state, pending_bytes) {
                        warn!(
                            shard = self.shard,
                            error = %sync_err,
                            "Failed to sync relocated WAL frames before partial write"
                        );
                    }
                }
                if torn_stray {
                    state.force_seal = true;
                }
                return Err(format!("write WAL: {error}"));
            }
            state.len += added;
            pending_bytes += added;
            pending_frames += 1;
            let live = self.live_bytes.fetch_add(added, Ordering::Relaxed) + added;
            metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        }

        if pending_bytes > 0 {
            self.sync_relocated_segment(&mut state, pending_bytes)?;
            committed_frames += pending_frames;
            if state.force_seal || state.len >= self.segment_max_bytes {
                if let Err(error) = self.seal(&mut state) {
                    warn!(shard = self.shard, %error, "Failed to seal a full WAL segment");
                }
            }
        }
        Ok(committed_frames)
    }

    fn sync_relocated_segment(
        &self,
        state: &mut LaneAppend,
        pending_bytes: u64,
    ) -> Result<(), String> {
        if let Err(error) = (self.sync)(&state.file) {
            self.cleanup_unsynced_tail(state);
            return Err(format!("sync WAL: {error}"));
        }
        state.synced_len = state.len;
        self.committed_bytes
            .fetch_add(pending_bytes, Ordering::Relaxed);
        metrics::wal_commit_bytes(self.shard, self.destination.as_str(), pending_bytes);
        Ok(())
    }

    /// Close the active segment and open the next one. The caller holds
    /// `append` with no sync in flight; every frame in the outgoing segment was
    /// synced, or refused to its appender because its sync failed.
    fn seal(&self, state: &mut LaneAppend) -> Result<(), String> {
        let sealed = state.seq;
        let next = sealed + 1;
        let file = open_segment(&self.dir, next)?;
        // Published before the handle is swapped, so a reader that sees `next`
        // is looking at a segment whose length can no longer change.
        self.active_seq.store(next, Ordering::Release);
        state.seq = next;
        state.file = Arc::new(file);
        state.len = 0;
        state.synced_len = 0;
        state.force_seal = false;
        metrics::wal_segment_sealed(self.shard, self.destination.as_str());
        self.notify(SegmentEvent::Sealed {
            lane: self.index,
            seq: sealed,
        });
        Ok(())
    }

    /// Hand a segment event to the shipper, if one is attached.
    ///
    /// A full channel drops the event rather than block an append on S3. A dropped
    /// `Sealed` ships with the lane's next one; a dropped `Exported` leaves an object
    /// that a later claim replays, which is the at-least-once this tier is built on.
    fn notify(&self, event: SegmentEvent) {
        let Some(shipper) = self.shipper.get() else {
            return;
        };
        if shipper.try_send(event).is_err() {
            metrics::wal_ship_dropped(self.shard, self.destination.as_str());
        }
    }

    /// Whether the exporter has already moved past this segment.
    fn is_exported(&self, seq: u64) -> bool {
        self.export
            .lock()
            .is_ok_and(|state| self.is_behind(state.cursor, seq))
    }

    /// Whether `cursor` has consumed all of sealed segment `seq`. A cursor
    /// parked at the end of a segment that sealed after its last export (the
    /// shutdown seal, typically) counts: it holds nothing left to replay.
    fn is_behind(&self, cursor: SegmentCursor, seq: u64) -> bool {
        seq < cursor.seq
            || (seq == cursor.seq
                && seq < self.active_seq.load(Ordering::Acquire)
                && cursor.offset >= self.consumed_len(seq))
    }

    /// Sealed segments this lane still owes, oldest first.
    fn unexported_segments(&self) -> Vec<u64> {
        let cursor = match self.export.lock() {
            Ok(state) => state.cursor,
            Err(_) => return Vec::new(),
        };
        let active = self.active_seq.load(Ordering::Acquire);
        list_segments(&self.dir)
            .unwrap_or_default()
            .into_iter()
            .filter(|seq| *seq < active && !self.is_behind(cursor, *seq))
            .collect()
    }

    fn read_segment(&self, seq: u64) -> Option<Vec<u8>> {
        let mut bytes = std::fs::read(segment_path(&self.dir, seq)).ok()?;
        if let Some(valid_len) = self
            .torn_ends
            .lock()
            .ok()
            .and_then(|ends| ends.get(&seq).copied())
        {
            if valid_len == 0 {
                return None;
            }
            if let Ok(len) = usize::try_from(valid_len) {
                bytes.truncate(len);
            }
        }
        Some(bytes)
    }

    async fn read_segment_async(self: &Arc<Self>, seq: u64) -> Option<Vec<u8>> {
        let lane = Arc::clone(self);
        tokio::task::spawn_blocking(move || lane.read_segment(seq))
            .await
            .ok()
            .flatten()
    }

    /// Read payloads for one or more frames spilled to `FramePayload::OnDisk`,
    /// reusing the open file handle across consecutive frames in the same
    /// segment and verifying each frame's magic, CRC32, and expected end offset.
    fn read_frame_payloads(&self, coords: &[(u64, u64, u64)]) -> Result<Vec<Vec<u8>>, String> {
        let mut payloads = Vec::with_capacity(coords.len());
        let mut open: Option<(u64, File)> = None;
        for &(seq, start, end) in coords {
            let (open_seq, mut file) = match open.take() {
                Some((open_seq, file)) if open_seq == seq => (open_seq, file),
                _ => {
                    let path = segment_path(&self.dir, seq);
                    let opened = OpenOptions::new().read(true).open(&path).map_err(|error| {
                        format!(
                            "open WAL segment {} for on-disk frame reload: {error}",
                            path.display()
                        )
                    })?;
                    (seq, opened)
                }
            };
            file.seek(SeekFrom::Start(start))
                .map_err(|error| format!("seek WAL segment {seq} to offset {start}: {error}"))?;
            let decoded = read_wal_frame(&mut file, start)
                .map_err(|error| format!("read on-disk WAL frame at ({seq}, {start}): {error}"))?
                .ok_or_else(|| {
                    format!("missing on-disk WAL frame at segment {seq} offset {start}")
                })?;
            if decoded.end != end {
                return Err(format!(
                    "on-disk WAL frame at ({seq}, {start}) ended at {}, expected {end}",
                    decoded.end
                ));
            }
            payloads.push(decoded.payload);
            open = Some((open_seq, file));
        }
        Ok(payloads)
    }

    /// Re-apply the export cursor, reclaiming a sealed segment it already finished.
    fn reclaim_consumed(&self) -> Result<(), String> {
        let cursor = self
            .export
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())?
            .cursor;
        self.mark_exported_blocking(cursor, 0)
    }

    /// Advance the export cursor and drop every segment fully behind it.
    /// `bytes` is what the batch actually drained, which is what the backlog is
    /// computed from — a cursor jump across a segment boundary is not a byte
    /// count.
    fn mark_exported_blocking(&self, cursor: SegmentCursor, bytes: u64) -> Result<(), String> {
        let state = self
            .export
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())?;
        self.mark_exported_locked(state, cursor, bytes)
    }

    /// Advance past an empty or all-corrupt replayed segment when no earlier
    /// replayed segments are still pending export ahead of `seq`.
    fn reclaim_empty_replayed_blocking(&self, seq: u64, offset: u64) -> Result<(), String> {
        let state = self
            .export
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())?;
        if state.cursor.seq < seq {
            return Ok(());
        }
        self.mark_exported_locked(state, SegmentCursor { seq, offset }, 0)
    }

    fn mark_exported_locked(
        &self,
        mut state: std::sync::MutexGuard<'_, LaneExport>,
        cursor: SegmentCursor,
        bytes: u64,
    ) -> Result<(), String> {
        // One worker drains a lane, so batches complete in order; the max is
        // defensive, and cheaper than reasoning about the alternative.
        let mut cursor = cursor.max(state.cursor);
        // Step past every sealed segment the cursor has finished (including
        // consecutive empty or all-corrupt torn segments) so they reclaim now.
        let active = self.active_seq.load(Ordering::Acquire);
        while cursor.seq < active && cursor.offset >= self.consumed_len(cursor.seq) {
            cursor = SegmentCursor {
                seq: cursor.seq + 1,
                offset: 0,
            };
        }
        write_cursor(&self.cursor_path, cursor)?;
        state.cursor = cursor;

        // Cursor first, delete second. A crash in between costs a re-delete on
        // the next boot; the other order strands a cursor pointing at bytes that
        // no longer exist.
        let mut reclaimed = 0u64;
        while state.next_delete < cursor.seq {
            let path = segment_path(&self.dir, state.next_delete);
            reclaimed += file_len(&path);
            if let Err(error) = std::fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    warn!(
                        shard = self.shard,
                        destination = self.destination.as_str(),
                        segment = state.next_delete,
                        %error,
                        "Failed to delete an exported WAL segment"
                    );
                }
            }
            self.notify(SegmentEvent::Exported {
                lane: self.index,
                seq: state.next_delete,
            });
            if let Ok(mut ends) = self.torn_ends.lock() {
                ends.remove(&state.next_delete);
            }
            state.next_delete += 1;
        }
        drop(state);

        self.exported_bytes.fetch_add(bytes, Ordering::Relaxed);
        if reclaimed > 0 {
            // Saturating: a wrapped count would refuse every later append as a full lane.
            let live = self
                .live_bytes
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |live| {
                    Some(live.saturating_sub(reclaimed))
                })
                .unwrap_or_default()
                .saturating_sub(reclaimed);
            metrics::wal_segments_reclaimed(self.shard, self.destination.as_str(), reclaimed);
            metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        }
        Ok(())
    }

    /// Seal the active segment if anything has been written to it. Used at the
    /// end of boot recovery and shutdown flush, draining any in-flight sync or
    /// open batch first so sealed segments only hold durable bytes.
    fn seal_if_dirty(&self) -> Result<(), String> {
        let mut state = self.lock_append()?;
        loop {
            if state.syncing {
                state = self.wait_synced(state)?;
            } else if state.open.is_some() {
                state = self.sync_open_batch(state)?;
            } else if state.len == 0 {
                return Ok(());
            } else {
                return self.seal(&mut state);
            }
        }
    }

    async fn seal_if_dirty_async(self: &Arc<Self>) -> Result<(), String> {
        let lane = Arc::clone(self);
        tokio::task::spawn_blocking(move || lane.seal_if_dirty())
            .await
            .map_err(|error| format!("join WAL seal: {error}"))?
    }

    /// Bytes committed to this lane that no export has acknowledged.
    fn backlog_bytes(&self) -> u64 {
        self.committed_bytes
            .load(Ordering::Relaxed)
            .saturating_sub(self.exported_bytes.load(Ordering::Relaxed))
    }

    /// Take dropped/corrupt bytes back out of the backlog so `drain_wal` does
    /// not wait forever on bytes that will never be exported.
    fn forget_committed(&self, bytes: u64) {
        drop(self.committed_bytes.fetch_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |committed| Some(committed.saturating_sub(bytes)),
        ));
    }

    /// Reserves room for `bytes` of frames under the lane cap, or refuses at once.
    fn try_reserve(&self, bytes: u64) -> bool {
        let mut reserved = self.reserved_bytes.load(Ordering::Relaxed);
        loop {
            let live = self.live_bytes.load(Ordering::Relaxed);
            if live.saturating_add(reserved).saturating_add(bytes) > self.max_bytes {
                return false;
            }
            match self.reserved_bytes.compare_exchange(
                reserved,
                reserved + bytes,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => return true,
                Err(observed) => reserved = observed,
            }
        }
    }

    fn release_reserved(&self, bytes: u64) {
        self.reserved_bytes.fetch_sub(bytes, Ordering::AcqRel);
    }
}

/// What WAL orphan recovery did with one segment's source object.
enum SegmentRecovery {
    /// Re-committed, re-shipped under this owner, and deleted.
    Released,
    /// Left in the bucket for a later boot.
    Kept,
    /// Left in the bucket, and recovery of this owner stops here.
    Halted,
}

impl ShardedWal {
    fn open(cfg: &TinybirdConfig) -> Result<Self, String> {
        let num_lanes = cfg.wal_shards * LANES_PER_SHARD;
        let mut lanes = Vec::with_capacity(num_lanes);
        let max_bytes_per_lane = (cfg.queue_max_bytes / num_lanes as u64).max(1);
        for shard in 0..cfg.wal_shards {
            for destination in ExportDestination::ALL {
                debug_assert_eq!(lanes.len(), lane_index(shard, destination));
                lanes.push(Arc::new(WalLane::open(
                    shard,
                    destination,
                    &cfg.queue_dir,
                    cfg.wal_segment_max_bytes,
                    max_bytes_per_lane,
                    sync_data_wal(),
                )?));
            }
        }
        let (shutdown, _) = watch::channel(false);
        Ok(Self {
            lanes,
            store: OnceLock::new(),
            shutdown,
            shipper_handles: Mutex::new(Vec::new()),
        })
    }

    fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown.subscribe()
    }

    fn signal_shutdown(&self) {
        drop(self.shutdown.send(true));
    }

    fn take_shipper_handles(&self) -> Vec<tokio::task::JoinHandle<()>> {
        self.shipper_handles
            .lock()
            .map(|mut handles| std::mem::take(&mut *handles))
            .unwrap_or_default()
    }

    /// Total bytes held by WAL segments on disk across every lane.
    fn total_live_bytes(&self) -> u64 {
        self.lanes
            .iter()
            .map(|lane| lane.live_bytes.load(Ordering::Relaxed))
            .fold(0u64, u64::saturating_add)
    }

    /// Attach the durability tier and start shipping sealed segments.
    ///
    /// Called during startup, after recovery and before the first request, so a
    /// lane either has a shipper for its whole life or never has one.
    fn attach_object_store(&self, store: &Arc<WalSegmentStore>) {
        drop(self.store.set(Arc::clone(store)));
        let mut senders = Vec::with_capacity(SEGMENT_SHIPPER_WORKERS);
        let mut handles = Vec::with_capacity(SEGMENT_SHIPPER_WORKERS);
        for _ in 0..SEGMENT_SHIPPER_WORKERS {
            let (sender, receiver) = mpsc::channel(SEGMENT_SHIPPER_QUEUE);
            senders.push(sender);
            handles.push(tokio::spawn(run_segment_shipper(
                self.lanes.clone(),
                Arc::clone(store),
                receiver,
                self.subscribe_shutdown(),
            )));
        }
        if let Ok(mut guard) = self.shipper_handles.lock() {
            guard.extend(handles);
        }
        for (index, lane) in self.lanes.iter().enumerate() {
            drop(
                lane.shipper
                    .set(senders[index % SEGMENT_SHIPPER_WORKERS].clone()),
            );
        }
    }

    /// Seal every lane and ship everything it still owes, synchronously.
    ///
    /// The shipper only ever sees *sealed* segments, so the segment appends are
    /// landing in is local-only until this runs. That is the gap a SIGKILL after
    /// an incomplete drain would otherwise fall into, so shutdown calls this
    /// once the drain gives up. Returns the bytes shipped.
    async fn flush_to_object_store(&self) -> u64 {
        let Some(store) = self.store.get() else {
            return 0;
        };
        // Before the listing, so a segment it uploads is deleted when it exports.
        store.begin_shutdown_flush();
        if store.lift_fence_for_shutdown().await != SegmentFence::Live {
            warn!("This WAL owner is fenced or claimed; its unexported tail stays local-only");
        }
        self.flush_segments_to(store).await
    }

    /// The flush itself, against an explicit store — recovery runs it before the
    /// store handle is attached, and re-shipping the frames it just recovered is
    /// what lets it delete the objects it took them from.
    async fn flush_segments_to(&self, store: &WalSegmentStore) -> u64 {
        self.seal_all_async().await;
        let mut pending: Vec<(&Arc<WalLane>, u64, u64)> = Vec::new();
        for lane in &self.lanes {
            let active = lane.active_seq.load(Ordering::Acquire);
            for seq in lane.unexported_segments() {
                if !store.is_confirmed_uploaded(&lane.lane_key, seq) {
                    let distance_from_tail = active.saturating_sub(1).saturating_sub(seq);
                    pending.push((lane, seq, distance_from_tail));
                }
            }
        }
        // Upload active tail segments first (newest-first) so the freshest
        // unshipped tails land before older backlog if shutdown runs out of time.
        pending.sort_unstable_by(|a, b| a.2.cmp(&b.2).then_with(|| b.1.cmp(&a.1)));

        futures_util::stream::iter(pending)
            .map(|(lane, seq, _)| async move {
                let Some(bytes) = lane.read_segment_async(seq).await else {
                    return 0u64;
                };
                let len = bytes.len() as u64;
                match store.put_segment(&lane.lane_key, seq, bytes).await {
                    Ok(()) => {
                        metrics::wal_segment_shipped(lane.shard, lane.destination.as_str(), len);
                        // Exported while the PUT was in flight: the shipper's delete may
                        // have run before the object landed, so drop it here too.
                        if lane.is_exported(seq) {
                            delete_segment_with_retry(lane, store, seq).await;
                        }
                        len
                    }
                    Err(error) => {
                        warn!(
                            shard = lane.shard,
                            destination = lane.destination.as_str(),
                            segment = seq,
                            error_kind = error.error_kind(),
                            %error,
                            "Failed to ship a WAL segment during shutdown flush"
                        );
                        0
                    }
                }
            })
            .buffer_unordered(4)
            .fold(0u64, |acc, len| async move { acc + len })
            .await
    }

    /// Relocate any pre-segment WAL file into the lane's segment directory.
    ///
    /// Two shapes exist: `shard-NNN.wal` (before per-destination lanes, mixing
    /// both destinations in one file) and `shard-NNN-<dest>.wal` (one file per
    /// lane). Surviving frames are durably re-appended, then the file and its
    /// cursor are removed. Best-effort per file: a failure is logged and the
    /// file left in place for the next boot, so startup never wedges and no
    /// frame is dropped.
    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: the branches are the recovery cases, and each needs the others' \
                  context to be readable"
    )]
    async fn migrate_legacy_files(&self, cfg: &TinybirdConfig) {
        let mut legacy: Vec<(usize, PathBuf, PathBuf)> = Vec::new();
        for shard in 0..cfg.wal_shards {
            legacy.push((
                shard,
                cfg.queue_dir.join(format!("shard-{shard:03}.wal")),
                cfg.queue_dir.join(format!("shard-{shard:03}.cursor")),
            ));
            for destination in ExportDestination::ALL {
                let dest = destination.as_str();
                legacy.push((
                    shard,
                    cfg.queue_dir.join(format!("shard-{shard:03}-{dest}.wal")),
                    cfg.queue_dir
                        .join(format!("shard-{shard:03}-{dest}.cursor")),
                ));
            }
        }

        for (shard, path, cursor_path) in legacy {
            if !path.exists() {
                continue;
            }
            let read_path = path.clone();
            let read_cursor_path = cursor_path.clone();
            let frames = match tokio::task::spawn_blocking(move || {
                read_legacy_frames(&read_path, &read_cursor_path)
            })
            .await
            {
                Ok(Ok(frames)) => frames,
                Ok(Err(error)) => {
                    warn!(shard, error = %error, "Skipping unreadable legacy ingest WAL file");
                    continue;
                }
                Err(error) => {
                    warn!(shard, error = %error, "Failed to read legacy ingest WAL file");
                    continue;
                }
            };
            let count = frames.len();
            let mut migrated = true;
            for frame in frames {
                let lane = lane_index(shard, frame.destination);
                let encoded = EncodedFrame {
                    routing_key: 0, // unused by append; the frame stays in `shard`
                    org_id: frame.org_id,
                    signal: frame.signal,
                    destination: frame.destination,
                    datasource: frame.datasource,
                    retention_days: replayed_stamp(frame.signal, &frame.payload),
                    row_count: frame.row_count,
                    payload: Bytes::from(frame.payload),
                };
                // Bypass the per-lane byte cap: these frames were already accepted
                // and are merely being relocated, so we must not reject them.
                if let Err(error) = self.append_relocated(lane, &encoded).await {
                    warn!(shard, error = %error, "Failed to migrate legacy ingest WAL frame; will retry next boot");
                    migrated = false;
                    break;
                }
            }
            if migrated {
                drop(std::fs::remove_file(&path));
                drop(std::fs::remove_file(&cursor_path));
                if count > 0 {
                    info!(
                        shard,
                        frames = count,
                        file = %path.display(),
                        "Migrated legacy ingest WAL file into lane segments"
                    );
                }
            }
        }
    }

    /// Seal every lane's active segment. Boot-time only: replay deliberately
    /// ignores the segment appends are landing in, so anything written during
    /// recovery has to be sealed before it counts as recoverable.
    async fn seal_all_async(&self) {
        for lane in &self.lanes {
            if let Err(error) = lane.seal_if_dirty_async().await {
                warn!(
                    shard = lane.shard,
                    destination = lane.destination.as_str(),
                    %error,
                    "Failed to seal a WAL lane segment after recovery"
                );
            }
        }
    }

    #[cfg(test)]
    fn seal_all(&self) {
        for lane in &self.lanes {
            if let Err(error) = lane.seal_if_dirty() {
                warn!(
                    shard = lane.shard,
                    destination = lane.destination.as_str(),
                    %error,
                    "Failed to seal a WAL lane segment after recovery"
                );
            }
        }
    }

    /// The local lane a recovered `shard-NNN-<destination>` key belongs to.
    ///
    /// The shard count can differ from the task that wrote the segment (it
    /// follows the CPU count), so the shard is folded into the local range. The
    /// destination is not: a frame must never change where it is exported to.
    fn lane_for_key(lane_key: &str, cfg: &TinybirdConfig) -> Option<usize> {
        let rest = lane_key.strip_prefix("shard-")?;
        let (shard, destination) = rest.split_once('-')?;
        let shard = shard.parse::<usize>().ok()? % cfg.wal_shards;
        let destination = ExportDestination::ALL
            .into_iter()
            .find(|candidate| candidate.as_str() == destination)?;
        Some(lane_index(shard, destination))
    }

    /// Claim and re-commit the segments a dead task left in the object store.
    ///
    /// Runs before the export workers start, so recovered frames are picked up
    /// by the same replay path as anything this task's own disk was holding.
    /// Every step is best-effort: a bucket that is unreachable must not stop the
    /// gateway from booting and accepting traffic.
    ///
    /// One segment at a time: fetched, re-committed, re-shipped under our own
    /// owner id and only then deleted, so memory holds one segment however large
    /// the dead owner's backlog is, and the frames are never only on this disk.
    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: the branches are the recovery cases, and each needs the others' \
                  context to be readable"
    )]
    async fn recover_orphans(&self, cfg: &TinybirdConfig, store: &WalSegmentStore) {
        // Uploads wait for a confirmed heartbeat; without one recovery re-ships nothing.
        if let Err(error) = store.heartbeat().await {
            warn!(error = %error, "Failed the first WAL owner heartbeat before recovery");
        }
        let owners = match store.stale_owners(Utc::now()).await {
            Ok(owners) => owners,
            Err(error) => {
                warn!(error = %error, "Failed to list WAL owners; skipping orphan recovery");
                return;
            }
        };
        // Segments this host kept from its last boot sealed before any shipper
        // was attached, so nothing else ever ships them. Best-effort, and done
        // before recovery appends anything.
        self.flush_segments_to(store).await;
        // Per lane, the first segment recovery has not re-shipped, seeded at the
        // active segment: every segment from there on is one recovery wrote.
        let mut reshipped_below: Vec<u64> = self
            .lanes
            .iter()
            .map(|lane| lane.active_seq.load(Ordering::Acquire))
            .collect();
        for owner in owners {
            let local_bytes = self.total_live_bytes();
            if local_bytes >= cfg.queue_max_bytes {
                warn!(
                    local_bytes,
                    max_bytes = cfg.queue_max_bytes,
                    "Local WAL reached capacity; stopping orphan recovery for remaining owners"
                );
                break;
            }
            let claim = match store.claim(&owner, Utc::now()).await {
                Ok(Some(claim)) => claim,
                Ok(None) => {
                    info!(owner, "Another task is already recovering this WAL owner");
                    continue;
                }
                Err(error) => {
                    warn!(owner, error = %error, "Failed to claim orphaned WAL segments");
                    continue;
                }
            };
            let recovery = store.while_claimed(
                &claim,
                self.recover_owner(cfg, store, &claim, &mut reshipped_below),
            );
            let Some((recovered_frames, left_behind)) = recovery.await else {
                continue;
            };
            if claim.is_lost() {
                // The new holder recovers the rest and owns the cleanup.
                warn!(owner, "A WAL owner claim was taken over mid-recovery");
            } else if left_behind > 0 {
                warn!(
                    owner,
                    left_behind,
                    "Keeping a WAL owner so a later boot retries its remaining segments"
                );
            } else {
                match store.release_owner(&claim).await {
                    Ok(ClaimRelease::Released) => {}
                    Ok(ClaimRelease::Lost) => {
                        warn!(owner, "A WAL owner claim was taken over before its cleanup");
                    }
                    Ok(ClaimRelease::SegmentsRemain) => warn!(
                        owner,
                        "Keeping a WAL owner whose segments appeared after recovery listed it"
                    ),
                    Err(error) => {
                        warn!(owner, error = %error, "Failed to retire a recovered WAL owner");
                    }
                }
            }
            if recovered_frames > 0 {
                metrics::wal_frames_recovered(recovered_frames as u64);
                info!(
                    owner,
                    frames = recovered_frames,
                    "Recovered orphaned WAL segments from the object store"
                );
            }
        }
    }

    /// Recover every segment of one claimed owner, stopping early if the claim
    /// is taken over. Returns the frames committed and how many segments stay in
    /// the bucket, or `None` if they could not be listed.
    async fn recover_owner(
        &self,
        cfg: &TinybirdConfig,
        store: &WalSegmentStore,
        claim: &OwnerClaim,
        reshipped_below: &mut [u64],
    ) -> Option<(usize, usize)> {
        let owner = claim.owner();
        let segments = match store.list_segments(owner).await {
            Ok(segments) => segments,
            Err(error) => {
                warn!(owner, error = %error, "Failed to list orphaned WAL segments");
                return None;
            }
        };
        let mut recovered_frames = 0usize;
        // Segments still in the bucket after this pass. Any at all keeps the
        // owner discoverable so a later boot retries them.
        let mut left_behind = 0usize;
        let total = segments.len();
        for (index, segment) in segments.into_iter().enumerate() {
            // Checked between segments, never inside one: a segment is fetched,
            // re-committed and re-shipped as a unit.
            if claim.is_lost() {
                left_behind += total - index;
                break;
            }
            let local_bytes = self.total_live_bytes();
            if local_bytes >= cfg.queue_max_bytes {
                warn!(
                    owner,
                    local_bytes,
                    max_bytes = cfg.queue_max_bytes,
                    "Local WAL reached capacity; leaving remaining orphaned segments for a later boot"
                );
                left_behind += total - index;
                break;
            }
            let (frames, outcome) = self
                .recover_segment(cfg, store, owner, &segment, reshipped_below)
                .await;
            recovered_frames += frames;
            match outcome {
                SegmentRecovery::Released => {}
                SegmentRecovery::Kept => left_behind += 1,
                // Local disk or re-shipping is failing: carrying on would only
                // pile the rest onto this disk for a later boot to replay again.
                SegmentRecovery::Halted => {
                    left_behind += 1;
                    break;
                }
            }
        }
        Some((recovered_frames, left_behind))
    }

    /// Re-commit one orphaned segment to its local lane, re-ship that lane, and
    /// only then delete the source. Returns the frames committed and what became
    /// of the source object.
    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: each early return is a case where the source must stay"
    )]
    async fn recover_segment(
        &self,
        cfg: &TinybirdConfig,
        store: &WalSegmentStore,
        owner: &str,
        segment: &OrphanedSegment,
        reshipped_below: &mut [u64],
    ) -> (usize, SegmentRecovery) {
        let Some(lane) = Self::lane_for_key(&segment.lane_key, cfg) else {
            warn!(
                owner,
                lane_key = segment.lane_key,
                "Skipping an orphaned WAL segment for an unknown lane"
            );
            return (0, SegmentRecovery::Kept);
        };
        let bytes = match store.fetch_segment(segment).await {
            Ok(bytes) => bytes,
            Err(error) => {
                warn!(
                    owner,
                    key = segment.key,
                    error = %error,
                    "Failed to read an orphaned WAL segment"
                );
                return (0, SegmentRecovery::Kept);
            }
        };
        if segment.size > 0 && bytes.is_empty() {
            warn!(
                owner,
                key = segment.key,
                expected_bytes = segment.size,
                "Orphaned WAL segment returned an empty (0-byte) payload; keeping source"
            );
            return (0, SegmentRecovery::Kept);
        }
        let encoded_frames: Vec<EncodedFrame> = decode_segment_frames(&bytes)
            .into_iter()
            .map(|frame| EncodedFrame {
                routing_key: 0, // the lane is already decided by the key
                org_id: frame.org_id,
                signal: frame.signal,
                destination: frame.destination,
                datasource: frame.datasource,
                retention_days: replayed_stamp(frame.signal, &frame.payload),
                row_count: frame.row_count,
                payload: Bytes::from(frame.payload),
            })
            .collect();
        // Bypass the per-lane cap (global disk cap is enforced between segments):
        // write the whole recovered segment with one fsync instead of one per frame.
        let (recovered, committed) = match self.append_relocated_batch(lane, &encoded_frames).await
        {
            Ok(count) => (count, true),
            Err(error) => {
                warn!(
                    owner,
                    key = segment.key,
                    error = %error,
                    "Failed to re-commit an orphaned WAL segment"
                );
                (0, false)
            }
        };
        // Sealed and re-shipped even after a partial commit, so whatever did
        // land is exported; the source stays for a later boot.
        let reshipped = self
            .reship_lane(store, lane, &mut reshipped_below[lane])
            .await;
        if !(committed && reshipped) {
            return (recovered, SegmentRecovery::Halted);
        }
        if let Err(error) = store.release_key(&segment.key).await {
            warn!(
                owner,
                key = segment.key,
                error = %error,
                "Failed to delete a recovered WAL segment"
            );
            return (recovered, SegmentRecovery::Kept);
        }
        (recovered, SegmentRecovery::Released)
    }

    /// Seal `lane` and ship every segment from `*reshipped_below` up to the new
    /// active one, advancing it past each that lands. False when any did not,
    /// so the caller keeps the source object those frames came from.
    async fn reship_lane(
        &self,
        store: &WalSegmentStore,
        lane: usize,
        reshipped_below: &mut u64,
    ) -> bool {
        let Ok(lane) = self.lane(lane) else {
            return false;
        };
        if let Err(error) = lane.seal_if_dirty_async().await {
            warn!(
                shard = lane.shard,
                destination = lane.destination.as_str(),
                %error,
                "Failed to seal a WAL lane segment after recovery"
            );
            return false;
        }
        // Nothing exports during recovery, so each of these is still on disk.
        let active = lane.active_seq.load(Ordering::Acquire);
        for seq in *reshipped_below..active {
            let Some(bytes) = lane.read_segment_async(seq).await else {
                return false;
            };
            let len = bytes.len() as u64;
            if let Err(error) = store.put_segment(&lane.lane_key, seq, bytes).await {
                warn!(
                    shard = lane.shard,
                    destination = lane.destination.as_str(),
                    segment = seq,
                    error_kind = error.error_kind(),
                    %error,
                    "Failed to re-ship a recovered WAL segment"
                );
                return false;
            }
            metrics::wal_segment_shipped(lane.shard, lane.destination.as_str(), len);
            *reshipped_below = seq + 1;
        }
        true
    }

    fn lane(&self, lane: usize) -> Result<Arc<WalLane>, String> {
        self.lanes
            .get(lane)
            .map(Arc::clone)
            .ok_or_else(|| format!("invalid WAL lane {lane}"))
    }

    #[cfg(test)]
    async fn append(&self, lane: usize, frame: &EncodedFrame) -> Result<(u64, u64, u64), String> {
        let (sender, landed) = std::sync::mpsc::channel();
        let deliver: Delivery = Box::new(move |seq, start, end| {
            sender.send((seq, start, end)).ok();
        });
        self.append_delivering(lane, encode_wal_frame(frame)?, Bytes::new(), true, deliver)
            .await?;
        landed
            .recv()
            .map_err(|_| "a durable append was never delivered".to_owned())
    }

    /// Frames relocated at boot: no cap, and nothing to deliver, because the
    /// lane replays them from disk.
    async fn append_relocated(&self, lane: usize, frame: &EncodedFrame) -> Result<(), String> {
        self.append_relocated_batch(lane, std::slice::from_ref(frame))
            .await
            .map(|_| ())
    }

    /// Relocate a batch of frames (one recovered segment) with a single fsync
    /// per local segment instead of one fsync per frame.
    async fn append_relocated_batch(
        &self,
        lane: usize,
        frames: &[EncodedFrame],
    ) -> Result<usize, String> {
        if frames.is_empty() {
            return Ok(0);
        }
        let mut encoded = Vec::with_capacity(frames.len());
        for frame in frames {
            encoded.push(encode_wal_frame(frame)?);
        }
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.append_relocated_batch_blocking(&encoded))
            .await
            .map_err(|error| format!("join WAL relocated batch append: {error}"))?
    }

    /// Append an encoded frame and return once it is durable. If the caller is
    /// dropped before the frame is written to disk, the append aborts without
    /// writing; once written and fsynced, `deliver` always runs so disk and the
    /// export channel stay consistent.
    #[hotpath::measure]
    async fn append_delivering(
        &self,
        lane: usize,
        head: Vec<u8>,
        payload: Bytes,
        enforce_cap: bool,
        deliver: Delivery,
    ) -> Result<Appended, String> {
        let lane_ref = self.lane(lane)?;
        let (waiting, still_waiting) = WaitingCaller::new();
        let appended = tokio::task::spawn_blocking(move || {
            lane_ref.append_blocking_if_waiting(
                &head,
                &payload,
                enforce_cap,
                Some(&still_waiting),
                deliver,
            )
        })
        .await
        .map_err(|error| format!("join WAL append: {error}"))?;
        drop(waiting);
        appended
    }

    /// Bytes committed but not yet exported across every lane.
    fn backlog_bytes(&self) -> u64 {
        self.lanes.iter().map(|lane| lane.backlog_bytes()).sum()
    }

    async fn replay_segments(&self, lane: usize) -> Result<(SegmentCursor, Vec<u64>), String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_replay_segments(&lane_ref))
            .await
            .map_err(|error| format!("join WAL replay list: {error}"))?
    }

    async fn replay_segment(
        &self,
        lane: usize,
        seq: u64,
        start_offset: u64,
        payload_budget: Option<Arc<ExportQueuePayloadBudget>>,
    ) -> Result<Vec<QueuedFrame>, String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || {
            replay_segment(lane, &lane_ref, seq, start_offset, payload_budget.as_ref())
        })
        .await
        .map_err(|error| format!("join WAL replay segment: {error}"))?
    }

    async fn read_frame_payloads(
        &self,
        lane: usize,
        coords: Vec<(u64, u64, u64)>,
    ) -> Result<Vec<Vec<u8>>, String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.read_frame_payloads(&coords))
            .await
            .map_err(|error| format!("join WAL frame payload reload: {error}"))?
    }

    fn forget_committed(&self, lane: usize, bytes: u64) {
        if let Some(lane_ref) = self.lanes.get(lane) {
            lane_ref.forget_committed(bytes);
        }
    }

    #[cfg(test)]
    async fn replay(&self, lane: usize) -> Result<Vec<QueuedFrame>, String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || replay_lane(lane, &lane_ref))
            .await
            .map_err(|error| format!("join WAL replay: {error}"))?
    }

    #[hotpath::measure]
    async fn mark_exported(
        &self,
        lane: usize,
        cursor: SegmentCursor,
        bytes: u64,
    ) -> Result<(), String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.mark_exported_blocking(cursor, bytes))
            .await
            .map_err(|error| format!("join WAL cursor: {error}"))?
    }

    async fn reclaim_empty_replayed(
        &self,
        lane: usize,
        seq: u64,
        offset: u64,
    ) -> Result<(), String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.reclaim_empty_replayed_blocking(seq, offset))
            .await
            .map_err(|error| format!("join WAL empty replay reclaim: {error}"))?
    }
}

/// One WAL lane driven directly, for `benches/wal_append_bench.rs`: the real
/// append path with an injected fsync, without an export pipeline behind it.
#[doc(hidden)]
pub struct WalLaneBench {
    lane: WalLane,
}

impl std::fmt::Debug for WalLaneBench {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WalLaneBench")
            .field("dir", &self.lane.dir)
            .finish()
    }
}

impl WalLaneBench {
    pub fn open(queue_dir: &Path, segment_max_bytes: u64, sync: WalSync) -> Result<Self, String> {
        let lane = WalLane::open(
            0,
            ExportDestination::Tinybird,
            queue_dir,
            segment_max_bytes,
            u64::MAX,
            sync,
        )?;
        Ok(Self { lane })
    }

    /// Append one frame carrying `payload`; returns once it is durable.
    pub fn append(&self, payload: Vec<u8>) -> Result<(), String> {
        let encoded = encode_wal_frame(&EncodedFrame {
            routing_key: 0,
            org_id: "org_bench".to_owned(),
            signal: TelemetrySignal::Logs,
            destination: ExportDestination::Tinybird,
            datasource: "logs".to_owned(),
            retention_days: None,
            row_count: 1,
            payload: Bytes::from(payload),
        })?;
        self.lane
            .append_blocking(&encoded, &[], true, Box::new(|_, _, _| {}))
            .map(|_| ())
    }
}

/// Keep this task's owner marker fresh, so a booting task can tell a live
/// writer's segments from a dead one's. Ends once the owner is retired.
async fn run_owner_heartbeat(store: Arc<WalSegmentStore>, interval: Duration) {
    loop {
        match store.heartbeat().await {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => warn!(error = %error, "Failed to refresh the WAL owner heartbeat"),
        }
        sleep(interval).await;
    }
}

/// What one export pass did with its batch.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ExportPass {
    Done,
    /// Stopped before advancing the cursor; the batch is sent again.
    Fenced,
}

/// How often a held export rechecks whether the owner's heartbeat landed.
const UPLOAD_FENCE_RECHECK: Duration = Duration::from_secs(1);

/// Resolves once the owner is fenced and one of `segments` was uploaded. A
/// segment can be uploaded mid-export, so a fence alone is checked again later.
async fn until_uploads_fenced(
    store: &WalSegmentStore,
    lane_key: &str,
    segments: impl Fn() -> Vec<u64>,
) {
    loop {
        store.until_fenced().await;
        if segments()
            .iter()
            .any(|seq| store.segment_fence(lane_key, *seq) != SegmentFence::Live)
        {
            return;
        }
        sleep(UPLOAD_FENCE_RECHECK).await;
    }
}

/// Uploads tried for one sealed segment before it is left local-only.
const SEGMENT_SHIP_ATTEMPTS: u32 = 3;

/// Base delay for the first retry of a failed segment upload or delete.
const SEGMENT_SHIP_RETRY_DELAY: Duration = Duration::from_millis(500);

/// Maximum backoff between retries of a failed segment upload or delete.
const SEGMENT_SHIP_RETRY_MAX: Duration = Duration::from_secs(4);

/// Retries after an initial failed segment DELETE (3 total attempts).
const SEGMENT_DELETE_RETRIES: u32 = 2;

/// Short exponential backoff with equal jitter in `[base/2, base]` for
/// retryable S3 shipper errors.
fn ship_retry_delay(attempt: u32) -> Duration {
    let shift = attempt.saturating_sub(1).min(4);
    let base_ms = u64::try_from(SEGMENT_SHIP_RETRY_DELAY.as_millis())
        .unwrap_or(500)
        .saturating_mul(1u64 << shift)
        .min(u64::try_from(SEGMENT_SHIP_RETRY_MAX.as_millis()).unwrap_or(4_000));
    let half = base_ms / 2;
    let rand = u64::try_from(uuid::Uuid::new_v4().as_u128() & u128::from(u64::MAX))
        .unwrap_or_default();
    let jitter = if half == 0 { 0 } else { rand % (half + 1) };
    Duration::from_millis(half + jitter)
}

/// Resolves once `shutdown` becomes `true`. Stays pending if the sender is
/// dropped without signalling shutdown.
async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if shutdown.wait_for(|stopped| *stopped).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// A sealed segment the shipper still owes an upload: waiting out the ship
/// grace, or waiting to retry a failed attempt.
struct PendingShip {
    lane: usize,
    seq: u64,
    due: tokio::time::Instant,
    /// Uploads already tried. Past zero the object may exist in the bucket.
    attempts: u32,
}

async fn sleep_until_due(due: Option<tokio::time::Instant>) {
    match due {
        Some(due) => tokio::time::sleep_until(due).await,
        None => std::future::pending().await,
    }
}

/// Ship and retire segments for one shipper's share of the lanes.
///
/// A sealed segment waits `ship_grace` before its upload, and one that exports
/// meanwhile is never uploaded: the bucket holds what the exporter is behind
/// on, not the traffic. Events arrive in the order their lane produced them,
/// so an `Exported` for a segment always follows the `Sealed` that queued it.
fn run_segment_shipper(
    lanes: Vec<Arc<WalLane>>,
    store: Arc<WalSegmentStore>,
    mut receiver: mpsc::Receiver<SegmentEvent>,
    mut shutdown: watch::Receiver<bool>,
) -> impl std::future::Future<Output = ()> {
    // Per lane, the next segment expected to seal, read when the shipper is created.
    // A lane seals in sequence, so a `Sealed` past it means dropped events: ship the gap.
    let mut next_sealed: Vec<u64> = lanes
        .iter()
        .map(|lane| lane.active_seq.load(Ordering::Acquire))
        .collect();
    let grace = store.ship_grace();
    async move {
        let mut pending: Vec<PendingShip> = Vec::new();
        let mut fenced_until: Option<tokio::time::Instant> = None;
        loop {
            if *shutdown.borrow() {
                drain_exported_deletes(
                    &mut receiver,
                    &lanes,
                    &mut next_sealed,
                    &mut pending,
                    &store,
                    grace,
                )
                .await;
                return;
            }
            let min_due = pending.iter().map(|ship| ship.due).min();
            let next_due = match (min_due, fenced_until) {
                (Some(due), Some(until)) => Some(due.max(until)),
                (Some(due), None) => Some(due),
                (None, _) => None,
            };
            // Unbiased, so slow deletes cannot starve due uploads, nor uploads the events.
            tokio::select! {
                () = wait_for_shutdown(&mut shutdown) => {
                    drain_exported_deletes(
                        &mut receiver,
                        &lanes,
                        &mut next_sealed,
                        &mut pending,
                        &store,
                        grace,
                    )
                    .await;
                    return;
                }
                event = receiver.recv() => {
                    let Some(event) = event else {
                        return;
                    };
                    if let Some((lane_ref, seq)) = apply_shipper_event(
                        event,
                        &lanes,
                        &mut next_sealed,
                        &mut pending,
                        &store,
                        grace,
                    ) {
                        // Let an already-started delete of an exported segment finish
                        // instead of abandoning it to be replayed by a successor.
                        delete_segment_with_retry(lane_ref, &store, seq).await;
                    }
                }
                () = sleep_until_due(next_due) => {
                    // Check the fence once per wakeup instead of popping and
                    // re-queuing every pending segment while fenced.
                    match store.upload_fence() {
                        SegmentFence::Hold => {
                            fenced_until =
                                Some(tokio::time::Instant::now() + UPLOAD_FENCE_RECHECK);
                            continue;
                        }
                        SegmentFence::Claimed => {
                            pending.clear();
                            fenced_until = None;
                            continue;
                        }
                        SegmentFence::Live => {
                            fenced_until = None;
                        }
                    }
                    let Some(index) = pending
                        .iter()
                        .enumerate()
                        .min_by_key(|(_, ship)| ship.due)
                        .map(|(index, _)| index)
                    else {
                        continue;
                    };
                    let ship = pending.swap_remove(index);
                    let Some(lane_ref) = lanes.get(ship.lane) else {
                        continue;
                    };
                    let ship_fut = ship_sealed_segment(lane_ref, &store, ship.seq);
                    tokio::pin!(ship_fut);
                    let outcome = tokio::select! {
                        biased;
                        () = wait_for_shutdown(&mut shutdown) => {
                            // Give an already-started PUT a bounded chance to settle
                            // before returning so `retire()` cannot race an in-flight upload.
                            drop(
                                tokio::time::timeout(
                                    SHIPPER_SHUTDOWN_SETTLE_TIMEOUT,
                                    &mut ship_fut,
                                )
                                .await,
                            );
                            drain_exported_deletes(
                                &mut receiver,
                                &lanes,
                                &mut next_sealed,
                                &mut pending,
                                &store,
                                grace,
                            )
                            .await;
                            return;
                        }
                        outcome = &mut ship_fut => outcome,
                    };
                    match outcome {
                        ShipOutcome::Done => {}
                        // Nothing was sent, so no attempt is spent. Exporting the segment ends the wait.
                        ShipOutcome::Fenced => {
                            pending.push(ship);
                            fenced_until =
                                Some(tokio::time::Instant::now() + UPLOAD_FENCE_RECHECK);
                        }
                        ShipOutcome::Failed => {
                            let attempts = ship.attempts + 1;
                            if attempts < SEGMENT_SHIP_ATTEMPTS {
                                pending.push(PendingShip {
                                    due: tokio::time::Instant::now() + ship_retry_delay(attempts),
                                    attempts,
                                    ..ship
                                });
                            } else {
                                warn!(
                                    shard = lane_ref.shard,
                                    destination = lane_ref.destination.as_str(),
                                    segment = ship.seq,
                                    attempts,
                                    "Leaving a WAL segment local-only after its uploads failed"
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Drain queued `Exported` events on clean shutdown so segments already exported
/// to the warehouse are deleted from S3 before the owner retires.
async fn drain_exported_deletes(
    receiver: &mut tokio::sync::mpsc::Receiver<SegmentEvent>,
    lanes: &[Arc<WalLane>],
    next_sealed: &mut [u64],
    pending: &mut Vec<PendingShip>,
    store: &WalSegmentStore,
    grace: Duration,
) {
    while let Ok(event) = receiver.try_recv() {
        if let Some((lane_ref, seq)) =
            apply_shipper_event(event, lanes, next_sealed, pending, store, grace)
        {
            delete_segment_with_retry(lane_ref, store, seq).await;
        }
    }
}

/// Update `pending` for one shipper event; returns `(lane, seq)` when an
/// exported segment should be deleted from the object store.
fn apply_shipper_event<'a>(
    event: SegmentEvent,
    lanes: &'a [Arc<WalLane>],
    next_sealed: &mut [u64],
    pending: &mut Vec<PendingShip>,
    store: &WalSegmentStore,
    grace: Duration,
) -> Option<(&'a Arc<WalLane>, u64)> {
    let (SegmentEvent::Sealed { lane, seq } | SegmentEvent::Exported { lane, seq }) = event;
    let (Some(lane_ref), Some(next)) = (lanes.get(lane), next_sealed.get_mut(lane)) else {
        return None;
    };
    match event {
        SegmentEvent::Sealed { .. } => {
            let from = (*next).min(seq);
            *next = (*next).max(seq.saturating_add(1));
            let due = tokio::time::Instant::now() + grace;
            for sealed in from..=seq {
                // The store is not keeping up; this one stays local-only.
                if pending.len() >= SEGMENT_SHIPPER_QUEUE {
                    metrics::wal_ship_dropped(lane_ref.shard, lane_ref.destination.as_str());
                    continue;
                }
                pending.push(PendingShip {
                    lane,
                    seq: sealed,
                    due,
                    attempts: 0,
                });
            }
            None
        }
        SegmentEvent::Exported { .. } => {
            let waiting = pending
                .iter()
                .position(|ship| ship.lane == lane && ship.seq == seq)
                .map(|index| pending.swap_remove(index));
            // Never uploaded, so the bucket holds nothing to delete, unless
            // the shutdown flush uploaded it outside the shipper.
            if waiting.is_some_and(|ship| ship.attempts == 0) && !store.shutdown_flush_started() {
                metrics::wal_ship_skipped(lane_ref.shard, lane_ref.destination.as_str());
                None
            } else {
                Some((lane_ref, seq))
            }
        }
    }
}

/// Delete a segment from S3 with bounded retries on retryable errors.
async fn delete_segment_with_retry(lane: &WalLane, store: &WalSegmentStore, seq: u64) {
    for attempt in 0..=SEGMENT_DELETE_RETRIES {
        match store.delete_segment(&lane.lane_key, seq).await {
            Ok(()) => return,
            Err(error) => {
                if attempt < SEGMENT_DELETE_RETRIES
                    && error.is_retryable()
                    && !store.is_claimed()
                    && !store.is_retired()
                {
                    sleep(ship_retry_delay(attempt + 1)).await;
                    continue;
                }
                report_ship_failure(lane, seq, &error);
                return;
            }
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
enum ShipOutcome {
    /// Uploaded, or no longer owed (exported, gone, permanent rejection, or ceded).
    Done,
    /// Refused before any request while this owner cannot prove it is alive.
    Fenced,
    /// The PUT failed with a retryable error and is worth another attempt.
    Failed,
}

/// Upload one sealed segment, unless it exported first.
async fn ship_sealed_segment(lane: &Arc<WalLane>, store: &WalSegmentStore, seq: u64) -> ShipOutcome {
    // Only reached when the segment's `Exported` event was dropped or is still queued.
    if lane.is_exported(seq) {
        metrics::wal_ship_skipped(lane.shard, lane.destination.as_str());
        return ShipOutcome::Done;
    }
    // Checked before reading the segment, so a long fence does not re-read it every second.
    match store.upload_fence() {
        SegmentFence::Live => {}
        SegmentFence::Hold => return ShipOutcome::Fenced,
        SegmentFence::Claimed => return ShipOutcome::Done,
    }
    let Some(bytes) = lane.read_segment_async(seq).await else {
        return ShipOutcome::Done;
    };
    let len = bytes.len() as u64;
    match store.put_segment(&lane.lane_key, seq, bytes).await {
        Ok(()) => {
            metrics::wal_segment_shipped(lane.shard, lane.destination.as_str(), len);
            if lane.is_exported(seq) {
                delete_segment_with_retry(lane, store, seq).await;
            }
            ShipOutcome::Done
        }
        Err(PutSegmentError::Fenced) => ShipOutcome::Fenced,
        Err(PutSegmentError::Claimed) => ShipOutcome::Done,
        Err(PutSegmentError::Store(error)) => {
            report_ship_failure(lane, seq, &error);
            if error.is_retryable() {
                ShipOutcome::Failed
            } else {
                ShipOutcome::Done
            }
        }
    }
}

fn report_ship_failure(lane: &WalLane, seq: u64, error: &crate::aws::S3Error) {
    metrics::wal_ship_failed(lane.shard, lane.destination.as_str(), error.error_kind());
    warn!(
        shard = lane.shard,
        destination = lane.destination.as_str(),
        segment = seq,
        error_kind = error.error_kind(),
        %error,
        "WAL segment shipping failed"
    );
}

fn write_cursor(path: &Path, cursor: SegmentCursor) -> Result<(), String> {
    let tmp = path.with_extension("cursor.tmp");
    let mut cursor_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|error| format!("open WAL cursor temp: {error}"))?;
    cursor_file
        .write_all(format!("{} {}", cursor.seq, cursor.offset).as_bytes())
        .map_err(|error| format!("write WAL cursor temp: {error}"))?;
    cursor_file
        .sync_all()
        .map_err(|error| format!("sync WAL cursor temp: {error}"))?;
    drop(cursor_file);
    std::fs::rename(&tmp, path).map_err(|error| format!("rename WAL cursor: {error}"))?;
    if let Some(parent) = path.parent() {
        if let Err(error) = File::open(parent).and_then(|dir| dir.sync_all()) {
            warn!(
                dir = %parent.display(),
                %error,
                "Failed to fsync WAL lane directory after updating cursor"
            );
        }
    }
    Ok(())
}

/// Read a lane cursor. A missing, empty or unparseable cursor reads as the
/// origin, which replays the lane from its oldest surviving segment.
fn read_cursor(path: &Path) -> SegmentCursor {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return SegmentCursor::default();
    };
    let mut parts = raw.split_whitespace();
    let (Some(seq), Some(offset)) = (parts.next(), parts.next()) else {
        return SegmentCursor::default();
    };
    let (Ok(seq), Ok(offset)) = (seq.parse::<u64>(), offset.parse::<u64>()) else {
        return SegmentCursor::default();
    };
    SegmentCursor { seq, offset }
}

/// The cursor and ordered sealed segments this lane still owes.
fn lane_replay_segments(lane_ref: &WalLane) -> Result<(SegmentCursor, Vec<u64>), String> {
    let cursor = lane_ref
        .export
        .lock()
        .map_err(|_| "WAL lane mutex poisoned".to_owned())?
        .cursor;
    // The active segment was opened empty by `WalLane::open` and is the one
    // appends are landing in; nothing in it predates this process.
    let active = lane_ref.active_seq.load(Ordering::Acquire);
    let segments = list_segments(&lane_ref.dir)?
        .into_iter()
        .filter(|seq| *seq >= cursor.seq && *seq < active)
        .collect();
    Ok((cursor, segments))
}

/// Every frame in one segment from `start_offset` onward.
///
/// A segment that fails to decode gives up its tail so corruption in one 8 MiB
/// file does not cost the rest of the lane.
fn replay_segment(
    lane: usize,
    lane_ref: &WalLane,
    seq: u64,
    start_offset: u64,
    payload_budget: Option<&Arc<ExportQueuePayloadBudget>>,
) -> Result<Vec<QueuedFrame>, String> {
    let shard = lane / LANES_PER_SHARD;
    let path = segment_path(&lane_ref.dir, seq);
    let mut file = OpenOptions::new()
        .read(true)
        .open(&path)
        .map_err(|error| format!("open WAL replay {}: {error}", path.display()))?;
    let file_len = file
        .metadata()
        .map_err(|error| format!("stat WAL replay {}: {error}", path.display()))?
        .len();
    let recorded_end = lane_ref
        .torn_ends
        .lock()
        .ok()
        .and_then(|ends| ends.get(&seq).copied())
        .map(|end| end.min(file_len));
    let read_limit = recorded_end.unwrap_or(file_len);
    let mut offset = start_offset;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek WAL replay: {error}"))?;
    let mut frames = Vec::new();
    while offset < read_limit {
        let start = offset;
        let mut bounded = (&mut file).take(read_limit - start);
        let frame = match read_wal_frame(&mut bounded, start) {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(WalReadError::Io(error)) => {
                return Err(format!("read WAL replay {}: {error}", path.display()));
            }
            Err(WalReadError::Corrupt(error)) => {
                warn!(
                    shard,
                    destination = lane_ref.destination.as_str(),
                    segment = seq,
                    offset = start,
                    %error,
                    "Dropping the tail of a corrupt ingest WAL segment"
                );
                break;
            }
        };
        offset = frame.end;
        let queued_bytes = frame.payload.len() as u64;
        let retention_days = replayed_stamp(frame.signal, &frame.payload);
        let payload = FramePayload::from_bytes(Bytes::from(frame.payload), payload_budget);
        frames.push(QueuedFrame {
            shard,
            segment: seq,
            start,
            end: frame.end,
            org_id: frame.org_id,
            queued_bytes,
            signal: frame.signal,
            destination: frame.destination,
            datasource: frame.datasource,
            retention_days,
            row_count: frame.row_count,
            payload,
            // Replayed from disk after a restart: the originating trace is gone.
            source_span: None,
            // Stamped now, not at the original commit, which did not survive
            // the restart: a recovered backlog gets a full `queue_max_age`
            // window to export in instead of being shed on sight.
            enqueued_at: Instant::now(),
        });
    }
    if offset < read_limit {
        if let Ok(mut ends) = lane_ref.torn_ends.lock() {
            ends.insert(seq, offset);
        }
        lane_ref.forget_committed(read_limit - offset);
    }
    Ok(frames)
}

/// Every frame this lane still owes, oldest segment first.
#[cfg(test)]
fn replay_lane(lane: usize, lane_ref: &WalLane) -> Result<Vec<QueuedFrame>, String> {
    let (cursor, segments) = lane_replay_segments(lane_ref)?;
    let mut frames = Vec::new();
    for seq in segments {
        let start_offset = if seq == cursor.seq { cursor.offset } else { 0 };
        frames.extend(replay_segment(lane, lane_ref, seq, start_offset, None)?);
    }
    Ok(frames)
}

/// Every frame in a segment downloaded from the object store.
///
/// A segment is a plain frame stream, so this is the replay reader over bytes
/// instead of a file. A truncated or corrupt tail ends the segment rather than
/// failing it: the frames before it are still good.
fn decode_segment_frames(bytes: &[u8]) -> Vec<DecodedWalFrame> {
    let mut reader = std::io::Cursor::new(bytes);
    let mut offset = 0u64;
    let mut frames = Vec::new();
    loop {
        match read_wal_frame(&mut reader, offset) {
            Ok(Some(frame)) => {
                offset = frame.end;
                frames.push(frame);
            }
            Ok(None) => return frames,
            Err(error) => {
                warn!(offset, %error, "Dropping the tail of a corrupt recovered WAL segment");
                return frames;
            }
        }
    }
}

/// Read every surviving frame from a pre-segment WAL file, starting at its
/// persisted cursor. Returns an empty vec if the file is absent. Used by
/// `migrate_legacy_files` to relocate frames into lane segments.
fn read_legacy_frames(path: &Path, cursor_path: &Path) -> Result<Vec<DecodedWalFrame>, String> {
    let mut file = match OpenOptions::new().read(true).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("open legacy WAL: {error}")),
    };
    // Pre-segment cursors were a bare byte offset.
    let mut offset = std::fs::read_to_string(cursor_path)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .unwrap_or(0);
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek legacy WAL: {error}"))?;
    let mut frames = Vec::new();
    loop {
        let start = offset;
        let Some(frame) =
            read_wal_frame(&mut file, start).map_err(|error| error.to_string())?
        else {
            break;
        };
        offset = frame.end;
        frames.push(frame);
    }
    Ok(frames)
}

/// A whole WAL frame in one buffer, for frames moved between logs at boot.
fn encode_wal_frame(frame: &EncodedFrame) -> Result<Vec<u8>, String> {
    let mut out = wal_frame_head(frame)?;
    out.extend_from_slice(&frame.payload);
    Ok(out)
}

/// Everything of a WAL frame but its payload, which follows it in the segment.
fn wal_frame_head(frame: &EncodedFrame) -> Result<Vec<u8>, String> {
    let datasource = frame.datasource.as_bytes();
    let org_id = frame.org_id.as_bytes();
    // Every length below is written into a fixed-width header field, so the
    // conversion is the bounds check.
    let datasource_len =
        u16::try_from(datasource.len()).map_err(|_| "datasource name too long".to_owned())?;
    let org_id_len = u16::try_from(org_id.len()).map_err(|_| "org id too long".to_owned())?;
    let payload_len =
        u32::try_from(frame.payload.len()).map_err(|_| "WAL payload too large".to_owned())?;
    let row_count =
        u32::try_from(frame.row_count).map_err(|_| "WAL row count too large".to_owned())?;
    let mut crc = Crc32::new();
    crc.update(&[signal_tag(frame.signal)]);
    crc.update(&[destination_tag(frame.destination)]);
    crc.update(org_id);
    crc.update(datasource);
    crc.update(&frame.payload);
    let checksum = crc.finalize();

    let mut out = Vec::with_capacity(WAL_V3_HEADER_LEN + org_id.len() + datasource.len());
    out.extend_from_slice(WAL_MAGIC);
    out.push(3);
    out.push(signal_tag(frame.signal));
    out.push(destination_tag(frame.destination));
    out.extend_from_slice(&datasource_len.to_le_bytes());
    out.extend_from_slice(&org_id_len.to_le_bytes());
    out.extend_from_slice(&payload_len.to_le_bytes());
    out.extend_from_slice(&row_count.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(org_id);
    out.extend_from_slice(datasource);
    Ok(out)
}

struct DecodedWalFrame {
    end: u64,
    org_id: String,
    signal: TelemetrySignal,
    destination: ExportDestination,
    datasource: String,
    row_count: usize,
    payload: Vec<u8>,
}

#[derive(Debug)]
enum WalReadError {
    /// On-disk frame was truncated, had invalid magic/tags, or failed checksum/UTF-8 validation.
    Corrupt(String),
    /// Transient or OS-level disk I/O error; unread bytes must not be discarded as corrupt.
    Io(String),
}

impl std::fmt::Display for WalReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Corrupt(message) | Self::Io(message) => f.write_str(message),
        }
    }
}

fn map_wal_read_error(context: &str, error: &std::io::Error) -> WalReadError {
    if error.kind() == std::io::ErrorKind::UnexpectedEof {
        WalReadError::Corrupt(format!("{context}: {error}"))
    } else {
        WalReadError::Io(format!("{context}: {error}"))
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "a binary header parsed field by field, each with its own bounds check"
)]
fn read_wal_frame(
    file: &mut impl Read,
    start: u64,
) -> Result<Option<DecodedWalFrame>, WalReadError> {
    let mut prefix = [0u8; 6];
    let mut read = 0usize;
    while read < prefix.len() {
        match file.read(&mut prefix[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(map_wal_read_error("read WAL header", &error)),
        }
    }
    if read == 0 {
        return Ok(None);
    }
    if read < prefix.len() {
        warn!(offset = start, "Ignoring partial WAL header");
        return Ok(None);
    }
    if &prefix[0..4] != WAL_MAGIC {
        return Err(WalReadError::Corrupt(format!(
            "invalid WAL magic at offset {start}"
        )));
    }
    let version = prefix[4];
    let signal = signal_from_tag(prefix[5]).ok_or_else(|| {
        WalReadError::Corrupt(format!("invalid WAL signal tag {} at offset {start}", prefix[5]))
    })?;

    let (destination, org_id_len, datasource_len, payload_len, row_count, checksum, header_len) =
        match version {
            1 => {
                let mut rest = [0u8; WAL_V1_HEADER_LEN - 6];
                file.read_exact(&mut rest)
                    .map_err(|error| map_wal_read_error("read WAL v1 header", &error))?;
                (
                    ExportDestination::Tinybird,
                    0usize,
                    u16::from_le_bytes([rest[0], rest[1]]) as usize,
                    u32::from_le_bytes([rest[2], rest[3], rest[4], rest[5]]) as usize,
                    u32::from_le_bytes([rest[6], rest[7], rest[8], rest[9]]) as usize,
                    u32::from_le_bytes([rest[10], rest[11], rest[12], rest[13]]),
                    WAL_V1_HEADER_LEN,
                )
            }
            2 => {
                let mut rest = [0u8; WAL_V2_HEADER_LEN - 6];
                file.read_exact(&mut rest)
                    .map_err(|error| map_wal_read_error("read WAL v2 header", &error))?;
                (
                    ExportDestination::Tinybird,
                    u16::from_le_bytes([rest[2], rest[3]]) as usize,
                    u16::from_le_bytes([rest[0], rest[1]]) as usize,
                    u32::from_le_bytes([rest[4], rest[5], rest[6], rest[7]]) as usize,
                    u32::from_le_bytes([rest[8], rest[9], rest[10], rest[11]]) as usize,
                    u32::from_le_bytes([rest[12], rest[13], rest[14], rest[15]]),
                    WAL_V2_HEADER_LEN,
                )
            }
            3 => {
                let mut rest = [0u8; WAL_V3_HEADER_LEN - 6];
                file.read_exact(&mut rest)
                    .map_err(|error| map_wal_read_error("read WAL v3 header", &error))?;
                let destination = destination_from_tag(rest[0]).ok_or_else(|| {
                    WalReadError::Corrupt(format!(
                        "invalid WAL destination tag {} at offset {start}",
                        rest[0]
                    ))
                })?;
                (
                    destination,
                    u16::from_le_bytes([rest[3], rest[4]]) as usize,
                    u16::from_le_bytes([rest[1], rest[2]]) as usize,
                    u32::from_le_bytes([rest[5], rest[6], rest[7], rest[8]]) as usize,
                    u32::from_le_bytes([rest[9], rest[10], rest[11], rest[12]]) as usize,
                    u32::from_le_bytes([rest[13], rest[14], rest[15], rest[16]]),
                    WAL_V3_HEADER_LEN,
                )
            }
            _ => {
                return Err(WalReadError::Corrupt(format!(
                    "unsupported WAL version {version} at offset {start}"
                )))
            }
        };

    let mut org_id = vec![0u8; org_id_len];
    if org_id_len > 0 {
        file.read_exact(&mut org_id)
            .map_err(|error| map_wal_read_error("read WAL org id", &error))?;
    }

    let mut datasource = vec![0u8; datasource_len];
    file.read_exact(&mut datasource)
        .map_err(|error| map_wal_read_error("read WAL datasource", &error))?;
    // The length is an unverified header field (up to 4 GiB), so the buffer
    // grows with the bytes actually read instead of being allocated up front.
    let mut payload = Vec::with_capacity(payload_len.min(WAL_PAYLOAD_PREALLOC_MAX));
    let payload_read = file
        .by_ref()
        .take(payload_len as u64)
        .read_to_end(&mut payload)
        .map_err(|error| map_wal_read_error("read WAL payload", &error))?;
    if payload_read != payload_len {
        return Err(WalReadError::Corrupt(format!(
            "truncated WAL payload at offset {start}"
        )));
    }

    let mut crc = Crc32::new();
    crc.update(&[signal_tag(signal)]);
    if version >= 3 {
        crc.update(&[destination_tag(destination)]);
    }
    if version >= 2 {
        crc.update(&org_id);
    }
    crc.update(&datasource);
    crc.update(&payload);
    if crc.finalize() != checksum {
        return Err(WalReadError::Corrupt(format!(
            "WAL checksum mismatch at offset {start}"
        )));
    }

    let org_id = String::from_utf8(org_id)
        .map_err(|error| WalReadError::Corrupt(format!("WAL org id utf8 error: {error}")))?;
    let datasource = String::from_utf8(datasource)
        .map_err(|error| WalReadError::Corrupt(format!("WAL datasource utf8 error: {error}")))?;
    let end =
        start + header_len as u64 + org_id_len as u64 + datasource_len as u64 + payload_len as u64;
    Ok(Some(DecodedWalFrame {
        end,
        org_id,
        signal,
        destination,
        datasource,
        row_count: row_count.max(1),
        payload,
    }))
}

fn signal_tag(signal: TelemetrySignal) -> u8 {
    match signal {
        TelemetrySignal::Traces => 1,
        TelemetrySignal::Logs => 2,
        TelemetrySignal::Metrics => 3,
        TelemetrySignal::SessionReplays => 4,
        TelemetrySignal::SessionEvents => 5,
        TelemetrySignal::ProductEvents => 6,
        TelemetrySignal::AuditTrail => 7,
        TelemetrySignal::Profiles => 8,
    }
}

fn signal_from_tag(tag: u8) -> Option<TelemetrySignal> {
    match tag {
        1 => Some(TelemetrySignal::Traces),
        2 => Some(TelemetrySignal::Logs),
        3 => Some(TelemetrySignal::Metrics),
        4 => Some(TelemetrySignal::SessionReplays),
        5 => Some(TelemetrySignal::SessionEvents),
        6 => Some(TelemetrySignal::ProductEvents),
        7 => Some(TelemetrySignal::AuditTrail),
        8 => Some(TelemetrySignal::Profiles),
        _ => None,
    }
}

/// Wire tags are permanent: a WAL file written by one binary is replayed by the
/// next one, so a tag may be added but never reassigned. Tag 3 is burned — it
/// was the Tinybird mirror, and frames carrying it may still sit in
/// `shard-NNN-tinybird_mirror` lane files that this binary no longer opens.
/// Never hand it to a new destination.
fn destination_tag(destination: ExportDestination) -> u8 {
    match destination {
        ExportDestination::Tinybird => 1,
        ExportDestination::ClickHouse => 2,
    }
}

fn destination_from_tag(tag: u8) -> Option<ExportDestination> {
    match tag {
        1 => Some(ExportDestination::Tinybird),
        2 => Some(ExportDestination::ClickHouse),
        _ => None,
    }
}

fn add_org_queue_bytes(counters: &Arc<DashMap<String, Arc<AtomicU64>>>, org_id: &str, bytes: u64) {
    if org_id.is_empty() || bytes == 0 {
        return;
    }
    let counter = counters
        .entry(org_id.to_owned())
        .or_insert_with(|| Arc::new(AtomicU64::new(0)))
        .clone();
    let current = counter.fetch_add(bytes, Ordering::AcqRel) + bytes;
    metrics::org_queue_bytes(org_id, current);
}

/// Holds an org's reserved queue bytes until the frame reaches its lane.
///
/// The reservation deliberately outlives the request — `commit_frames` reserves
/// before the WAL append and the export worker releases after the export — but
/// only once the frame is actually in the channel. Between the two sits the
/// `wal.append` await, and an await is a cancellation point: axum drops the
/// handler future when the client disconnects, and now also when the request
/// timeout fires. Dropped there, nobody released the bytes and nobody ever
/// would, so the org's counter drifted up permanently until it was throttled by
/// a queue that did not exist.
struct OrgBytesReservation {
    counters: Arc<DashMap<String, Arc<AtomicU64>>>,
    org_id: String,
    bytes: u64,
    committed: bool,
}

impl OrgBytesReservation {
    /// Moves up to `bytes` of this reservation to the caller, who now owns their
    /// release; returns how many moved.
    fn split(&mut self, bytes: u64) -> u64 {
        let moved = bytes.min(self.bytes);
        self.bytes -= moved;
        moved
    }

    /// The frame is on its way to the lane; the export worker owns the release
    /// from here.
    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for OrgBytesReservation {
    fn drop(&mut self) {
        if !self.committed {
            release_org_queue_bytes(&self.counters, &self.org_id, self.bytes);
        }
    }
}

fn release_org_queue_bytes(
    counters: &Arc<DashMap<String, Arc<AtomicU64>>>,
    org_id: &str,
    bytes: u64,
) {
    if org_id.is_empty() || bytes == 0 {
        return;
    }
    let next_value = if let Some(counter) = counters.get(org_id).map(|entry| Arc::clone(entry.value())) {
        let mut current = counter.load(Ordering::Relaxed);
        loop {
            let next = current.saturating_sub(bytes);
            match counter.compare_exchange(current, next, Ordering::AcqRel, Ordering::Relaxed) {
                Ok(_) => {
                    metrics::org_queue_bytes(org_id, next);
                    break Some(next);
                }
                Err(observed) => current = observed,
            }
        }
    } else {
        None
    };
    if next_value == Some(0) {
        // Prune zero-count entries only when no other thread holds a cloned Arc
        // to the same counter, under DashMap's shard write lock, preventing both
        // unbounded map growth and split-counter races.
        counters.remove_if(org_id, |_, entry| {
            Arc::strong_count(entry) == 1 && entry.load(Ordering::Acquire) == 0
        });
    }
}

/// Releases `org_queue_bytes` for every frame in a popped export batch on EVERY
/// exit path (normal completion, `gzip_blocking` or WAL reload error, cursor
/// write failure, or shutdown cancellation). Disarmed only when returning
/// `ExportPass::Fenced`, because the caller retries the same `frames` slice.
struct BatchOrgBytesGuard<'a> {
    counters: &'a Arc<DashMap<String, Arc<AtomicU64>>>,
    frames: &'a [QueuedFrame],
    armed: bool,
}

impl BatchOrgBytesGuard<'_> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for BatchOrgBytesGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            for frame in self.frames {
                release_org_queue_bytes(self.counters, &frame.org_id, frame.queued_bytes);
            }
        }
    }
}

#[derive(Clone, Copy)]
struct TinybirdGroupMeta<'a> {
    datasource: &'a str,
    retention_days: Option<u16>,
    signal: TelemetrySignal,
    is_audit_trail: bool,
    org_id: &'a str,
}

#[derive(Clone, Copy)]
struct ClickHouseGroupMeta<'a> {
    org_id: &'a str,
    datasource: &'a str,
    signal: TelemetrySignal,
    has_audit_trail: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum ClickHouseUrlError {
    InvalidUrl(String),
    InsecureEndpoint(&'static str),
    UrlCredentialsForbidden,
    UnexpectedQueryParams,
    BlockedAddress(String),
}

impl ClickHouseUrlError {
    const fn reason(&self) -> &'static str {
        match self {
            Self::InvalidUrl(_) => "invalid_url",
            Self::InsecureEndpoint(_) => "insecure_endpoint",
            Self::UrlCredentialsForbidden => "url_credentials_forbidden",
            Self::UnexpectedQueryParams => "unexpected_query_params",
            Self::BlockedAddress(_) => "blocked_address",
        }
    }

    fn message(&self) -> &str {
        match self {
            Self::InvalidUrl(err) | Self::BlockedAddress(err) => err.as_str(),
            Self::InsecureEndpoint(msg) => msg,
            Self::UrlCredentialsForbidden => {
                "ClickHouse endpoint URL must not contain userinfo credentials"
            }
            Self::UnexpectedQueryParams => {
                "ClickHouse endpoint URL must not contain query parameters"
            }
        }
    }
}

fn validate_and_build_clickhouse_url(
    target: &ClickHouseTarget,
    sql: &str,
    allow_private_endpoints: bool,
) -> Result<url::Url, ClickHouseUrlError> {
    let endpoint_url = target.endpoint.trim_end_matches('/');
    let mut request_url = url::Url::parse(endpoint_url)
        .map_err(|error| ClickHouseUrlError::InvalidUrl(error.to_string()))?;
    match request_url.scheme() {
        "https" => {}
        "http" => {
            if !target.password.is_empty() {
                return Err(ClickHouseUrlError::InsecureEndpoint(
                    "password-authenticated endpoint must use https",
                ));
            }
        }
        other => {
            return Err(ClickHouseUrlError::InvalidUrl(format!(
                "unsupported ClickHouse URL scheme '{other}'"
            )));
        }
    }
    if !request_url.username().is_empty() || request_url.password().is_some() {
        return Err(ClickHouseUrlError::UrlCredentialsForbidden);
    }
    if request_url.query().is_some() {
        return Err(ClickHouseUrlError::UnexpectedQueryParams);
    }
    request_url.set_fragment(None);
    if !allow_private_endpoints {
        if let Some(blocked) = outbound::blocked_literal_host(&request_url) {
            return Err(ClickHouseUrlError::BlockedAddress(blocked.to_string()));
        }
    }
    {
        let mut query = request_url.query_pairs_mut();
        query
            .append_pair("database", target.database.as_str())
            .append_pair("async_insert", "1")
            .append_pair("wait_for_async_insert", "1")
            .append_pair("input_format_skip_unknown_fields", "1")
            .append_pair("date_time_input_format", "best_effort")
            .append_pair("query", sql);
    }
    Ok(request_url)
}

/// One batch's state across fenced passes: frames already acknowledged or
/// shed, and the shed totals its span reports.
struct BatchProgress {
    acked: Vec<bool>,
    shed_frames: usize,
    shed_rows: usize,
}

impl From<Vec<bool>> for BatchProgress {
    fn from(acked: Vec<bool>) -> Self {
        Self {
            acked,
            shed_frames: 0,
            shed_rows: 0,
        }
    }
}

struct ExportWorker {
    /// This worker's lane (`lane_index(shard, destination)`). Drives one channel,
    /// one WAL file, and exactly one destination.
    lane: usize,
    shard: usize,
    destination: ExportDestination,
    cfg: Arc<TinybirdConfig>,
    wal: Arc<ShardedWal>,
    org_queue_bytes: Arc<DashMap<String, Arc<AtomicU64>>>,
    clickhouse_breakers: Arc<ClickHouseBreakerRegistry>,
    clickhouse_targets: Option<Arc<dyn ClickHouseTargetProvider>>,
    http: HttpClient,
    /// Redirect-refusing client, used only for org-configured ClickHouse
    /// endpoints. See `new_with_object_store` for why it is separate.
    clickhouse_http: HttpClient,
    receiver: mpsc::Receiver<QueuedFrame>,
    shutdown: watch::Receiver<bool>,
    #[cfg(test)]
    fail_gzip: bool,
}

impl ExportWorker {
    async fn run(mut self) {
        let mut shutdown = self.shutdown.clone();
        let mut buffer = Vec::new();
        loop {
            let frame = tokio::select! {
                biased;
                () = wait_for_shutdown(&mut shutdown) => return,
                maybe = self.receiver.recv() => match maybe {
                    Some(frame) => frame,
                    None => return,
                },
            };
            let batch_started = Instant::now();
            let mut batch_rows = frame.row_count;
            let mut batch_bytes = frame.payload_len();
            buffer.push(frame);
            if !is_batch_full(&self.cfg, batch_rows, batch_bytes) {
                let deadline = sleep(self.cfg.batch_max_wait);
                tokio::pin!(deadline);
                loop {
                    tokio::select! {
                        biased;
                        () = wait_for_shutdown(&mut shutdown) => return,
                        maybe = self.receiver.recv() => {
                            match maybe {
                                Some(frame) => {
                                    batch_rows = batch_rows.saturating_add(frame.row_count);
                                    batch_bytes = batch_bytes.saturating_add(frame.payload_len());
                                    buffer.push(frame);
                                    if is_batch_full(&self.cfg, batch_rows, batch_bytes) {
                                        break;
                                    }
                                }
                                None => break,
                            }
                        }
                        () = &mut deadline => break,
                    }
                }
            }

            let frames = std::mem::take(&mut buffer);
            let batch_size = frames.len();
            let batch_wait = batch_started.elapsed();
            // A batch aggregates frames from many requests, so it stays a root
            // span and links back to its sources rather than parenting under an
            // arbitrarily-chosen one.
            let (links, source_trace_count) = collect_source_links(&frames);
            let span = tracing::info_span!(
                "ingest.export_batch",
                otel.kind = "internal",
                otel.status_code = tracing::field::Empty,
                otel.status_description = tracing::field::Empty,
                "error.type" = tracing::field::Empty,
                "maple.ingest.shard" = self.shard,
                "maple.ingest.lane" = self.lane,
                "maple.ingest.destination" = self.destination.as_str(),
                "maple.ingest.frame_count" = batch_size,
                "maple.ingest.row_count" = batch_rows,
                "maple.ingest.payload_bytes" = batch_bytes,
                // How long the batch sat in the lane before the worker picked it
                // up — the difference between "export is slow" and "the queue is
                // backed up", which the duration alone cannot tell you.
                "maple.ingest.batch_wait_ms" =
                    u64::try_from(batch_wait.as_millis()).unwrap_or(u64::MAX),
                "maple.ingest.linked_traces" = links.len(),
                "maple.ingest.source_trace_count" = source_trace_count,
                "maple.ingest.shed_frames" = tracing::field::Empty,
                "maple.ingest.shed_rows" = tracing::field::Empty,
            );
            for link in links {
                span.add_link(link);
            }
            let span_handle = span.clone();
            let exported = async {
                // Frames a post already acknowledged; a fenced pass resumes without them.
                let mut progress = BatchProgress::from(vec![false; frames.len()]);
                loop {
                    // Fenced mid-export: wait out the fence and send the rest again.
                    if self.export_and_mark(&frames, &mut progress).await? == ExportPass::Done {
                        return Ok::<(), String>(());
                    }
                }
            };
            tokio::select! {
                biased;
                () = wait_for_shutdown(&mut shutdown) => return,
                result = exported.instrument(span) => {
                    if let Err(error) = result {
                        // The WAL cursor did not advance and the batch is gone from memory:
                        // it is exported again only if a restart replays the lane before a
                        // later batch moves the cursor past it. A destination drop is Ok.
                        record_stage_error(&span_handle, "export_batch", &error, true);
                        error!(shard = self.shard, error = %error, "Telemetry export worker failed batch");
                    }
                }
            }
        }
    }

    #[hotpath::measure]
    #[expect(
        clippy::too_many_lines,
        clippy::cognitive_complexity,
        reason = "one linear batch pass: age-shed, group by target, export, then advance the \
                  cursor — splitting it would thread the frame slice and the shed counters \
                  through helpers that have no meaning apart from it"
    )]
    async fn export_and_mark(
        &self,
        frames: &[QueuedFrame],
        progress: &mut BatchProgress,
    ) -> Result<ExportPass, String> {
        let BatchProgress {
            acked,
            shed_frames: batch_shed_frames,
            shed_rows: batch_shed_rows,
        } = progress;
        if frames.is_empty() {
            return Ok(ExportPass::Done);
        }
        // Ensures org_queue_bytes is released on EVERY exit path (normal return,
        // gzip/disk error, cursor failure, or shutdown cancellation). Disarmed
        // only on `ExportPass::Fenced` when the same slice will be retried.
        let mut org_bytes_guard = BatchOrgBytesGuard {
            counters: &self.org_queue_bytes,
            frames,
            armed: true,
        };
        let exported_bytes: u64 = frames
            .iter()
            .map(|frame| frame.end.saturating_sub(frame.start))
            .sum();
        // A lane only ever carries one destination, so the cursor (a single
        // offset per lane) tracks a single export stream. This invariant is what
        // lets Tinybird and ClickHouse drain independently.
        debug_assert!(
            frames
                .iter()
                .all(|frame| frame.destination == self.destination),
            "lane {} received a frame for the wrong destination",
            self.lane
        );
        let (fence_watch, ceded) = self.wait_for_upload_fence(frames, acked).await;
        // Oldest frame first: one sample per batch rather than per frame, and the
        // oldest is the number that says how far behind this lane is.
        let now = Instant::now();
        if let Some(oldest) = frames.iter().map(|frame| frame.enqueued_at).min() {
            metrics::queue_age(
                self.destination.as_str(),
                frames[0].signal.as_str(),
                now.duration_since(oldest).as_secs_f64(),
            );
        }
        let max_age = self.cfg.queue_max_age;
        // Shed, not drop-and-forget: a shed frame still advances the cursor and
        // releases its org bytes below, because leaving it in the WAL would keep
        // the very backlog this is cutting.
        let is_stale = |frame: &QueuedFrame| self.is_stale(frame, now);
        let mut shed_frames = 0usize;
        let mut shed_rows = 0usize;

        let mut by_tinybird: BTreeMap<(String, Option<u16>), Vec<(usize, &QueuedFrame)>> =
            BTreeMap::new();
        let mut by_clickhouse: BTreeMap<(String, String), Vec<(usize, &QueuedFrame)>> =
            BTreeMap::new();
        let mut ceded_frames = 0usize;
        for (index, frame) in frames.iter().enumerate() {
            if acked.get(index).copied().unwrap_or(false) {
                continue;
            }
            // The claimer recovers these from the bucket; exporting them too is a duplicate.
            if ceded.get(index).copied().unwrap_or(false) {
                ceded_frames += 1;
                continue;
            }
            if is_stale(frame) {
                shed_frames += 1;
                shed_rows += frame.row_count;
                // Counted once: a fenced pass that resumes must not shed or meter it again.
                if let Some(done) = acked.get_mut(index) {
                    *done = true;
                }
                metrics::queue_age_shed(
                    &frame.org_id,
                    frame.destination.as_str(),
                    &frame.datasource,
                    frame.row_count as u64,
                );
                continue;
            }
            match frame.destination {
                // Tinybird groups by datasource and stamp; the workspace is the lane's
                // property, not the frame's. One stamp per batch keeps an insert to one
                // partition per day: the Events API refuses a batch touching over 30.
                ExportDestination::Tinybird => {
                    by_tinybird
                        .entry((frame.datasource.clone(), frame.retention_days))
                        .or_default()
                        .push((index, frame));
                }
                ExportDestination::ClickHouse => {
                    by_clickhouse
                        .entry((frame.org_id.clone(), frame.datasource.clone()))
                        .or_default()
                        .push((index, frame));
                }
            }
        }

        if shed_frames > 0 {
            // The batch span carries the batch's total across fenced passes.
            *batch_shed_frames += shed_frames;
            *batch_shed_rows += shed_rows;
            let span = tracing::Span::current();
            span.record("maple.ingest.shed_frames", *batch_shed_frames);
            span.record("maple.ingest.shed_rows", *batch_shed_rows);
            warn!(
                shard = self.shard,
                lane = self.lane,
                destination = self.destination.as_str(),
                frames = shed_frames,
                rows = shed_rows,
                max_age_secs = max_age.as_secs(),
                "Shedding ingest frames that exceeded the lane's max queue age"
            );
        }

        if ceded_frames > 0 {
            warn!(
                shard = self.shard,
                lane = self.lane,
                destination = self.destination.as_str(),
                frames = ceded_frames,
                "Leaving WAL frames to the task that claimed this owner"
            );
        }

        let start = Instant::now();
        let first_signal = frames[0].signal;
        // Frames left to send this pass; the fence only watches their segments.
        let pending: Vec<(usize, u64)> = frames
            .iter()
            .enumerate()
            .filter(|(index, frame)| {
                !acked.get(*index).copied().unwrap_or(false)
                    && !ceded.get(*index).copied().unwrap_or(false)
                    && !is_stale(frame)
            })
            .map(|(index, frame)| (index, frame.segment))
            .collect();
        // Shared with the fence watch, so a group acknowledged mid-pass stops counting.
        let acked = Mutex::new(acked);
        let ack = |indices: Vec<usize>| {
            let mut acked = acked
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for index in indices {
                if let Some(done) = acked.get_mut(index) {
                    *done = true;
                }
            }
        };
        let unacked_segments = || {
            let acked = acked
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            pending
                .iter()
                .filter(|(index, _)| !acked.get(*index).copied().unwrap_or(false))
                .map(|(_, segment)| *segment)
                .collect::<Vec<u64>>()
        };
        let posts = async {
            let mut first_error: Option<String> = None;

            let tinybird_futs: Vec<_> = by_tinybird
                .into_iter()
                .map(|((datasource, retention_days), group)| {
                    self.export_tinybird_group(datasource, retention_days, group)
                })
                .collect();
            let mut tinybird_stream = futures_util::stream::iter(tinybird_futs)
                .buffer_unordered(EXPORT_GROUP_CONCURRENCY);
            while let Some(result) = tinybird_stream.next().await {
                match result {
                    Ok(indices) => ack(indices),
                    Err(error) => {
                        if first_error.is_none() {
                            first_error = Some(error);
                        }
                    }
                }
            }

            let clickhouse_futs: Vec<_> = by_clickhouse
                .into_iter()
                .map(|((org_id, datasource), group)| {
                    self.export_clickhouse_group(org_id, datasource, group)
                })
                .collect();
            let mut clickhouse_stream = futures_util::stream::iter(clickhouse_futs)
                .buffer_unordered(EXPORT_GROUP_CONCURRENCY);
            while let Some(result) = clickhouse_stream.next().await {
                match result {
                    Ok(indices) => ack(indices),
                    Err(error) => {
                        if first_error.is_none() {
                            first_error = Some(error);
                        }
                    }
                }
            }

            if let Some(error) = first_error {
                return Err(error);
            }
            Ok::<(), String>(())
        };
        let post_result = match fence_watch {
            // No export of uploaded frames may still be running once a peer can claim them.
            Some((store, lane_key)) => {
                tokio::select! {
                    posted = posts => posted,
                    () = until_uploads_fenced(&store, &lane_key, unacked_segments) => {
                        warn!(
                            shard = self.shard,
                            lane = self.lane,
                            "Stopping a WAL export: this owner can no longer prove it is alive"
                        );
                        org_bytes_guard.disarm();
                        return Ok(ExportPass::Fenced);
                    }
                }
            }
            None => posts.await,
        };
        if let Err(error) = post_result {
            // The batch leaves memory here; reconcile WAL backlog accounting
            // while leaving the on-disk cursor untouched, and let
            // `org_bytes_guard` release every frame's `org_queue_bytes` on drop.
            self.wal.forget_committed(self.lane, exported_bytes);
            return Err(error);
        }

        // The batch drained a contiguous run of this lane, so the furthest
        // `(segment, end)` is where the cursor belongs; the bytes are summed per
        // frame because a jump across a segment boundary is not a byte count.
        let cursor = frames
            .iter()
            .map(|frame| SegmentCursor {
                seq: frame.segment,
                offset: frame.end,
            })
            .max()
            .unwrap_or_default();
        let marked = self
            .wal
            .mark_exported(self.lane, cursor, exported_bytes)
            .await;
        // Released even when the cursor write failed: the frames leave memory
        // here either way, and holding their bytes would throttle the org on a
        // queue that no longer exists.
        drop(org_bytes_guard);
        if let Err(error) = marked {
            self.wal.forget_committed(self.lane, exported_bytes);
            return Err(error);
        }
        metrics::export_batch_completed(
            frames[0].shard,
            self.destination.as_str(),
            &format!("{first_signal:?}"),
            start.elapsed().as_secs_f64(),
            exported_bytes,
        );
        Ok(ExportPass::Done)
    }

    /// Past the lane's max queue age a frame is shed, held or not.
    /// An audit event is a record, not a reading that ages out: a late one is still
    /// evidence, and its volume is bounded per org at the accept path.
    fn is_stale(&self, frame: &QueuedFrame, now: Instant) -> bool {
        let max_age = self.cfg.queue_max_age;
        !max_age.is_zero()
            && frame.signal != TelemetrySignal::AuditTrail
            && now.duration_since(frame.enqueued_at) > max_age
    }

    /// Hold the batch while any frame is in a segment this owner uploaded and
    /// cannot prove it is alive. A stale frame does not hold it (it is shed), nor
    /// does an acknowledged one. Returns the store and lane key to watch during
    /// the export, and per frame whether a claimer took it over.
    async fn wait_for_upload_fence(
        &self,
        frames: &[QueuedFrame],
        acked: &[bool],
    ) -> (Option<(Arc<WalSegmentStore>, String)>, Vec<bool>) {
        let (Some(store), Some(lane_key)) = (
            self.wal.store.get().map(Arc::clone),
            self.wal
                .lanes
                .get(self.lane)
                .map(|lane| lane.lane_key.clone()),
        ) else {
            return (None, Vec::new());
        };
        let mut held = false;
        loop {
            let fences: Vec<SegmentFence> = frames
                .iter()
                .map(|frame| store.segment_fence(&lane_key, frame.segment))
                .collect();
            let now = Instant::now();
            let holding = fences
                .iter()
                .zip(frames)
                .enumerate()
                .any(|(index, (fence, frame))| {
                    *fence == SegmentFence::Hold
                        && !acked.get(index).copied().unwrap_or(false)
                        && !self.is_stale(frame, now)
                });
            if !holding {
                let ceded = fences
                    .iter()
                    .map(|fence| *fence == SegmentFence::Claimed)
                    .collect();
                return (Some((store, lane_key)), ceded);
            }
            if !held {
                held = true;
                warn!(
                    shard = self.shard,
                    lane = self.lane,
                    "Holding WAL frames this owner uploaded until a heartbeat lands"
                );
            }
            sleep(UPLOAD_FENCE_RECHECK).await;
        }
    }

    async fn export_tinybird_group(
        &self,
        datasource: String,
        retention_days: Option<u16>,
        group: Vec<(usize, &QueuedFrame)>,
    ) -> Result<Vec<usize>, String> {
        let (indices, group_frames): (Vec<usize>, Vec<&QueuedFrame>) = group.into_iter().unzip();
        let has_audit_trail = group_frames
            .iter()
            .any(|frame| frame.signal == TelemetrySignal::AuditTrail);
        let signal = if has_audit_trail {
            TelemetrySignal::AuditTrail
        } else {
            group_frames[0].signal
        };
        let org_id = group_frames[0].org_id.as_str();
        let (body, rows) = self.combine_frames(&group_frames).await?;
        self.post_tinybird(
            TinybirdGroupMeta {
                datasource: &datasource,
                retention_days,
                signal,
                is_audit_trail: has_audit_trail,
                org_id,
            },
            body,
            rows,
        )
        .await?;
        Ok(indices)
    }

    async fn export_clickhouse_group(
        &self,
        org_id: String,
        datasource: String,
        group: Vec<(usize, &QueuedFrame)>,
    ) -> Result<Vec<usize>, String> {
        let (indices, group_frames): (Vec<usize>, Vec<&QueuedFrame>) = group.into_iter().unzip();
        let has_audit_trail = group_frames
            .iter()
            .any(|frame| frame.signal == TelemetrySignal::AuditTrail);
        let signal = if has_audit_trail {
            TelemetrySignal::AuditTrail
        } else {
            group_frames[0].signal
        };
        let (body, rows) = self.combine_frames(&group_frames).await?;
        let outcome = self
            .post_clickhouse(
                ClickHouseGroupMeta {
                    org_id: &org_id,
                    datasource: &datasource,
                    signal,
                    has_audit_trail,
                },
                body,
                rows,
            )
            .await?;
        if outcome == ClickHouseExportOutcome::Dropped {
            // Direct ClickHouse ingest is fail-closed to the chosen destination:
            // after the retry budget, a ClickHouse-routed batch is metered and
            // intentionally dropped rather than replayed forever or sent to Tinybird.
            warn!(
                org_id,
                datasource,
                rows,
                "Advancing WAL cursor after terminal ClickHouse export drop"
            );
        }
        Ok(indices)
    }

    async fn combine_frames(&self, frames: &[&QueuedFrame]) -> Result<(Vec<u8>, usize), String> {
        let on_disk_coords: Vec<(u64, u64, u64)> = frames
            .iter()
            .filter(|frame| matches!(frame.payload, FramePayload::OnDisk))
            .map(|frame| (frame.segment, frame.start, frame.end))
            .collect();
        let mut reloaded = if on_disk_coords.is_empty() {
            Vec::new().into_iter()
        } else {
            self.wal
                .read_frame_payloads(self.lane, on_disk_coords)
                .await?
                .into_iter()
        };
        let total_bytes: usize = frames.iter().map(|frame| frame.payload_len()).sum();
        let mut body = Vec::with_capacity(total_bytes);
        let mut rows = 0usize;
        for frame in frames {
            match &frame.payload {
                FramePayload::Inline(inline) => body.extend_from_slice(&inline.bytes),
                FramePayload::OnDisk => {
                    let bytes = reloaded.next().ok_or_else(|| {
                        format!(
                            "missing reloaded payload for WAL frame ({}, {})",
                            frame.segment, frame.start
                        )
                    })?;
                    body.extend_from_slice(&bytes);
                }
            }
            if !body.ends_with(b"\n") {
                body.push(b'\n');
            }
            rows += frame.row_count;
        }
        Ok((body, rows))
    }

    async fn gzip_payload(&self, body: Vec<u8>) -> Result<Bytes, String> {
        #[cfg(not(test))]
        let _ = self;
        #[cfg(test)]
        if self.fail_gzip {
            return Err("injected gzip failure".to_owned());
        }
        gzip_blocking(body).await
    }

    /// Best-effort quarantine of an exhausted or audit-critical batch to the
    /// S3 WAL dead-letter prefix (`{prefix}/v1/dlq/{signal}/{lane_key}/{uuid}.ndjson`)
    /// before advancing the WAL cursor past it.
    async fn quarantine_to_dlq(
        &self,
        signal: TelemetrySignal,
        datasource: &str,
        org_id: &str,
        compressed: &Bytes,
        rows: usize,
        reason: &str,
    ) {
        let destination = self.destination.as_str();
        let signal_label = signal.as_str();
        let (Some(store), Some(lane_key)) = (
            self.wal.store.get().map(Arc::clone),
            self.wal
                .lanes
                .get(self.lane)
                .map(|lane| lane.lane_key.clone()),
        ) else {
            metrics::wal_dlq_outcome(signal_label, destination, "unconfigured", rows as u64);
            warn!(
                shard = self.shard,
                lane = self.lane,
                signal = signal_label,
                destination,
                datasource,
                org_id,
                rows,
                reason,
                "Dropping exhausted export batch permanently: no S3 WAL dead-letter store configured"
            );
            return;
        };
        let payload = match gunzip_blocking(compressed.clone()).await {
            Ok(payload) => payload,
            Err(error) => {
                metrics::wal_dlq_outcome(
                    signal_label,
                    destination,
                    "decompress_failed",
                    rows as u64,
                );
                error!(
                    shard = self.shard,
                    lane = self.lane,
                    signal = signal_label,
                    destination,
                    datasource,
                    org_id,
                    rows,
                    reason,
                    error = %error,
                    "Failed to decompress batch for S3 dead-letter quarantine"
                );
                return;
            }
        };
        match store
            .put_dead_letter(&lane_key, signal_label, datasource, org_id, payload)
            .await
        {
            Ok(()) => {
                metrics::wal_dlq_outcome(signal_label, destination, "quarantined", rows as u64);
            }
            Err(error) => {
                metrics::wal_dlq_outcome(signal_label, destination, "failed", rows as u64);
                error!(
                    shard = self.shard,
                    lane = self.lane,
                    signal = signal_label,
                    destination,
                    datasource,
                    org_id,
                    rows,
                    reason,
                    error = %error,
                    "Failed to quarantine exhausted export batch to S3 dead-letter store"
                );
            }
        }
    }

    #[hotpath::measure]
    #[expect(
        clippy::cognitive_complexity,
        clippy::too_many_lines,
        reason = "one export attempt plus the retry and error classification around it"
    )]
    async fn post_tinybird(
        &self,
        meta: TinybirdGroupMeta<'_>,
        body: Vec<u8>,
        rows: usize,
    ) -> Result<(), String> {
        let TinybirdGroupMeta {
            datasource,
            retention_days,
            signal,
            is_audit_trail,
            org_id,
        } = meta;
        // Credentials come from the lane's destination, so a lane that is not a
        // Tinybird lane has nowhere to post and is dropped rather than sent to
        // the wrong workspace. Unreachable in practice: only the Tinybird lane
        // worker calls this.
        let Some((endpoint, token, max_attempts)) = self.cfg.tinybird_target(self.destination)
        else {
            warn!(
                datasource,
                rows,
                destination = self.destination.as_str(),
                "Dropping Tinybird batch with no configured target"
            );
            return Ok(());
        };
        let destination = self.destination.as_str();
        let url = format!(
            "{}/v0/events?name={}",
            endpoint.trim_end_matches('/'),
            datasource
        );
        // `gzip_payload` consumes `body` on the blocking pool so compression stays off
        // Tokio async workers and the uncompressed buffer is freed before any retry loop.
        let compressed = self.gzip_payload(body).await?;
        let mut attempt = 0u32;
        // The real host, not a hardcoded one — self-hosted and local Tinybird
        // endpoints were previously all reported as `api.tinybird.co`, which
        // makes the span useless for telling environments apart.
        let server_address = host_of(&url);
        loop {
            let started = Instant::now();
            let span = export_client_span(
                "tinybird.export",
                "tinybird",
                datasource,
                attempt,
                rows,
                compressed.len(),
            );
            span.record("server.address", server_address.as_str());
            // Tinybird's events API is a warehouse append, so this span is a
            // database client span and needs the same db.* identity the
            // ClickHouse path emits (clickhouse_export_span above) — without
            // `db.system.name` the read path can't recognise it as a database
            // call, and the highest-volume export in the fleet stayed invisible
            // on the service map. There is no `db.namespace` to give: the
            // workspace is implicit in the bearer token and appears nowhere in
            // TinybirdConfig. Leaving it unset is correct rather than inventing
            // one — the namespace coalesce falls back to `server.address`, so
            // the node resolves to the actual Tinybird host.
            span.record("db.system.name", "tinybird");
            span.record("db.operation.name", "INSERT");
            span.record("db.collection.name", datasource);
            if let Some(retention_days) = retention_days {
                span.record("maple.ingest.retention_days", retention_days);
            }
            let span_handle = span.clone();
            let request = self
                .http
                .post(&url)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/x-ndjson")
                .header(reqwest::header::CONTENT_ENCODING, "gzip")
                .body(compressed.clone());
            let response = request.send().instrument(span).await;

            let last_status: String;
            let throttled: bool;
            match response {
                Ok(response) if response.status().is_success() => {
                    span_handle.record("http.response.status_code", response.status().as_u16());
                    span_handle.record("maple.ingest.outcome", "delivered");
                    metrics::tinybird_export_succeeded(
                        destination,
                        datasource,
                        retention_days,
                        started.elapsed().as_secs_f64(),
                        rows as u64,
                    );
                    return Ok(());
                }
                // 408 and 429 are the upstream asking us to slow down, not bad data:
                // they fall through to the retry arm, as on the ClickHouse path.
                Ok(response)
                    if response.status().is_client_error()
                        && !is_retryable_clickhouse_status(response.status().as_u16()) =>
                {
                    let status = response.status().as_u16();
                    let body = outbound::read_body_capped(response, MAX_ERROR_BODY_BYTES).await;
                    span_handle.record("http.response.status_code", status);
                    span_handle.record("maple.ingest.outcome", "dropped");
                    // Terminal: these rows are gone. Any other 4xx from Tinybird means
                    // we sent bad data, so this one is genuinely ours.
                    record_stage_error(&span_handle, "non_retryable", &body, true);
                    metrics::tinybird_export_dropped(
                        destination,
                        datasource,
                        retention_days,
                        &status.to_string(),
                        rows as u64,
                    );
                    if is_audit_trail {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "non_retryable",
                        )
                        .await;
                    }
                    warn!(datasource, status, body = %body, rows, "Dropping non-retryable Tinybird batch");
                    return Ok(());
                }
                Ok(response) => {
                    let status = response.status().as_u16();
                    last_status = status.to_string();
                    throttled = status == 408 || status == 429;
                    span_handle.record("http.response.status_code", status);
                    span_handle.record("maple.ingest.outcome", "retry");
                    span_handle.record(
                        "error.type",
                        if throttled {
                            "upstream_throttled"
                        } else {
                            "upstream_5xx"
                        },
                    );
                    metrics::tinybird_export_retry(destination, datasource, &last_status);
                    warn!(
                        datasource,
                        destination, status, attempt, "Retrying Tinybird batch"
                    );
                }
                Err(error) => {
                    last_status = "transport".to_owned();
                    throttled = false;
                    span_handle.record("maple.ingest.outcome", "retry");
                    span_handle.record("error.type", "transport");
                    span_handle.record("otel.status_description", error.to_string().as_str());
                    metrics::tinybird_export_retry(destination, datasource, &last_status);
                    warn!(datasource, destination, attempt, error = %error, "Retrying Tinybird batch after transport error");
                }
            }

            attempt = attempt.saturating_add(1);
            if attempt >= tinybird_attempt_budget_for_signal(max_attempts, throttled, is_audit_trail)
            {
                self.quarantine_to_dlq(
                    signal,
                    datasource,
                    org_id,
                    &compressed,
                    rows,
                    "retries_exhausted",
                )
                .await;
                span_handle.record("maple.ingest.outcome", "dropped");
                record_stage_error(
                    &span_handle,
                    "retries_exhausted",
                    &format!("{attempt} attempts, last status {last_status}"),
                    true,
                );
                metrics::tinybird_export_dropped(
                    destination,
                    datasource,
                    retention_days,
                    "retries_exhausted",
                    rows as u64,
                );
                error!(
                    datasource,
                    destination,
                    rows,
                    attempts = attempt,
                    last_status = %last_status,
                    "Dropping Tinybird batch after exhausting retry budget"
                );
                return Ok(());
            }
            backoff(attempt).await;
        }
    }

    #[hotpath::measure]
    #[expect(
        clippy::cognitive_complexity,
        clippy::too_many_lines,
        reason = "one export attempt plus the retry and error classification around it"
    )]
    async fn post_clickhouse(
        &self,
        meta: ClickHouseGroupMeta<'_>,
        body: Vec<u8>,
        rows: usize,
    ) -> Result<ClickHouseExportOutcome, String> {
        let ClickHouseGroupMeta {
            org_id,
            datasource,
            signal,
            has_audit_trail,
        } = meta;
        let Some(mapping) = clickhouse_insert_mappings::mapping_for(datasource) else {
            metrics::clickhouse_export_dropped(datasource, "mapping_missing", rows as u64);
            error!(
                datasource,
                rows, "Dropping ClickHouse batch because no insert mapping exists"
            );
            return Ok(ClickHouseExportOutcome::Dropped);
        };

        // `gzip_payload` consumes `body` on the blocking pool so compression stays off
        // Tokio async workers and the uncompressed buffer is freed before any retry loop.
        let compressed = self.gzip_payload(body).await?;
        let max_attempts = self.cfg.export_max_attempts;
        let mut attempt = 0u32;
        // Set on every retryable failure; only read when the retry budget is
        // exhausted (which can only happen after at least one failure).
        let mut last_status: String;

        let deferral_window = self
            .clickhouse_breakers
            .deferral_window(self.cfg.queue_max_age);
        let mut deferred_since: Option<Instant> = None;
        let mut waited_on_breaker = false;
        loop {
            // An open breaker first defers the batch (cursor held) for one short window,
            // so a blip is delivered without loss; past it the batch sheds, which bounds
            // how long co-sharded orgs on this lane wait behind a broken target.
            let now = Instant::now();
            let window_spent =
                deferred_since.is_some_and(|since| now.duration_since(since) >= deferral_window);
            // Every exit below that drops the permit unsettled releases a half-open probe.
            let permit = match self
                .clickhouse_breakers
                .admit(org_id, datasource, now, window_spent)
            {
                Admission::Attempt(permit) => permit,
                Admission::Shed => {
                    if has_audit_trail {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "circuit_open",
                        )
                        .await;
                    }
                    // A shed makes no HTTP call, but it discards customer data, so it
                    // still gets a span or the drop is invisible in traces.
                    let span =
                        clickhouse_export_span(org_id, datasource, attempt, rows, &compressed);
                    span.record("maple.ingest.outcome", "shed_circuit_open");
                    record_stage_error(&span, "circuit_open", "target circuit breaker open", true);
                    metrics::clickhouse_export_dropped(datasource, "circuit_open", rows as u64);
                    warn!(
                        org_id,
                        datasource,
                        rows,
                        attempt,
                        "Shedding ClickHouse batch: target circuit breaker open"
                    );
                    return Ok(ClickHouseExportOutcome::Dropped);
                }
                Admission::Defer => {
                    let since = *deferred_since.get_or_insert_with(|| {
                        // One span per deferred batch, left Unset: waiting is not a failure.
                        let span =
                            clickhouse_export_span(org_id, datasource, attempt, rows, &compressed);
                        span.record("maple.ingest.outcome", "deferred_circuit_open");
                        metrics::clickhouse_export_retry(datasource, "circuit_open");
                        warn!(
                            org_id,
                            datasource,
                            rows,
                            attempt,
                            "Deferring ClickHouse batch: target circuit breaker open"
                        );
                        now
                    });
                    waited_on_breaker = true;
                    let remaining = deferral_window.saturating_sub(now.duration_since(since));
                    sleep(self.clickhouse_breakers.poll_interval().min(remaining)).await;
                    continue;
                }
            };
            // Backoff is taken here (before the attempt) so that when the breaker
            // trips mid-batch the shed-check above can wait without first sleeping
            // out the previous failure's backoff; a breaker wait replaces it.
            // A probe already waited out a cooldown; backing off too could outlast
            // its claim and let another worker supersede it.
            let waited = std::mem::take(&mut waited_on_breaker) || permit.probe.is_some();
            if attempt > 0 && !waited {
                backoff(attempt).await;
            }

            // Created before target resolution so `postgres.query` from the
            // resolver nests under it and a resolution stall is attributable.
            let span = clickhouse_export_span(org_id, datasource, attempt, rows, &compressed);

            let started = Instant::now();
            let target = match self
                .resolve_clickhouse_target(org_id)
                .instrument(span.clone())
                .await
            {
                Ok(Some(target)) => target,
                Ok(None) => {
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "target_unavailable");
                    metrics::clickhouse_export_retry(datasource, "target_unavailable");
                    warn!(
                        org_id,
                        datasource,
                        attempt,
                        "Retrying ClickHouse batch because no ready target resolved"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    attempt = attempt.saturating_add(1);
                    if attempt >= max_attempts {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "target_unavailable_exhausted",
                        )
                        .await;
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(
                            &span,
                            "target_unavailable_exhausted",
                            "no ready ClickHouse target resolved",
                            true,
                        );
                        metrics::clickhouse_export_dropped(
                            datasource,
                            "target_unavailable_exhausted",
                            rows as u64,
                        );
                        error!(
                            org_id,
                            datasource,
                            rows,
                            attempts = attempt,
                            "Dropping ClickHouse batch after target resolution stayed unavailable"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    continue;
                }
                Err(error) => {
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "target_error");
                    span.record("otel.status_description", error.as_str());
                    metrics::clickhouse_export_retry(datasource, "target_error");
                    warn!(
                        org_id,
                        datasource,
                        attempt,
                        error = %error,
                        "Retrying ClickHouse batch after target resolution error"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    attempt = attempt.saturating_add(1);
                    if attempt >= max_attempts {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "target_error_exhausted",
                        )
                        .await;
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(&span, "target_error_exhausted", &error, true);
                        metrics::clickhouse_export_dropped(
                            datasource,
                            "target_error_exhausted",
                            rows as u64,
                        );
                        error!(
                            org_id,
                            datasource,
                            rows,
                            attempts = attempt,
                            error = %error,
                            "Dropping ClickHouse batch after target resolution errors"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    continue;
                }
            };
            let target_host = host_of(&target.endpoint);
            span.record("server.address", target_host.as_str());
            span.record("db.namespace", target.database.as_str());

            let sql = build_clickhouse_insert_sql(mapping, org_id);
            let request_url = match validate_and_build_clickhouse_url(
                &target,
                &sql,
                self.cfg.clickhouse_allow_private_endpoints,
            ) {
                Ok(url) => url,
                Err(error) => {
                    let reason = error.reason();
                    let detail = error.message();
                    permit.fail_config(Instant::now());
                    if has_audit_trail {
                        self.quarantine_to_dlq(signal, datasource, org_id, &compressed, rows, reason)
                            .await;
                    }
                    span.record("maple.ingest.outcome", "dropped");
                    record_stage_error(&span, reason, detail, true);
                    metrics::clickhouse_export_dropped(datasource, reason, rows as u64);
                    error!(
                        org_id,
                        datasource,
                        host = %target_host,
                        reason,
                        detail,
                        rows,
                        "Dropping ClickHouse batch due to invalid or disallowed endpoint URL"
                    );
                    return Ok(ClickHouseExportOutcome::Dropped);
                }
            };
            let mut request = self
                .clickhouse_http
                .post(request_url)
                .timeout(self.cfg.clickhouse_export_timeout)
                .header("X-ClickHouse-User", target.user.as_str())
                .header("X-ClickHouse-Database", target.database.as_str())
                .header(reqwest::header::CONTENT_TYPE, "application/x-ndjson")
                .header(reqwest::header::CONTENT_ENCODING, "gzip")
                .body(compressed.clone());
            if !target.password.is_empty() {
                request = request.header("X-ClickHouse-Key", target.password.as_str());
            }

            let response = request.send().instrument(span.clone()).await;
            match response {
                Ok(response) if response.status().is_success() => {
                    span.record("http.response.status_code", response.status().as_u16());
                    span.record("maple.ingest.outcome", "delivered");
                    let bucket = status_bucket(response.status().as_u16());
                    metrics::clickhouse_export_succeeded(
                        datasource,
                        bucket,
                        started.elapsed().as_secs_f64(),
                        rows as u64,
                    );
                    permit.succeed();
                    return Ok(ClickHouseExportOutcome::Delivered);
                }
                Ok(response) => {
                    let status = response.status();
                    let status_code = status.as_u16();
                    let bucket = status_bucket(status_code);
                    let response_location = response
                        .headers()
                        .get(reqwest::header::LOCATION)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or("")
                        .to_owned();
                    let body = outbound::read_body_capped(response, MAX_ERROR_BODY_BYTES).await;
                    span.record("http.response.status_code", status_code);
                    if status.is_redirection() {
                        // The client refuses to follow these, so a redirect is a
                        // drop either way — named separately because it is the
                        // signature of a target trying to bounce the export
                        // somewhere it could not have configured directly, and
                        // "non_retryable 4xx" would bury that.
                        permit.fail_config(Instant::now());
                        if has_audit_trail {
                            self.quarantine_to_dlq(
                                signal,
                                datasource,
                                org_id,
                                &compressed,
                                rows,
                                "redirect_refused",
                            )
                            .await;
                        }
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(&span, "redirect_refused", &body, true);
                        metrics::clickhouse_export_dropped(
                            datasource,
                            "redirect_refused",
                            rows as u64,
                        );
                        warn!(
                            org_id,
                            datasource,
                            status = status_code,
                            location = %response_location,
                            rows,
                            "Dropping ClickHouse batch: target answered with a redirect"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    if !is_retryable_clickhouse_status(status_code) {
                        // Track persistent 4xx config faults so a misconfigured
                        // tenant enters fast-shed cooldown instead of stalling
                        // co-sharded tenants forever.
                        permit.fail_config(Instant::now());
                        if has_audit_trail {
                            self.quarantine_to_dlq(
                                signal,
                                datasource,
                                org_id,
                                &compressed,
                                rows,
                                "non_retryable",
                            )
                            .await;
                        }
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(&span, "non_retryable", &body, true);
                        metrics::clickhouse_export_dropped(datasource, bucket, rows as u64);
                        warn!(
                            org_id,
                            datasource,
                            status = status_code,
                            body = %body,
                            rows,
                            "Dropping non-retryable ClickHouse batch"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "upstream_5xx");
                    span.record("otel.status_description", body.as_str());
                    metrics::clickhouse_export_retry(datasource, bucket);
                    warn!(
                        org_id,
                        datasource,
                        status = status_code,
                        attempt,
                        body = %body,
                        "Retrying ClickHouse batch"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    last_status = bucket.to_owned();
                }
                Err(error) if outbound::is_blocked_address(&error) => {
                    // A name that resolves inward is a config fault no retry clears.
                    permit.fail_config(Instant::now());
                    if has_audit_trail {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "blocked_address",
                        )
                        .await;
                    }
                    span.record("maple.ingest.outcome", "dropped");
                    record_stage_error(&span, "blocked_address", &error.to_string(), true);
                    metrics::clickhouse_export_dropped(datasource, "blocked_address", rows as u64);
                    error!(
                        org_id,
                        datasource,
                        rows,
                        error = %error,
                        "Dropping ClickHouse batch because the endpoint resolves to a non-public address"
                    );
                    return Ok(ClickHouseExportOutcome::Dropped);
                }
                Err(error) => {
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "transport");
                    span.record("otel.status_description", error.to_string().as_str());
                    metrics::clickhouse_export_retry(datasource, "transport");
                    warn!(
                        org_id,
                        datasource,
                        attempt,
                        error = %error,
                        "Retrying ClickHouse batch after transport error"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    last_status = "transport".to_owned();
                }
            }

            attempt = attempt.saturating_add(1);
            if attempt >= max_attempts {
                self.quarantine_to_dlq(
                    signal,
                    datasource,
                    org_id,
                    &compressed,
                    rows,
                    "retries_exhausted",
                )
                .await;
                span.record("maple.ingest.outcome", "dropped");
                record_stage_error(
                    &span,
                    "retries_exhausted",
                    &format!("{attempt} attempts, last status {last_status}"),
                    true,
                );
                metrics::clickhouse_export_dropped(datasource, "retries_exhausted", rows as u64);
                error!(
                    org_id,
                    datasource,
                    rows,
                    attempts = attempt,
                    last_status = %last_status,
                    "Dropping ClickHouse batch after exhausting retry budget"
                );
                return Ok(ClickHouseExportOutcome::Dropped);
            }
            // backoff happens at the loop top, gated by the breaker shed-check.
        }
    }

    async fn resolve_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTarget>, String> {
        let Some(provider) = &self.clickhouse_targets else {
            return Ok(None);
        };
        provider.resolve_clickhouse_target(org_id).await
    }
}

const fn is_batch_full(cfg: &TinybirdConfig, rows: usize, bytes: usize) -> bool {
    rows >= cfg.batch_max_rows || bytes >= cfg.batch_max_bytes
}

async fn gzip_blocking(body: Vec<u8>) -> Result<Bytes, String> {
    tokio::task::spawn_blocking(move || gzip(&body).map(Bytes::from))
        .await
        .map_err(|error| format!("join gzip batch: {error}"))?
}

fn gunzip(compressed: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = flate2::read::GzDecoder::new(compressed);
    let mut out = Vec::new();
    decoder
        .read_to_end(&mut out)
        .map_err(|error| format!("gunzip batch for dead-letter store: {error}"))?;
    Ok(out)
}

async fn gunzip_blocking(compressed: Bytes) -> Result<Vec<u8>, String> {
    tokio::task::spawn_blocking(move || gunzip(&compressed))
        .await
        .map_err(|error| format!("join gunzip batch: {error}"))?
}

fn status_bucket(status: u16) -> &'static str {
    match status {
        200..=299 => "2xx",
        400..=499 => "4xx",
        500..=599 => "5xx",
        _ => "other",
    }
}

fn is_retryable_clickhouse_status(status: u16) -> bool {
    status == 408 || status == 429 || status >= 500
}

/// Attempts a throttled (408/429) Tinybird batch gets, about 7 seconds of
/// backoff. Tinybird can throttle one datasource, and a lane exports one batch
/// at a time, so a full retry budget here would hold every other datasource on
/// the lane behind it until their frames aged out.
const TINYBIRD_THROTTLE_MAX_ATTEMPTS: u32 = 5;

fn tinybird_attempt_budget(max_attempts: u32, throttled: bool) -> u32 {
    if throttled {
        max_attempts.min(TINYBIRD_THROTTLE_MAX_ATTEMPTS)
    } else {
        max_attempts
    }
}

/// Retry budget for one Tinybird export group. Regular telemetry caps throttled
/// (408/429) attempts at `TINYBIRD_THROTTLE_MAX_ATTEMPTS`, while `AuditTrail`
/// keeps the full `max_attempts` budget (matching its `is_stale` exemption)
/// before quarantining to the S3 dead-letter store.
fn tinybird_attempt_budget_for_signal(
    max_attempts: u32,
    throttled: bool,
    is_audit_trail: bool,
) -> u32 {
    if is_audit_trail {
        max_attempts
    } else {
        tinybird_attempt_budget(max_attempts, throttled)
    }
}

fn backoff_duration(attempt: u32) -> Duration {
    let base_ms = 250u64
        .saturating_mul(2u64.saturating_pow(attempt.min(6)))
        .min(30_000);
    // Equal jitter in [base/2, base] spreads retries across lanes and pods
    // without exceeding the deterministic ceiling.
    let half = base_ms / 2;
    let rand = u64::try_from(uuid::Uuid::new_v4().as_u128() & u128::from(u64::MAX))
        .unwrap_or_default();
    let jitter = if half == 0 { 0 } else { rand % (half + 1) };
    Duration::from_millis(half + jitter)
}

async fn backoff(attempt: u32) {
    sleep(backoff_duration(attempt)).await;
}

fn build_clickhouse_insert_sql(mapping: &InsertMapping, org_id: &str) -> String {
    let org_literal = format!("'{}'", escape_clickhouse_sql_literal(org_id));
    let selects = mapping
        .selects
        .iter()
        .map(|select| {
            if *select == clickhouse_insert_mappings::ORG_PLACEHOLDER {
                org_literal.clone()
            } else {
                (*select).to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "INSERT INTO {} ({}) SELECT {} FROM input('{}') FORMAT JSONEachRow",
        mapping.table,
        mapping.columns.join(", "),
        selects,
        escape_clickhouse_sql_literal(mapping.input_schema)
    )
}

fn escape_clickhouse_sql_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

#[hotpath::measure]
fn gzip(body: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(body)
        .map_err(|error| format!("gzip Tinybird body: {error}"))?;
    encoder
        .finish()
        .map_err(|error| format!("finish gzip Tinybird body: {error}"))
}

/// The row shapes a request encodes to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RowKind {
    Trace,
    Log,
    Gauge,
    Sum,
    Histogram,
    ExponentialHistogram,
}

impl RowKind {
    /// The `RowEstimate` slot holding this shape's bytes: one per datasource a
    /// request can write to.
    pub(crate) const fn slot(self) -> usize {
        match self {
            Self::Trace | Self::Log | Self::Gauge => 0,
            Self::Sum => 1,
            Self::Histogram => 2,
            Self::ExponentialHistogram => 3,
        }
    }
}

/// Bytes of a `kind` row with nothing in it, newline included: its keys,
/// punctuation and fixed-width values, which every row of that shape carries.
pub(crate) fn empty_row_len(kind: RowKind) -> u64 {
    static LENGTHS: LazyLock<[u64; 6]> = LazyLock::new(|| {
        let attrs = Map::new();
        // The longest stamp there is, so the estimate covers every period.
        let context = RowContext::new(&attrs, "", None, &attrs, "", MAX_RETENTION_DAYS);
        let metric = opentelemetry_proto::tonic::metrics::v1::Metric::default();
        let point = || metric_row(&metric, &context, &PointParts::default());
        // A counter takes every byte, so measuring a row cannot fail.
        let len = |row: Result<u64, serde_json::Error>| row.unwrap_or(4096) + 1;
        [
            len(json_len(&trace_row(
                &Span::default(),
                &context,
                "",
                Map::new(),
                MAX_RETENTION_DAYS,
            ))),
            len(json_len(&log_row(
                &LogRecord::default(),
                &context,
                String::new(),
            ))),
            len(json_len(&MetricRow {
                value: Some(0.0),
                ..point()
            })),
            len(json_len(&MetricRow {
                value: Some(0.0),
                aggregation_temporality: Some(0),
                is_monotonic: Some(false),
                ..point()
            })),
            len(json_len(&histogram_row(
                &HistogramDataPoint::default(),
                0,
                point(),
            ))),
            len(json_len(&exponential_histogram_row(
                &ExponentialHistogramDataPoint::default(),
                0,
                point(),
            ))),
        ]
    });
    LENGTHS[kind as usize]
}

/// What a piece whose rows outgrew their reservation fails with.
pub const ROWS_OVER_ESTIMATE: &str = "rows exceeded the memory reserved for them";

/// One datasource's rows, written straight into the payload its frame carries.
struct RowBuffer {
    payload: Vec<u8>,
    /// What the payload was sized for: the estimate this request was admitted on.
    estimate: u64,
    rows: usize,
}

impl RowBuffer {
    /// Allocated once at the estimate, so the rows are never held twice.
    fn with_capacity(estimate: u64) -> Self {
        Self {
            payload: Vec::with_capacity(usize::try_from(estimate).unwrap_or(0)),
            estimate,
            rows: 0,
        }
    }

    /// Refuses a row that takes the payload past its estimate before writing past it,
    /// so the buffer never grows beyond what was reserved and the piece is not written.
    fn push(&mut self, row: &impl Serialize) -> Result<(), PipelineError> {
        let before = self.payload.len();
        let limit = usize::try_from(self.estimate).unwrap_or(usize::MAX);
        let mut out = BoundedWriter {
            out: &mut self.payload,
            limit,
        };
        let written = serde_json::to_writer(&mut out, row)
            .and_then(|()| out.write_all(b"\n").map_err(serde_json::Error::io));
        match written {
            Ok(()) => {
                self.rows += 1;
                Ok(())
            }
            Err(error) => {
                self.payload.truncate(before);
                if !error.is_io() {
                    return Err(PipelineError::Encode(error.to_string()));
                }
                error!(
                    estimate = self.estimate,
                    payload_bytes = before,
                    "Encoded rows exceeded the memory reserved for them"
                );
                Err(PipelineError::Encode(ROWS_OVER_ESTIMATE.to_owned()))
            }
        }
    }

    fn into_frame(
        self,
        org_id: &str,
        routing_key: u64,
        signal: TelemetrySignal,
        datasource: &str,
        retention_days: u16,
    ) -> Option<EncodedFrame> {
        if self.rows == 0 {
            return None;
        }
        let mut payload = self.payload;
        // The estimate can far exceed the rows; queued frames are charged their
        // length, so give back spare room over a quarter before queueing.
        if payload.capacity() - payload.len() > payload.len() / 4 {
            payload.shrink_to_fit();
        }
        Some(EncodedFrame {
            routing_key,
            org_id: org_id.to_owned(),
            signal,
            destination: ExportDestination::Tinybird,
            datasource: datasource.to_owned(),
            retention_days: Some(retention_days),
            row_count: self.rows,
            payload: Bytes::from(payload),
        })
    }
}

/// Appends to a buffer up to `limit` bytes; a write past it fails whole, so the
/// buffer never reallocates beyond its reservation.
struct BoundedWriter<'a> {
    out: &'a mut Vec<u8>,
    limit: usize,
}

impl Write for BoundedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.write_all(buf).map(|()| buf.len())
    }

    fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        if self.out.len().saturating_add(buf.len()) > self.limit {
            return Err(std::io::Error::other(ROWS_OVER_ESTIMATE));
        }
        self.out.extend_from_slice(buf);
        Ok(())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What every row under one resource and scope repeats.
struct RowContext<'a> {
    service_name: &'a str,
    resource_schema_url: &'a str,
    resource_attrs: &'a Map<String, Value>,
    scope_schema_url: &'a str,
    scope_name: &'a str,
    scope_version: &'a str,
    scope_attrs: &'a Map<String, Value>,
    /// The period the gateway resolved for the rows' source. Never the sender's.
    retention_days: u16,
}

impl<'a> RowContext<'a> {
    fn new(
        resource_attrs: &'a Map<String, Value>,
        resource_schema_url: &'a str,
        scope: Option<&'a InstrumentationScope>,
        scope_attrs: &'a Map<String, Value>,
        scope_schema_url: &'a str,
        retention_days: u16,
    ) -> Self {
        Self {
            service_name: resource_attrs
                .get("service.name")
                .and_then(Value::as_str)
                .unwrap_or(""),
            resource_schema_url,
            resource_attrs,
            scope_schema_url,
            scope_name: scope.map_or("", |scope| scope.name.as_str()),
            scope_version: scope.map_or("", |scope| scope.version.as_str()),
            scope_attrs,
            retention_days,
        }
    }
}

fn resource_attr_map(resource: Option<&Resource>) -> Map<String, Value> {
    resource
        .map(|resource| attr_map(&resource.attributes))
        .unwrap_or_default()
}

fn scope_attr_map(scope: Option<&InstrumentationScope>) -> Map<String, Value> {
    scope
        .map(|scope| attr_map(&scope.attributes))
        .unwrap_or_default()
}

/// Where a group of a request's items lies against the piece being built.
enum Reach {
    Before,
    Inside,
    After,
}

/// Walks a request's items in order and hands out the ones in one piece, so a piece
/// builds no resource or scope map it stores no row under.
struct PieceRange {
    start: usize,
    end: usize,
    /// The next item's number.
    index: usize,
}

impl PieceRange {
    const fn new(piece: &RowPiece) -> Self {
        Self {
            start: piece.start,
            end: piece.end,
            index: 0,
        }
    }

    /// A group of `len` items about to be walked; one with none in the piece is passed.
    fn enter(&mut self, len: usize) -> Reach {
        if self.index >= self.end {
            return Reach::After;
        }
        if len == 0 || self.index.saturating_add(len) <= self.start {
            self.index += len;
            return Reach::Before;
        }
        Reach::Inside
    }

    /// The items of `items` in the piece, `None` when there are none.
    fn take<'a, T>(&mut self, items: &'a [T]) -> Option<&'a [T]> {
        let index = self.index;
        self.index += items.len();
        if items.is_empty() || index >= self.end || self.index <= self.start {
            return None;
        }
        let from = self.start.saturating_sub(index);
        let to = (self.end - index).min(items.len());
        items.get(from..to)
    }
}

/// Data points a scope stores rows for: summaries are not stored.
fn scope_points(scope: &opentelemetry_proto::tonic::metrics::v1::ScopeMetrics) -> usize {
    scope
        .metrics
        .iter()
        .map(|metric| match metric.data.as_ref() {
            Some(metric::Data::Gauge(gauge)) => gauge.data_points.len(),
            Some(metric::Data::Sum(sum)) => sum.data_points.len(),
            Some(metric::Data::Histogram(histogram)) => histogram.data_points.len(),
            Some(metric::Data::ExponentialHistogram(exp)) => exp.data_points.len(),
            Some(metric::Data::Summary(_)) | None => 0,
        })
        .sum()
}

fn count_dropped_summaries(request: &ExportMetricsServiceRequest) {
    let metrics = request
        .resource_metrics
        .iter()
        .flat_map(|resource| &resource.scope_metrics)
        .flat_map(|scope| &scope.metrics);
    for metric in metrics {
        if matches!(metric.data, Some(metric::Data::Summary(_)) | None) {
            metrics::metrics_summary_dropped();
        }
    }
}

/// The shard key a request's rows have always gone to: its last span's trace id.
pub(crate) fn trace_routing_key(org_id: &str, request: &ExportTraceServiceRequest) -> u64 {
    let spans = request
        .resource_spans
        .iter()
        .rev()
        .flat_map(|resource| resource.scope_spans.iter().rev())
        .flat_map(|scope| scope.spans.iter().rev());
    spans
        .map(|span| bytes_hex(&span.trace_id))
        .find(|trace_id| !trace_id.is_empty())
        .map_or_else(|| hash64(org_id), |trace_id| hash64(&trace_id))
}

/// The last log record's trace id, as for spans.
pub(crate) fn log_routing_key(org_id: &str, request: &ExportLogsServiceRequest) -> u64 {
    let logs = request
        .resource_logs
        .iter()
        .rev()
        .flat_map(|resource| resource.scope_logs.iter().rev())
        .flat_map(|scope| scope.log_records.iter().rev());
    logs.map(|log| bytes_hex(&log.trace_id))
        .find(|trace_id| !trace_id.is_empty())
        .map_or_else(|| hash64(org_id), |trace_id| hash64(&trace_id))
}

/// The last metric's name.
pub(crate) fn metric_routing_key(org_id: &str, request: &ExportMetricsServiceRequest) -> u64 {
    request
        .resource_metrics
        .iter()
        .rev()
        .flat_map(|resource| resource.scope_metrics.iter().rev())
        .flat_map(|scope| scope.metrics.iter().rev())
        .next()
        .map_or_else(|| hash64(org_id), |metric| hash64(&metric.name))
}

/// One span as the traces datasource stores it. The fields are in key order, the
/// order rows have always been written in; shared strings are borrowed, not copied.
#[derive(Serialize)]
struct TraceRow<'a> {
    duration: u64,
    events_attributes: Vec<Map<String, Value>>,
    events_name: Vec<&'a str>,
    /// The events period of the span's source, the gateway's like `retention_days`:
    /// what `product_events` rows the views derive from the span are kept for.
    events_retention_days: u16,
    events_timestamp: Vec<String>,
    links_attributes: Vec<Map<String, Value>>,
    links_span_id: Vec<String>,
    links_trace_id: Vec<String>,
    links_trace_state: Vec<&'a str>,
    parent_span_id: String,
    resource_attributes: &'a Map<String, Value>,
    resource_schema_url: &'a str,
    retention_days: u16,
    scope_attributes: &'a Map<String, Value>,
    scope_name: &'a str,
    scope_schema_url: &'a str,
    scope_version: &'a str,
    service_name: &'a str,
    span_attributes: Map<String, Value>,
    span_id: String,
    span_kind: &'static str,
    span_name: &'a str,
    start_time: String,
    status_code: &'static str,
    status_message: &'a str,
    trace_id: &'a str,
    trace_state: &'a str,
}

fn trace_row<'a>(
    span: &'a Span,
    context: &RowContext<'a>,
    trace_id: &'a str,
    span_attributes: Map<String, Value>,
    events_retention_days: u16,
) -> TraceRow<'a> {
    let status = span.status.as_ref();
    TraceRow {
        duration: span
            .end_time_unix_nano
            .saturating_sub(span.start_time_unix_nano),
        events_attributes: span
            .events
            .iter()
            .map(|event| attr_map(&event.attributes))
            .collect(),
        events_name: span
            .events
            .iter()
            .map(|event| event.name.as_str())
            .collect(),
        events_retention_days,
        events_timestamp: span
            .events
            .iter()
            .map(|event| format_timestamp_nano(event.time_unix_nano))
            .collect(),
        links_attributes: span
            .links
            .iter()
            .map(|link| attr_map(&link.attributes))
            .collect(),
        links_span_id: span
            .links
            .iter()
            .map(|link| bytes_hex(&link.span_id))
            .collect(),
        links_trace_id: span
            .links
            .iter()
            .map(|link| bytes_hex(&link.trace_id))
            .collect(),
        links_trace_state: span
            .links
            .iter()
            .map(|link| link.trace_state.as_str())
            .collect(),
        parent_span_id: bytes_hex(&span.parent_span_id),
        resource_attributes: context.resource_attrs,
        resource_schema_url: context.resource_schema_url,
        retention_days: context.retention_days,
        scope_attributes: context.scope_attrs,
        scope_name: context.scope_name,
        scope_schema_url: context.scope_schema_url,
        scope_version: context.scope_version,
        service_name: context.service_name,
        span_attributes,
        span_id: bytes_hex(&span.span_id),
        span_kind: span_kind(span.kind),
        span_name: &span.name,
        start_time: format_timestamp_nano(span.start_time_unix_nano),
        status_code: status_code(status.map(|status| status.code).unwrap_or_default()),
        status_message: status.map_or("", |status| status.message.as_str()),
        trace_id,
        trace_state: &span.trace_state,
    }
}

#[hotpath::measure]
fn encode_traces(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportTraceServiceRequest,
    policy: &SamplingPolicy,
    attribute_mappings: &[AttributeMappingRule],
    plan: &RowPlan,
    piece: &RowPiece,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let RowPlan {
        routing_key,
        events,
        ..
    } = plan;
    let routing_key = *routing_key;
    let rows = &piece.estimate;
    let mut out = RowBuffer::with_capacity(rows.payload_bytes[RowKind::Trace.slot()]);
    let mut dropped = 0usize;
    let sample_ratio = policy.clamped_ratio();
    let sample_rate = 1.0 / sample_ratio;
    let mut range = PieceRange::new(piece);

    for resource_spans in &request.resource_spans {
        let items = resource_spans
            .scope_spans
            .iter()
            .map(|scope| scope.spans.len());
        match range.enter(items.sum()) {
            Reach::Before => continue,
            Reach::After => break,
            Reach::Inside => {}
        }
        let resource_attrs = resource_attr_map(resource_spans.resource.as_ref());
        let events_retention_days = events.of(resource_spans.resource.as_ref());

        for scope_spans in &resource_spans.scope_spans {
            let Some(spans) = range.take(&scope_spans.spans) else {
                continue;
            };
            let scope = scope_spans.scope.as_ref();
            let scope_attrs = scope_attr_map(scope);
            let context = RowContext::new(
                &resource_attrs,
                &resource_spans.schema_url,
                scope,
                &scope_attrs,
                &scope_spans.schema_url,
                piece.retention_days,
            );

            for span in spans {
                let trace_id = bytes_hex(&span.trace_id);
                let should_keep = should_keep_trace(org_id, &trace_id, span, policy);
                if !should_keep {
                    dropped += 1;
                    continue;
                }

                let mut span_attrs = attr_map(&span.attributes);
                if sample_ratio < 1.0
                    && !span_attrs.contains_key("SampleRate")
                    && !span.trace_state.contains("th:")
                {
                    span_attrs.insert(
                        "SampleRate".to_owned(),
                        json!(format_sample_rate(sample_rate)),
                    );
                }
                apply_attribute_mappings(attribute_mappings, &resource_attrs, &mut span_attrs);

                out.push(&trace_row(
                    span,
                    &context,
                    &trace_id,
                    span_attrs,
                    events_retention_days,
                ))?;
            }
        }
    }

    let stats = AcceptStats {
        rows: out.rows,
        dropped,
    };
    let frames = out
        .into_frame(
            org_id,
            routing_key,
            TelemetrySignal::Traces,
            &datasources.traces,
            piece.retention_days,
        )
        .into_iter()
        .collect();
    Ok((frames, stats))
}

/// One log record as the logs datasource stores it, fields in key order.
#[derive(Serialize)]
struct LogRow<'a> {
    body: Cow<'a, str>,
    flags: u32,
    log_attributes: Map<String, Value>,
    resource_attributes: &'a Map<String, Value>,
    resource_schema_url: &'a str,
    retention_days: u16,
    scope_attributes: &'a Map<String, Value>,
    scope_name: &'a str,
    scope_schema_url: &'a str,
    scope_version: &'a str,
    service_name: &'a str,
    severity_number: i32,
    severity_text: &'a str,
    span_id: String,
    timestamp: String,
    trace_id: String,
}

/// A record's attributes, plus its OTLP `event_name` as `event.name`: the logs datasource has no
/// column for it, and `ai_evaluations_mv` keys on it (`gen_ai.evaluation.result`). An emitter's own
/// `event.name` attribute wins.
fn log_attributes(log: &LogRecord) -> Map<String, Value> {
    let mut attributes = attr_map(&log.attributes);
    if !log.event_name.is_empty() && !attributes.contains_key(LOG_EVENT_NAME_ATTR) {
        attributes.insert(
            LOG_EVENT_NAME_ATTR.to_owned(),
            Value::String(log.event_name.clone()),
        );
    }
    attributes
}

const LOG_EVENT_NAME_ATTR: &str = "event.name";

/// Moves a record's `event_name` into its attributes as `event.name`, where ingest rules read
/// attributes. An emitter's own `event.name` attribute wins. The field is emptied either way, so
/// `log_attributes` cannot restore a name a `remove` rule deleted.
pub(crate) fn lift_log_event_name(record: &mut LogRecord) {
    let event_name = std::mem::take(&mut record.event_name);
    if event_name.is_empty()
        || record
            .attributes
            .iter()
            .any(|attribute| attribute.key == LOG_EVENT_NAME_ATTR)
    {
        return;
    }
    record.attributes.push(KeyValue {
        key: LOG_EVENT_NAME_ATTR.to_owned(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(event_name)),
        }),
        ..Default::default()
    });
}

fn log_row<'a>(log: &'a LogRecord, context: &RowContext<'a>, trace_id: String) -> LogRow<'a> {
    LogRow {
        body: log.body.as_ref().map(any_value_text).unwrap_or_default(),
        flags: log.flags,
        log_attributes: log_attributes(log),
        resource_attributes: context.resource_attrs,
        resource_schema_url: context.resource_schema_url,
        retention_days: context.retention_days,
        scope_attributes: context.scope_attrs,
        scope_name: context.scope_name,
        scope_schema_url: context.scope_schema_url,
        scope_version: context.scope_version,
        service_name: context.service_name,
        severity_number: log.severity_number,
        severity_text: if log.severity_text.is_empty() {
            severity_number_to_text(log.severity_number)
        } else {
            log.severity_text.as_str()
        },
        span_id: bytes_hex(&log.span_id),
        timestamp: format_timestamp_nano(if log.time_unix_nano != 0 {
            log.time_unix_nano
        } else {
            log.observed_time_unix_nano
        }),
        trace_id,
    }
}

#[hotpath::measure]
fn encode_logs(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportLogsServiceRequest,
    routing_key: u64,
    piece: &RowPiece,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    let mut out = RowBuffer::with_capacity(piece.estimate.payload_bytes[RowKind::Log.slot()]);
    let mut range = PieceRange::new(piece);

    for resource_logs in &request.resource_logs {
        let items = resource_logs
            .scope_logs
            .iter()
            .map(|scope| scope.log_records.len());
        match range.enter(items.sum()) {
            Reach::Before => continue,
            Reach::After => break,
            Reach::Inside => {}
        }
        let resource_attrs = resource_attr_map(resource_logs.resource.as_ref());

        for scope_logs in &resource_logs.scope_logs {
            let Some(logs) = range.take(&scope_logs.log_records) else {
                continue;
            };
            let scope = scope_logs.scope.as_ref();
            let scope_attrs = scope_attr_map(scope);
            let context = RowContext::new(
                &resource_attrs,
                &resource_logs.schema_url,
                scope,
                &scope_attrs,
                &scope_logs.schema_url,
                piece.retention_days,
            );

            for log in logs {
                out.push(&log_row(log, &context, bytes_hex(&log.trace_id)))?;
            }
        }
    }

    let stats = AcceptStats {
        rows: out.rows,
        dropped: 0,
    };
    let frames = out
        .into_frame(
            org_id,
            routing_key,
            TelemetrySignal::Logs,
            &datasources.logs,
            piece.retention_days,
        )
        .into_iter()
        .collect();
    Ok((frames, stats))
}

/// One data point as its metrics datasource stores it, fields in key order. Each
/// shape writes the columns it has: a column left `None` is not written, and a
/// histogram's `Some(None)` minimum or maximum is written as null.
#[derive(Serialize)]
#[expect(
    clippy::option_option,
    reason = "a histogram writes a missing minimum as null, a number row does not write the column"
)]
struct MetricRow<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    aggregation_temporality: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bucket_counts: Option<&'a [u64]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<u64>,
    exemplars_filtered_attributes: Vec<Map<String, Value>>,
    exemplars_span_id: Vec<String>,
    exemplars_timestamp: Vec<String>,
    exemplars_trace_id: Vec<String>,
    exemplars_value: Vec<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    explicit_bounds: Option<&'a [f64]>,
    flags: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_monotonic: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max: Option<Option<f64>>,
    metric_attributes: Map<String, Value>,
    metric_description: &'a str,
    metric_name: &'a str,
    metric_unit: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    min: Option<Option<f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    negative_bucket_counts: Option<&'a [u64]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    negative_offset: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    positive_bucket_counts: Option<&'a [u64]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    positive_offset: Option<i32>,
    resource_attributes: &'a Map<String, Value>,
    resource_schema_url: &'a str,
    retention_days: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    scale: Option<i32>,
    scope_attributes: &'a Map<String, Value>,
    scope_name: &'a str,
    scope_schema_url: &'a str,
    scope_version: &'a str,
    service_name: &'a str,
    start_timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sum: Option<f64>,
    timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    zero_count: Option<u64>,
}

/// What every shape of data point carries.
#[derive(Default)]
struct PointParts<'a> {
    attributes: &'a [KeyValue],
    start_time_unix_nano: u64,
    time_unix_nano: u64,
    flags: u32,
    exemplars: &'a [Exemplar],
}

/// A data point's row with the columns every shape shares; the caller adds its own.
fn metric_row<'a>(
    metric: &'a opentelemetry_proto::tonic::metrics::v1::Metric,
    context: &RowContext<'a>,
    point: &PointParts<'a>,
) -> MetricRow<'a> {
    let exemplars = encode_exemplars(point.exemplars);
    MetricRow {
        aggregation_temporality: None,
        bucket_counts: None,
        count: None,
        exemplars_filtered_attributes: exemplars.filtered_attributes,
        exemplars_span_id: exemplars.span_ids,
        exemplars_timestamp: exemplars.timestamps,
        exemplars_trace_id: exemplars.trace_ids,
        exemplars_value: exemplars.values,
        explicit_bounds: None,
        flags: point.flags,
        is_monotonic: None,
        max: None,
        metric_attributes: attr_map(point.attributes),
        metric_description: &metric.description,
        metric_name: &metric.name,
        metric_unit: &metric.unit,
        min: None,
        negative_bucket_counts: None,
        negative_offset: None,
        positive_bucket_counts: None,
        positive_offset: None,
        resource_attributes: context.resource_attrs,
        resource_schema_url: context.resource_schema_url,
        retention_days: context.retention_days,
        scale: None,
        scope_attributes: context.scope_attrs,
        scope_name: context.scope_name,
        scope_schema_url: context.scope_schema_url,
        scope_version: context.scope_version,
        service_name: context.service_name,
        start_timestamp: format_timestamp_nano(point.start_time_unix_nano),
        sum: None,
        timestamp: format_timestamp_nano(point.time_unix_nano),
        value: None,
        zero_count: None,
    }
}

fn number_row<'a>(
    point: &'a NumberDataPoint,
    metric: &'a opentelemetry_proto::tonic::metrics::v1::Metric,
    context: &RowContext<'a>,
) -> MetricRow<'a> {
    let value = match point.value {
        Some(number_data_point::Value::AsDouble(value)) => value,
        #[expect(
            clippy::cast_precision_loss,
            reason = "the row carries one numeric column, so int points widen to f64 on the way in"
        )]
        Some(number_data_point::Value::AsInt(value)) => value as f64,
        None => 0.0,
    };
    MetricRow {
        value: Some(value),
        ..metric_row(
            metric,
            context,
            &PointParts {
                attributes: &point.attributes,
                start_time_unix_nano: point.start_time_unix_nano,
                time_unix_nano: point.time_unix_nano,
                flags: point.flags,
                exemplars: &point.exemplars,
            },
        )
    }
}

fn histogram_row<'a>(
    point: &'a HistogramDataPoint,
    aggregation_temporality: i32,
    row: MetricRow<'a>,
) -> MetricRow<'a> {
    MetricRow {
        aggregation_temporality: Some(aggregation_temporality),
        bucket_counts: Some(&point.bucket_counts),
        count: Some(point.count),
        explicit_bounds: Some(&point.explicit_bounds),
        max: Some(point.max),
        min: Some(point.min),
        sum: Some(point.sum.unwrap_or(0.0)),
        ..row
    }
}

fn exponential_histogram_row<'a>(
    point: &'a ExponentialHistogramDataPoint,
    aggregation_temporality: i32,
    row: MetricRow<'a>,
) -> MetricRow<'a> {
    let positive = point.positive.as_ref();
    let negative = point.negative.as_ref();
    MetricRow {
        aggregation_temporality: Some(aggregation_temporality),
        count: Some(point.count),
        max: Some(point.max),
        min: Some(point.min),
        negative_bucket_counts: Some(negative.map_or(&[], |buckets| &buckets.bucket_counts)),
        negative_offset: Some(negative.map_or(0, |buckets| buckets.offset)),
        positive_bucket_counts: Some(positive.map_or(&[], |buckets| &buckets.bucket_counts)),
        positive_offset: Some(positive.map_or(0, |buckets| buckets.offset)),
        scale: Some(point.scale),
        sum: Some(point.sum.unwrap_or(0.0)),
        zero_count: Some(point.zero_count),
        ..row
    }
}

#[hotpath::measure]
#[expect(
    clippy::too_many_lines,
    reason = "one branch per OTLP shape, flattened into the row this datasource stores"
)]
fn encode_metrics(
    datasources: &DatasourceNames,
    org_id: &str,
    request: &ExportMetricsServiceRequest,
    routing_key: u64,
    piece: &RowPiece,
) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
    // One buffer per shape, each going to its own datasource.
    let rows = &piece.estimate;
    let buffer = |kind: RowKind| RowBuffer::with_capacity(rows.payload_bytes[kind.slot()]);
    let mut gauges = buffer(RowKind::Gauge);
    let mut sums = buffer(RowKind::Sum);
    let mut histograms = buffer(RowKind::Histogram);
    let mut exponential_histograms = buffer(RowKind::ExponentialHistogram);
    let mut range = PieceRange::new(piece);
    if piece.start == 0 {
        // Counted once per request, by its first piece.
        count_dropped_summaries(request);
    }

    for resource_metrics in &request.resource_metrics {
        let items = resource_metrics.scope_metrics.iter().map(scope_points);
        match range.enter(items.sum()) {
            Reach::Before => continue,
            Reach::After => break,
            Reach::Inside => {}
        }
        let resource_attrs = resource_attr_map(resource_metrics.resource.as_ref());

        for scope_metrics in &resource_metrics.scope_metrics {
            match range.enter(scope_points(scope_metrics)) {
                Reach::Before => continue,
                Reach::After => break,
                Reach::Inside => {}
            }
            let scope = scope_metrics.scope.as_ref();
            let scope_attrs = scope_attr_map(scope);
            let context = RowContext::new(
                &resource_attrs,
                &resource_metrics.schema_url,
                scope,
                &scope_attrs,
                &scope_metrics.schema_url,
                piece.retention_days,
            );

            for metric in &scope_metrics.metrics {
                match metric.data.as_ref() {
                    Some(metric::Data::Gauge(gauge)) => {
                        for point in range.take(&gauge.data_points).unwrap_or_default() {
                            gauges.push(&number_row(point, metric, &context))?;
                        }
                    }
                    Some(metric::Data::Sum(sum)) => {
                        for point in range.take(&sum.data_points).unwrap_or_default() {
                            sums.push(&MetricRow {
                                aggregation_temporality: Some(sum.aggregation_temporality),
                                is_monotonic: Some(sum.is_monotonic),
                                ..number_row(point, metric, &context)
                            })?;
                        }
                    }
                    Some(metric::Data::Histogram(histogram_data)) => {
                        let points = range.take(&histogram_data.data_points);
                        for point in points.unwrap_or_default() {
                            let row = metric_row(
                                metric,
                                &context,
                                &PointParts {
                                    attributes: &point.attributes,
                                    start_time_unix_nano: point.start_time_unix_nano,
                                    time_unix_nano: point.time_unix_nano,
                                    flags: point.flags,
                                    exemplars: &point.exemplars,
                                },
                            );
                            histograms.push(&histogram_row(
                                point,
                                histogram_data.aggregation_temporality,
                                row,
                            ))?;
                        }
                    }
                    Some(metric::Data::ExponentialHistogram(exp)) => {
                        for point in range.take(&exp.data_points).unwrap_or_default() {
                            let row = metric_row(
                                metric,
                                &context,
                                &PointParts {
                                    attributes: &point.attributes,
                                    start_time_unix_nano: point.start_time_unix_nano,
                                    time_unix_nano: point.time_unix_nano,
                                    flags: point.flags,
                                    exemplars: &point.exemplars,
                                },
                            );
                            exponential_histograms.push(&exponential_histogram_row(
                                point,
                                exp.aggregation_temporality,
                                row,
                            ))?;
                        }
                    }
                    Some(metric::Data::Summary(_)) | None => {}
                }
            }
        }
    }

    let row_count = gauges.rows + sums.rows + histograms.rows + exponential_histograms.rows;
    let mut frames: Vec<EncodedFrame> = [
        (gauges, &datasources.metrics_gauge),
        (sums, &datasources.metrics_sum),
        (histograms, &datasources.metrics_histogram),
        (
            exponential_histograms,
            &datasources.metrics_exponential_histogram,
        ),
    ]
    .into_iter()
    .filter_map(|(buffer, datasource)| {
        buffer.into_frame(
            org_id,
            routing_key,
            TelemetrySignal::Metrics,
            datasource,
            piece.retention_days,
        )
    })
    .collect();
    // Committed in datasource order, as the frames always were.
    frames.sort_by(|a, b| a.datasource.cmp(&b.datasource));

    Ok((
        frames,
        AcceptStats {
            rows: row_count,
            dropped: 0,
        },
    ))
}

/// The exemplar columns of one metric row: five parallel arrays, one per column.
struct EncodedExemplars {
    trace_ids: Vec<String>,
    span_ids: Vec<String>,
    timestamps: Vec<String>,
    values: Vec<f64>,
    filtered_attributes: Vec<Map<String, Value>>,
}

fn encode_exemplars(exemplars: &[Exemplar]) -> EncodedExemplars {
    let mut trace_ids = Vec::with_capacity(exemplars.len());
    let mut span_ids = Vec::with_capacity(exemplars.len());
    let mut timestamps = Vec::with_capacity(exemplars.len());
    let mut values = Vec::with_capacity(exemplars.len());
    let mut filtered_attributes = Vec::with_capacity(exemplars.len());
    for exemplar in exemplars {
        trace_ids.push(bytes_hex(&exemplar.trace_id));
        span_ids.push(bytes_hex(&exemplar.span_id));
        timestamps.push(format_timestamp_nano(exemplar.time_unix_nano));
        values.push(match exemplar.value {
            Some(opentelemetry_proto::tonic::metrics::v1::exemplar::Value::AsDouble(value)) => {
                value
            }
            #[expect(
                clippy::cast_precision_loss,
                reason = "exemplars share the f64 column of the point they annotate"
            )]
            Some(opentelemetry_proto::tonic::metrics::v1::exemplar::Value::AsInt(value)) => {
                value as f64
            }
            None => 0.0,
        });
        filtered_attributes.push(attr_map(&exemplar.filtered_attributes));
    }
    EncodedExemplars {
        trace_ids,
        span_ids,
        timestamps,
        values,
        filtered_attributes,
    }
}

/// The signal of a frame of pre-serialized rows and what its rows are stamped with.
#[derive(Clone, Copy)]
struct FrameStamp {
    signal: TelemetrySignal,
    retention_days: Option<u16>,
}

/// Pre-serialized rows as one frame, each row followed by a newline.
fn rows_to_frames(
    org_id: &str,
    routing_key: u64,
    stamp: FrameStamp,
    datasource: String,
    rows: &[Vec<u8>],
) -> Vec<EncodedFrame> {
    if rows.is_empty() {
        return Vec::new();
    }
    let FrameStamp {
        signal,
        retention_days,
    } = stamp;
    debug_assert!(
        rows.iter().all(|row| row_stamp(row) == retention_days),
        "a {datasource} row is not stamped with its frame's retention_days"
    );
    let mut payload = Vec::with_capacity(rows.iter().map(Vec::len).sum::<usize>() + rows.len());
    for row in rows {
        payload.extend_from_slice(row);
        payload.push(b'\n');
    }
    vec![EncodedFrame {
        routing_key,
        org_id: org_id.to_owned(),
        signal,
        destination: ExportDestination::Tinybird,
        datasource,
        retention_days,
        row_count: rows.len(),
        payload: Bytes::from(payload),
    }]
}

/// The top-level `retention_days` of one NDJSON row, the only part of it read.
#[derive(serde::Deserialize)]
struct StampedRow {
    retention_days: Option<u16>,
}

fn row_stamp(row: &[u8]) -> Option<u16> {
    serde_json::from_slice::<StampedRow>(row)
        .ok()
        .and_then(|row| row.retention_days)
}

/// The stamp of a frame read back from the WAL, whose head carries none: its first
/// row's. Rows without one (written by an older build) take the signal's default.
fn replayed_stamp(signal: TelemetrySignal, payload: &[u8]) -> Option<u16> {
    let default = signal.retention_signal()?.default_stamp();
    let first = payload.split(|byte| *byte == b'\n').next();
    Some(first.and_then(row_stamp).unwrap_or(default))
}

/// Whether the encoder stores `span` under `policy`, for the row estimate.
pub(crate) fn keeps_span(org_id: &str, span: &Span, policy: &SamplingPolicy) -> bool {
    should_keep_trace(org_id, &bytes_hex(&span.trace_id), span, policy)
}

fn should_keep_trace(org_id: &str, trace_id: &str, span: &Span, policy: &SamplingPolicy) -> bool {
    let ratio = policy.clamped_ratio();
    if ratio >= 1.0 {
        return true;
    }
    if policy.always_keep_error_spans
        && span
            .status
            .as_ref()
            .is_some_and(|status| status.code == status::StatusCode::Error as i32)
    {
        return true;
    }
    if let Some(ms) = policy.always_keep_slow_spans_ms {
        let duration_ms = span
            .end_time_unix_nano
            .saturating_sub(span.start_time_unix_nano)
            / 1_000_000;
        if duration_ms >= ms {
            return true;
        }
    }
    let key = if trace_id.is_empty() {
        format!("{org_id}:{}", bytes_hex(&span.span_id))
    } else {
        format!("{org_id}:{trace_id}")
    };
    #[expect(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "float-to-int casts saturate, so ratios of 0.0 and 1.0 land exactly on 0 and \
                  u64::MAX; the mantissa loss in between moves the threshold by less than one trace"
    )]
    let threshold = (ratio * u64::MAX as f64) as u64;
    hash64(&key) <= threshold
}

fn format_sample_rate(sample_rate: f64) -> String {
    if sample_rate.fract() == 0.0 {
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "the branch has already established an integral value, and saturation is the \
                      right answer for the out-of-range rates that never reach here"
        )]
        let whole = sample_rate as u64;
        format!("{whole}")
    } else {
        format!("{sample_rate:.6}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned()
    }
}

fn attr_map(attributes: &[KeyValue]) -> Map<String, Value> {
    let mut out = Map::with_capacity(attributes.len());
    for attribute in attributes {
        // The value's text moves into the map: a row holds one copy of it.
        let value = attribute
            .value
            .as_ref()
            .map(any_value_string)
            .unwrap_or_default();
        out.insert(attribute.key.clone(), Value::String(value));
    }
    out
}

pub(crate) fn any_value_string(value: &AnyValue) -> String {
    any_value_text(value).into_owned()
}

/// A value as the text a row stores, borrowed where it already is that text.
fn any_value_text(value: &AnyValue) -> Cow<'_, str> {
    match value.value.as_ref() {
        Some(any_value::Value::StringValue(value)) => Cow::Borrowed(value),
        Some(any_value::Value::BoolValue(value)) => Cow::Owned(value.to_string()),
        Some(any_value::Value::IntValue(value)) => Cow::Owned(value.to_string()),
        Some(any_value::Value::DoubleValue(value)) => Cow::Owned(value.to_string()),
        // Text sent as bytes (LangSmith's prompt and completion) stays
        // readable. Binary is hex, including binary that happens to be valid
        // UTF-8: a control character other than whitespace marks it.
        Some(any_value::Value::BytesValue(value)) => match std::str::from_utf8(value) {
            Ok(text)
                if !text
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r')) =>
            {
                Cow::Borrowed(text)
            }
            _ => Cow::Owned(bytes_hex(value)),
        },
        Some(any_value::Value::ArrayValue(_) | any_value::Value::KvlistValue(_)) => {
            Cow::Owned(serde_json::to_string(&any_value_json(value)).unwrap_or_default())
        }
        // String-table references (OTLP 1.9 experimental encoding) cannot be resolved
        // without the sender's dictionary, which the gateway does not accept yet.
        Some(any_value::Value::StringValueStrindex(_)) | None => Cow::Borrowed(""),
    }
}

/// An array or map as JSON. Scalars keep their string form, as flat arrays and
/// maps always have, but a nested array or map stays JSON instead of becoming
/// a string of escaped JSON (structured `gen_ai.input.messages`).
fn any_value_json(value: &AnyValue) -> Value {
    match value.value.as_ref() {
        Some(any_value::Value::ArrayValue(array)) => {
            Value::Array(array.values.iter().map(any_value_json).collect())
        }
        Some(any_value::Value::KvlistValue(kvlist)) => Value::Object(
            kvlist
                .values
                .iter()
                .map(|kv| {
                    let value = kv.value.as_ref().map_or(Value::from(""), any_value_json);
                    (kv.key.clone(), value)
                })
                .collect(),
        ),
        _ => Value::String(any_value_string(value)),
    }
}

fn span_kind(kind: i32) -> &'static str {
    match kind {
        x if x == span::SpanKind::Internal as i32 => "Internal",
        x if x == span::SpanKind::Server as i32 => "Server",
        x if x == span::SpanKind::Client as i32 => "Client",
        x if x == span::SpanKind::Producer as i32 => "Producer",
        x if x == span::SpanKind::Consumer as i32 => "Consumer",
        _ => "Unspecified",
    }
}

fn status_code(code: i32) -> &'static str {
    match code {
        x if x == status::StatusCode::Ok as i32 => "Ok",
        x if x == status::StatusCode::Error as i32 => "Error",
        _ => "Unset",
    }
}

fn severity_number_to_text(n: i32) -> &'static str {
    match n {
        1..=4 => "TRACE",
        5..=8 => "DEBUG",
        9..=12 => "INFO",
        13..=16 => "WARN",
        17..=20 => "ERROR",
        21..=24 => "FATAL",
        _ => "",
    }
}

pub(crate) fn bytes_hex(bytes: &[u8]) -> String {
    if bytes.is_empty() || bytes.iter().all(|byte| *byte == 0) {
        return String::new();
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub(crate) fn format_timestamp_nano(unix_nano: u64) -> String {
    // DateTime64(9) is an Int64 of nanoseconds: anything past i64::MAX (year 2262+)
    // fails the whole insert with DECIMAL_OVERFLOW, so it maps to epoch like 0 does.
    let Ok(unix_nano) = i64::try_from(unix_nano) else {
        return "1970-01-01 00:00:00.000000000".to_owned();
    };
    if unix_nano == 0 {
        return "1970-01-01 00:00:00.000000000".to_owned();
    }
    let secs = unix_nano / 1_000_000_000;
    let nanos = u32::try_from(unix_nano % 1_000_000_000).unwrap_or_default();
    let Some(dt) = chrono::DateTime::from_timestamp(secs, nanos) else {
        return "1970-01-01 00:00:00.000000000".to_owned();
    };
    dt.format("%Y-%m-%d %H:%M:%S.%f").to_string()
}

fn hash64(value: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

/// Each frame's rows for a request, planned and then encoded piece by piece as
/// `accept_*` does but with no pipeline behind it: for the benches and the tests.
#[doc(hidden)]
pub fn encode_frames(
    org_id: &str,
    source: RowSource<'_>,
    piece_bytes: u64,
) -> Result<Vec<(String, Bytes)>, PipelineError> {
    let plan = source.plan(org_id, piece_bytes);
    let mut out = Vec::new();
    encode_pieces(org_id, source, &plan, |frames| out.extend(frames))?;
    Ok(out)
}

/// Each piece of `plan` in turn, handed to `sink` before the next is built.
#[doc(hidden)]
pub fn encode_pieces(
    org_id: &str,
    source: RowSource<'_>,
    plan: &RowPlan,
    mut sink: impl FnMut(Vec<(String, Bytes)>),
) -> Result<(), PipelineError> {
    let datasources = DatasourceNames::defaults();
    for piece in &plan.pieces {
        let (frames, _) = source.encode(&datasources, org_id, plan, piece)?;
        sink(
            frames
                .into_iter()
                .map(|frame| (frame.datasource, frame.payload))
                .collect(),
        );
    }
    Ok(())
}

fn payloads(frames: Vec<(String, Bytes)>) -> Vec<Bytes> {
    frames.into_iter().map(|(_, payload)| payload).collect()
}

#[doc(hidden)]
pub fn encode_trace_rows(
    org_id: &str,
    request: &ExportTraceServiceRequest,
    policy: &SamplingPolicy,
    attribute_mappings: &[AttributeMappingRule],
) -> Result<Vec<Bytes>, PipelineError> {
    let source = RowSource::Traces {
        request,
        policy,
        mappings: attribute_mappings,
    };
    encode_frames(org_id, source, row_budget::ROW_PIECE_BYTES).map(payloads)
}

#[doc(hidden)]
pub fn encode_log_rows(request: &ExportLogsServiceRequest) -> Result<Vec<Bytes>, PipelineError> {
    encode_frames("org", RowSource::Logs(request), row_budget::ROW_PIECE_BYTES).map(payloads)
}

#[doc(hidden)]
pub fn encode_metric_rows(
    request: &ExportMetricsServiceRequest,
) -> Result<Vec<Bytes>, PipelineError> {
    encode_frames(
        "org",
        RowSource::Metrics(request),
        row_budget::ROW_PIECE_BYTES,
    )
    .map(payloads)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::{Query, State};
    use axum::http::header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use axum::Router;

    /// Fake sinks expect gzip NDJSON; anything else fails the test.
    fn gunzip_text(body: &[u8]) -> String {
        let bytes = crate::decompress::gunzip_bounded(body, usize::MAX).expect("gzip NDJSON");
        String::from_utf8(bytes).expect("UTF-8 NDJSON")
    }
    /// Rows encoded as a request's are: estimated, then written into buffers of
    /// that size. Every encoder test so checks its rows fit their estimate.
    fn within_estimate(
        rows: &RowEstimate,
        encoded: Result<(Vec<EncodedFrame>, AcceptStats), PipelineError>,
    ) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
        let (frames, stats) = encoded?;
        let written: usize = frames.iter().map(|frame| frame.payload.len()).sum();
        assert!(
            written as u64 <= rows.row_bytes(),
            "{written} bytes of rows against an estimate of {}",
            rows.row_bytes()
        );
        assert_eq!(stats.rows as u64, rows.rows, "the estimate counts the rows");
        Ok((frames, stats))
    }

    /// The whole request as one piece, checked against its estimate.
    fn encode_whole(
        datasources: &DatasourceNames,
        org_id: &str,
        source: RowSource<'_>,
    ) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
        let plan = source.plan(org_id, u64::MAX);
        assert_eq!(
            plan.pieces.len(),
            1,
            "an unbounded piece holds the whole request"
        );
        let encoded = source.encode(datasources, org_id, &plan, &plan.pieces[0]);
        within_estimate(&plan.total, encoded)
    }

    /// Rows past what was reserved for them are refused, not written.
    #[test]
    fn a_row_past_its_reservation_is_refused() {
        let mut buffer = RowBuffer::with_capacity(16);
        buffer
            .push(&json!({"a": 1}))
            .expect("within the reservation");
        let (written, capacity) = (buffer.payload.clone(), buffer.payload.capacity());
        let error = buffer
            .push(&json!({"long": "x".repeat(64)}))
            .expect_err("past the reservation");
        assert!(matches!(error, PipelineError::Encode(ref detail) if detail == ROWS_OVER_ESTIMATE));
        assert_eq!(buffer.payload.capacity(), capacity, "the buffer never grew");
        assert_eq!(
            buffer.payload, written,
            "the refused row left nothing behind"
        );
        assert_eq!(buffer.rows, 1);
    }

    /// Pieces cover every item of a request once, in order, and each stays near its
    /// byte budget unless one row is larger.
    #[test]
    fn a_request_is_planned_in_pieces_that_cover_it_once() {
        let mut logs = populated_log_request();
        let records = &mut logs.resource_logs[0].scope_logs[0].log_records;
        *records = vec![records[0].clone(); 1_000];
        logs.resource_logs.push(logs.resource_logs[0].clone());
        let source = RowSource::Logs(&logs);
        let whole = source.plan("org", u64::MAX);
        let plan = source.plan("org", 4 * 1024);
        assert_eq!(plan.total, whole.total, "splitting changes no estimate");
        assert!(plan.pieces.len() > 10);
        let mut next = 0;
        for piece in &plan.pieces {
            assert_eq!(piece.start, next, "pieces are contiguous");
            assert!(piece.end > piece.start);
            assert!(piece.estimate.row_bytes() <= 4 * 1024 || piece.estimate.rows == 1);
            next = piece.end;
        }
        assert_eq!(next, 2_000, "every record is in a piece");
        assert_eq!(plan.routing_key, whole.routing_key);
    }

    fn encode_traces(
        datasources: &DatasourceNames,
        org_id: &str,
        request: &ExportTraceServiceRequest,
        policy: &SamplingPolicy,
        mappings: &[AttributeMappingRule],
    ) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
        let source = RowSource::Traces {
            request,
            policy,
            mappings,
        };
        encode_whole(datasources, org_id, source)
    }

    fn encode_logs(
        datasources: &DatasourceNames,
        org_id: &str,
        request: &ExportLogsServiceRequest,
    ) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
        encode_whole(datasources, org_id, RowSource::Logs(request))
    }

    fn encode_metrics(
        datasources: &DatasourceNames,
        org_id: &str,
        request: &ExportMetricsServiceRequest,
    ) -> Result<(Vec<EncodedFrame>, AcceptStats), PipelineError> {
        encode_whole(datasources, org_id, RowSource::Metrics(request))
    }

    use opentelemetry_proto::tonic::common::v1::{ArrayValue, InstrumentationScope, KeyValueList};
    use opentelemetry_proto::tonic::metrics::v1::{
        exponential_histogram_data_point, metric, AggregationTemporality, ExponentialHistogram,
        ExponentialHistogramDataPoint, Gauge, Histogram, HistogramDataPoint, Metric, Sum,
    };
    use opentelemetry_proto::tonic::resource::v1::Resource;
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span, Status};
    use std::collections::HashMap;

    fn sampled_context(trace: u128, span: u64) -> SpanContext {
        SpanContext::new(
            opentelemetry::trace::TraceId::from(trace),
            opentelemetry::trace::SpanId::from(span),
            opentelemetry::trace::TraceFlags::SAMPLED,
            false,
            opentelemetry::trace::TraceState::default(),
        )
    }

    fn queued_frame_with_source(source_span: Option<SpanContext>) -> QueuedFrame {
        QueuedFrame {
            shard: 0,
            segment: 0,
            start: 0,
            end: 0,
            org_id: "org_test".to_owned(),
            queued_bytes: 0,
            signal: TelemetrySignal::Traces,
            destination: ExportDestination::Tinybird,
            datasource: "spans".to_owned(),
            row_count: 0,
            payload: FramePayload::inline_untracked(Bytes::new()),
            source_span,
            enqueued_at: Instant::now(),
            retention_days: None,
        }
    }

    #[test]
    fn collect_source_links_dedupes_by_trace_id() {
        // One request commits several frames (one per shard), so a batch holds
        // many frames sharing a trace. The batch should link to it once.
        let mut frames: Vec<QueuedFrame> = (1..=5)
            .map(|i| queued_frame_with_source(Some(sampled_context(1, i))))
            .collect();
        frames.push(queued_frame_with_source(Some(sampled_context(2, 99))));
        // Replayed-from-WAL frames carry no context and must not be linked.
        frames.push(queued_frame_with_source(None));

        let (links, total) = collect_source_links(&frames);
        assert_eq!(links.len(), 2);
        assert_eq!(total, 2);
    }

    #[test]
    fn collect_source_links_caps_but_reports_the_true_total() {
        let overflow = MAX_EXPORT_BATCH_LINKS + 10;
        let frames: Vec<QueuedFrame> = (1..=overflow)
            .map(|i| queued_frame_with_source(Some(sampled_context(i as u128, 1))))
            .collect();

        let (links, total) = collect_source_links(&frames);
        // Truncated to the SDK's max_links_per_span, but the span still reports
        // how many sources there really were.
        assert_eq!(links.len(), MAX_EXPORT_BATCH_LINKS);
        assert_eq!(total, overflow);
    }

    #[derive(Debug)]
    struct FakeTinybirdImport {
        datasource: String,
        authorization: String,
        content_encoding: String,
        body: String,
    }

    #[derive(Debug)]
    struct FakeClickHouseImport {
        query: String,
        database: String,
        user: String,
        key: String,
        content_type: String,
        content_encoding: String,
        body: String,
    }

    #[derive(Clone)]
    struct StaticClickHouseTargetProvider {
        target: ClickHouseTarget,
    }

    #[async_trait::async_trait]
    impl ClickHouseTargetProvider for StaticClickHouseTargetProvider {
        async fn resolve_clickhouse_target(
            &self,
            _org_id: &str,
        ) -> Result<Option<ClickHouseTarget>, String> {
            Ok(Some(self.target.clone()))
        }
    }

    fn test_cfg() -> TinybirdConfig {
        TinybirdConfig {
            endpoint: "http://tinybird.test".to_owned(),
            token: "token".to_owned(),
            queue_dir: std::env::temp_dir(),
            queue_max_bytes: 1024 * 1024,
            org_queue_max_bytes: 1024 * 1024,
            queue_channel_capacity: 10,
            wal_shards: 2,
            wal_segment_max_bytes: WAL_SEGMENT_MAX_BYTES,
            wal_store_heartbeat_interval: crate::wal_store::DEFAULT_HEARTBEAT_INTERVAL,
            batch_max_rows: 100,
            batch_max_bytes: 1024 * 1024,
            queue_max_age: Duration::ZERO,
            batch_max_wait: Duration::from_millis(10),
            export_max_attempts: 20,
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

    #[test]
    fn a_zero_channel_capacity_is_refused_instead_of_panicking_at_boot() {
        let mut cfg = test_cfg();
        cfg.queue_channel_capacity = 0;
        let error = cfg
            .validate()
            .expect_err("a lane channel needs at least one slot");
        assert!(error.contains("INGEST_QUEUE_CHANNEL_CAPACITY"));
    }

    #[tokio::test]
    async fn pipeline_can_start_for_clickhouse_only_without_tinybird_credentials() {
        let queue_dir = unique_test_dir("clickhouse-only-pipeline");
        let mut cfg = test_cfg();
        cfg.endpoint = String::new();
        cfg.token = String::new();
        cfg.queue_dir = queue_dir.clone();

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: "http://127.0.0.1:1".to_owned(),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });

        TelemetryPipeline::new_with_clickhouse_validation(
            cfg,
            Client::new(),
            Some(provider),
            false,
        )
        .await
        .expect("ClickHouse-only pipeline should not require Tinybird credentials");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    fn unique_test_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "maple-ingest-{name}-{}-{}",
            std::process::id(),
            current_time_nanos_for_test()
        ))
    }

    fn current_time_nanos_for_test() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    }

    async fn fake_tinybird_import(
        State(tx): State<mpsc::UnboundedSender<FakeTinybirdImport>>,
        Query(query): Query<HashMap<String, String>>,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        let decoded = gunzip_text(&body);

        drop(
            tx.send(FakeTinybirdImport {
                datasource: query.get("name").cloned().unwrap_or_default(),
                authorization: headers
                    .get(AUTHORIZATION)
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

    async fn fake_clickhouse_import(
        State(tx): State<mpsc::UnboundedSender<FakeClickHouseImport>>,
        Query(query): Query<HashMap<String, String>>,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        let decoded = gunzip_text(&body);

        drop(
            tx.send(FakeClickHouseImport {
                query: query.get("query").cloned().unwrap_or_default(),
                database: query.get("database").cloned().unwrap_or_default(),
                user: headers
                    .get("x-clickhouse-user")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
                key: headers
                    .get("x-clickhouse-key")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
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
                body: decoded,
            }),
        );

        StatusCode::OK
    }

    async fn wait_for_export_drain(
        queue_dir: PathBuf,
        shard: usize,
        destination: ExportDestination,
    ) {
        let dest = destination.as_str();
        let dir = queue_dir.join(format!("shard-{shard:03}-{dest}"));
        let cursor_path = dir.join("lane.cursor");
        tokio::time::timeout(Duration::from_secs(2), async move {
            loop {
                // The lane has drained once its cursor has moved off the origin:
                // either forward inside the first segment, or onto a later one
                // whose predecessors have been unlinked.
                if read_cursor(&cursor_path) != SegmentCursor::default() {
                    return;
                }
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("export worker should advance the lane cursor after Tinybird success");
    }

    fn string_kv(key: &str, value: &str) -> KeyValue {
        KeyValue {
            key: key.to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(value.to_owned())),
            }),
        }
    }

    fn bool_kv(key: &str, value: bool) -> KeyValue {
        KeyValue {
            key: key.to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::BoolValue(value)),
            }),
        }
    }

    fn frame_row(frame: &EncodedFrame) -> Value {
        let payload = std::str::from_utf8(&frame.payload).unwrap();
        serde_json::from_str(payload.trim()).unwrap()
    }

    fn frame_rows_by_datasource(frames: Vec<EncodedFrame>) -> BTreeMap<String, Value> {
        frames
            .into_iter()
            .map(|frame| (frame.datasource.clone(), frame_row(&frame)))
            .collect()
    }

    #[test]
    fn hex_empty_for_zero_ids() {
        assert_eq!(bytes_hex(&[]), "");
        assert_eq!(bytes_hex(&[0; 8]), "");
        assert_eq!(bytes_hex(&[0xab, 0xcd]), "abcd");
    }

    #[test]
    fn bytes_attributes_decode_as_text_when_valid_utf8() {
        let bytes = |value: &[u8]| AnyValue {
            value: Some(any_value::Value::BytesValue(value.to_vec())),
        };
        // docs_langchain_ls: LangSmith sends `gen_ai.prompt` as UTF-8 JSON bytes.
        assert_eq!(
            any_value_string(&bytes(br#"{"messages":[{"content":"Hi"}]}"#)),
            r#"{"messages":[{"content":"Hi"}]}"#
        );
        assert_eq!(any_value_string(&bytes(&[0xff, 0xfe, 0x01])), "fffe01");
        // Valid UTF-8 that is really binary stays hex (all zero stays "").
        assert_eq!(any_value_string(&bytes(&[0x01, 0x02, 0x7f])), "01027f");
        assert_eq!(any_value_string(&bytes(&[0; 4])), "");
        assert_eq!(any_value_string(&bytes(b"a\tb\r\nc")), "a\tb\r\nc");
        // A leading BOM is kept, as the local-mode port keeps it.
        assert_eq!(any_value_string(&bytes(b"\xef\xbb\xbfa")), "\u{feff}a");
    }

    #[test]
    fn structured_attributes_stay_json_when_nested() {
        let any = |value: any_value::Value| AnyValue { value: Some(value) };
        let text = |value: &str| any(any_value::Value::StringValue(value.to_owned()));
        let array =
            |values: Vec<AnyValue>| any(any_value::Value::ArrayValue(ArrayValue { values }));
        let map = |pairs: Vec<(&str, AnyValue)>| {
            any(any_value::Value::KvlistValue(KeyValueList {
                values: pairs
                    .into_iter()
                    .map(|(key, value)| KeyValue {
                        key: key.to_owned(),
                        key_strindex: 0,
                        value: Some(value),
                    })
                    .collect(),
            }))
        };
        // Flat arrays and maps are unchanged: scalars as strings.
        assert_eq!(
            any_value_string(&array(vec![
                text("stop"),
                any(any_value::Value::IntValue(1))
            ])),
            r#"["stop","1"]"#
        );
        assert_eq!(
            any_value_string(&map(vec![("n", any(any_value::Value::BoolValue(true)))])),
            r#"{"n":"true"}"#
        );
        // Structured messages decode as the JSON a reader expects, not as an
        // array of escaped JSON strings.
        let messages = array(vec![map(vec![
            ("role", text("user")),
            (
                "parts",
                array(vec![map(vec![
                    ("type", text("text")),
                    ("content", text("hi")),
                ])]),
            ),
        ])]);
        assert_eq!(
            any_value_string(&messages),
            r#"[{"parts":[{"content":"hi","type":"text"}],"role":"user"}]"#
        );
    }

    #[test]
    fn timestamp_has_nano_precision() {
        assert_eq!(
            format_timestamp_nano(1_700_000_000_123_456_789),
            "2023-11-14 22:13:20.123456789"
        );
    }

    #[test]
    fn timestamp_outside_datetime64_range_maps_to_epoch() {
        let epoch = "1970-01-01 00:00:00.000000000";
        assert_eq!(format_timestamp_nano(0), epoch);
        assert_eq!(format_timestamp_nano(u64::MAX), epoch);
        assert_eq!(format_timestamp_nano(9_223_372_036_854_775_808), epoch);
        assert_eq!(
            format_timestamp_nano(9_223_372_036_854_775_807),
            "2262-04-11 23:47:16.854775807"
        );
    }

    #[test]
    fn sampling_keeps_errors_even_when_ratio_low() {
        let policy = SamplingPolicy {
            trace_sample_ratio: 0.000_001,
            always_keep_error_spans: true,
            always_keep_slow_spans_ms: None,
        };
        let span = Span {
            trace_id: vec![1; 16],
            span_id: vec![2; 8],
            status: Some(Status {
                code: status::StatusCode::Error as i32,
                message: String::new(),
            }),
            ..Default::default()
        };
        assert!(should_keep_trace("org_1", "trace", &span, &policy));
    }

    #[test]
    fn wal_round_trips_frame() {
        let frame = EncodedFrame {
            routing_key: 1,
            org_id: "org_1".to_owned(),
            signal: TelemetrySignal::Traces,
            destination: ExportDestination::ClickHouse,
            datasource: "traces".to_owned(),
            row_count: 1,
            payload: Bytes::from_static(br#"{"a":1}"#),
            retention_days: None,
        };
        let encoded = encode_wal_frame(&frame).unwrap();
        let path = std::env::temp_dir().join(format!("maple-wal-test-{}.wal", std::process::id()));
        std::fs::write(&path, encoded).unwrap();
        let mut file = File::open(&path).unwrap();
        let decoded = read_wal_frame(&mut file, 0).unwrap().unwrap();
        assert_eq!(decoded.signal, TelemetrySignal::Traces);
        assert_eq!(decoded.destination, ExportDestination::ClickHouse);
        assert_eq!(decoded.org_id, "org_1");
        assert_eq!(decoded.datasource, "traces");
        assert_eq!(decoded.payload, br#"{"a":1}"#);
        assert!(decoded.end > 0);
        drop(std::fs::remove_file(path));
    }

    #[test]
    fn a_frame_header_claiming_more_payload_than_exists_is_corrupt() {
        let mut encoded = encode_wal_frame(&wal_test_frame(64)).expect("encode");
        let intact = encoded.clone();
        // Bytes 11..15 of a v3 header are the payload length.
        encoded[11..15].copy_from_slice(&u32::MAX.to_le_bytes());

        let mut reader = std::io::Cursor::new(encoded.as_slice());
        assert!(
            read_wal_frame(&mut reader, 0).is_err(),
            "a length the segment cannot back is a corrupt frame"
        );
        // The same reader over a good frame followed by the bad one keeps the good one.
        let mut segment = intact;
        segment.extend_from_slice(&encoded);
        assert_eq!(decode_segment_frames(&segment).len(), 1);
    }

    #[test]
    fn trace_encoder_matches_tinybird_row_shape() {
        let request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![
                        string_kv("service.name", "checkout"),
                        string_kv("maple_org_id", "org_1"),
                    ],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope {
                        name: "maple-sdk".to_owned(),
                        version: "1.2.3".to_owned(),
                        attributes: vec![string_kv("scope.attr", "scope-value")],
                        dropped_attributes_count: 0,
                    }),
                    spans: vec![Span {
                        trace_id: vec![0x11; 16],
                        span_id: vec![0x22; 8],
                        parent_span_id: vec![0x33; 8],
                        name: "POST /checkout".to_owned(),
                        kind: span::SpanKind::Server as i32,
                        start_time_unix_nano: 1_700_000_000_000_000_000,
                        end_time_unix_nano: 1_700_000_000_250_000_000,
                        attributes: vec![string_kv("http.route", "/checkout")],
                        status: Some(Status {
                            code: status::StatusCode::Ok as i32,
                            message: "ok".to_owned(),
                        }),
                        ..Default::default()
                    }],
                    schema_url: "https://scope.schema".to_owned(),
                }],
                schema_url: "https://resource.schema".to_owned(),
            }],
        };

        let (frames, stats) = encode_traces(
            &test_cfg().datasources,
            "org_1",
            &request,
            &SamplingPolicy::default(),
            &[],
        )
        .unwrap();
        assert_eq!(stats.rows, 1);
        assert_eq!(stats.dropped, 0);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].datasource, "traces");

        let row = frame_row(&frames[0]);
        assert_eq!(row["start_time"], "2023-11-14 22:13:20.000000000");
        assert_eq!(row["trace_id"], "11111111111111111111111111111111");
        assert_eq!(row["span_id"], "2222222222222222");
        assert_eq!(row["parent_span_id"], "3333333333333333");
        assert_eq!(row["span_name"], "POST /checkout");
        assert_eq!(row["span_kind"], "Server");
        assert_eq!(row["service_name"], "checkout");
        assert_eq!(row["duration"], 250_000_000);
        assert_eq!(row["status_code"], "Ok");
        assert_eq!(row["resource_attributes"]["maple_org_id"], "org_1");
        assert_eq!(row["span_attributes"]["http.route"], "/checkout");
        assert!(row["span_attributes"].get("SampleRate").is_none());
    }

    #[test]
    fn trace_encoder_applies_resource_to_span_mapping() {
        let request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![
                        string_kv("service.name", "checkout"),
                        string_kv("deployment.environment", "prod"),
                    ],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_spans: vec![ScopeSpans {
                    scope: None,
                    spans: vec![Span {
                        trace_id: vec![0x11; 16],
                        span_id: vec![0x22; 8],
                        name: "POST /checkout".to_owned(),
                        kind: span::SpanKind::Server as i32,
                        start_time_unix_nano: 1_700_000_000_000_000_000,
                        end_time_unix_nano: 1_700_000_000_250_000_000,
                        attributes: vec![string_kv("http.route", "/checkout")],
                        ..Default::default()
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };

        let rules = vec![AttributeMappingRule {
            source_context: MappingSourceContext::Resource,
            source_key: "deployment.environment".to_owned(),
            target_key: "deployment.environment.name".to_owned(),
            operation: MappingOperation::Move,
        }];

        let (frames, _) = encode_traces(
            &test_cfg().datasources,
            "org_1",
            &request,
            &SamplingPolicy::default(),
            &rules,
        )
        .unwrap();

        let row = frame_row(&frames[0]);
        assert_eq!(
            row["span_attributes"]["deployment.environment.name"],
            "prod"
        );
        assert_eq!(row["resource_attributes"]["deployment.environment"], "prod");
    }

    #[test]
    fn apply_attribute_mappings_rewrites_span_attributes() {
        let rule =
            |source_context, source_key: &str, target_key: &str, operation| AttributeMappingRule {
                source_context,
                source_key: source_key.to_owned(),
                target_key: target_key.to_owned(),
                operation,
            };

        // span -> span copy keeps the source key.
        let mut span_attrs = Map::new();
        span_attrs.insert("http.status_code".to_owned(), json!("200"));
        apply_attribute_mappings(
            &[rule(
                MappingSourceContext::Span,
                "http.status_code",
                "http.response.status_code",
                MappingOperation::Copy,
            )],
            &Map::new(),
            &mut span_attrs,
        );
        assert_eq!(span_attrs["http.response.status_code"], json!("200"));
        assert_eq!(span_attrs["http.status_code"], json!("200"));

        // span -> span move deletes the source key.
        let mut span_attrs = Map::new();
        span_attrs.insert("old.key".to_owned(), json!("v"));
        apply_attribute_mappings(
            &[rule(
                MappingSourceContext::Span,
                "old.key",
                "new.key",
                MappingOperation::Move,
            )],
            &Map::new(),
            &mut span_attrs,
        );
        assert_eq!(span_attrs["new.key"], json!("v"));
        assert!(span_attrs.get("old.key").is_none());

        // resource -> span promotes a resource attribute onto the span.
        let mut resource_attrs = Map::new();
        resource_attrs.insert("deployment.env".to_owned(), json!("prod"));
        let mut span_attrs = Map::new();
        apply_attribute_mappings(
            &[rule(
                MappingSourceContext::Resource,
                "deployment.env",
                "deployment.environment",
                MappingOperation::Move,
            )],
            &resource_attrs,
            &mut span_attrs,
        );
        assert_eq!(span_attrs["deployment.environment"], json!("prod"));
        // resource source is never deleted, even for a Move rule.
        assert_eq!(resource_attrs["deployment.env"], json!("prod"));

        // an existing target key is never overwritten.
        let mut span_attrs = Map::new();
        span_attrs.insert("src".to_owned(), json!("from-src"));
        span_attrs.insert("dst".to_owned(), json!("customer-set"));
        apply_attribute_mappings(
            &[rule(
                MappingSourceContext::Span,
                "src",
                "dst",
                MappingOperation::Move,
            )],
            &Map::new(),
            &mut span_attrs,
        );
        assert_eq!(span_attrs["dst"], json!("customer-set"));
        assert_eq!(span_attrs["src"], json!("from-src"));

        // a missing source key is a no-op.
        let mut span_attrs = Map::new();
        apply_attribute_mappings(
            &[rule(
                MappingSourceContext::Span,
                "absent",
                "dst",
                MappingOperation::Copy,
            )],
            &Map::new(),
            &mut span_attrs,
        );
        assert!(span_attrs.is_empty());
    }

    #[test]
    fn log_encoder_matches_tinybird_row_shape() {
        let log = LogRecord {
            time_unix_nano: 1_700_000_001_123_456_789,
            observed_time_unix_nano: 1_700_000_001_123_456_789,
            severity_number: 17,
            severity_text: String::new(),
            body: Some(AnyValue {
                value: Some(any_value::Value::StringValue("payment failed".to_owned())),
            }),
            attributes: vec![bool_kv("retryable", true)],
            trace_id: vec![0xaa; 16],
            span_id: vec![0xbb; 8],
            flags: 1,
            ..Default::default()
        };
        let request = ExportLogsServiceRequest {
            resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![string_kv("service.name", "worker")],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "logger".to_owned(),
                        version: "4.5.6".to_owned(),
                        attributes: Vec::new(),
                        dropped_attributes_count: 0,
                    }),
                    log_records: vec![log],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };

        let (frames, stats) = encode_logs(&test_cfg().datasources, "org_1", &request).unwrap();
        assert_eq!(stats.rows, 1);
        assert_eq!(frames[0].datasource, "logs");

        let row = frame_row(&frames[0]);
        assert_eq!(row["timestamp"], "2023-11-14 22:13:21.123456789");
        assert_eq!(row["severity_text"], "ERROR");
        assert_eq!(row["severity_number"], 17);
        assert_eq!(row["service_name"], "worker");
        assert_eq!(row["body"], "payment failed");
        assert_eq!(row["log_attributes"]["retryable"], "true");
        assert_eq!(row["trace_id"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(row["span_id"], "bbbbbbbbbbbbbbbb");
        assert!(row["log_attributes"].get("event.name").is_none());
    }

    #[test]
    fn log_event_name_lands_in_attributes_unless_the_emitter_set_one() {
        let encode = |log: LogRecord| {
            let request = ExportLogsServiceRequest {
                resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
                    resource: Some(Resource {
                        attributes: vec![string_kv("service.name", "worker")],
                        dropped_attributes_count: 0,
                        entity_refs: Vec::new(),
                    }),
                    scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                        scope: None,
                        log_records: vec![log],
                        schema_url: String::new(),
                    }],
                    schema_url: String::new(),
                }],
            };
            let (frames, _) = encode_logs(&test_cfg().datasources, "org_1", &request).unwrap();
            frame_row(&frames[0])
        };

        let row = encode(LogRecord {
            event_name: "gen_ai.evaluation.result".to_owned(),
            attributes: vec![string_kv("gen_ai.evaluation.name", "Relevance")],
            ..Default::default()
        });
        assert_eq!(row["log_attributes"]["event.name"], "gen_ai.evaluation.result");
        assert_eq!(row["log_attributes"]["gen_ai.evaluation.name"], "Relevance");

        let row = encode(LogRecord {
            event_name: "from.field".to_owned(),
            attributes: vec![string_kv("event.name", "from.attribute")],
            ..Default::default()
        });
        assert_eq!(row["log_attributes"]["event.name"], "from.attribute");
    }

    #[test]
    fn lifting_the_event_name_makes_it_an_attribute_rules_can_read() {
        let mut record = LogRecord {
            event_name: "gen_ai.evaluation.result".to_owned(),
            ..Default::default()
        };
        lift_log_event_name(&mut record);
        lift_log_event_name(&mut record);
        let names: Vec<_> = record
            .attributes
            .iter()
            .filter(|attribute| attribute.key == "event.name")
            .collect();
        assert_eq!(names.len(), 1);
        // A `remove` rule deleting the attribute leaves no name for the row to restore.
        record.attributes.clear();
        assert!(!log_attributes(&record).contains_key("event.name"));
    }

    #[tokio::test]
    async fn pipeline_e2e_exports_gzip_ndjson_to_fake_tinybird() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-tinybird");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        let request = ExportLogsServiceRequest {
            resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![string_kv("service.name", "fake-e2e")],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "e2e-logger".to_owned(),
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
                            value: Some(any_value::Value::StringValue(
                                "hello fake tinybird".to_owned(),
                            )),
                        }),
                        attributes: vec![string_kv("component", "pipeline-e2e")],
                        trace_id: vec![0xcc; 16],
                        span_id: vec![0xdd; 8],
                        ..Default::default()
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };

        let stats = pipeline.accept_logs("org_e2e", &request).await.unwrap();
        assert_eq!(stats.rows, 1);

        let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("fake Tinybird should receive an import")
            .expect("fake Tinybird channel should stay open");

        assert_eq!(import.datasource, "logs");
        assert_eq!(import.authorization, "Bearer token");
        assert_eq!(import.content_encoding, "gzip");

        let row: Value = serde_json::from_str(import.body.trim()).unwrap();
        assert_eq!(row["timestamp"], "2023-11-14 22:13:22.000000000");
        assert_eq!(row["service_name"], "fake-e2e");
        assert_eq!(row["scope_name"], "e2e-logger");
        assert_eq!(row["body"], "hello fake tinybird");
        assert_eq!(row["log_attributes"]["component"], "pipeline-e2e");
        assert_eq!(row["trace_id"], "cccccccccccccccccccccccccccccccc");
        assert_eq!(row["span_id"], "dddddddddddddddd");

        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
        drop(std::fs::remove_dir_all(queue_dir));
    }

    // Audit rows are built by the gateway, not derived from OTLP: they have to
    // reach the warehouse under their own datasource, never as a log.
    #[tokio::test]
    async fn audit_trail_rows_reach_tinybird_under_their_own_datasource() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-tinybird-audit-trail");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        let event: serde_json::Map<String, Value> = serde_json::from_str(
            r#"{"id":"evt_1","teamId":"team_1","action":"project.created","timestamp":1700000000000}"#,
        )
        .unwrap();
        let row = crate::audit_trail::vercel_event(&event, 1_700_000_060_000)
            .expect("an event with an action")
            .to_row("org_e2e", 1_700_000_060_000);
        let stats = pipeline
            .accept_rows_to(
                "org_e2e",
                crate::audit_trail::DATASOURCE.to_owned(),
                vec![row],
                TelemetrySignal::AuditTrail,
                ExportDestination::Tinybird,
                None,
            )
            .await
            .unwrap();
        assert_eq!(stats.rows, 1);

        let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("fake Tinybird should receive an import")
            .expect("fake Tinybird channel should stay open");
        assert_eq!(import.datasource, "audit_trail_events");
        let stored: Value = serde_json::from_str(import.body.trim()).unwrap();
        assert_eq!(stored["OrgId"], "org_e2e");
        assert_eq!(stored["Provider"], "vercel");
        assert_eq!(stored["Action"], "project.created");

        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    #[expect(
        clippy::too_many_lines,
        reason = "an end-to-end scenario test; the setup is the test"
    )]
    async fn pipeline_exports_ready_org_to_clickhouse_without_tinybird_calls() {
        let (ch_tx, mut ch_rx) = mpsc::unbounded_channel();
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

        let (tb_tx, mut tb_rx) = mpsc::unbounded_channel();
        let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let tb_addr = tb_listener.local_addr().unwrap();
        let tb_app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tb_tx);
        tokio::spawn(async move {
            axum::serve(tb_listener, tb_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-clickhouse");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{tb_addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.export_max_attempts = 1;

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            Some(provider),
        )
        .await
        .unwrap();

        pipeline
            .accept_traces_to(
                "org_ready",
                &populated_trace_request(),
                &SamplingPolicy::default(),
                &[],
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        pipeline
            .accept_logs_to(
                "org_ready",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        pipeline
            .accept_metrics_to(
                "org_ready",
                &one_of_each_metric_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();

        let mut imports = Vec::new();
        for _ in 0..6 {
            let import = tokio::time::timeout(Duration::from_secs(2), ch_rx.recv())
                .await
                .expect("fake ClickHouse should receive an import")
                .expect("fake ClickHouse channel should stay open");
            imports.push(import);
        }

        let datasources: std::collections::BTreeSet<_> = imports
            .iter()
            .filter_map(|import| {
                clickhouse_insert_mappings::DATASOURCES
                    .iter()
                    .find(|mapping| {
                        import
                            .query
                            .starts_with(&format!("INSERT INTO {}", mapping.table))
                    })
                    .map(|mapping| mapping.datasource)
            })
            .collect();
        assert_eq!(
            datasources,
            std::collections::BTreeSet::from([
                "logs",
                "metrics_exponential_histogram",
                "metrics_gauge",
                "metrics_histogram",
                "metrics_sum",
                "traces",
            ])
        );
        for import in &imports {
            assert_eq!(import.database, "maple");
            assert_eq!(import.user, "ingest");
            assert_eq!(import.key, "");
            assert_eq!(import.content_type, "application/x-ndjson");
            assert_eq!(import.content_encoding, "gzip");
            assert!(import.query.contains(" FROM input('"));
            assert!(import.query.ends_with(" FORMAT JSONEachRow"));
            assert!(import.query.contains("'org_ready'"));
            assert!(!import.body.trim().is_empty());
            assert!(!import.query.contains(import.body.trim()));
        }

        sleep(Duration::from_millis(50)).await;
        assert!(
            tb_rx.try_recv().is_err(),
            "ready org should not export native frames to Tinybird"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn clickhouse_export_drops_passworded_non_https_endpoint_without_sending() {
        let (ch_tx, mut ch_rx) = mpsc::unbounded_channel();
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

        let (tb_tx, mut tb_rx) = mpsc::unbounded_channel();
        let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let tb_addr = tb_listener.local_addr().unwrap();
        let tb_app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tb_tx);
        tokio::spawn(async move {
            axum::serve(tb_listener, tb_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-clickhouse-insecure");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{tb_addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.export_max_attempts = 1;

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: "secret".to_owned(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            Some(provider),
        )
        .await
        .unwrap();

        pipeline
            .accept_logs_to(
                "org_ready",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();

        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
        assert!(
            ch_rx.try_recv().is_err(),
            "passworded http ClickHouse target should be dropped before sending"
        );
        assert!(
            tb_rx.try_recv().is_err(),
            "ClickHouse-routed frames should not fall back to Tinybird"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// A target that answers every export with a redirect to somewhere else —
    /// the shape a tenant uses to bounce an export at an address the API's
    /// save-time URL validation would have rejected outright.
    /// The Location is relative so it resolves back onto this same test server,
    /// where a second route records the hop. In production it is an absolute URL
    /// at an address like `169.254.169.254` — unreachable from a test, and the
    /// point is the following, not the destination.
    async fn redirecting_clickhouse_handler(_body: Bytes) -> impl axum::response::IntoResponse {
        (
            StatusCode::TEMPORARY_REDIRECT,
            [(axum::http::header::LOCATION, "/latest/")],
        )
    }

    #[tokio::test]
    async fn clickhouse_export_refuses_to_follow_a_redirect() {
        // The BYO-ClickHouse endpoint is org-configured and validated when it is
        // saved, not when it is used, so a target that passes validation and then
        // 307s the export was an SSRF primitive: the shared client carried
        // reqwest's default redirect policy and followed it. The export client
        // now refuses redirects, so the batch is dropped at the first hop.
        let (redirected_tx, mut redirected_rx) = mpsc::unbounded_channel();
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(redirecting_clickhouse_handler))
            // Where the redirect points, so a followed hop is observable rather
            // than inferred from the absence of one.
            .route("/latest/", post(fake_clickhouse_import))
            .with_state(redirected_tx);
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-clickhouse-redirect");
        let mut cfg = test_cfg();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.export_max_attempts = 1;

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                // Empty, so the https-when-passworded rule does not short-circuit
                // the send and the redirect is what actually stops it.
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            Some(provider),
        )
        .await
        .unwrap();

        pipeline
            .accept_logs_to(
                "org_ready",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();

        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
        assert!(
            redirected_rx.try_recv().is_err(),
            "export must not follow a redirect from a tenant-configured target"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn clickhouse_export_drops_a_batch_for_a_private_endpoint_address() {
        // Production refuses non-public endpoint addresses at export time, not
        // only at save time; this target counts any request that slips through.
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(counting_failing_clickhouse_handler))
            .with_state(Arc::clone(&count));
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-clickhouse-private-address");
        let mut cfg = test_cfg();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.export_max_attempts = 3;
        cfg.clickhouse_allow_private_endpoints = false;

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse(cfg, Client::new(), Some(provider))
            .await
            .unwrap();
        pipeline
            .accept_logs_to(
                "org_ready",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();

        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
        assert_eq!(count.load(Ordering::SeqCst), 0);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Holds the request open ~forever so the ClickHouse lane worker stays
    /// blocked in-flight, mimicking a slow/stalled BYO-ClickHouse target.
    async fn slow_clickhouse_handler(_body: Bytes) -> StatusCode {
        sleep(Duration::from_secs(30)).await;
        StatusCode::OK
    }

    /// Always-503 (retryable) ClickHouse target that counts how many requests
    /// actually reached it, so a test can assert the breaker sheds.
    async fn counting_failing_clickhouse_handler(
        State(count): State<Arc<std::sync::atomic::AtomicUsize>>,
        _body: Bytes,
    ) -> StatusCode {
        count.fetch_add(1, Ordering::SeqCst);
        StatusCode::SERVICE_UNAVAILABLE
    }

    #[tokio::test]
    async fn slow_clickhouse_lane_does_not_block_cosharded_tinybird_org() {
        // Regression for the 2026-06-24 incident: a stalled BYO-ClickHouse export
        // head-of-line-blocked co-sharded Tinybird orgs because both destinations
        // shared one shard channel + worker. With per-destination lanes a slow
        // ClickHouse target can only back-pressure its own lane, so a Tinybird org
        // on the same shard drains independently.
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new().route("/", post(slow_clickhouse_handler));
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let (tb_tx, mut tb_rx) = mpsc::unbounded_channel();
        let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let tb_addr = tb_listener.local_addr().unwrap();
        let tb_app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tb_tx);
        tokio::spawn(async move {
            axum::serve(tb_listener, tb_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("hol-blocking");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{tb_addr}");
        cfg.queue_dir = queue_dir.clone();
        // One shard forces both orgs to co-shard; only the per-destination lane
        // split keeps them isolated.
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse(
            cfg,
            Client::builder()
                .timeout(Duration::from_mins(2))
                .build()
                .unwrap(),
            Some(provider),
        )
        .await
        .unwrap();

        // Wedge the ClickHouse lane first, then wait long enough that its worker
        // is parked in the in-flight POST to the slow target before the Tinybird
        // frame is enqueued. This is what makes the test reproduce the original
        // bug: on the pre-lanes single-channel design the Tinybird frame would
        // queue behind the blocked worker and never drain within the window.
        pipeline
            .accept_logs_to(
                "org_byo_ch",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        sleep(Duration::from_millis(250)).await;
        // ...now enqueue a co-sharded managed (Tinybird) org.
        pipeline
            .accept_logs_to(
                "org_managed",
                &populated_log_request(),
                ExportDestination::Tinybird,
            )
            .await
            .unwrap();

        // The Tinybird org must drain promptly despite the ClickHouse lane being
        // stuck on the slow target — pre-fix this timed out.
        let import = tokio::time::timeout(Duration::from_secs(5), tb_rx.recv())
            .await
            .expect("co-sharded Tinybird org should drain while the ClickHouse lane is stalled")
            .expect("fake Tinybird channel should stay open");
        assert_eq!(import.datasource, "logs");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn clickhouse_breaker_sheds_after_threshold_failures() {
        // A persistently failing target must not burn the full retry budget on
        // every batch: after `failure_threshold` failures the breaker stops calling
        // it, the batch sheds after one deferral window, and later batches shed at once.
        let request_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(counting_failing_clickhouse_handler))
            .with_state(Arc::clone(&request_count));
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("ch-breaker-sheds");
        let mut cfg = test_cfg();
        cfg.endpoint = String::new();
        cfg.token = String::new();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.queue_max_age = Duration::from_millis(300);
        // Generous retry budget so the breaker — not the budget — is what stops
        // the hammering.
        cfg.export_max_attempts = 20;
        cfg.clickhouse_breaker = ClickHouseBreakerConfig {
            failure_threshold: 2,
            cooldown: Duration::from_secs(30),
        };

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse_validation(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            Some(provider),
            false,
        )
        .await
        .unwrap();

        pipeline
            .accept_logs_to(
                "org_flap",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;

        // The first batch tripped the breaker after exactly `failure_threshold`
        // attempts instead of running all 20.
        assert_eq!(
            request_count.load(Ordering::SeqCst),
            2,
            "breaker should bail the batch after the failure threshold, not the full retry budget"
        );

        // A second batch for the same org sheds at the breaker without a request.
        pipeline
            .accept_logs_to(
                "org_flap",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        sleep(Duration::from_millis(200)).await;
        assert_eq!(
            request_count.load(Ordering::SeqCst),
            2,
            "breaker-open batches must shed without hitting the target"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// ClickHouse target that answers 503 until `healthy` flips, then 200,
    /// counting each kind of answer.
    #[derive(Clone, Default)]
    struct RecoveringClickHouse {
        healthy: Arc<std::sync::atomic::AtomicBool>,
        failed: Arc<std::sync::atomic::AtomicUsize>,
        delivered: Arc<std::sync::atomic::AtomicUsize>,
    }

    async fn recovering_clickhouse_handler(
        State(target): State<RecoveringClickHouse>,
        _body: Bytes,
    ) -> StatusCode {
        if target.healthy.load(Ordering::SeqCst) {
            target.delivered.fetch_add(1, Ordering::SeqCst);
            StatusCode::OK
        } else {
            target.failed.fetch_add(1, Ordering::SeqCst);
            StatusCode::SERVICE_UNAVAILABLE
        }
    }

    #[tokio::test]
    async fn clickhouse_breaker_open_holds_wal_cursor_until_target_recovers() {
        // Regression for the 2026-10-13 BYO-ClickHouse 503 window: an open breaker
        // dropped batches and advanced the cursor past them. It must hold them.
        let target = RecoveringClickHouse::default();
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(recovering_clickhouse_handler))
            .with_state(target.clone());
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("ch-breaker-holds");
        let mut cfg = test_cfg();
        cfg.endpoint = String::new();
        cfg.token = String::new();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.clickhouse_breaker = ClickHouseBreakerConfig {
            failure_threshold: 2,
            cooldown: Duration::from_millis(400),
        };
        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse_validation(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            Some(provider),
            false,
        )
        .await
        .unwrap();

        pipeline
            .accept_logs_to(
                "org_flap",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while target.failed.load(Ordering::SeqCst) < 2 {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the target should fail enough to trip the breaker");
        sleep(Duration::from_millis(100)).await;

        let cursor_path = queue_dir.join("shard-000-clickhouse").join("lane.cursor");
        assert_eq!(
            read_cursor(&cursor_path),
            SegmentCursor::default(),
            "an open breaker must not advance the WAL cursor"
        );
        assert_eq!(target.delivered.load(Ordering::SeqCst), 0);

        target.healthy.store(true, Ordering::SeqCst);
        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::ClickHouse).await;
        assert_eq!(
            target.delivered.load(Ordering::SeqCst),
            1,
            "the held batch should be exported once the breaker closes"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Fails every insert for `org_broken` and accepts everything else, counting
    /// the accepted ones. The org is read from the INSERT's query string.
    async fn one_org_broken_clickhouse_handler(
        State(delivered): State<Arc<std::sync::atomic::AtomicUsize>>,
        uri: axum::http::Uri,
        _body: Bytes,
    ) -> StatusCode {
        if uri.query().unwrap_or_default().contains("org_broken") {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            delivered.fetch_add(1, Ordering::SeqCst);
            StatusCode::OK
        }
    }

    #[tokio::test]
    async fn clickhouse_breaker_deferral_does_not_age_out_cosharded_orgs() {
        // One lane exports every org's ClickHouse groups in turn, so a broken org's
        // deferral must stay short enough that a healthy org behind it is not shed.
        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(one_org_broken_clickhouse_handler))
            .with_state(Arc::clone(&delivered));
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let queue_dir = unique_test_dir("ch-breaker-cosharded");
        let mut cfg = test_cfg();
        cfg.endpoint = String::new();
        cfg.token = String::new();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        // Deferral window is a quarter of this (1s); one breaker cooldown is far longer.
        cfg.queue_max_age = Duration::from_secs(4);
        cfg.clickhouse_breaker = ClickHouseBreakerConfig {
            failure_threshold: 2,
            cooldown: Duration::from_secs(30),
        };
        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_clickhouse_validation(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            Some(provider),
            false,
        )
        .await
        .unwrap();

        // Separate batches, so the healthy frame is age-checked after the broken wait.
        for org in ["org_broken", "org_healthy"] {
            pipeline
                .accept_logs_to(org, &populated_log_request(), ExportDestination::ClickHouse)
                .await
                .unwrap();
            sleep(Duration::from_millis(50)).await;
        }
        // Two failures (one 500ms backoff) plus the 1s window, far short of the 4s age.
        tokio::time::timeout(Duration::from_millis(2500), async {
            while delivered.load(Ordering::SeqCst) == 0 {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a healthy org must wait at most one deferral window behind a broken one");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn telemetry_signal_as_str_is_canonical_lowercase() {
        // Metric/log dimensions must match the lowercase `signal.path()` /
        // `maple.signal` vocabulary so `ingest_backpressure_shed_total` correlates
        // with other per-signal metrics (Debug derive would give PascalCase).
        assert_eq!(TelemetrySignal::Traces.as_str(), "traces");
        assert_eq!(TelemetrySignal::Logs.as_str(), "logs");
        assert_eq!(TelemetrySignal::Metrics.as_str(), "metrics");
        assert_eq!(TelemetrySignal::SessionReplays.as_str(), "session_replays");
        assert_eq!(TelemetrySignal::SessionEvents.as_str(), "session_events");
        assert_eq!(TelemetrySignal::ProductEvents.as_str(), "product_events");
        assert_eq!(TelemetrySignal::AuditTrail.as_str(), "audit_trail");
        assert_eq!(TelemetrySignal::Profiles.as_str(), "profiles");
    }

    #[test]
    fn signal_tag_round_trips_all_variants() {
        // WAL on-disk format: every signal must survive tag encode/decode so
        // committed frames replay to the right signal after a restart.
        for signal in [
            TelemetrySignal::Traces,
            TelemetrySignal::Logs,
            TelemetrySignal::Metrics,
            TelemetrySignal::SessionReplays,
            TelemetrySignal::SessionEvents,
            TelemetrySignal::ProductEvents,
            TelemetrySignal::AuditTrail,
            TelemetrySignal::Profiles,
        ] {
            assert_eq!(signal_from_tag(signal_tag(signal)), Some(signal));
        }
    }

    #[test]
    fn destination_tag_round_trips_all_variants() {
        // WAL on-disk format. A frame written by one binary is replayed by the
        // next, so every destination must survive the tag encode/decode or the
        // whole lane fails to replay.
        for destination in ExportDestination::ALL {
            assert_eq!(
                destination_from_tag(destination_tag(destination)),
                Some(destination)
            );
        }
    }

    #[test]
    fn lane_ordinals_are_stable_across_destination_changes() {
        // `lane_index` is `shard * LANES_PER_SHARD + lane_ordinal`, and WAL files
        // are named by destination, not by lane index — which is what made
        // dropping the Tinybird mirror lane safe on disk. These two ordinals are
        // load-bearing: renumbering them moves live frames between lanes on a
        // rolling deploy. Tag 3 is burned; see `destination_tag`.
        assert_eq!(lane_index(0, ExportDestination::Tinybird), 0);
        assert_eq!(lane_index(0, ExportDestination::ClickHouse), 1);
        assert_eq!(lane_index(1, ExportDestination::Tinybird), LANES_PER_SHARD);
        assert_eq!(destination_from_tag(3), None, "tag 3 must stay retired");
    }

    #[test]
    fn tinybird_target_resolves_per_destination() {
        let cfg = test_cfg();

        let (endpoint, token, attempts) = cfg
            .tinybird_target(ExportDestination::Tinybird)
            .expect("primary target");
        assert_eq!(endpoint, "http://tinybird.test");
        assert_eq!(token, "token");
        assert_eq!(attempts, cfg.export_max_attempts);

        assert!(cfg.tinybird_target(ExportDestination::ClickHouse).is_none());
    }

    #[test]
    fn a_throttled_batch_gets_a_short_retry_budget_so_its_lane_keeps_moving() {
        assert_eq!(
            tinybird_attempt_budget(20, true),
            TINYBIRD_THROTTLE_MAX_ATTEMPTS
        );
        // Never more than the operator allowed.
        assert_eq!(tinybird_attempt_budget(3, true), 3);
        // An outage keeps the whole budget: every datasource is waiting on it anyway.
        assert_eq!(tinybird_attempt_budget(20, false), 20);
    }

    /// Answers 429 to the first import and 200 to every later one.
    async fn throttling_tinybird_import(
        State(count): State<Arc<std::sync::atomic::AtomicUsize>>,
        _body: Bytes,
    ) -> StatusCode {
        if count.fetch_add(1, Ordering::SeqCst) == 0 {
            StatusCode::TOO_MANY_REQUESTS
        } else {
            StatusCode::OK
        }
    }

    #[tokio::test]
    async fn a_throttled_tinybird_batch_is_retried_instead_of_dropped() {
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(throttling_tinybird_import))
            .with_state(Arc::clone(&count));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("tinybird-throttled");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let pipeline = TelemetryPipeline::new(cfg, Client::new()).await.unwrap();
        pipeline
            .accept_logs("org_throttled", &populated_log_request())
            .await
            .unwrap();

        // A dropped batch advances the cursor too, so the request count is what tells them apart.
        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
        assert_eq!(
            count.load(Ordering::SeqCst),
            2,
            "the 429 is answered with a second attempt, which delivers the batch"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// A fake Tinybird that reports every import it receives.
    async fn spawn_fake_tinybird() -> (String, mpsc::UnboundedReceiver<FakeTinybirdImport>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), rx)
    }

    #[tokio::test]
    async fn drain_wal_reports_zero_once_the_export_workers_catch_up() {
        let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

        let queue_dir = unique_test_dir("drain-clean");
        let mut cfg = test_cfg();
        cfg.endpoint = primary_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        pipeline
            .accept_logs("org_drain", &populated_log_request())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), primary_rx.recv())
            .await
            .expect("the export worker should deliver the batch")
            .unwrap();

        let remaining = pipeline.drain_wal(Duration::from_secs(5)).await;
        assert_eq!(remaining, 0, "a delivered batch must leave no backlog");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_failed_cursor_write_still_releases_the_org_queue_bytes() {
        let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

        let queue_dir = unique_test_dir("cursor-write-fails");
        let mut cfg = test_cfg();
        cfg.endpoint = primary_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();
        // A directory where the cursor file belongs fails every cursor write.
        std::fs::create_dir(lane_dir(&queue_dir).join("lane.cursor")).unwrap();

        pipeline
            .accept_logs("org_cursor", &populated_log_request())
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), primary_rx.recv())
            .await
            .expect("the export worker should deliver the batch")
            .unwrap();

        let queued = || {
            pipeline
                .inner
                .org_queue_bytes
                .get("org_cursor")
                .map_or(0, |entry| entry.value().load(Ordering::Relaxed))
        };
        for _ in 0..100 {
            if queued() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            queued(),
            0,
            "the batch left memory, so it no longer counts against the org"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// A request stored in several pieces of 4 KiB, and its plan.
    fn many_piece_logs() -> (ExportLogsServiceRequest, RowPlan) {
        let mut logs = populated_log_request();
        let records = &mut logs.resource_logs[0].scope_logs[0].log_records;
        *records = vec![records[0].clone(); 400];
        let plan = RowSource::Logs(&logs).plan("org_planned", 4 * 1024);
        assert!(plan.pieces.len() > 5, "several pieces");
        (logs, plan)
    }

    fn org_queued(pipeline: &TelemetryPipeline, org_id: &str) -> u64 {
        pipeline
            .inner
            .org_queue_bytes
            .get(org_id)
            .map_or(0, |entry| entry.value().load(Ordering::Relaxed))
    }

    /// A one-piece metrics request writes one frame per datasource; dropped after the
    /// first of them, it is counted as a partial write though no whole piece was.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_dropped_inside_its_first_piece_is_counted() {
        let (primary_url, _primary_rx) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("planned-cancel");
        let metrics = one_of_each_metric_request();
        let plan = RowSource::Metrics(&metrics).plan("org_cancel", crate::row_budget::ROW_PIECE_BYTES);
        assert_eq!(plan.pieces.len(), 1, "one piece");
        let mut cfg = test_cfg();
        cfg.endpoint = primary_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.queue_channel_capacity = 1_000;
        let pipeline = TelemetryPipeline::new(cfg, Client::new()).await.unwrap();
        let source = RowSource::Metrics(&metrics);

        let before = metrics::partial_write_count("cancelled");
        let mut accept = Box::pin(pipeline.accept_planned(
            "org_cancel",
            source,
            ExportDestination::Tinybird,
            &plan,
        ));
        let mut poll_once = async || {
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(std::future::Future::poll(accept.as_mut(), cx).is_ready())
            })
            .await
        };
        // Frames are appended one after another, so once a second has reached disk
        // the first is written; drop the request there, before its last frame.
        let mut seen = 0;
        let mut landed = 0;
        while landed < 2 {
            assert!(!poll_once().await, "dropped before its last frame");
            let backlog = pipeline.wal_backlog_bytes();
            if backlog > seen {
                landed += 1;
            }
            seen = backlog;
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        drop(poll_once);
        assert_eq!(
            metrics::partial_write_count("cancelled"),
            before,
            "not counted while the request runs"
        );
        drop(accept);
        assert_eq!(metrics::partial_write_count("cancelled"), before + 1);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// The whole plan's queue bytes are taken before its first piece: a request that
    /// does not fit is refused with nothing written, then stored once when it does.
    #[tokio::test]
    async fn a_planned_request_reserves_its_whole_queue_room_before_writing() {
        let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("planned-reservation");
        let (logs, plan) = many_piece_logs();
        let rows = plan.total.row_bytes();
        let mut cfg = test_cfg();
        cfg.endpoint = primary_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.queue_channel_capacity = 1_000;
        cfg.queue_max_bytes = 64 * 1024 * 1024;
        cfg.org_queue_max_bytes = 2 * rows;
        let pipeline = TelemetryPipeline::new(cfg, Client::new()).await.unwrap();
        let source = RowSource::Logs(&logs);
        let accept =
            || pipeline.accept_planned("org_planned", source, ExportDestination::Tinybird, &plan);

        // Room for every piece but the last: per piece, all but one would be written.
        let held = rows + 1;
        pipeline
            .reserve_org_queue_bytes("org_planned", held)
            .unwrap();
        let failure = accept()
            .await
            .expect_err("the org queue cannot take it whole");
        assert!(matches!(failure.error, PipelineError::Throttled(_)));
        assert_eq!(failure.pieces_written, 0);
        assert_eq!(failure.frames_written, 0);
        assert_eq!(pipeline.wal_backlog_bytes(), 0, "nothing written");
        assert_eq!(
            org_queued(&pipeline, "org_planned"),
            held,
            "nothing left reserved"
        );

        // Once the queue drains the same request is stored, once.
        release_org_queue_bytes(&pipeline.inner.org_queue_bytes, "org_planned", held);
        let stats = accept().await.expect("fits now");
        assert_eq!(stats.rows as u64, plan.total.rows);
        let mut exported = 0;
        while exported < plan.total.rows {
            let import = tokio::time::timeout(Duration::from_secs(5), primary_rx.recv())
                .await
                .expect("the pieces are exported")
                .unwrap();
            exported += import.body.lines().count() as u64;
        }
        assert_eq!(exported, plan.total.rows);
        assert!(
            tokio::time::timeout(Duration::from_millis(200), primary_rx.recv())
                .await
                .is_err(),
            "no row exported twice"
        );
        for _ in 0..100 {
            if org_queued(&pipeline, "org_planned") == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            org_queued(&pipeline, "org_planned"),
            0,
            "the unused remainder is returned"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Rows that no queue limit could hold are refused outright, and a full channel or
    /// WAL lane refuses before the first piece.
    #[tokio::test]
    async fn a_planned_request_that_cannot_be_queued_writes_nothing() {
        let queue_dir = unique_test_dir("planned-refusals");
        let (logs, plan) = many_piece_logs();
        let rows = plan.total.row_bytes();
        let source = RowSource::Logs(&logs);
        let start = |name: &str, mut cfg: TinybirdConfig| {
            cfg.queue_dir = cfg.queue_dir.join(name.replace(' ', "-"));
            async move { TelemetryPipeline::new(cfg, Client::new()).await.unwrap() }
        };
        let mut cfg = test_cfg();
        // Nothing listens, so committed frames stay queued.
        cfg.endpoint = "http://127.0.0.1:1".to_owned();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.queue_channel_capacity = 1_000;
        cfg.queue_max_bytes = 64 * 1024 * 1024;
        cfg.org_queue_max_bytes = 2 * rows;

        for (name, never_fits) in [
            (
                "org queue",
                TinybirdConfig {
                    org_queue_max_bytes: rows - 1,
                    ..cfg.clone()
                },
            ),
            (
                "WAL lane",
                TinybirdConfig {
                    queue_max_bytes: 2 * rows,
                    ..cfg.clone()
                },
            ),
            (
                "channel",
                TinybirdConfig {
                    queue_channel_capacity: plan.pieces.len() - 1,
                    ..cfg.clone()
                },
            ),
        ] {
            let pipeline = start(name, never_fits).await;
            let failure = pipeline
                .accept_planned("org_planned", source, ExportDestination::Tinybird, &plan)
                .await
                .expect_err(name);
            assert!(
                matches!(failure.error, PipelineError::TooLarge(_)),
                "{name}: {failure}"
            );
            assert!(!failure.error.is_server_fault(), "{name}");
            assert_eq!(failure.pieces_written, 0, "{name}");
            assert_eq!(failure.frames_written, 0, "{name}");
            assert_eq!(pipeline.wal_backlog_bytes(), 0, "{name}: nothing written");
            assert_eq!(org_queued(&pipeline, "org_planned"), 0, "{name}");
        }

        // A channel with room for all but one frame of it refuses it whole.
        let pipeline = start(
            "short channel",
            TinybirdConfig {
                queue_channel_capacity: plan.pieces.len() + 1,
                ..cfg.clone()
            },
        )
        .await;
        let lane = lane_index(0, ExportDestination::Tinybird);
        let held: Vec<_> = (0..2)
            .map(|_| {
                pipeline.inner.lane_senders[lane]
                    .clone()
                    .try_reserve_owned()
                    .unwrap()
            })
            .collect();
        let failure = pipeline
            .accept_planned("org_planned", source, ExportDestination::Tinybird, &plan)
            .await
            .expect_err("the channel is short one slot");
        assert!(matches!(failure.error, PipelineError::Backpressure(_)));
        assert_eq!(pipeline.wal_backlog_bytes(), 0, "channel: nothing written");
        assert_eq!(
            org_queued(&pipeline, "org_planned"),
            0,
            "channel: bytes returned"
        );
        drop(held);
        drop(pipeline);

        // A WAL lane other requests have reserved most of refuses it whole too.
        let pipeline = start(
            "reserved lane",
            TinybirdConfig {
                queue_max_bytes: 4 * rows,
                ..cfg.clone()
            },
        )
        .await;
        let wal_lane = pipeline.inner.wal.lane(lane).unwrap();
        assert!(wal_lane.try_reserve(wal_lane.max_bytes - rows));
        let failure = pipeline
            .accept_planned("org_planned", source, ExportDestination::Tinybird, &plan)
            .await
            .expect_err("the lane is reserved");
        assert!(matches!(failure.error, PipelineError::QueueUnavailable(_)));
        assert_eq!(pipeline.wal_backlog_bytes(), 0, "WAL lane: nothing written");
        assert_eq!(
            org_queued(&pipeline, "org_planned"),
            0,
            "WAL lane: bytes returned"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn frames_older_than_the_max_queue_age_are_shed_and_still_drain_the_wal() {
        // The byte and slot caps do not bound how long a frame waits: a lane
        // holds 100k frames and the WAL 20 GiB, so a stalled target absorbs
        // minutes of traffic while the accept path queues behind it. Past
        // `queue_max_age` the frame has outlived the dashboards and alerts it was
        // collected for, so it is shed — and shedding has to release the WAL too,
        // or the backlog it is meant to cut survives it.
        let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

        let queue_dir = unique_test_dir("queue-age-shed");
        let mut cfg = test_cfg();
        cfg.endpoint = primary_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        // Any frame that survives a channel hop is already older than this.
        cfg.queue_max_age = Duration::from_nanos(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        pipeline
            .accept_logs("org_stale", &populated_log_request())
            .await
            .unwrap();

        assert!(
            tokio::time::timeout(Duration::from_millis(200), primary_rx.recv())
                .await
                .is_err(),
            "a frame past the max queue age must not be exported"
        );
        assert_eq!(
            pipeline.drain_wal(Duration::from_secs(5)).await,
            0,
            "a shed frame must still advance the lane cursor, or it keeps the \
             backlog it was shed to cut"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn an_audit_event_past_the_max_queue_age_is_still_exported() {
        let (primary_url, mut primary_rx) = spawn_fake_tinybird().await;

        let queue_dir = unique_test_dir("queue-age-audit-trail");
        let mut cfg = test_cfg();
        cfg.endpoint = primary_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        // Any frame that survives a channel hop is already older than this.
        cfg.queue_max_age = Duration::from_nanos(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        let event: serde_json::Map<String, Value> = serde_json::from_str(
            r#"{"id":"evt_1","teamId":"team_1","action":"project.created","timestamp":1700000000000}"#,
        )
        .unwrap();
        let row = crate::audit_trail::vercel_event(&event, 1_700_000_060_000)
            .expect("an event with an action")
            .to_row("org_late", 1_700_000_060_000);
        pipeline
            .accept_rows_to(
                "org_late",
                crate::audit_trail::DATASOURCE.to_owned(),
                vec![row],
                TelemetrySignal::AuditTrail,
                ExportDestination::Tinybird,
                None,
            )
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(2), primary_rx.recv())
            .await
            .expect("an audit event past the max queue age must still be exported")
            .expect("fake Tinybird channel should stay open");
        assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn drain_wal_reports_the_backlog_when_the_destination_is_unreachable() {
        let queue_dir = unique_test_dir("drain-stuck");
        let mut cfg = test_cfg();
        // Nothing listens here, so the committed frame can never export.
        cfg.endpoint = "http://127.0.0.1:1".to_owned();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_millis(100))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        pipeline
            .accept_logs("org_stuck", &populated_log_request())
            .await
            .unwrap();

        assert!(
            pipeline.wal_backlog_bytes() > 0,
            "a committed, unexported frame must count as backlog"
        );
        let remaining = pipeline.drain_wal(Duration::from_millis(300)).await;
        assert!(
            remaining > 0,
            "the drain deadline must hand back the bytes it could not export"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn breaker_default_failure_threshold_is_two() {
        // Lowered from 4 → 2 so a stalled BYO-ClickHouse target enters fast-shed
        // sooner, keeping the single-threaded lane worker draining instead of
        // holding batches through the retry budget (which backs the bounded
        // channel up into accept-path backpressure 503s).
        assert_eq!(ClickHouseBreakerConfig::default().failure_threshold, 2);
    }

    fn breaker(failure_threshold: u32, cooldown: Duration) -> ClickHouseBreakerRegistry {
        ClickHouseBreakerRegistry::new(ClickHouseBreakerConfig {
            failure_threshold,
            cooldown,
        })
    }

    #[derive(Debug, Eq, PartialEq)]
    enum Seen {
        Attempt,
        Probe,
        Defer,
        Shed,
    }

    fn seen(admission: &Admission<'_>) -> Seen {
        match admission {
            Admission::Attempt(permit) if permit.probe.is_some() => Seen::Probe,
            Admission::Attempt(_) => Seen::Attempt,
            Admission::Defer => Seen::Defer,
            Admission::Shed => Seen::Shed,
        }
    }

    /// Admission kind for `org`, settling nothing: a dropped probe permit is released.
    fn check(registry: &ClickHouseBreakerRegistry, now: Instant, window_spent: bool) -> Seen {
        seen(&registry.admit("org", "otel_logs", now, window_spent))
    }

    fn permit(registry: &ClickHouseBreakerRegistry, now: Instant) -> ExportPermit<'_> {
        match registry.admit("org", "otel_logs", now, false) {
            Admission::Attempt(permit) => permit,
            other => panic!("expected an attempt, got {:?}", seen(&other)),
        }
    }

    fn state(registry: &ClickHouseBreakerRegistry) -> BreakerState {
        registry
            .states
            .get("org")
            .map_or(BreakerState::Closed { failures: 0 }, |entry| {
                *lock_state(&entry)
            })
    }

    #[test]
    fn clickhouse_breaker_trips_defers_sheds_and_recovers() {
        let cooldown = Duration::from_secs(30);
        let registry = breaker(3, cooldown);
        let t0 = Instant::now();

        // Unknown org: attempted, and no state is allocated.
        permit(&registry, t0).succeed();
        assert!(registry.states.is_empty());

        // Below threshold stays closed; the threshold-th failure opens it.
        permit(&registry, t0).fail(t0);
        permit(&registry, t0).fail(t0);
        assert_eq!(check(&registry, t0, false), Seen::Attempt);
        permit(&registry, t0).fail(t0);

        // Open: a batch defers until its own window runs out, then sheds, and
        // every later batch in this outage sheds at once.
        assert_eq!(check(&registry, t0, false), Seen::Defer);
        assert_eq!(
            check(&registry, t0 + Duration::from_secs(29), true),
            Seen::Shed
        );
        assert_eq!(
            check(&registry, t0 + Duration::from_secs(29), false),
            Seen::Shed
        );

        // After the cooldown one probe is admitted; its failure re-opens.
        let half_open = t0 + cooldown + Duration::from_secs(1);
        permit(&registry, half_open).fail(half_open);
        assert_eq!(
            check(&registry, half_open + Duration::from_secs(1), false),
            Seen::Shed
        );

        // A successful probe closes it, and the failure count starts over.
        let recovered = half_open + cooldown + Duration::from_secs(1);
        let probe = permit(&registry, recovered);
        assert!(probe.probe.is_some());
        probe.succeed();
        assert_eq!(state(&registry), BreakerState::Closed { failures: 0 });
        permit(&registry, recovered).fail(recovered);
        permit(&registry, recovered).fail(recovered);
        assert_eq!(check(&registry, recovered, false), Seen::Attempt);
    }

    #[test]
    fn clickhouse_breaker_half_open_admits_one_probe_at_a_time() {
        // Every lane worker consults this registry, so an ungated half-open let
        // all of them hit the recovering target the instant cooldown elapsed.
        let cooldown = Duration::from_secs(30);
        let registry = breaker(1, cooldown);
        let t0 = Instant::now();
        permit(&registry, t0).fail(t0);

        let half_open = t0 + cooldown + Duration::from_secs(1);
        let probe = permit(&registry, half_open);
        for _ in 0..10 {
            assert_eq!(check(&registry, half_open, false), Seen::Defer);
        }
        probe.succeed();
        assert_eq!(check(&registry, half_open, false), Seen::Attempt);
    }

    #[test]
    fn clickhouse_breaker_shed_cannot_mark_a_breaker_another_worker_closed() {
        // A worker whose window ran out after a probe closed the breaker must attempt,
        // not shed, and must not mark the closed breaker, or the next outage would
        // get no deferral window.
        let cooldown = Duration::from_secs(30);
        let registry = breaker(1, cooldown);
        let t0 = Instant::now();
        permit(&registry, t0).fail(t0);

        let half_open = t0 + cooldown + Duration::from_secs(1);
        let probe = permit(&registry, half_open);
        probe.succeed();
        // The losing worker's window ran out while the probe was in flight.
        assert_eq!(check(&registry, half_open, true), Seen::Attempt);
        assert_eq!(state(&registry), BreakerState::Closed { failures: 0 });

        // The next outage still gets its deferral window.
        let later = half_open + Duration::from_secs(1);
        permit(&registry, later).fail(later);
        assert_eq!(check(&registry, later, false), Seen::Defer);
    }

    #[test]
    fn clickhouse_breaker_dropped_probe_releases_the_slot_without_a_verdict() {
        // Config-class drops (bad URL, insecure or blocked endpoint, redirect, 4xx)
        // return without settling the permit. That must free the probe slot at
        // once, and neither close the breaker nor restart its cooldown.
        let cooldown = Duration::from_secs(30);
        let registry = breaker(1, cooldown);
        let t0 = Instant::now();
        permit(&registry, t0).fail(t0);
        assert_eq!(check(&registry, t0, true), Seen::Shed);

        let half_open = t0 + cooldown + Duration::from_secs(1);
        drop(permit(&registry, half_open));
        assert_eq!(
            state(&registry),
            BreakerState::Open {
                opened_at: t0,
                deferral_spent: true
            }
        );
        // Not a cooldown later: the very next batch probes.
        assert_eq!(check(&registry, half_open, false), Seen::Probe);
    }

    #[test]
    fn clickhouse_breaker_late_failure_does_not_free_a_running_probe() {
        let cooldown = Duration::from_secs(30);
        let registry = breaker(1, cooldown);
        let t0 = Instant::now();
        // Admitted while closed, still in flight when another attempt opens the breaker.
        let straggler = permit(&registry, t0);
        permit(&registry, t0).fail(t0);

        let half_open = t0 + cooldown + Duration::from_secs(1);
        let probe = permit(&registry, half_open);
        straggler.fail(half_open);
        assert_eq!(check(&registry, half_open, false), Seen::Defer);

        // Only the probe's own failure settles it.
        probe.fail(half_open);
        assert_eq!(
            state(&registry),
            BreakerState::Open {
                opened_at: half_open,
                deferral_spent: false
            }
        );
    }

    #[test]
    fn clickhouse_breaker_readmits_a_probe_that_never_reported() {
        // A probe that hangs past one cooldown must not wedge the breaker open; the
        // next caller probes, and the hung probe's late outcome no longer counts.
        let cooldown = Duration::from_secs(30);
        let registry = breaker(1, cooldown);
        let t0 = Instant::now();
        permit(&registry, t0).fail(t0);

        let half_open = t0 + cooldown + Duration::from_secs(1);
        let hung = permit(&registry, half_open);
        assert_eq!(check(&registry, half_open, false), Seen::Defer);

        let abandoned = half_open + cooldown + Duration::from_secs(1);
        let fresh = permit(&registry, abandoned);
        hung.fail(abandoned);
        assert_eq!(check(&registry, abandoned, false), Seen::Defer);
        fresh.succeed();
        assert_eq!(state(&registry), BreakerState::Closed { failures: 0 });
    }

    #[test]
    fn clickhouse_breaker_disabled_when_threshold_zero() {
        let registry = breaker(0, Duration::from_secs(30));
        let t0 = Instant::now();
        for _ in 0..10 {
            permit(&registry, t0).fail(t0);
        }
        assert_eq!(check(&registry, t0, true), Seen::Attempt);
        assert!(registry.states.is_empty());
    }

    #[tokio::test]
    async fn migrate_legacy_shard_relocates_frames_into_lanes() {
        // Two pre-segment shapes have to survive a rollout: `shard-NNN.wal`
        // (before per-destination lanes, mixing both destinations in one file)
        // and `shard-NNN-<dest>.wal` (one file per lane). Each surviving frame
        // is relocated into its lane's segments and the legacy file removed —
        // without dropping anything.
        let queue_dir = unique_test_dir("legacy-migration");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = test_cfg();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;

        let tb_frame = EncodedFrame {
            routing_key: 0,
            org_id: "org_a".to_owned(),
            signal: TelemetrySignal::Traces,
            destination: ExportDestination::Tinybird,
            datasource: "traces".to_owned(),
            row_count: 1,
            payload: Bytes::from_static(br#"{"a":1}"#),
            retention_days: None,
        };
        let ch_frame = EncodedFrame {
            routing_key: 0,
            org_id: "org_b".to_owned(),
            signal: TelemetrySignal::Logs,
            destination: ExportDestination::ClickHouse,
            datasource: "logs".to_owned(),
            row_count: 1,
            payload: Bytes::from_static(br#"{"b":2}"#),
            retention_days: None,
        };
        let mut legacy = Vec::new();
        legacy.extend(encode_wal_frame(&tb_frame).unwrap());
        legacy.extend(encode_wal_frame(&ch_frame).unwrap());
        std::fs::write(queue_dir.join("shard-000.wal"), &legacy).unwrap();
        // The Phase 1 shape: a per-lane file, already destination-scoped.
        std::fs::write(
            queue_dir.join("shard-000-tinybird.wal"),
            encode_wal_frame(&EncodedFrame {
                routing_key: 0,
                org_id: "org_c".to_owned(),
                signal: TelemetrySignal::Traces,
                destination: ExportDestination::Tinybird,
                datasource: "traces".to_owned(),
                row_count: 1,
                payload: Bytes::from_static(br#"{"c":3}"#),
                retention_days: None,
            })
            .unwrap(),
        )
        .unwrap();

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        wal.migrate_legacy_files(&cfg).await;
        wal.seal_all();

        assert!(
            !queue_dir.join("shard-000.wal").exists(),
            "legacy shard file should be removed after a successful migration"
        );

        let tb_frames = wal
            .replay(lane_index(0, ExportDestination::Tinybird))
            .await
            .unwrap();
        let ch_frames = wal
            .replay(lane_index(0, ExportDestination::ClickHouse))
            .await
            .unwrap();
        assert!(
            !queue_dir.join("shard-000-tinybird.wal").exists(),
            "the per-lane legacy file should be removed too"
        );
        assert_eq!(tb_frames.len(), 2);
        assert_eq!(tb_frames[0].org_id, "org_a");
        assert_eq!(tb_frames[0].destination, ExportDestination::Tinybird);
        assert_eq!(
            &tb_frames[0].payload.as_inline().unwrap()[..],
            br#"{"a":1}"#
        );
        assert_eq!(tb_frames[1].org_id, "org_c");
        assert_eq!(
            &tb_frames[1].payload.as_inline().unwrap()[..],
            br#"{"c":3}"#
        );
        assert_eq!(ch_frames.len(), 1);
        assert_eq!(ch_frames[0].org_id, "org_b");
        assert_eq!(ch_frames[0].destination, ExportDestination::ClickHouse);
        assert_eq!(ch_frames[0].datasource, "logs");
        assert_eq!(
            &ch_frames[0].payload.as_inline().unwrap()[..],
            br#"{"b":2}"#
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    #[expect(
        clippy::cognitive_complexity,
        clippy::too_many_lines,
        reason = "one assertion block per metric datasource; the point of the test is that they \
                  sit side by side"
    )]
    fn metric_encoder_matches_all_tinybird_datasource_shapes() {
        let base_point = NumberDataPoint {
            attributes: vec![string_kv("route", "/checkout")],
            start_time_unix_nano: 1_700_000_000_000_000_000,
            time_unix_nano: 1_700_000_010_000_000_000,
            flags: 0,
            value: Some(number_data_point::Value::AsInt(42)),
            ..Default::default()
        };
        let request = ExportMetricsServiceRequest {
            resource_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ResourceMetrics {
                resource: Some(Resource {
                    attributes: vec![string_kv("service.name", "api")],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ScopeMetrics {
                    scope: Some(InstrumentationScope {
                        name: "meter".to_owned(),
                        version: "7.8.9".to_owned(),
                        attributes: Vec::new(),
                        dropped_attributes_count: 0,
                    }),
                    metrics: vec![
                        Metric {
                            name: "requests_total".to_owned(),
                            description: "requests".to_owned(),
                            unit: "1".to_owned(),
                            data: Some(metric::Data::Sum(Sum {
                                data_points: vec![base_point.clone()],
                                aggregation_temporality: AggregationTemporality::Delta as i32,
                                is_monotonic: true,
                            })),
                            metadata: Vec::new(),
                        },
                        Metric {
                            name: "cpu_ratio".to_owned(),
                            description: "cpu".to_owned(),
                            unit: "1".to_owned(),
                            data: Some(metric::Data::Gauge(Gauge {
                                data_points: vec![NumberDataPoint {
                                    value: Some(number_data_point::Value::AsDouble(0.75)),
                                    ..base_point.clone()
                                }],
                            })),
                            metadata: Vec::new(),
                        },
                        Metric {
                            name: "request_duration_ms".to_owned(),
                            description: "latency".to_owned(),
                            unit: "ms".to_owned(),
                            data: Some(metric::Data::Histogram(Histogram {
                                data_points: vec![HistogramDataPoint {
                                    attributes: vec![string_kv("route", "/checkout")],
                                    start_time_unix_nano: base_point.start_time_unix_nano,
                                    time_unix_nano: base_point.time_unix_nano,
                                    count: 3,
                                    sum: Some(123.0),
                                    bucket_counts: vec![1, 2],
                                    explicit_bounds: vec![100.0],
                                    min: Some(10.0),
                                    max: Some(90.0),
                                    ..Default::default()
                                }],
                                aggregation_temporality: AggregationTemporality::Delta as i32,
                            })),
                            metadata: Vec::new(),
                        },
                        Metric {
                            name: "payload_bytes".to_owned(),
                            description: "payload".to_owned(),
                            unit: "By".to_owned(),
                            data: Some(metric::Data::ExponentialHistogram(ExponentialHistogram {
                                data_points: vec![ExponentialHistogramDataPoint {
                                    attributes: vec![string_kv("route", "/checkout")],
                                    start_time_unix_nano: base_point.start_time_unix_nano,
                                    time_unix_nano: base_point.time_unix_nano,
                                    count: 5,
                                    sum: Some(500.0),
                                    scale: 2,
                                    zero_count: 1,
                                    positive: Some(exponential_histogram_data_point::Buckets {
                                        offset: -1,
                                        bucket_counts: vec![2, 3],
                                    }),
                                    negative: Some(exponential_histogram_data_point::Buckets {
                                        offset: 0,
                                        bucket_counts: vec![1],
                                    }),
                                    min: Some(1.0),
                                    max: Some(250.0),
                                    ..Default::default()
                                }],
                                aggregation_temporality: AggregationTemporality::Cumulative as i32,
                            })),
                            metadata: Vec::new(),
                        },
                    ],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };

        let (frames, stats) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
        assert_eq!(stats.rows, 4);
        let rows = frame_rows_by_datasource(frames);
        assert_eq!(
            rows.keys().cloned().collect::<Vec<_>>(),
            vec![
                "metrics_exponential_histogram",
                "metrics_gauge",
                "metrics_histogram",
                "metrics_sum",
            ]
        );

        let sum = &rows["metrics_sum"];
        assert_eq!(sum["metric_name"], "requests_total");
        assert_eq!(sum["value"], 42.0);
        assert_eq!(sum["aggregation_temporality"], 1);
        assert_eq!(sum["is_monotonic"], true);
        assert_eq!(sum["metric_attributes"]["route"], "/checkout");

        let gauge = &rows["metrics_gauge"];
        assert_eq!(gauge["metric_name"], "cpu_ratio");
        assert_eq!(gauge["value"], 0.75);

        let histogram = &rows["metrics_histogram"];
        assert_eq!(histogram["metric_name"], "request_duration_ms");
        assert_eq!(histogram["count"], 3);
        assert_eq!(histogram["sum"], 123.0);
        assert_eq!(histogram["bucket_counts"], json!([1, 2]));
        assert_eq!(histogram["explicit_bounds"], json!([100.0]));
        assert_eq!(histogram["min"], 10.0);
        assert_eq!(histogram["max"], 90.0);

        let exp = &rows["metrics_exponential_histogram"];
        assert_eq!(exp["metric_name"], "payload_bytes");
        assert_eq!(exp["count"], 5);
        assert_eq!(exp["sum"], 500.0);
        assert_eq!(exp["scale"], 2);
        assert_eq!(exp["zero_count"], 1);
        assert_eq!(exp["positive_offset"], -1);
        assert_eq!(exp["positive_bucket_counts"], json!([2, 3]));
        assert_eq!(exp["negative_offset"], 0);
        assert_eq!(exp["negative_bucket_counts"], json!([1]));
        assert_eq!(exp["aggregation_temporality"], 2);
    }

    // Schema-parity contract.
    //
    // The lists below are the JSON top-level keys each ingest datasource must
    // populate. They MUST stay in lockstep with the `jsonPath` declarations in
    // packages/domain/src/tinybird/datasources.ts — a TS-side test
    // (`datasources.contract.test.ts`) pins the same lists from the other
    // direction, so changing either side without updating both will fail CI.
    //
    // Keys come from the *roots* of jsonPath strings, deduplicated:
    //   "$.foo"            -> "foo"
    //   "$.foo[:]"         -> "foo"
    //   "$.foo.bar"        -> "foo"     (only the top level)
    // ResourceAttributes uses `$.resource_attributes.maple_org_id` for OrgId,
    // which is already covered by the `resource_attributes` map.
    //
    // `retention_days` is the gateway's stamp (`$.retention_days` -> RetentionDays),
    // on every raw table a retention policy reaches; `events_retention_days` its events
    // period on traces, for the `product_events` rows views derive from a span.
    mod schema_contract {
        pub(super) const LOGS: &[&str] = &[
            "retention_days",
            "timestamp",
            "trace_id",
            "span_id",
            "flags",
            "severity_text",
            "severity_number",
            "service_name",
            "body",
            "resource_schema_url",
            "resource_attributes",
            "scope_schema_url",
            "scope_name",
            "scope_version",
            "scope_attributes",
            "log_attributes",
        ];

        pub(super) const TRACES: &[&str] = &[
            "retention_days",
            "events_retention_days",
            "start_time",
            "trace_id",
            "span_id",
            "parent_span_id",
            "trace_state",
            "span_name",
            "span_kind",
            "service_name",
            "resource_schema_url",
            "resource_attributes",
            "scope_schema_url",
            "scope_name",
            "scope_version",
            "scope_attributes",
            "duration",
            "status_code",
            "status_message",
            "span_attributes",
            "events_timestamp",
            "events_name",
            "events_attributes",
            "links_trace_id",
            "links_span_id",
            "links_trace_state",
            "links_attributes",
        ];

        const METRIC_COMMON: &[&str] = &[
            "retention_days",
            "resource_attributes",
            "resource_schema_url",
            "scope_name",
            "scope_version",
            "scope_attributes",
            "scope_schema_url",
            "service_name",
            "metric_name",
            "metric_description",
            "metric_unit",
            "metric_attributes",
            "start_timestamp",
            "timestamp",
            "flags",
            "exemplars_trace_id",
            "exemplars_span_id",
            "exemplars_timestamp",
            "exemplars_value",
            "exemplars_filtered_attributes",
        ];

        fn with(extra: &[&'static str]) -> Vec<&'static str> {
            let mut v: Vec<&'static str> = METRIC_COMMON.to_vec();
            v.extend(extra.iter().copied());
            v
        }

        pub(super) fn metrics_sum() -> Vec<&'static str> {
            with(&["value", "aggregation_temporality", "is_monotonic"])
        }
        pub(super) fn metrics_gauge() -> Vec<&'static str> {
            with(&["value"])
        }
        pub(super) fn metrics_histogram() -> Vec<&'static str> {
            with(&[
                "count",
                "sum",
                "bucket_counts",
                "explicit_bounds",
                "min",
                "max",
                "aggregation_temporality",
            ])
        }
        pub(super) fn metrics_exponential_histogram() -> Vec<&'static str> {
            with(&[
                "count",
                "sum",
                "scale",
                "zero_count",
                "positive_offset",
                "positive_bucket_counts",
                "negative_offset",
                "negative_bucket_counts",
                "min",
                "max",
                "aggregation_temporality",
            ])
        }
    }

    fn assert_row_keys_match(row: &Value, expected: &[&str], datasource: &str) {
        use std::collections::BTreeSet;
        let obj = row
            .as_object()
            .unwrap_or_else(|| panic!("{datasource} row must be a JSON object"));
        let actual: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
        let expected: BTreeSet<&str> = expected.iter().copied().collect();
        let missing: Vec<&&str> = expected.difference(&actual).collect();
        let extra: Vec<&&str> = actual.difference(&expected).collect();
        assert!(
            missing.is_empty() && extra.is_empty(),
            "datasource '{datasource}' JSON key mismatch.\n  missing (declared in datasources.ts but not emitted): {missing:?}\n  extra (emitted but not declared in datasources.ts): {extra:?}\n  If you intentionally changed the schema, update packages/domain/src/tinybird/datasources.ts AND the schema_contract module here AND packages/domain/src/tinybird/datasources.contract.test.ts."
        );
    }

    fn populated_log() -> LogRecord {
        LogRecord {
            time_unix_nano: 1_700_000_001_123_456_789,
            observed_time_unix_nano: 1_700_000_001_123_456_789,
            severity_number: 17,
            severity_text: "ERROR".to_owned(),
            body: Some(AnyValue {
                value: Some(any_value::Value::StringValue("payment failed".into())),
            }),
            attributes: vec![string_kv("component", "billing")],
            trace_id: vec![0xaa; 16],
            span_id: vec![0xbb; 8],
            flags: 1,
            ..Default::default()
        }
    }

    fn populated_log_request() -> ExportLogsServiceRequest {
        ExportLogsServiceRequest {
            resource_logs: vec![opentelemetry_proto::tonic::logs::v1::ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![
                        string_kv("service.name", "billing"),
                        string_kv("maple_org_id", "org_contract"),
                    ],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_logs: vec![opentelemetry_proto::tonic::logs::v1::ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "billing-logger".to_owned(),
                        version: "2.0.1".to_owned(),
                        attributes: vec![string_kv("scope.key", "scope-value")],
                        dropped_attributes_count: 0,
                    }),
                    log_records: vec![populated_log()],
                    schema_url: "https://scope.schema/logs".to_owned(),
                }],
                schema_url: "https://resource.schema/logs".to_owned(),
            }],
        }
    }

    fn populated_trace_request() -> ExportTraceServiceRequest {
        ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![
                        string_kv("service.name", "checkout"),
                        string_kv("maple_org_id", "org_contract"),
                    ],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope {
                        name: "checkout-tracer".to_owned(),
                        version: "3.4.5".to_owned(),
                        attributes: vec![string_kv("scope.key", "scope-value")],
                        dropped_attributes_count: 0,
                    }),
                    spans: vec![Span {
                        trace_id: vec![0x11; 16],
                        span_id: vec![0x22; 8],
                        parent_span_id: vec![0x33; 8],
                        trace_state: "vendor=foo".to_owned(),
                        name: "POST /checkout".to_owned(),
                        kind: span::SpanKind::Server as i32,
                        start_time_unix_nano: 1_700_000_000_000_000_000,
                        end_time_unix_nano: 1_700_000_000_250_000_000,
                        attributes: vec![string_kv("http.route", "/checkout")],
                        status: Some(Status {
                            code: status::StatusCode::Ok as i32,
                            message: "ok".to_owned(),
                        }),
                        ..Default::default()
                    }],
                    schema_url: "https://scope.schema/traces".to_owned(),
                }],
                schema_url: "https://resource.schema/traces".to_owned(),
            }],
        }
    }

    #[expect(
        clippy::too_many_lines,
        reason = "a fixture that is one literal per metric shape"
    )]
    fn one_of_each_metric_request() -> ExportMetricsServiceRequest {
        let base = NumberDataPoint {
            attributes: vec![string_kv("route", "/checkout")],
            start_time_unix_nano: 1_700_000_000_000_000_000,
            time_unix_nano: 1_700_000_010_000_000_000,
            flags: 0,
            value: Some(number_data_point::Value::AsInt(42)),
            ..Default::default()
        };
        ExportMetricsServiceRequest {
            resource_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ResourceMetrics {
                resource: Some(Resource {
                    attributes: vec![
                        string_kv("service.name", "api"),
                        string_kv("maple_org_id", "org_contract"),
                    ],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ScopeMetrics {
                    scope: Some(InstrumentationScope {
                        name: "meter".to_owned(),
                        version: "7.8.9".to_owned(),
                        attributes: Vec::new(),
                        dropped_attributes_count: 0,
                    }),
                    metrics: vec![
                        Metric {
                            name: "requests_total".to_owned(),
                            description: "requests".to_owned(),
                            unit: "1".to_owned(),
                            data: Some(metric::Data::Sum(Sum {
                                data_points: vec![base.clone()],
                                aggregation_temporality: AggregationTemporality::Delta as i32,
                                is_monotonic: true,
                            })),
                            metadata: Vec::new(),
                        },
                        Metric {
                            name: "cpu_ratio".to_owned(),
                            description: "cpu".to_owned(),
                            unit: "1".to_owned(),
                            data: Some(metric::Data::Gauge(Gauge {
                                data_points: vec![NumberDataPoint {
                                    value: Some(number_data_point::Value::AsDouble(0.75)),
                                    ..base.clone()
                                }],
                            })),
                            metadata: Vec::new(),
                        },
                        Metric {
                            name: "request_duration_ms".to_owned(),
                            description: "latency".to_owned(),
                            unit: "ms".to_owned(),
                            data: Some(metric::Data::Histogram(Histogram {
                                data_points: vec![HistogramDataPoint {
                                    attributes: vec![string_kv("route", "/checkout")],
                                    start_time_unix_nano: base.start_time_unix_nano,
                                    time_unix_nano: base.time_unix_nano,
                                    count: 3,
                                    sum: Some(123.0),
                                    bucket_counts: vec![1, 2],
                                    explicit_bounds: vec![100.0],
                                    min: Some(10.0),
                                    max: Some(90.0),
                                    ..Default::default()
                                }],
                                aggregation_temporality: AggregationTemporality::Delta as i32,
                            })),
                            metadata: Vec::new(),
                        },
                        Metric {
                            name: "payload_bytes".to_owned(),
                            description: "payload".to_owned(),
                            unit: "By".to_owned(),
                            data: Some(metric::Data::ExponentialHistogram(ExponentialHistogram {
                                data_points: vec![ExponentialHistogramDataPoint {
                                    attributes: vec![string_kv("route", "/checkout")],
                                    start_time_unix_nano: base.start_time_unix_nano,
                                    time_unix_nano: base.time_unix_nano,
                                    count: 5,
                                    sum: Some(500.0),
                                    scale: 2,
                                    zero_count: 1,
                                    positive: Some(exponential_histogram_data_point::Buckets {
                                        offset: -1,
                                        bucket_counts: vec![2, 3],
                                    }),
                                    negative: Some(exponential_histogram_data_point::Buckets {
                                        offset: 0,
                                        bucket_counts: vec![1],
                                    }),
                                    min: Some(1.0),
                                    max: Some(250.0),
                                    ..Default::default()
                                }],
                                aggregation_temporality: AggregationTemporality::Cumulative as i32,
                            })),
                            metadata: Vec::new(),
                        },
                    ],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        }
    }

    #[test]
    fn logs_emit_exactly_the_jsonpaths_declared_in_datasources_ts() {
        let (frames, _) = encode_logs(
            &test_cfg().datasources,
            "org_contract",
            &populated_log_request(),
        )
        .unwrap();
        let row = frame_row(&frames[0]);
        assert_row_keys_match(&row, schema_contract::LOGS, "logs");
        // Spot-check the resource_attributes carry the org id, since OrgId's
        // jsonPath in TS is `$.resource_attributes.maple_org_id`.
        assert_eq!(row["resource_attributes"]["maple_org_id"], "org_contract");
    }

    #[test]
    fn traces_emit_exactly_the_jsonpaths_declared_in_datasources_ts() {
        let (frames, _) = encode_traces(
            &test_cfg().datasources,
            "org_contract",
            &populated_trace_request(),
            &SamplingPolicy::default(),
            &[],
        )
        .unwrap();
        let row = frame_row(&frames[0]);
        assert_row_keys_match(&row, schema_contract::TRACES, "traces");
        assert_eq!(row["resource_attributes"]["maple_org_id"], "org_contract");
    }

    #[test]
    fn metrics_emit_exactly_the_jsonpaths_declared_in_datasources_ts() {
        let (frames, _) = encode_metrics(
            &test_cfg().datasources,
            "org_contract",
            &one_of_each_metric_request(),
        )
        .unwrap();
        let rows = frame_rows_by_datasource(frames);
        assert_row_keys_match(
            &rows["metrics_sum"],
            &schema_contract::metrics_sum(),
            "metrics_sum",
        );
        assert_row_keys_match(
            &rows["metrics_gauge"],
            &schema_contract::metrics_gauge(),
            "metrics_gauge",
        );
        assert_row_keys_match(
            &rows["metrics_histogram"],
            &schema_contract::metrics_histogram(),
            "metrics_histogram",
        );
        assert_row_keys_match(
            &rows["metrics_exponential_histogram"],
            &schema_contract::metrics_exponential_histogram(),
            "metrics_exponential_histogram",
        );
    }

    #[test]
    fn timestamps_match_clickhouse_datetime64_nine_format() {
        // ClickHouse `DateTime64(9)` accepts `YYYY-MM-DD HH:MM:SS.fffffffff`
        // (nanosecond precision). Every timestamp-bearing column must match.
        let pattern = |s: &str| {
            s.len() == 29
                && &s[4..5] == "-"
                && &s[7..8] == "-"
                && &s[10..11] == " "
                && &s[13..14] == ":"
                && &s[16..17] == ":"
                && &s[19..20] == "."
                && s[..4].chars().all(|c| c.is_ascii_digit())
                && s[5..7].chars().all(|c| c.is_ascii_digit())
                && s[8..10].chars().all(|c| c.is_ascii_digit())
                && s[11..13].chars().all(|c| c.is_ascii_digit())
                && s[14..16].chars().all(|c| c.is_ascii_digit())
                && s[17..19].chars().all(|c| c.is_ascii_digit())
                && s[20..].chars().all(|c| c.is_ascii_digit())
        };

        let (log_frames, _) = encode_logs(
            &test_cfg().datasources,
            "org_contract",
            &populated_log_request(),
        )
        .unwrap();
        let log_row = frame_row(&log_frames[0]);
        let ts = log_row["timestamp"].as_str().unwrap();
        assert!(pattern(ts), "logs.timestamp not DateTime64(9): {ts:?}");

        let (trace_frames, _) = encode_traces(
            &test_cfg().datasources,
            "org_contract",
            &populated_trace_request(),
            &SamplingPolicy::default(),
            &[],
        )
        .unwrap();
        let trace_row = frame_row(&trace_frames[0]);
        let ts = trace_row["start_time"].as_str().unwrap();
        assert!(pattern(ts), "traces.start_time not DateTime64(9): {ts:?}");

        let (metric_frames, _) = encode_metrics(
            &test_cfg().datasources,
            "org_contract",
            &one_of_each_metric_request(),
        )
        .unwrap();
        for frame in &metric_frames {
            let row = frame_row(frame);
            let start_ts = row["start_timestamp"].as_str().unwrap();
            let ts = row["timestamp"].as_str().unwrap();
            assert!(
                pattern(start_ts),
                "{}.start_timestamp not DateTime64(9): {start_ts:?}",
                frame.datasource
            );
            assert!(
                pattern(ts),
                "{}.timestamp not DateTime64(9): {ts:?}",
                frame.datasource
            );
        }
    }

    #[test]
    fn custom_datasource_names_propagate_to_frames() {
        // Operators can rebind each datasource via `INGEST_TINYBIRD_DATASOURCE_*`
        // env vars. The frames emitted by the encoders must carry the
        // configured name (which becomes the `name` query parameter on the
        // Tinybird import call), not the hardcoded default.
        let names = DatasourceNames {
            traces: "tenant_traces_v2".into(),
            logs: "tenant_logs_v2".into(),
            metrics_sum: "tenant_sum_v2".into(),
            metrics_gauge: "tenant_gauge_v2".into(),
            metrics_histogram: "tenant_hist_v2".into(),
            metrics_exponential_histogram: "tenant_exp_v2".into(),
        };

        let (log_frames, _) =
            encode_logs(&names, "org_contract", &populated_log_request()).unwrap();
        assert_eq!(log_frames[0].datasource, "tenant_logs_v2");

        let (trace_frames, _) = encode_traces(
            &names,
            "org_contract",
            &populated_trace_request(),
            &SamplingPolicy::default(),
            &[],
        )
        .unwrap();
        assert_eq!(trace_frames[0].datasource, "tenant_traces_v2");

        let (metric_frames, _) =
            encode_metrics(&names, "org_contract", &one_of_each_metric_request()).unwrap();
        let emitted: std::collections::BTreeSet<_> = metric_frames
            .iter()
            .map(|f| f.datasource.as_str())
            .collect();
        assert!(emitted.contains("tenant_sum_v2"));
        assert!(emitted.contains("tenant_gauge_v2"));
        assert!(emitted.contains("tenant_hist_v2"));
        assert!(emitted.contains("tenant_exp_v2"));
    }

    #[test]
    fn clickhouse_insert_mappings_cover_otlp_and_session_datasources() {
        for datasource in [
            "traces",
            "logs",
            "metrics_sum",
            "metrics_gauge",
            "metrics_histogram",
            "metrics_exponential_histogram",
            "session_replays",
            "session_replay_events",
            "session_events",
            "product_events",
        ] {
            let mapping = clickhouse_insert_mappings::mapping_for(datasource)
                .unwrap_or_else(|| panic!("missing ClickHouse mapping for {datasource}"));
            assert_eq!(mapping.datasource, datasource);
            assert!(
                mapping.columns.contains(&"OrgId"),
                "{datasource} mapping must pin OrgId"
            );
            assert!(
                mapping
                    .selects
                    .contains(&clickhouse_insert_mappings::ORG_PLACEHOLDER),
                "{datasource} mapping must replace OrgId with authenticated org"
            );
            assert!(
                !mapping.input_schema.contains("OrgId"),
                "{datasource} input schema should read snake_case JSON, not PascalCase OrgId"
            );
        }
    }

    #[test]
    fn clickhouse_insert_sql_uses_input_table_function() {
        let mapping = clickhouse_insert_mappings::mapping_for("logs").expect("logs mapping");
        let sql = build_clickhouse_insert_sql(mapping, "org_'one");
        assert!(sql.starts_with("INSERT INTO logs (OrgId, Timestamp"));
        // `input()` rejects reading one raw column twice, so the repeat is a cast.
        assert!(sql.contains("SELECT 'org_\\'one', timestamp, CAST(timestamp AS DateTime)"));
        assert!(sql.contains("FROM input('timestamp DateTime64(9)"));
        assert!(sql.ends_with("FORMAT JSONEachRow"));
        assert!(!sql.contains("payment failed"));
    }

    #[test]
    fn logs_severity_text_falls_back_to_mapped_number() {
        // Tinybird's `SeverityText` column expects a non-empty string when the
        // SDK left only a numeric severity; the encoder maps the OTLP severity
        // number to the canonical text label.
        let mut request = populated_log_request();
        request.resource_logs[0].scope_logs[0].log_records[0]
            .severity_text
            .clear();
        request.resource_logs[0].scope_logs[0].log_records[0].severity_number = 9; // INFO
        let (frames, _) = encode_logs(&test_cfg().datasources, "org_contract", &request).unwrap();
        let row = frame_row(&frames[0]);
        assert_eq!(row["severity_text"], "INFO");
    }

    #[test]
    fn logs_use_observed_time_when_time_unix_nano_is_zero() {
        // Per OTLP spec the receiver should fall back to observed_time when the
        // emitter didn't set time_unix_nano. The encoder honors this so that
        // the `Timestamp` column is never the epoch.
        let mut request = populated_log_request();
        request.resource_logs[0].scope_logs[0].log_records[0].time_unix_nano = 0;
        request.resource_logs[0].scope_logs[0].log_records[0].observed_time_unix_nano =
            1_700_000_100_000_000_000;
        let (frames, _) = encode_logs(&test_cfg().datasources, "org_contract", &request).unwrap();
        let row = frame_row(&frames[0]);
        assert_eq!(row["timestamp"], "2023-11-14 22:15:00.000000000");
    }

    #[test]
    fn metrics_summary_data_points_are_dropped() {
        // The encoder does not support Summary metrics (no Tinybird datasource);
        // dropping silently is intentional but worth pinning so an accidental
        // schema addition is noticed.
        use opentelemetry_proto::tonic::metrics::v1::{
            summary_data_point, Summary, SummaryDataPoint,
        };
        let request = ExportMetricsServiceRequest {
            resource_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ResourceMetrics {
                resource: Some(Resource {
                    attributes: vec![string_kv("service.name", "api")],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ScopeMetrics {
                    scope: Some(InstrumentationScope {
                        name: "meter".to_owned(),
                        version: "1.0.0".to_owned(),
                        attributes: Vec::new(),
                        dropped_attributes_count: 0,
                    }),
                    metrics: vec![Metric {
                        name: "summary_metric".to_owned(),
                        description: String::new(),
                        unit: String::new(),
                        data: Some(metric::Data::Summary(Summary {
                            data_points: vec![SummaryDataPoint {
                                attributes: vec![],
                                start_time_unix_nano: 0,
                                time_unix_nano: 1_700_000_000_000_000_000,
                                count: 1,
                                sum: 1.0,
                                quantile_values: vec![summary_data_point::ValueAtQuantile {
                                    quantile: 0.5,
                                    value: 1.0,
                                }],
                                flags: 0,
                            }],
                        })),
                        metadata: Vec::new(),
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };
        let (frames, stats) =
            encode_metrics(&test_cfg().datasources, "org_contract", &request).unwrap();
        assert!(
            frames.is_empty(),
            "summary metrics should not produce frames"
        );
        assert_eq!(stats.rows, 0);
    }

    #[tokio::test]
    async fn pipeline_e2e_exports_traces_to_fake_tinybird() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-tinybird-traces");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        let request = populated_trace_request();
        let stats = pipeline
            .accept_traces("org_contract", &request, &SamplingPolicy::default(), &[])
            .await
            .unwrap();
        assert_eq!(stats.rows, 1);

        let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("fake Tinybird should receive a traces import")
            .expect("fake Tinybird channel should stay open");

        assert_eq!(import.datasource, "traces");
        assert_eq!(import.authorization, "Bearer token");
        assert_eq!(import.content_encoding, "gzip");

        let row: Value = serde_json::from_str(import.body.trim()).unwrap();
        assert_row_keys_match(&row, schema_contract::TRACES, "traces");
        assert_eq!(row["span_kind"], "Server");
        assert_eq!(row["status_code"], "Ok");

        wait_for_export_drain(queue_dir.clone(), 0, ExportDestination::Tinybird).await;
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn pipeline_e2e_exports_metrics_to_fake_tinybird() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("fake-tinybird-metrics");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        let stats = pipeline
            .accept_metrics("org_contract", &one_of_each_metric_request())
            .await
            .unwrap();
        assert_eq!(stats.rows, 4);

        // Collect 4 imports — one per metric datasource.
        let mut by_datasource: BTreeMap<String, FakeTinybirdImport> = BTreeMap::new();
        for _ in 0..4 {
            let import = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .expect("fake Tinybird should receive each metric datasource import")
                .expect("fake Tinybird channel should stay open");
            by_datasource.insert(import.datasource.clone(), import);
        }

        for (datasource, expected_keys) in [
            ("metrics_sum", schema_contract::metrics_sum()),
            ("metrics_gauge", schema_contract::metrics_gauge()),
            ("metrics_histogram", schema_contract::metrics_histogram()),
            (
                "metrics_exponential_histogram",
                schema_contract::metrics_exponential_histogram(),
            ),
        ] {
            let import = by_datasource
                .remove(datasource)
                .unwrap_or_else(|| panic!("missing import for {datasource}"));
            assert_eq!(import.authorization, "Bearer token");
            assert_eq!(import.content_encoding, "gzip");
            let row: Value = serde_json::from_str(import.body.trim()).unwrap();
            assert_row_keys_match(&row, &expected_keys, datasource);
        }

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// A lane whose segments seal every ~2 frames, so segment rotation,
    /// deletion and replay are all reachable from a handful of appends.
    fn segmented_cfg(queue_dir: PathBuf, lane_bytes: u64, segment_bytes: u64) -> TinybirdConfig {
        let mut cfg = test_cfg();
        cfg.queue_dir = queue_dir;
        cfg.wal_shards = 1;
        cfg.queue_max_bytes = lane_bytes * LANES_PER_SHARD as u64;
        cfg.wal_segment_max_bytes = segment_bytes;
        cfg
    }

    fn wal_test_frame(payload_bytes: usize) -> EncodedFrame {
        EncodedFrame {
            routing_key: 0,
            org_id: "org_contract".to_owned(),
            signal: TelemetrySignal::Traces,
            destination: ExportDestination::Tinybird,
            datasource: "traces".to_owned(),
            row_count: 1,
            payload: vec![0u8; payload_bytes].into(),
            retention_days: None,
        }
    }

    fn lane_dir(queue_dir: &Path) -> PathBuf {
        queue_dir.join("shard-000-tinybird")
    }

    /// A lane whose sync takes `delay`, records the file length each sync
    /// started from (all of it is covered), and fails while `fail` is set.
    struct SlowSync {
        syncs: AtomicU64,
        durable_len: AtomicU64,
        fail: std::sync::atomic::AtomicBool,
    }

    fn slow_sync_lane(name: &str, delay: Duration) -> (WalLane, Arc<SlowSync>, PathBuf) {
        let queue_dir = unique_test_dir(name);
        let probe = Arc::new(SlowSync {
            syncs: AtomicU64::new(0),
            durable_len: AtomicU64::new(0),
            fail: std::sync::atomic::AtomicBool::new(false),
        });
        let sync: WalSync = {
            let probe = Arc::clone(&probe);
            Arc::new(move |file: &File| {
                let covered = file.metadata()?.len();
                std::thread::sleep(delay);
                probe.syncs.fetch_add(1, Ordering::SeqCst);
                if probe.fail.load(Ordering::SeqCst) {
                    return Err(std::io::Error::other("injected fsync failure"));
                }
                probe.durable_len.fetch_max(covered, Ordering::SeqCst);
                Ok(())
            })
        };
        let lane = WalLane::open(
            0,
            ExportDestination::Tinybird,
            &queue_dir,
            u64::MAX,
            u64::MAX,
            sync,
        )
        .expect("open lane");
        (lane, probe, queue_dir)
    }

    fn encoded_test_frame(payload_bytes: usize) -> Vec<u8> {
        encode_wal_frame(&wal_test_frame(payload_bytes)).expect("encode")
    }

    #[test]
    fn concurrent_appends_share_syncs_and_return_only_once_covered() {
        const WRITERS: usize = 32;
        let (lane, probe, queue_dir) =
            slow_sync_lane("wal-group-commit", Duration::from_millis(20));
        let delivered = Arc::new(Mutex::new(Vec::new()));
        std::thread::scope(|scope| {
            (0..WRITERS).for_each(|_| {
                scope.spawn(|| {
                    let (sender, landed) = std::sync::mpsc::channel();
                    let delivered = Arc::clone(&delivered);
                    let deliver: Delivery = Box::new(move |_, start, end| {
                        delivered.lock().expect("delivered").push(start);
                        sender.send(end).ok();
                    });
                    lane.append_blocking(&encoded_test_frame(256), &[], true, deliver)
                        .expect("append");
                    // Delivered before the append returned, and only after a
                    // sync that started with this frame's bytes in the file.
                    let end = landed.try_recv().expect("delivered before return");
                    assert!(probe.durable_len.load(Ordering::SeqCst) >= end);
                });
            });
        });

        let syncs = probe.syncs.load(Ordering::SeqCst);
        assert!(
            syncs < WRITERS as u64,
            "{WRITERS} concurrent appends took {syncs} syncs"
        );
        let delivered = delivered.lock().expect("delivered").clone();
        let mut in_segment_order = delivered.clone();
        in_segment_order.sort_unstable();
        assert_eq!(
            delivered, in_segment_order,
            "frames reach the lane in file order"
        );
        assert_eq!(delivered.len(), WRITERS);
        assert_eq!(lane.backlog_bytes(), file_len(&segment_path(&lane.dir, 0)));
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_frame_whose_caller_gave_up_is_not_delivered() {
        let (lane, _probe, queue_dir) = slow_sync_lane("wal-caller-gone", Duration::ZERO);
        let lane = Arc::new(lane);
        let ran = Arc::new(AtomicU64::new(0));
        let counting = || -> Delivery {
            let ran = Arc::clone(&ran);
            Box::new(move |_, _, _| {
                ran.fetch_add(1, Ordering::SeqCst);
            })
        };

        let (gone, still_waiting) = WaitingCaller::new();
        drop(gone);
        let err = lane
            .append_blocking_if_waiting(
                &encoded_test_frame(64),
                &[],
                true,
                Some(&still_waiting),
                counting(),
            )
            .err()
            .expect("already-cancelled caller aborts before writing to disk");
        assert!(err.contains("cancelled"));
        assert_eq!(ran.load(Ordering::SeqCst), 0, "never reaches export");
        assert_eq!(
            file_len(&segment_path(&lane.dir, 0)),
            0,
            "cancelled caller writes nothing to disk"
        );

        let (waiting, still_waiting) = WaitingCaller::new();
        lane.append_blocking_if_waiting(
            &encoded_test_frame(64),
            &[],
            true,
            Some(&still_waiting),
            counting(),
        )
        .expect("append");
        drop(waiting);
        assert_eq!(
            ran.load(Ordering::SeqCst),
            1,
            "a waiting caller's frame is delivered"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_frame_whose_caller_gave_up_is_not_backlog() {
        let (lane, _probe, queue_dir) = slow_sync_lane("wal-caller-gone-backlog", Duration::ZERO);
        let lane = Arc::new(lane);
        let nothing = || -> Delivery { Box::new(|_, _, _| {}) };

        let (gone, still_waiting) = WaitingCaller::new();
        drop(gone);
        assert!(lane
            .append_blocking_if_waiting(
                &encoded_test_frame(64),
                &[],
                true,
                Some(&still_waiting),
                nothing(),
            )
            .is_err());
        assert_eq!(
            lane.backlog_bytes(),
            0,
            "an aborted append is never written and adds no backlog"
        );
        assert_eq!(lane.live_bytes.load(Ordering::Relaxed), 0);

        let delivered = encoded_test_frame(64);
        let (waiting, still_waiting) = WaitingCaller::new();
        lane.append_blocking_if_waiting(
            &delivered,
            &[],
            true,
            Some(&still_waiting),
            nothing(),
        )
        .expect("append");
        drop(waiting);
        assert_eq!(
            lane.backlog_bytes(),
            delivered.len() as u64,
            "a delivered frame is backlog until it exports"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn cancelled_caller_after_write_still_delivers_synced_frame() {
        let (lane, _probe, queue_dir) =
            slow_sync_lane("wal-caller-mid-fsync", Duration::from_millis(80));
        let lane = Arc::new(lane);
        let delivered = Arc::new(AtomicU64::new(0));
        let (waiting, still_waiting) = WaitingCaller::new();
        let frame = encoded_test_frame(64);

        std::thread::scope(|scope| {
            let lane_ref = Arc::clone(&lane);
            let delivered_ref = Arc::clone(&delivered);
            let still_waiting_ref = Arc::clone(&still_waiting);
            scope.spawn(move || {
                lane_ref
                    .append_blocking_if_waiting(
                        &frame,
                        &[],
                        true,
                        Some(&still_waiting_ref),
                        Box::new(move |_, _, _| {
                            delivered_ref.fetch_add(1, Ordering::SeqCst);
                        }),
                    )
                    .expect("frame written before cancellation finishes syncing");
            });
            // Wait until the frame is written and fsync is in flight, then drop caller.
            while file_len(&segment_path(&lane.dir, 0)) == 0 {
                std::thread::sleep(Duration::from_millis(5));
            }
            drop(waiting);
        });

        assert_eq!(
            delivered.load(Ordering::SeqCst),
            1,
            "once written and fsynced, the frame must still be delivered to stay consistent with disk"
        );
        assert_eq!(lane.backlog_bytes(), file_len(&segment_path(&lane.dir, 0)));
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn failed_sync_truncates_unsynced_bytes_and_failed_truncate_never_ships() {
        let (lane, probe, queue_dir) = slow_sync_lane("wal-sync-fail-hygiene", Duration::ZERO);
        let noop = || -> Delivery { Box::new(|_, _, _| {}) };
        let frame = encoded_test_frame(64);
        let frame_len = frame.len() as u64;

        lane.append_blocking(&frame, &[], true, noop())
            .expect("first frame syncs");
        assert_eq!(lane.live_bytes.load(Ordering::Relaxed), frame_len);

        // Next sync fails and truncate succeeds: unsynced bytes are cut off and live_bytes restored.
        probe.fail.store(true, Ordering::SeqCst);
        assert!(lane.append_blocking(&frame, &[], true, noop()).is_err());
        assert_eq!(file_len(&segment_path(&lane.dir, 0)), frame_len);
        assert_eq!(lane.live_bytes.load(Ordering::Relaxed), frame_len);
        assert_eq!(lane.backlog_bytes(), frame_len);

        // Seal segment 0 so segment 1 starts clean, then fail both sync and truncate.
        probe.fail.store(false, Ordering::SeqCst);
        lane.seal_if_dirty().expect("seal seg 0");
        probe.fail.store(true, Ordering::SeqCst);
        lane.fail_truncate.store(true, Ordering::SeqCst);
        assert!(lane.append_blocking(&frame, &[], true, noop()).is_err());
        assert_eq!(
            lane.read_segment(1),
            None,
            "an unsynced-only torn segment must never be read for S3 shipping"
        );
        assert_eq!(
            lane.active_seq.load(Ordering::Acquire),
            2,
            "the torn segment is retired so later writes go to a fresh segment"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn seal_if_dirty_drains_in_flight_sync_before_sealing() {
        let (lane, probe, queue_dir) =
            slow_sync_lane("wal-seal-drains-sync", Duration::from_millis(80));
        let lane = Arc::new(lane);
        let frame = encoded_test_frame(64);
        let frame_len = frame.len() as u64;

        std::thread::scope(|scope| {
            let writer_lane = Arc::clone(&lane);
            let writer_frame = frame.clone();
            scope.spawn(move || {
                writer_lane
                    .append_blocking(&writer_frame, &[], true, Box::new(|_, _, _| {}))
                    .expect("append");
            });
            while file_len(&segment_path(&lane.dir, 0)) == 0 {
                std::thread::sleep(Duration::from_millis(5));
            }
            // Trigger seal while the first append's sync is still in flight.
            lane.seal_if_dirty().expect("seal_if_dirty");
            assert!(
                probe.syncs.load(Ordering::SeqCst) >= 1,
                "seal_if_dirty must wait for the in-flight sync before sealing"
            );
            assert_eq!(lane.active_seq.load(Ordering::Acquire), 1);
            assert_eq!(file_len(&segment_path(&lane.dir, 0)), frame_len);
        });
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn write_cursor_writes_atomically_via_temp_file() {
        let queue_dir = unique_test_dir("wal-atomic-cursor");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let path = queue_dir.join("lane.cursor");
        let cursor = SegmentCursor {
            seq: 42,
            offset: 1234,
        };
        write_cursor(&path, cursor).expect("write cursor");
        assert_eq!(read_cursor(&path), cursor);
        assert!(
            !path.with_extension("cursor.tmp").exists(),
            "temp cursor file is renamed into place"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn read_wal_frame_handles_short_reads_and_interrupted() {
        struct TrickleReader {
            data: Vec<u8>,
            pos: usize,
            interrupted_once: bool,
        }

        impl Read for TrickleReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if !self.interrupted_once {
                    self.interrupted_once = true;
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Interrupted,
                        "eintr",
                    ));
                }
                if self.pos >= self.data.len() {
                    return Ok(0);
                }
                let take = buf.len().min(1);
                buf[..take].copy_from_slice(&self.data[self.pos..self.pos + take]);
                self.pos += take;
                Ok(take)
            }
        }

        let frame = wal_test_frame(48);
        let encoded = encode_wal_frame(&frame).expect("encode");
        let mut reader = TrickleReader {
            data: encoded.clone(),
            pos: 0,
            interrupted_once: false,
        };
        let decoded = read_wal_frame(&mut reader, 0)
            .expect("decode")
            .expect("frame");
        assert_eq!(decoded.end, encoded.len() as u64);
        assert_eq!(decoded.payload, frame.payload);
        assert!(read_wal_frame(&mut reader, decoded.end).expect("eof").is_none());
    }

    #[test]
    fn read_wal_frame_distinguishes_io_errors_from_corruption() {
        struct FailingReader;

        impl Read for FailingReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("simulated disk EIO"))
            }
        }

        assert!(matches!(
            read_wal_frame(&mut FailingReader, 0),
            Err(WalReadError::Io(_))
        ));

        let mut bad_magic = std::io::Cursor::new(b"NOPE\x03\x01".as_slice());
        assert!(matches!(
            read_wal_frame(&mut bad_magic, 0),
            Err(WalReadError::Corrupt(_))
        ));
    }

    #[test]
    fn append_relocated_batch_uses_single_fsync_per_segment() {
        let (lane, probe, queue_dir) = slow_sync_lane("wal-relocated-batch", Duration::ZERO);
        let frames: Vec<Vec<u8>> = (0..4).map(|_| encoded_test_frame(64)).collect();
        let committed = lane
            .append_relocated_batch_blocking(&frames)
            .expect("batch append");
        assert_eq!(committed, 4);
        assert_eq!(
            probe.syncs.load(Ordering::SeqCst),
            1,
            "all frames in one segment share a single fsync"
        );
        let expected_bytes: u64 = frames.iter().map(|f| f.len() as u64).sum();
        assert_eq!(lane.backlog_bytes(), expected_bytes);
        assert_eq!(lane.live_bytes.load(Ordering::Relaxed), expected_bytes);
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_failed_sync_refuses_its_batch_and_the_lane_recovers() {
        let (lane, probe, queue_dir) = slow_sync_lane("wal-group-commit-fail", Duration::ZERO);
        probe.fail.store(true, Ordering::SeqCst);
        let ran = Arc::new(AtomicU64::new(0));
        let counting = || -> Delivery {
            let ran = Arc::clone(&ran);
            Box::new(move |_, _, _| {
                ran.fetch_add(1, Ordering::SeqCst);
            })
        };
        lane.append_blocking(&encoded_test_frame(64), &[], true, counting())
            .err()
            .expect("an unsynced frame is not acknowledged");
        assert_eq!(
            ran.load(Ordering::SeqCst),
            0,
            "a refused frame is never delivered"
        );
        assert_eq!(lane.backlog_bytes(), 0, "nor counted as backlog");

        probe.fail.store(false, Ordering::SeqCst);
        lane.append_blocking(&encoded_test_frame(64), &[], true, counting())
            .expect("the next sync succeeds");
        assert_eq!(ran.load(Ordering::SeqCst), 1);
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_torn_write_does_not_cost_the_frames_acknowledged_after_it() {
        let (lane, _probe, queue_dir) = slow_sync_lane("wal-torn-write", Duration::ZERO);
        let noop = || -> Delivery { Box::new(|_, _, _| {}) };
        lane.append_blocking(&encoded_test_frame(64), &[], true, noop())
            .expect("first frame");
        // The disk fills part way through the second frame.
        lane.torn_write_after.store(10, Ordering::SeqCst);
        lane.append_blocking(&encoded_test_frame(64), &[], true, noop())
            .err()
            .expect("a torn frame is not acknowledged");
        lane.append_blocking(&encoded_test_frame(64), &[], true, noop())
            .expect("the disk has room again");
        drop(lane);

        // The next boot replays everything that was acknowledged.
        let reopened = WalLane::open(
            0,
            ExportDestination::Tinybird,
            &queue_dir,
            u64::MAX,
            u64::MAX,
            sync_data_wal(),
        )
        .expect("reopen lane");
        let replayed = replay_lane(0, &reopened).expect("replay");
        assert_eq!(replayed.len(), 2, "both acknowledged frames come back");
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_torn_write_that_cannot_be_discarded_still_reclaims_to_an_exact_count() {
        let (lane, _probe, queue_dir) = slow_sync_lane("wal-torn-untruncated", Duration::ZERO);
        let ends = Arc::new(Mutex::new(Vec::new()));
        let recording = || -> Delivery {
            let ends = Arc::clone(&ends);
            Box::new(move |seq, _, end| ends.lock().unwrap().push((seq, end)))
        };
        let frame = encoded_test_frame(64);
        lane.append_blocking(&frame, &[], true, recording())
            .expect("first frame");
        lane.torn_write_after.store(10, Ordering::SeqCst);
        lane.fail_truncate.store(true, Ordering::SeqCst);
        lane.append_blocking(&frame, &[], true, recording())
            .err()
            .expect("a torn frame is not acknowledged");
        // The segment holding the stray bytes is retired; this frame opens the next one.
        lane.append_blocking(&frame, &[], true, recording())
            .expect("next frame");
        let ends = ends.lock().unwrap().clone();
        assert_eq!(ends.len(), 2);
        assert_ne!(
            ends[0].0, ends[1].0,
            "the frame after the torn one is in a new segment"
        );

        let (seq, end) = ends[1];
        lane.mark_exported_blocking(SegmentCursor { seq, offset: end }, 2 * frame.len() as u64)
            .expect("reclaim");
        let on_disk: u64 = list_segments(&lane.dir)
            .unwrap()
            .iter()
            .map(|seq| file_len(&segment_path(&lane.dir, *seq)))
            .sum();
        assert_eq!(
            lane.live_bytes.load(Ordering::Relaxed),
            on_disk,
            "the lane counts exactly the bytes still on disk"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn a_full_lane_frees_a_torn_segment_the_exporter_already_finished() {
        let queue_dir = unique_test_dir("wal-torn-full-lane");
        let frame = encoded_test_frame(64);
        let frame_len = frame.len() as u64;
        // Room for two frames, and segments that seal only when forced.
        let lane = WalLane::open(
            0,
            ExportDestination::Tinybird,
            &queue_dir,
            u64::MAX,
            2 * frame_len,
            sync_data_wal(),
        )
        .expect("open lane");
        let noop = || -> Delivery { Box::new(|_, _, _| {}) };
        lane.append_blocking(&frame, &[], true, noop())
            .expect("first frame");
        lane.torn_write_after.store(10, Ordering::SeqCst);
        lane.fail_truncate.store(true, Ordering::SeqCst);
        lane.append_blocking(&frame, &[], true, noop())
            .err()
            .expect("a torn frame is not acknowledged");
        lane.fail_truncate.store(false, Ordering::SeqCst);
        // The first frame exports while its segment is still the active one.
        lane.mark_exported_blocking(
            SegmentCursor {
                seq: 0,
                offset: frame_len,
            },
            frame_len,
        )
        .expect("export the first frame");

        // The stray bytes leave no room; the refusal reclaims the finished segment.
        lane.append_blocking(&frame, &[], true, noop())
            .err()
            .expect("no room until the torn segment goes");
        lane.append_blocking(&frame, &[], true, noop())
            .expect("the retry fits once the torn segment is reclaimed");
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn wal_reclaims_segments_once_the_cursor_passes_them() {
        // The lane cap counts bytes on disk, so a lane only keeps accepting
        // writes if exported segments are actually deleted. Before segments this
        // needed either a moment where the cursor sat exactly at EOF, or a tail
        // rewrite under the append lock; now it is an unlink.
        let queue_dir = unique_test_dir("wal-reclaims-segments");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 800, 240);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let frame = wal_test_frame(200);

        // ~240 bytes encoded, so every frame fills a segment and seals it.
        let (seg_a, start_a, end_a) = wal.append(0, &frame).await.expect("append a");
        let (seg_b, _, end_b) = wal.append(0, &frame).await.expect("append b");
        let (seg_c, _, _) = wal.append(0, &frame).await.expect("append c");
        assert_eq!(start_a, 0);
        assert_eq!(
            (seg_a, seg_b, seg_c),
            (0, 1, 2),
            "each frame seals a segment"
        );

        wal.append(0, &frame)
            .await
            .expect_err("a fourth frame exceeds the lane budget");

        // Retire the first two segments. The third is still the active one, so
        // its bytes stay.
        wal.mark_exported(
            0,
            SegmentCursor {
                seq: seg_b,
                offset: end_b,
            },
            end_a + end_b,
        )
        .await
        .expect("mark_exported");

        let dir = lane_dir(&queue_dir);
        assert_eq!(
            list_segments(&dir).unwrap(),
            vec![seg_c, seg_c + 1],
            "exported segments are unlinked; the active one and its successor remain"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("lane.cursor"))
                .unwrap()
                .trim(),
            format!("{seg_c} 0"),
            "a fully drained sealed segment leaves the cursor at the next segment's origin"
        );
        assert_eq!(wal.backlog_bytes(), end_a, "one frame is still unexported");

        // The reclaim freed budget, so the lane accepts writes again.
        wal.append(0, &frame)
            .await
            .expect("append after reclaim should succeed");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn wal_partial_drain_keeps_the_unexported_tail() {
        // A cursor landing mid-segment must persist the offset and nothing else:
        // deleting or rewriting the file here would drop frames that were never
        // exported.
        let queue_dir = unique_test_dir("wal-partial-drain");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 4096, WAL_SEGMENT_MAX_BYTES);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let frame = wal_test_frame(100);

        let (seg_a, _, end_a) = wal.append(0, &frame).await.unwrap();
        let (seg_b, _, end_b) = wal.append(0, &frame).await.unwrap();
        assert_eq!(seg_a, seg_b, "both frames fit one segment");
        assert!(end_b > end_a);

        wal.mark_exported(
            0,
            SegmentCursor {
                seq: seg_a,
                offset: end_a,
            },
            end_a,
        )
        .await
        .unwrap();

        let dir = lane_dir(&queue_dir);
        assert_eq!(
            file_len(&segment_path(&dir, seg_a)),
            end_b,
            "the segment keeps its unexported bytes"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("lane.cursor"))
                .unwrap()
                .trim(),
            format!("{seg_a} {end_a}")
        );
        assert_eq!(wal.backlog_bytes(), end_b - end_a);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    #[expect(
        clippy::await_holding_lock,
        reason = "holding the export lock across the append IS the assertion: the two sides must \
                  not share a mutex"
    )]
    async fn wal_appends_do_not_wait_on_an_export() {
        // The regression this layout exists for: reclaiming space used to run
        // under the append mutex, so a commit could sit behind a multi-megabyte
        // copy — a flat 3ms p50 with a p95 swinging between 145ms and 998ms.
        // Holding the export side must not stall a commit.
        let queue_dir = unique_test_dir("wal-append-during-export");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let frame = wal_test_frame(200);
        wal.append(0, &frame).await.expect("seed append");

        let held = Arc::clone(&wal.lanes[0]);
        let guard = held.export.lock().expect("export lock");
        let appended = tokio::time::timeout(Duration::from_secs(2), wal.append(0, &frame)).await;
        drop(guard);

        appended
            .expect("an append must not block on the export lock")
            .expect("append while the export side is held");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn wal_replays_exactly_the_unexported_frames_after_a_restart() {
        // What survives a task replacement: everything the export cursor has not
        // passed, across segment boundaries, and nothing it has.
        let queue_dir = unique_test_dir("wal-replay-across-segments");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);

        let frame = wal_test_frame(200);
        let (mid_seq, mid_end) = {
            let wal = ShardedWal::open(&cfg).expect("open WAL");
            wal.append(0, &frame).await.expect("append a");
            let (seq, _, end) = wal.append(0, &frame).await.expect("append b");
            wal.append(0, &frame).await.expect("append c");
            wal.append(0, &frame).await.expect("append d");
            (seq, end)
        };

        // Frames a and b are exported; c and d are not.
        {
            let wal = ShardedWal::open(&cfg).expect("reopen WAL");
            wal.mark_exported(
                0,
                SegmentCursor {
                    seq: mid_seq,
                    offset: mid_end,
                },
                mid_end,
            )
            .await
            .expect("mark_exported");
        }

        let wal = ShardedWal::open(&cfg).expect("reopen WAL after export");
        let replayed = wal.replay(0).await.expect("replay");
        assert_eq!(replayed.len(), 2, "only the unexported frames come back");
        assert!(
            replayed.iter().all(|frame| frame.segment > mid_seq),
            "replayed frames sit past the cursor's segment"
        );
        assert_eq!(
            wal.backlog_bytes(),
            replayed.iter().map(|f| f.end - f.start).sum::<u64>(),
            "the recovered backlog is what a shutdown drain would wait for"
        );

        // Retiring them drains the lane for real.
        let last = replayed.last().unwrap();
        wal.mark_exported(
            0,
            SegmentCursor {
                seq: last.segment,
                offset: last.end,
            },
            wal.backlog_bytes(),
        )
        .await
        .expect("final drain");
        assert_eq!(wal.backlog_bytes(), 0);
        assert!(
            wal.replay(0).await.expect("replay after drain").is_empty(),
            "a drained lane replays nothing"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn wal_recovers_when_the_cursor_file_is_lost() {
        // Losing the cursor must replay the lane, not skip it: a duplicate
        // export is at-least-once, which every destination already tolerates,
        // and a skipped frame is silent loss.
        let queue_dir = unique_test_dir("wal-lost-cursor");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);

        let frame = wal_test_frame(200);
        {
            let wal = ShardedWal::open(&cfg).expect("open WAL");
            let (seq, _, end) = wal.append(0, &frame).await.expect("append a");
            wal.append(0, &frame).await.expect("append b");
            wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
                .await
                .expect("mark_exported");
        }
        std::fs::remove_file(lane_dir(&queue_dir).join("lane.cursor")).expect("drop cursor");

        let wal = ShardedWal::open(&cfg).expect("reopen WAL");
        assert_eq!(
            wal.replay(0).await.expect("replay").len(),
            1,
            "the surviving segment replays from its start"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// An in-memory S3 good enough for the WAL segment protocol: PUT (with the
    /// conditional `If-None-Match: *` that claiming depends on), GET, DELETE, and
    /// a `list-type=2` listing.
    ///
    /// The point of testing against this rather than mocking the store is that the
    /// protocol *is* the feature — a claim that does not actually exclude, or a
    /// listing whose order is not the write order, is the whole bug class here.
    mod fake_s3 {
        use super::*;
        use axum::body::Bytes as AxumBytes;
        use axum::extract::{Path as AxumPath, Query, State};
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::get;
        use chrono::DateTime;
        use std::collections::BTreeMap;
        use std::sync::Mutex as StdMutex;

        /// Objects carry their write time: claim expiry is a real branch in the
        /// protocol, and a fake that stamped everything old would make every
        /// claim look abandoned. And an ETag, fresh per write, for `If-Match`.
        type Objects = BTreeMap<String, (Vec<u8>, DateTime<Utc>, String)>;

        #[derive(Clone, Default)]
        pub(super) struct FakeS3 {
            objects: Arc<StdMutex<Objects>>,
            /// Every object request, as `"<METHOD> <key>"`, in arrival order.
            requests: Arc<StdMutex<Vec<String>>>,
            /// PUTs to keys under this prefix answer 500.
            failing_puts: Arc<StdMutex<Option<String>>>,
            /// PUTs to keys under this prefix answer 403, storing nothing.
            rejected_puts: Arc<StdMutex<Option<String>>>,
            /// PUTs to keys under this prefix never answer.
            stalled_puts: Arc<StdMutex<Option<String>>>,
            /// PUTs to keys under this prefix answer after the delay.
            slow_puts: Arc<StdMutex<Option<(String, Duration)>>>,
            /// GETs to keys under this prefix answer 200 with a 0-byte body even
            /// when the stored object is non-empty (simulates an anomalous empty read).
            empty_gets: Arc<StdMutex<Option<String>>>,
            /// Number of upcoming DELETE requests to fail with 500.
            fail_next_deletes: Arc<AtomicU64>,
            writes: Arc<AtomicU64>,
        }

        impl FakeS3 {
            pub(super) fn requests(&self) -> Vec<String> {
                self.requests.lock().unwrap().clone()
            }

            pub(super) fn fail_puts_under(&self, prefix: &str) {
                *self.failing_puts.lock().unwrap() = Some(prefix.to_owned());
            }

            pub(super) fn heal_puts(&self) {
                *self.failing_puts.lock().unwrap() = None;
                *self.rejected_puts.lock().unwrap() = None;
            }

            pub(super) fn reject_puts_under(&self, prefix: &str) {
                *self.rejected_puts.lock().unwrap() = Some(prefix.to_owned());
            }

            pub(super) fn stall_puts_under(&self, prefix: &str) {
                *self.stalled_puts.lock().unwrap() = Some(prefix.to_owned());
            }

            pub(super) fn slow_puts_under(&self, prefix: &str, delay: Duration) {
                *self.slow_puts.lock().unwrap() = Some((prefix.to_owned(), delay));
            }

            pub(super) fn empty_gets_under(&self, prefix: &str) {
                *self.empty_gets.lock().unwrap() = Some(prefix.to_owned());
            }

            pub(super) fn fail_next_deletes(&self, count: u64) {
                self.fail_next_deletes.store(count, Ordering::SeqCst);
            }

            fn next_etag(&self) -> String {
                format!("etag-{}", self.writes.fetch_add(1, Ordering::Relaxed))
            }

            /// Backdate an object without rewriting it, so its ETag still matches.
            pub(super) fn age(&self, key: &str, age: chrono::Duration) {
                if let Some(object) = self.objects.lock().unwrap().get_mut(key) {
                    object.1 = Utc::now() - age;
                }
            }

            pub(super) fn keys(&self) -> Vec<String> {
                self.objects.lock().unwrap().keys().cloned().collect()
            }

            pub(super) fn get(&self, key: &str) -> Option<Vec<u8>> {
                self.objects
                    .lock()
                    .unwrap()
                    .get(key)
                    .map(|(body, _, _)| body.clone())
            }

            /// Write an object as it would look after `age` — how a test stages
            /// a dead task's leftovers.
            pub(super) fn put_aged(&self, key: &str, body: Vec<u8>, age: chrono::Duration) {
                let etag = self.next_etag();
                self.objects
                    .lock()
                    .unwrap()
                    .insert(key.to_owned(), (body, Utc::now() - age, etag));
            }
        }

        async fn handle(
            AxumPath(key): AxumPath<String>,
            State(state): State<FakeS3>,
            headers: HeaderMap,
            method: axum::http::Method,
            body: AxumBytes,
        ) -> (StatusCode, HeaderMap, Vec<u8>) {
            state
                .requests
                .lock()
                .unwrap()
                .push(format!("{method} {key}"));
            let none = HeaderMap::new();
            if method == axum::http::Method::PUT {
                let stalled = state.stalled_puts.lock().unwrap().clone();
                if stalled.is_some_and(|prefix| key.starts_with(&prefix)) {
                    std::future::pending::<()>().await;
                }
                let slow = state.slow_puts.lock().unwrap().clone();
                if let Some((_, delay)) = slow.filter(|(prefix, _)| key.starts_with(prefix)) {
                    sleep(delay).await;
                }
            }
            let mut objects = state.objects.lock().unwrap();
            match method {
                axum::http::Method::PUT => {
                    let failing = state.failing_puts.lock().unwrap().clone();
                    if failing.is_some_and(|prefix| key.starts_with(&prefix)) {
                        return (StatusCode::INTERNAL_SERVER_ERROR, none, Vec::new());
                    }
                    let rejected = state.rejected_puts.lock().unwrap().clone();
                    if rejected.is_some_and(|prefix| key.starts_with(&prefix)) {
                        return (StatusCode::FORBIDDEN, none, Vec::new());
                    }
                    // Real S3 refuses a PUT without Content-Length (411
                    // MissingContentLength); accepting one hid the heartbeat bug.
                    if !headers.contains_key("content-length") {
                        return (StatusCode::LENGTH_REQUIRED, none, Vec::new());
                    }
                    if headers.contains_key("if-none-match") && objects.contains_key(&key) {
                        return (StatusCode::PRECONDITION_FAILED, none, Vec::new());
                    }
                    // As S3: 404 when the key is gone, 412 when it was rewritten.
                    if let Some(expected) = headers.get("if-match") {
                        let Some((_, _, etag)) = objects.get(&key) else {
                            return (StatusCode::NOT_FOUND, none, Vec::new());
                        };
                        if expected.to_str().ok() != Some(format!("\"{etag}\"").as_str()) {
                            return (StatusCode::PRECONDITION_FAILED, none, Vec::new());
                        }
                    }
                    let etag = state.next_etag();
                    let mut response = HeaderMap::new();
                    response.insert("etag", format!("\"{etag}\"").parse().unwrap());
                    objects.insert(key, (body.to_vec(), Utc::now(), etag));
                    (StatusCode::OK, response, Vec::new())
                }
                axum::http::Method::DELETE => {
                    if state
                        .fail_next_deletes
                        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                        .is_ok()
                    {
                        return (StatusCode::INTERNAL_SERVER_ERROR, none, Vec::new());
                    }
                    if let Some(expected) = headers.get("if-match") {
                        let Some((_, _, etag)) = objects.get(&key) else {
                            return (StatusCode::NOT_FOUND, none, Vec::new());
                        };
                        if expected.to_str().ok() != Some(format!("\"{etag}\"").as_str()) {
                            return (StatusCode::PRECONDITION_FAILED, none, Vec::new());
                        }
                    }
                    objects.remove(&key);
                    (StatusCode::NO_CONTENT, none, Vec::new())
                }
                _ => match objects.get(&key) {
                    Some((body, _, _)) => {
                        let empty = state.empty_gets.lock().unwrap().clone();
                        let payload = if empty.is_some_and(|prefix| key.starts_with(&prefix)) {
                            Vec::new()
                        } else {
                            body.clone()
                        };
                        (StatusCode::OK, none, payload)
                    }
                    None => (StatusCode::NOT_FOUND, none, Vec::new()),
                },
            }
        }

        async fn list(
            State(state): State<FakeS3>,
            Query(params): Query<BTreeMap<String, String>>,
        ) -> (StatusCode, String) {
            let prefix = params.get("prefix").cloned().unwrap_or_default();
            let objects = state.objects.lock().unwrap();
            let contents = objects
                .iter()
                .filter(|(key, _)| key.starts_with(&prefix))
                .fold(String::new(), |mut out, (key, (body, written, etag))| {
                    use std::fmt::Write as _;
                    let _unused: Result<(), std::fmt::Error> = write!(
                        out,
                        "<Contents><Key>{key}</Key><LastModified>{}</LastModified>\
                         <ETag>&quot;{etag}&quot;</ETag><Size>{}</Size></Contents>",
                        written.to_rfc3339(),
                        body.len()
                    );
                    out
                });
            (
                StatusCode::OK,
                format!(
                    "<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>false</IsTruncated>\
                     {contents}</ListBucketResult>"
                ),
            )
        }

        /// Serve one bucket and return its endpoint.
        pub(super) async fn spawn(bucket: &str) -> (String, FakeS3) {
            let state = FakeS3::default();
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new()
                .route(&format!("/{bucket}"), get(list))
                .route(
                    &format!("/{bucket}/{{*key}}"),
                    get(handle).put(handle).delete(handle),
                )
                .with_state(state.clone());
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            (format!("http://{addr}"), state)
        }
    }

    /// A store that ships a segment as soon as it seals.
    fn test_wal_store(endpoint: &str) -> Arc<WalSegmentStore> {
        test_wal_store_with_grace(endpoint, Duration::ZERO)
    }

    fn test_wal_store_with_grace(endpoint: &str, ship_grace: Duration) -> Arc<WalSegmentStore> {
        Arc::new(WalSegmentStore::new(
            Client::new(),
            &crate::wal_store::WalStoreConfig {
                endpoint: endpoint.to_owned(),
                bucket: "maple-wal-test".to_owned(),
                region: "us-east-1".to_owned(),
                prefix: "wal".to_owned(),
                timeout: Duration::from_secs(5),
                orphan_after: Duration::from_secs(600),
                heartbeat_interval: Duration::from_secs(60),
                ship_grace,
            },
            Arc::new(crate::aws::CredentialsProvider::from_static(
                "test-key".to_owned(),
                "test-secret".to_owned(),
            )),
        ))
    }

    /// A store whose owner fences itself after `orphan_after / 2` without a heartbeat.
    fn test_wal_store_orphaned_after(
        endpoint: &str,
        orphan_after: Duration,
    ) -> Arc<WalSegmentStore> {
        Arc::new(WalSegmentStore::new(
            Client::new(),
            &crate::wal_store::WalStoreConfig {
                endpoint: endpoint.to_owned(),
                bucket: "maple-wal-test".to_owned(),
                region: "us-east-1".to_owned(),
                prefix: "wal".to_owned(),
                timeout: Duration::from_secs(5),
                orphan_after,
                heartbeat_interval: Duration::from_secs(60),
                ship_grace: Duration::ZERO,
            },
            Arc::new(crate::aws::CredentialsProvider::from_static(
                "test-key".to_owned(),
                "test-secret".to_owned(),
            )),
        ))
    }

    /// Poll until `predicate` holds, so a test never races the shipper task.
    async fn wait_for(label: &str, mut predicate: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !predicate() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {label}"));
    }

    #[tokio::test]
    async fn sealed_segments_are_shipped_and_dropped_again_once_exported() {
        // The durability contract in one pass: a segment that seals while it still
        // owes frames reaches the bucket, and the object goes away as soon as those
        // frames export — which is why the bucket holds the backlog rather than the
        // traffic.
        let queue_dir = unique_test_dir("wal-ship-and-retire");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat");
        wal.attach_object_store(&store);
        let store_owner = wal.store.get().unwrap().owner().to_owned();
        let frame = wal_test_frame(200);

        // Two frames, so the first segment seals with the second still unexported.
        let (seg_a, _, end_a) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");

        let shipped_key =
            format!("wal/v1/segments/{store_owner}/shard-000-tinybird/{seg_a:012}.seg");
        wait_for("the sealed segment to ship", || {
            bucket.get(&shipped_key).is_some()
        })
        .await;
        assert_eq!(
            bucket.get(&shipped_key).unwrap().len() as u64,
            end_a,
            "the object is the segment, byte for byte"
        );

        wal.mark_exported(
            0,
            SegmentCursor {
                seq: seg_a,
                offset: end_a,
            },
            end_a,
        )
        .await
        .expect("mark_exported");
        wait_for("the exported segment's object to be dropped", || {
            bucket.get(&shipped_key).is_none()
        })
        .await;

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_segment_exported_inside_the_ship_grace_never_reaches_the_bucket() {
        // The healthy pipeline: export finishes moments after the seal, so the
        // segment costs the object store neither an upload nor a delete.
        let queue_dir = unique_test_dir("wal-ship-grace-exported");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let grace = Duration::from_millis(300);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let (events, receiver) = mpsc::channel(8);
        tokio::spawn(run_segment_shipper(
            wal.lanes.clone(),
            test_wal_store_with_grace(&endpoint, grace),
            receiver,
            watch::channel(false).1,
        ));
        // A sealed segment the lane still holds, so an upload would have bytes to send.
        let frame = wal_test_frame(200);
        let (sealed, _, _) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");

        // Queued together, so the grace cannot run out between them on a slow disk.
        for event in [
            SegmentEvent::Sealed {
                lane: 0,
                seq: sealed,
            },
            SegmentEvent::Exported {
                lane: 0,
                seq: sealed,
            },
        ] {
            events.send(event).await.unwrap();
        }

        sleep(grace * 3).await;
        assert_eq!(
            bucket.requests(),
            Vec::<String>::new(),
            "a segment that exported inside the grace is not uploaded or deleted"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_segment_still_owed_after_the_ship_grace_is_uploaded() {
        // The release valve: exports are behind, so the sealed segment ships once
        // the grace is spent, and its object goes away when the frames export.
        let queue_dir = unique_test_dir("wal-ship-grace-owed");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let grace = Duration::from_millis(300);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store_with_grace(&endpoint, grace);
        store.heartbeat().await.expect("heartbeat");
        let owner = store.owner().to_owned();
        wal.attach_object_store(&store);
        let frame = wal_test_frame(200);
        let (seg_a, _, end_a) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");
        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");
        wait_for("the owed segment to ship", || bucket.get(&key).is_some()).await;

        wal.mark_exported(
            0,
            SegmentCursor {
                seq: seg_a,
                offset: end_a,
            },
            end_a,
        )
        .await
        .expect("mark_exported");
        wait_for("the exported segment's object to be dropped", || {
            bucket.get(&key).is_none()
        })
        .await;

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Stream requests through a pipeline whose warehouse takes 20ms an import,
    /// each request sealing a segment while the one before is still exporting,
    /// then drain. Returns the segments sealed and the object-store requests
    /// made for them.
    async fn segment_requests_of_a_healthy_stream(ship_grace: Duration) -> (u64, Vec<String>) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let tinybird = format!("http://{}", listener.local_addr().unwrap());
        let warehouse = Router::new().route(
            "/v0/events",
            post(|| async {
                sleep(Duration::from_millis(20)).await;
                StatusCode::OK
            }),
        );
        tokio::spawn(async move {
            axum::serve(listener, warehouse).await.unwrap();
        });
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let queue_dir = unique_test_dir("wal-ship-healthy");
        let mut cfg = test_cfg();
        cfg.endpoint = tinybird;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.wal_segment_max_bytes = 256;
        // Room for the whole stream, so a slow runner queues instead of refusing.
        cfg.queue_channel_capacity = 1024;
        cfg.queue_max_bytes = 64 * 1024 * 1024;
        cfg.org_queue_max_bytes = 64 * 1024 * 1024;
        let pipeline = TelemetryPipeline::new_with_object_store(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
            None,
            true,
            Some(test_wal_store_with_grace(&endpoint, ship_grace)),
        )
        .await
        .unwrap();
        let lane = &pipeline.inner.wal.lanes[lane_index(0, ExportDestination::Tinybird)];
        let first = lane.active_seq.load(Ordering::Acquire);

        for _ in 0..40 {
            pipeline
                .accept_logs("org_ship", &populated_log_request())
                .await
                .unwrap();
        }
        assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
        let sealed = lane.active_seq.load(Ordering::Acquire) - first;
        // Long enough for any segment still waiting out the grace to come due.
        sleep(ship_grace + Duration::from_millis(300)).await;
        let requests = bucket
            .requests()
            .into_iter()
            .filter(|request| request.contains("/segments/"))
            .collect();
        drop(std::fs::remove_dir_all(queue_dir));
        (sealed, requests)
    }

    #[tokio::test]
    async fn a_healthy_pipeline_exports_its_segments_without_touching_the_bucket() {
        // The object store is a release valve. With the warehouse keeping up,
        // every segment exports inside the grace and none is uploaded or deleted.
        // A grace far above the 20ms export, so a slow CI disk does not spend it.
        let (sealed, requests) =
            segment_requests_of_a_healthy_stream(Duration::from_millis(1500)).await;
        assert!(sealed >= 20, "the stream sealed segments: {sealed}");
        assert_eq!(requests, Vec::<String>::new());
    }

    #[tokio::test]
    async fn a_segment_the_shutdown_flush_uploads_is_deleted_when_it_exports_inside_the_grace() {
        // The flush uploads outside the shipper, which still holds the segment in
        // its grace. Skipping the delete on export left the object for the next
        // boot to replay as duplicate rows.
        let queue_dir = unique_test_dir("wal-ship-grace-flush");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store_with_grace(&endpoint, Duration::from_secs(30));
        let owner = store.owner().to_owned();
        wal.attach_object_store(&store);

        let frame = wal_test_frame(200);
        let (seq, _, end) = wal.append(0, &frame).await.expect("append");
        assert_eq!(wal.flush_to_object_store().await, end, "the tail ships");
        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
        assert!(bucket.get(&key).is_some());

        wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
            .await
            .expect("mark_exported");
        wait_for("the flushed segment's object to be dropped", || {
            bucket.get(&key).is_none()
        })
        .await;

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_segment_that_exports_during_its_shutdown_upload_is_deleted_after_it() {
        // The export's delete can run while the flush PUT is in flight, and the
        // object lands after it. The flush re-checks once its PUT completes.
        let queue_dir = unique_test_dir("wal-flush-export-race");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        bucket.slow_puts_under("wal/v1/segments/", Duration::from_millis(300));
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        // No shipper, so only the flush can remove the object.
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat");
        let owner = store.owner().to_owned();

        let frame = wal_test_frame(200);
        let (seq, _, end) = wal.append(0, &frame).await.expect("append");
        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
        let export_mid_put = async {
            wait_for("the flush PUT to start", || {
                bucket.requests().contains(&format!("PUT {key}"))
            })
            .await;
            wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
                .await
                .expect("mark_exported");
        };
        let (shipped, ()) = tokio::join!(wal.flush_segments_to(&store), export_mid_put);
        assert_eq!(shipped, end, "the tail was uploaded");
        assert_eq!(
            bucket.get(&key),
            None,
            "and deleted once it was seen exported"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_failed_segment_upload_is_tried_again() {
        // One transport blip used to leave the segment local-only for good, and
        // the segments that reach an upload now are the ones that need the copy.
        let queue_dir = unique_test_dir("wal-ship-retry");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        bucket.fail_puts_under("wal/v1/segments/");

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat");
        let owner = store.owner().to_owned();
        wal.attach_object_store(&store);
        let frame = wal_test_frame(200);
        let (seg_a, _, _) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");
        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");

        wait_for("the first upload to fail", || {
            bucket.requests().contains(&format!("PUT {key}"))
        })
        .await;
        bucket.fail_puts_under("nothing/");
        wait_for("the retry to ship the segment", || {
            bucket.get(&key).is_some()
        })
        .await;

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_dropped_sealed_event_is_shipped_with_the_next_one() {
        // `notify` drops events on a full channel rather than block an append. A
        // lost `Sealed` must not leave its segment local-only for good.
        let queue_dir = unique_test_dir("wal-ship-gap");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat");
        let owner = store.owner().to_owned();
        let (events, receiver) = mpsc::channel(8);
        tokio::spawn(run_segment_shipper(
            wal.lanes.clone(),
            store,
            receiver,
            watch::channel(false).1,
        ));

        let frame = wal_test_frame(200);
        let (first, _, _) = wal.append(0, &frame).await.expect("append a");
        let (second, _, _) = wal.append(0, &frame).await.expect("append b");
        wal.append(0, &frame).await.expect("append c");
        assert_eq!(second, first + 1, "each append sealed the one before");

        // Only the later segment's event arrives.
        events
            .send(SegmentEvent::Sealed {
                lane: 0,
                seq: second,
            })
            .await
            .unwrap();
        for seq in [first, second] {
            let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
            wait_for("every sealed segment to ship", || {
                bucket.get(&key).is_some()
            })
            .await;
        }

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn retire_stops_the_heartbeat_for_good() {
        // A heartbeat landing after retire recreated `owners/<id>`, so the owner
        // looked alive and its shipped tail waited out the staleness window.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store(&endpoint);
        let owner_key = format!("wal/v1/owners/{}", store.owner());
        let heartbeat = tokio::spawn(run_owner_heartbeat(
            Arc::clone(&store),
            Duration::from_millis(5),
        ));
        wait_for("the first heartbeat", || bucket.get(&owner_key).is_some()).await;

        store.retire().await.expect("retire");
        tokio::time::timeout(Duration::from_secs(3), heartbeat)
            .await
            .expect("the heartbeat task ends once the owner retires")
            .unwrap();
        assert_eq!(bucket.get(&owner_key), None);
        assert!(!store.heartbeat().await.expect("heartbeat"));
        assert_eq!(bucket.get(&owner_key), None);
    }

    #[tokio::test]
    async fn a_claim_under_recovery_is_renewed_so_it_is_not_taken_over() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let recovering = test_wal_store(&endpoint);
        let booting = test_wal_store(&endpoint);
        let now = Utc::now();
        // Two claims, each held 25 minutes already; only one is still recovering.
        let mut claims = Vec::new();
        for owner in ["renewed", "idle"] {
            claims.push(
                recovering
                    .claim(owner, now)
                    .await
                    .unwrap()
                    .expect("claimed"),
            );
            bucket.age(
                &format!("wal/v1/claims/{owner}"),
                chrono::Duration::minutes(25),
            );
        }
        recovering
            .while_claimed_every(
                &claims[0],
                Duration::from_millis(10),
                sleep(Duration::from_millis(100)),
            )
            .await;
        assert!(!claims[0].is_lost(), "renewing our own claim keeps it");

        // Ten minutes on, the idle claim is past its lease; the renewed one is not.
        let later = Utc::now() + chrono::Duration::minutes(10);
        assert!(booting.claim("renewed", later).await.unwrap().is_none());
        assert!(booting.claim("idle", later).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_claim_fences_a_live_owner_whose_heartbeats_stopped_landing() {
        // A live owner whose heartbeat PUTs failed for the orphan window used to
        // never learn it was claimed, and kept exporting what the claimer recovered.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store(&endpoint);
        assert!(owner.heartbeat().await.expect("heartbeat"));
        owner
            .put_segment("shard-000-tinybird", 7, b"frames".to_vec())
            .await
            .expect("upload");
        let owner_key = format!("wal/v1/owners/{}", owner.owner());
        bucket.age(&owner_key, chrono::Duration::hours(1));

        let peer = test_wal_store(&endpoint);
        assert!(peer
            .claim(owner.owner(), Utc::now())
            .await
            .unwrap()
            .is_some());

        assert!(
            !owner.heartbeat().await.expect("heartbeat"),
            "the next heartbeat finds the claim"
        );
        assert!(owner.is_claimed());
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 7),
            SegmentFence::Claimed
        );
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 8),
            SegmentFence::Live,
            "a segment never uploaded is still the owner's to export"
        );
        assert!(owner
            .put_segment("shard-000-tinybird", 9, b"frames".to_vec())
            .await
            .is_err());
        owner
            .delete_segment("shard-000-tinybird", 7)
            .await
            .expect("delete");
        assert!(
            bucket
                .get(&format!(
                    "wal/v1/segments/{}/shard-000-tinybird/000000000007.seg",
                    owner.owner()
                ))
                .is_some(),
            "the claimer's segment is not deleted under it"
        );
    }

    #[tokio::test]
    async fn a_claim_backs_off_an_owner_whose_heartbeat_is_fresh() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store(&endpoint);
        assert!(owner.heartbeat().await.expect("heartbeat"));

        let peer = test_wal_store(&endpoint);
        assert!(peer
            .claim(owner.owner(), Utc::now())
            .await
            .unwrap()
            .is_none());
        assert!(
            bucket
                .get(&format!("wal/v1/claims/{}", owner.owner()))
                .is_none(),
            "the claim is given back"
        );
        assert!(owner.heartbeat().await.expect("heartbeat"));
        assert!(!owner.is_claimed());
    }

    #[tokio::test]
    async fn a_heartbeat_whose_answer_was_lost_is_not_mistaken_for_a_claim() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store(&endpoint);
        assert!(owner.heartbeat().await.expect("heartbeat"));
        // Our own write landed but its ETag never reached us.
        let owner_key = format!("wal/v1/owners/{}", owner.owner());
        bucket.put_aged(
            &owner_key,
            format!("heartbeat {} lost-answer", owner.owner()).into_bytes(),
            chrono::Duration::zero(),
        );
        assert!(owner.heartbeat().await.expect("heartbeat"));
        assert!(!owner.is_claimed());
    }

    #[tokio::test]
    async fn a_key_released_after_a_lost_first_heartbeat_covers_no_upload() {
        // A first heartbeat that landed unanswered leaves no ETag, so the next one is
        // If-None-Match and recreates the key once a claimer released it.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store(&endpoint);
        let owner_key = format!("wal/v1/owners/{}", owner.owner());
        bucket.fail_puts_under("wal/v1/owners/");
        assert!(owner.heartbeat().await.is_err());
        bucket.put_aged(
            &owner_key,
            format!("heartbeat {} lost-answer", owner.owner()).into_bytes(),
            chrono::Duration::hours(1),
        );
        assert!(matches!(
            owner
                .put_segment("shard-000-tinybird", 7, b"frames".to_vec())
                .await,
            Err(PutSegmentError::Fenced)
        ));
        bucket.heal_puts();

        let peer = test_wal_store(&endpoint);
        let claim = peer
            .claim(owner.owner(), Utc::now())
            .await
            .unwrap()
            .expect("claim");
        assert_eq!(
            peer.release_owner(&claim).await.unwrap(),
            ClaimRelease::Released
        );
        assert!(
            bucket.keys().iter().all(|key| !key.contains("/segments/")),
            "the claimer had nothing to recover: {:?}",
            bucket.keys()
        );

        assert!(owner.heartbeat().await.expect("heartbeat"));
        owner
            .put_segment("shard-000-tinybird", 7, b"frames".to_vec())
            .await
            .expect("upload once a heartbeat confirmed");
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 7),
            SegmentFence::Live
        );
    }

    #[tokio::test]
    async fn an_owner_holds_uploaded_segments_once_its_heartbeat_lapses() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(owner.heartbeat().await.expect("heartbeat"));
        owner
            .put_segment("shard-000-tinybird", 3, b"frames".to_vec())
            .await
            .expect("upload");

        bucket.fail_puts_under("wal/v1/owners/");
        assert!(owner.heartbeat().await.is_err());
        sleep(Duration::from_millis(250)).await;
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 3),
            SegmentFence::Hold,
            "past half the orphan window, uploaded frames wait"
        );
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 4),
            SegmentFence::Live
        );

        bucket.heal_puts();
        assert!(owner.heartbeat().await.expect("heartbeat"));
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 3),
            SegmentFence::Live
        );
    }

    #[tokio::test]
    async fn a_segment_sealed_while_fenced_is_uploaded_once_a_heartbeat_lands() {
        // A fenced refusal sends nothing, so it must not spend the shipper's three attempts.
        let queue_dir = unique_test_dir("wal-ship-fenced");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(store.heartbeat().await.expect("heartbeat"));
        bucket.fail_puts_under("wal/v1/owners/");
        assert!(store.heartbeat().await.is_err());
        sleep(Duration::from_millis(250)).await;
        assert_eq!(store.upload_fence(), SegmentFence::Hold);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let (events, receiver) = mpsc::channel(8);
        tokio::spawn(run_segment_shipper(
            wal.lanes.clone(),
            Arc::clone(&store),
            receiver,
            watch::channel(false).1,
        ));
        let frame = wal_test_frame(200);
        let (sealed, _, _) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");
        events
            .send(SegmentEvent::Sealed {
                lane: 0,
                seq: sealed,
            })
            .await
            .unwrap();

        // Longer than three one-second retries, which used to leave it local-only.
        sleep(SEGMENT_SHIP_RETRY_DELAY * (SEGMENT_SHIP_ATTEMPTS + 1)).await;
        let key = format!(
            "wal/v1/segments/{}/shard-000-tinybird/{sealed:012}.seg",
            store.owner()
        );
        assert_eq!(bucket.get(&key), None, "nothing ships while fenced");

        bucket.heal_puts();
        // One heartbeat keeps the owner live for 200ms, less than the shipper's recheck.
        let heartbeats = tokio::spawn(run_owner_heartbeat(
            Arc::clone(&store),
            Duration::from_millis(50),
        ));
        wait_for("the fenced segment to ship", || bucket.get(&key).is_some()).await;
        heartbeats.abort();

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn only_a_confirmed_upload_is_left_to_a_claimer() {
        // A failed PUT may have stored nothing, so a claimer may never see it;
        // ceding it lost the frames. A duplicate is the lesser failure.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store(&endpoint);
        assert!(owner.heartbeat().await.expect("heartbeat"));
        owner
            .put_segment("shard-000-tinybird", 3, b"frames".to_vec())
            .await
            .expect("upload");
        bucket.reject_puts_under("wal/v1/segments/");
        assert!(owner
            .put_segment("shard-000-tinybird", 4, b"frames".to_vec())
            .await
            .is_err());
        bucket.heal_puts();
        bucket.fail_puts_under("wal/v1/segments/");
        assert!(owner
            .put_segment("shard-000-tinybird", 5, b"frames".to_vec())
            .await
            .is_err());
        bucket.heal_puts();

        bucket.age(
            &format!("wal/v1/owners/{}", owner.owner()),
            chrono::Duration::hours(1),
        );
        let peer = test_wal_store(&endpoint);
        assert!(peer
            .claim(owner.owner(), Utc::now())
            .await
            .unwrap()
            .is_some());
        assert!(!owner.heartbeat().await.expect("heartbeat"));
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 4),
            SegmentFence::Live,
            "the owner still exports what the store refused"
        );
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 5),
            SegmentFence::Live,
            "a 5xx may have stored nothing, so the owner still exports it"
        );
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 3),
            SegmentFence::Claimed,
            "a confirmed upload is the claimer's"
        );
    }

    #[tokio::test]
    async fn a_conditional_delete_leaves_a_newer_version() {
        // A claimer giving its claim back must not delete a successor's marker.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let s3 = crate::aws::S3Client::new(
            Client::new(),
            &endpoint,
            "maple-wal-test".to_owned(),
            "us-east-1".to_owned(),
            Arc::new(crate::aws::CredentialsProvider::from_static(
                "test-key".to_owned(),
                "test-secret".to_owned(),
            )),
            Duration::from_secs(5),
        );
        let key = "wal/v1/claims/someone";
        let ours = s3
            .put_with(key, b"a".to_vec(), crate::aws::PutCondition::Absent)
            .await
            .expect("claim")
            .expect("etag");
        bucket.put_aged(key, b"b".to_vec(), chrono::Duration::zero());
        let refused = s3
            .delete_if_match(key, &ours)
            .await
            .expect_err("stale ETag");
        assert_eq!(refused.status(), Some(412));
        assert_eq!(bucket.get(key).as_deref(), Some(&b"b"[..]));
        assert!(s3
            .delete_if_match("wal/v1/claims/gone", &ours)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn an_owner_stops_uploading_once_its_heartbeat_lapses() {
        // A late upload could land after a claimer's last listing and be skipped by both.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let owner = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(owner.heartbeat().await.expect("heartbeat"));
        bucket.fail_puts_under("wal/v1/owners/");
        assert!(owner.heartbeat().await.is_err());
        sleep(Duration::from_millis(250)).await;

        assert!(owner
            .put_segment("shard-000-tinybird", 6, b"frames".to_vec())
            .await
            .is_err());
        assert!(
            !bucket
                .requests()
                .iter()
                .any(|request| request.starts_with("PUT ") && request.contains("/segments/")),
            "no segment PUT is sent while fenced"
        );
        assert_eq!(
            owner.segment_fence("shard-000-tinybird", 6),
            SegmentFence::Live,
            "the segment stays local, so its frames still export"
        );

        bucket.heal_puts();
        assert!(owner.heartbeat().await.expect("heartbeat"));
        owner
            .put_segment("shard-000-tinybird", 6, b"frames".to_vec())
            .await
            .expect("upload once live again");
    }

    /// One lane's export worker over `wal`, posting to `endpoint`.
    fn fencing_export_worker(cfg: TinybirdConfig, wal: Arc<ShardedWal>) -> ExportWorker {
        let (_, receiver) = mpsc::channel(1);
        ExportWorker {
            lane: lane_index(0, ExportDestination::Tinybird),
            shard: 0,
            destination: ExportDestination::Tinybird,
            clickhouse_breakers: Arc::new(ClickHouseBreakerRegistry::new(cfg.clickhouse_breaker)),
            cfg: Arc::new(cfg),
            wal,
            org_queue_bytes: Arc::new(DashMap::new()),
            clickhouse_targets: None,
            http: Client::new().into(),
            clickhouse_http: Client::new().into(),
            receiver,
            shutdown: watch::channel(false).1,
            fail_gzip: false,
        }
    }

    /// A WAL whose sealed segment was uploaded, and the frames it replays.
    async fn uploaded_wal(
        name: &str,
        tinybird: &str,
        store: &Arc<WalSegmentStore>,
    ) -> (PathBuf, TinybirdConfig, Arc<ShardedWal>, Vec<QueuedFrame>) {
        let queue_dir = unique_test_dir(name);
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird.to_owned();
        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        drop(wal.store.set(Arc::clone(store)));
        let mut frame = wal_test_frame(0);
        frame.payload = Bytes::from_static(b"{\"x\":1}\n");
        let (seq, _, _) = wal.append(0, &frame).await.expect("append");
        wal.seal_all();
        let bytes = wal.lanes[0].read_segment(seq).expect("segment");
        // Opening the WAL can outlast a short test fence; uploads need a fresh heartbeat.
        assert!(store.heartbeat().await.expect("heartbeat"));
        store
            .put_segment("shard-000-tinybird", seq, bytes)
            .await
            .expect("upload");
        let frames = wal.replay(0).await.expect("replay");
        assert_eq!(frames.len(), 1);
        (queue_dir, cfg, wal, frames)
    }

    #[tokio::test]
    async fn the_shutdown_flush_ships_the_tail_once_a_heartbeat_lifts_the_fence() {
        // The heartbeat only lapsed: refusing the flush left the tail local-only.
        let queue_dir = unique_test_dir("wal-flush-fenced");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        wal.attach_object_store(&store);
        assert!(store.heartbeat().await.expect("heartbeat"));
        let (seq, _, end) = wal.append(0, &wal_test_frame(200)).await.expect("append");
        bucket.fail_puts_under("wal/v1/owners/");
        assert!(store.heartbeat().await.is_err());
        sleep(Duration::from_millis(250)).await;
        assert_eq!(store.upload_fence(), SegmentFence::Hold);

        bucket.heal_puts();
        assert_eq!(wal.flush_to_object_store().await, end, "the tail ships");
        let key = format!(
            "wal/v1/segments/{}/shard-000-tinybird/{seq:012}.seg",
            store.owner()
        );
        assert!(bucket.get(&key).is_some());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn an_acknowledged_frame_does_not_hold_a_resumed_pass() {
        // Only frames still to send can race a claimer; an acked one held local-only work.
        let (tinybird, mut imports) = spawn_fake_tinybird().await;
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(store.heartbeat().await.expect("heartbeat"));
        let queue_dir = unique_test_dir("wal-fence-acked");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird;
        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        drop(wal.store.set(Arc::clone(&store)));
        let mut frame = wal_test_frame(0);
        frame.payload = Bytes::from_static(b"{\"x\":1}\n");
        let (uploaded, _, _) = wal.append(0, &frame).await.expect("append");
        wal.seal_all();
        let (local, _, _) = wal.append(0, &frame).await.expect("append");
        wal.seal_all();
        assert_ne!(uploaded, local);
        let bytes = wal.lanes[0].read_segment(uploaded).expect("segment");
        assert!(store.heartbeat().await.expect("heartbeat"));
        store
            .put_segment("shard-000-tinybird", uploaded, bytes)
            .await
            .expect("upload");
        let frames = wal.replay(0).await.expect("replay");
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].segment, uploaded);

        bucket.fail_puts_under("wal/v1/owners/");
        assert!(store.heartbeat().await.is_err());
        sleep(Duration::from_millis(250)).await;
        assert_eq!(
            store.segment_fence("shard-000-tinybird", uploaded),
            SegmentFence::Hold
        );
        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        let pass = tokio::time::timeout(
            Duration::from_secs(5),
            worker.export_and_mark(&frames, &mut vec![true, false].into()),
        )
        .await
        .expect("the acked frame does not hold the batch")
        .expect("export");
        assert_eq!(pass, ExportPass::Done);
        assert!(imports.try_recv().is_ok(), "the local-only frame is sent");
        assert_eq!(wal.backlog_bytes(), 0);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_held_batch_still_sheds_frames_past_the_max_queue_age() {
        // Otherwise a long object store outage stops the lane draining until its WAL fills.
        let (tinybird, mut imports) = spawn_fake_tinybird().await;
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(store.heartbeat().await.expect("heartbeat"));
        let (queue_dir, mut cfg, wal, frames) =
            uploaded_wal("wal-fence-shed", &tinybird, &store).await;
        cfg.queue_max_age = Duration::from_millis(100);

        bucket.fail_puts_under("wal/v1/owners/");
        assert!(store.heartbeat().await.is_err());
        sleep(Duration::from_millis(250)).await;
        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        let pass = tokio::time::timeout(
            Duration::from_secs(5),
            worker.export_and_mark(&frames, &mut vec![false].into()),
        )
        .await
        .expect("a stale held batch is not waited on")
        .expect("export");
        assert_eq!(pass, ExportPass::Done);
        assert!(
            imports.try_recv().is_err(),
            "the stale frame is shed, not sent"
        );
        assert_eq!(wal.backlog_bytes(), 0);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_resumed_pass_adds_to_the_batch_shed_totals() {
        // A frame shed before the fence must stay in the batch's totals.
        let (tinybird, _imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("wal-shed-totals");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird;
        cfg.queue_max_age = Duration::from_millis(100);
        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        let mut frame = wal_test_frame(0);
        frame.payload = Bytes::from_static(b"{\"x\":1}\n");
        wal.append(0, &frame).await.expect("append");
        wal.append(0, &frame).await.expect("append");
        wal.seal_all();
        let frames = wal.replay(0).await.expect("replay");
        assert_eq!(frames.len(), 2);
        let rows = frames[0].row_count;
        sleep(Duration::from_millis(150)).await;

        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        let mut progress = BatchProgress {
            acked: vec![true, false],
            shed_frames: 1,
            shed_rows: rows,
        };
        let pass = worker
            .export_and_mark(&frames, &mut progress)
            .await
            .expect("export");
        assert_eq!(pass, ExportPass::Done);
        assert_eq!(progress.shed_frames, 2);
        assert_eq!(progress.shed_rows, rows + frames[1].row_count);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn an_export_of_uploaded_frames_waits_for_the_heartbeat_to_land() {
        let (tinybird, mut imports) = spawn_fake_tinybird().await;
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(store.heartbeat().await.expect("heartbeat"));
        let (queue_dir, cfg, wal, frames) = uploaded_wal("wal-fence-hold", &tinybird, &store).await;

        bucket.fail_puts_under("wal/v1/owners/");
        let heartbeats = tokio::spawn(run_owner_heartbeat(
            Arc::clone(&store),
            Duration::from_millis(50),
        ));
        sleep(Duration::from_millis(250)).await;
        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        let export = tokio::spawn(async move {
            let mut acked = BatchProgress::from(vec![false; frames.len()]);
            worker.export_and_mark(&frames, &mut acked).await
        });
        sleep(Duration::from_millis(300)).await;
        assert!(imports.try_recv().is_err(), "nothing is sent while fenced");
        assert!(wal.backlog_bytes() > 0);

        bucket.heal_puts();
        let pass = tokio::time::timeout(Duration::from_secs(5), export)
            .await
            .expect("the export resumes")
            .unwrap()
            .expect("export");
        assert_eq!(pass, ExportPass::Done);
        assert!(
            imports.try_recv().is_ok(),
            "exported once the owner is live"
        );
        assert_eq!(wal.backlog_bytes(), 0);
        heartbeats.abort();

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_fenced_export_resumes_without_resending_acknowledged_posts() {
        // Logs post fine, traces are throttled until the fence stops the pass.
        let throttle_traces = Arc::new(AtomicBool::new(true));
        let (tx, mut imports) = mpsc::unbounded_channel::<String>();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let tinybird = format!("http://{}", listener.local_addr().unwrap());
        let throttle = Arc::clone(&throttle_traces);
        let app = Router::new().route(
            "/v0/events",
            post(move |Query(query): Query<HashMap<String, String>>| {
                let name = query.get("name").cloned().unwrap_or_default();
                let throttled = name == "traces" && throttle.load(Ordering::SeqCst);
                if !throttled {
                    drop(tx.send(name));
                }
                async move {
                    if throttled {
                        StatusCode::SERVICE_UNAVAILABLE
                    } else {
                        StatusCode::OK
                    }
                }
            }),
        );
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store_orphaned_after(&endpoint, Duration::from_millis(400));
        assert!(store.heartbeat().await.expect("heartbeat"));
        let queue_dir = unique_test_dir("wal-fence-resume");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird;
        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        drop(wal.store.set(Arc::clone(&store)));
        let mut seq = 0;
        for datasource in ["logs", "traces"] {
            let mut frame = wal_test_frame(0);
            frame.datasource = datasource.to_owned();
            frame.payload = Bytes::from_static(b"{\"x\":1}\n");
            seq = wal.append(0, &frame).await.expect("append").0;
        }
        wal.seal_all();
        let bytes = wal.lanes[0].read_segment(seq).expect("segment");
        // Opening the WAL can outlast a short test fence; uploads need a fresh heartbeat.
        assert!(store.heartbeat().await.expect("heartbeat"));
        store
            .put_segment("shard-000-tinybird", seq, bytes)
            .await
            .expect("upload");
        let frames = wal.replay(0).await.expect("replay");
        assert_eq!(frames.len(), 2);

        bucket.fail_puts_under("wal/v1/owners/");
        let heartbeats = tokio::spawn(run_owner_heartbeat(
            Arc::clone(&store),
            Duration::from_millis(50),
        ));
        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        let mut acked = BatchProgress::from(vec![false; frames.len()]);
        let pass = tokio::time::timeout(
            Duration::from_secs(5),
            worker.export_and_mark(&frames, &mut acked),
        )
        .await
        .expect("the fence stops the pass")
        .expect("export");
        assert_eq!(pass, ExportPass::Fenced);
        assert_eq!(imports.try_recv().ok().as_deref(), Some("logs"));

        throttle_traces.store(false, Ordering::SeqCst);
        bucket.heal_puts();
        let pass = tokio::time::timeout(
            Duration::from_secs(5),
            worker.export_and_mark(&frames, &mut acked),
        )
        .await
        .expect("the export resumes")
        .expect("export");
        assert_eq!(pass, ExportPass::Done);
        assert_eq!(imports.try_recv().ok().as_deref(), Some("traces"));
        assert!(
            imports.try_recv().is_err(),
            "logs are not sent a second time"
        );
        assert_eq!(wal.backlog_bytes(), 0);
        heartbeats.abort();

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_claimed_owner_leaves_its_uploaded_frames_to_the_claimer() {
        let (tinybird, mut imports) = spawn_fake_tinybird().await;
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store(&endpoint);
        assert!(store.heartbeat().await.expect("heartbeat"));
        let (queue_dir, cfg, wal, frames) =
            uploaded_wal("wal-fence-ceded", &tinybird, &store).await;

        bucket.age(
            &format!("wal/v1/owners/{}", store.owner()),
            chrono::Duration::hours(1),
        );
        let peer = test_wal_store(&endpoint);
        assert!(peer
            .claim(store.owner(), Utc::now())
            .await
            .unwrap()
            .is_some());
        assert!(!store.heartbeat().await.expect("heartbeat"));

        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        assert_eq!(
            worker
                .export_and_mark(&frames, &mut vec![false].into())
                .await
                .expect("export"),
            ExportPass::Done
        );
        sleep(Duration::from_millis(100)).await;
        assert!(
            imports.try_recv().is_err(),
            "the claimer exports them, not us"
        );
        assert_eq!(wal.backlog_bytes(), 0, "the cursor still moves past them");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_stale_recovery_cannot_renew_or_clean_up_after_a_takeover() {
        // A recovery outlives its lease and another task takes the owner over.
        // The stale one must not overwrite the new claim on renewal, must stop,
        // and must not delete the owner's markers out from under the new holder.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let dead = "task-that-died";
        let segment = format!("wal/v1/segments/{dead}/shard-000-tinybird/000000000001.seg");
        let owner_key = format!("wal/v1/owners/{dead}");
        let claim_key = format!("wal/v1/claims/{dead}");
        bucket.put_aged(&owner_key, Vec::new(), chrono::Duration::hours(1));
        bucket.put_aged(&segment, b"frames".to_vec(), chrono::Duration::hours(1));

        let stale = test_wal_store(&endpoint);
        let successor = test_wal_store(&endpoint);
        let stale_claim = stale
            .claim(dead, Utc::now())
            .await
            .unwrap()
            .expect("claimed");
        bucket.age(&claim_key, chrono::Duration::minutes(31));
        let successor_claim = successor
            .claim(dead, Utc::now())
            .await
            .unwrap()
            .expect("an expired claim is taken over");
        let successor_body = bucket.get(&claim_key).unwrap();

        // The stale recovery's work runs until it is told the claim is gone.
        let stopped = stale
            .while_claimed_every(&stale_claim, Duration::from_millis(10), async {
                tokio::time::timeout(Duration::from_secs(3), async {
                    while !stale_claim.is_lost() {
                        sleep(Duration::from_millis(5)).await;
                    }
                })
                .await
                .is_ok()
            })
            .await;
        assert!(stopped, "the renewal reports the takeover to the recovery");
        assert_eq!(
            bucket.get(&claim_key).as_deref(),
            Some(successor_body.as_slice()),
            "the stale renewal did not overwrite the successor's claim"
        );

        assert_eq!(
            stale.release_owner(&stale_claim).await.unwrap(),
            ClaimRelease::Lost
        );
        assert!(
            bucket.get(&owner_key).is_some(),
            "the owner stays discoverable"
        );
        assert!(bucket.get(&segment).is_some());

        // The holder still holds it: its own segment keeps the markers, and once
        // that is recovered it releases the owner.
        assert_eq!(
            successor.release_owner(&successor_claim).await.unwrap(),
            ClaimRelease::SegmentsRemain
        );
        assert!(bucket.get(&owner_key).is_some());
        successor.release_key(&segment).await.unwrap();
        assert_eq!(
            successor.release_owner(&successor_claim).await.unwrap(),
            ClaimRelease::Released
        );
        assert_eq!(bucket.get(&owner_key), None);
        assert_eq!(bucket.get(&claim_key), None);
    }

    #[tokio::test]
    async fn a_release_after_an_unnoticed_takeover_deletes_nothing() {
        // The takeover happens after the last renewal tick: the release-time
        // renewal is the fence that catches it.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let dead = "task-that-died";
        let owner_key = format!("wal/v1/owners/{dead}");
        let claim_key = format!("wal/v1/claims/{dead}");
        bucket.put_aged(&owner_key, Vec::new(), chrono::Duration::hours(1));
        let stale = test_wal_store(&endpoint);
        let successor = test_wal_store(&endpoint);
        let stale_claim = stale
            .claim(dead, Utc::now())
            .await
            .unwrap()
            .expect("claimed");
        bucket.age(&claim_key, chrono::Duration::minutes(31));
        successor
            .claim(dead, Utc::now())
            .await
            .unwrap()
            .expect("an expired claim is taken over");
        let successor_body = bucket.get(&claim_key).unwrap();
        assert!(
            !stale_claim.is_lost(),
            "nothing has told the stale holder yet"
        );

        assert_eq!(
            stale.release_owner(&stale_claim).await.unwrap(),
            ClaimRelease::Lost
        );
        assert!(stale_claim.is_lost());
        assert!(bucket.get(&owner_key).is_some());
        assert_eq!(bucket.get(&claim_key), Some(successor_body));
    }

    #[tokio::test]
    async fn two_takeovers_of_one_expired_claim_have_one_winner() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let first = test_wal_store(&endpoint);
        let second = test_wal_store(&endpoint);
        let abandoned = test_wal_store(&endpoint);
        abandoned
            .claim("owner", Utc::now())
            .await
            .unwrap()
            .expect("claimed");
        bucket.age("wal/v1/claims/owner", chrono::Duration::hours(1));

        let (a, b) = tokio::join!(
            first.claim("owner", Utc::now()),
            second.claim("owner", Utc::now())
        );
        let winners = [a.unwrap(), b.unwrap()]
            .iter()
            .filter(|claim| claim.is_some())
            .count();
        assert_eq!(winners, 1);
    }

    #[tokio::test]
    async fn retire_writes_its_marker_within_budget_while_a_heartbeat_is_stalled() {
        // A heartbeat stuck in flight near the shutdown deadline must not keep the
        // retired marker from landing: that marker is what lets a successor claim
        // the shipped tail at once.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store(&endpoint);
        let owner_key = format!("wal/v1/owners/{}", store.owner());
        let retired_key = format!("wal/v1/retired/{}", store.owner());
        bucket.stall_puts_under(&owner_key);
        let heartbeat = tokio::spawn(run_owner_heartbeat(
            Arc::clone(&store),
            Duration::from_millis(5),
        ));
        wait_for("the heartbeat to be in flight", || {
            bucket.requests().contains(&format!("PUT {owner_key}"))
        })
        .await;

        tokio::time::timeout(
            Duration::from_secs(1),
            store.retire_within(Duration::from_millis(100)),
        )
        .await
        .expect("retire finishes inside the shutdown budget")
        .expect("retire");
        assert!(bucket.get(&retired_key).is_some());
        assert!(
            !bucket.requests().contains(&format!("DELETE {owner_key}")),
            "the owner key is left alone while a heartbeat could still land on it"
        );
        heartbeat.abort();
        drop(heartbeat.await);
        assert!(
            !store.heartbeat().await.expect("heartbeat"),
            "no heartbeat starts after retire"
        );
    }

    #[tokio::test]
    async fn a_dead_task_s_segments_are_claimed_and_re_committed() {
        // What happens when a task dies without draining: its segments are still in
        // the bucket, and the next task to boot claims them, re-commits the frames
        // to its own lanes, and drops the objects.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let dead_owner = "task-that-died";

        // The dead task's segment: two frames, in the lane's own on-disk format.
        let frame = wal_test_frame(64);
        let mut segment = encode_wal_frame(&frame).unwrap();
        segment.extend(encode_wal_frame(&frame).unwrap());
        let long_dead = chrono::Duration::hours(1);
        bucket.put_aged(
            &format!("wal/v1/segments/{dead_owner}/shard-000-tinybird/000000000003.seg"),
            segment,
            long_dead,
        );
        bucket.put_aged(
            &format!("wal/v1/owners/{dead_owner}"),
            Vec::new(),
            long_dead,
        );

        let queue_dir = unique_test_dir("wal-claim-orphans");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        let survivor = store.owner().to_owned();
        wal.recover_orphans(&cfg, &store).await;

        let replayed = wal.replay(0).await.expect("replay");
        assert_eq!(replayed.len(), 2, "both frames are recoverable locally");
        assert_eq!(replayed[0].payload.as_inline().unwrap(), &frame.payload);

        let keys = bucket.keys();
        assert!(
            keys.iter().all(|key| !key.contains(dead_owner)),
            "the dead owner's segments, heartbeat and claim are all cleaned up: {keys:?}"
        );
        assert!(
            keys.iter()
                .any(|key| key.starts_with(&format!("wal/v1/segments/{survivor}/"))),
            "the recovered frames are re-shipped under the survivor before the source is dropped: \
             {keys:?}"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Stage a dead owner with one two-frame segment per sequence on lane
    /// `shard-000-tinybird`, and return the segment keys.
    fn stage_dead_owner(bucket: &fake_s3::FakeS3, owner: &str, seqs: &[u64]) -> Vec<String> {
        let frame = wal_test_frame(64);
        let mut segment = encode_wal_frame(&frame).unwrap();
        segment.extend(encode_wal_frame(&frame).unwrap());
        let long_dead = chrono::Duration::hours(1);
        bucket.put_aged(&format!("wal/v1/owners/{owner}"), Vec::new(), long_dead);
        seqs.iter()
            .map(|seq| {
                let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
                bucket.put_aged(&key, segment.clone(), long_dead);
                key
            })
            .collect()
    }

    #[tokio::test]
    async fn recovery_releases_each_segment_before_fetching_the_next() {
        // Fetching a dead owner's whole backlog before replaying any of it held
        // all of it in memory at once. Each segment must be re-committed,
        // re-shipped and deleted before the next one is read.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let keys = stage_dead_owner(&bucket, "task-that-died", &[3, 4, 5]);

        let queue_dir = unique_test_dir("wal-streamed-recovery");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        let reship_prefix = format!("PUT wal/v1/segments/{}/", store.owner());
        wal.recover_orphans(&cfg, &store).await;

        assert_eq!(wal.replay(0).await.expect("replay").len(), 6);
        let requests = bucket.requests();
        let at = |request: &str| {
            requests
                .iter()
                .position(|seen| seen == request)
                .unwrap_or_else(|| panic!("no {request} in {requests:?}"))
        };
        for (index, key) in keys.iter().enumerate() {
            let fetched = at(&format!("GET {key}"));
            let deleted = at(&format!("DELETE {key}"));
            let reshipped = requests[fetched..deleted]
                .iter()
                .filter(|request| request.starts_with(&reship_prefix))
                .count();
            assert_eq!(
                reshipped, 1,
                "{key} is re-shipped before it is deleted: {requests:?}"
            );
            if let Some(next) = keys.get(index + 1) {
                assert!(
                    deleted < at(&format!("GET {next}")),
                    "{key} is released before {next} is fetched: {requests:?}"
                );
            }
        }
        assert!(
            bucket
                .keys()
                .iter()
                .all(|key| !key.contains("task-that-died")),
            "{:?}",
            bucket.keys()
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_source_that_spans_two_local_segments_re_ships_both() {
        // A segment cap under one frame seals after every append, so the source's
        // two frames land in two local segments and both must ship first.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let keys = stage_dead_owner(&bucket, "task-that-died", &[3]);

        let queue_dir = unique_test_dir("wal-recovery-two-segments");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 16);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        let reship_prefix = format!("PUT wal/v1/segments/{}/", store.owner());
        wal.recover_orphans(&cfg, &store).await;

        assert_eq!(wal.replay(0).await.expect("replay").len(), 2);
        let requests = bucket.requests();
        let deleted = requests
            .iter()
            .position(|request| *request == format!("DELETE {}", keys[0]))
            .unwrap_or_else(|| panic!("the source is released: {requests:?}"));
        let reshipped = requests[..deleted]
            .iter()
            .filter(|request| request.starts_with(&reship_prefix))
            .count();
        assert_eq!(reshipped, 2, "{requests:?}");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn recover_segment_keeps_anomalously_empty_segment_instead_of_deleting_it() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let dead_owner = "task-with-empty-read";
        let owner_key = format!("wal/v1/owners/{dead_owner}");
        let key = format!("wal/v1/segments/{dead_owner}/shard-000-tinybird/000000000003.seg");
        let long_dead = chrono::Duration::hours(1);
        bucket.put_aged(&owner_key, Vec::new(), long_dead);
        bucket.put_aged(&key, b"non-empty-segment-payload".to_vec(), long_dead);
        bucket.empty_gets_under(&key);

        let queue_dir = unique_test_dir("wal-empty-segment-guard");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        wal.recover_orphans(&cfg, &store).await;

        let keys = bucket.keys();
        assert!(
            keys.contains(&key),
            "anomalously empty read of non-empty WAL segment must keep source: {keys:?}"
        );
        assert!(
            keys.contains(&owner_key),
            "owner must remain pinned while an anomalous segment is kept: {keys:?}"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn recover_segment_releases_genuinely_zero_byte_segment() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let dead_owner = "task-with-zero-byte-segment";
        let owner_key = format!("wal/v1/owners/{dead_owner}");
        let key = format!("wal/v1/segments/{dead_owner}/shard-000-tinybird/000000000003.seg");
        let long_dead = chrono::Duration::hours(1);
        bucket.put_aged(&owner_key, Vec::new(), long_dead);
        bucket.put_aged(&key, Vec::new(), long_dead);

        let queue_dir = unique_test_dir("wal-zero-byte-segment-release");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        wal.recover_orphans(&cfg, &store).await;

        let keys = bucket.keys();
        assert!(
            !keys.contains(&key),
            "genuinely 0-byte WAL segment should be released: {keys:?}"
        );
        assert!(
            !keys.contains(&owner_key),
            "dead owner with only a genuinely 0-byte segment should be retired: {keys:?}"
        );
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn full_batch_flushes_immediately_without_waiting_for_batch_max_wait() {
        // Regression test: previously `if !batch_full(...)` disabled the recv arm
        // while keeping the select! loop alive until `batch_max_wait` expired.
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(fake_tinybird_import))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("batch-full-immediate-flush");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_rows = 2;
        cfg.batch_max_wait = Duration::from_secs(2);

        let pipeline = TelemetryPipeline::new(
            cfg,
            Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        )
        .await
        .unwrap();

        let started = Instant::now();
        let request = populated_trace_request();
        pipeline
            .accept_traces("org_fast", &request, &SamplingPolicy::default(), &[])
            .await
            .unwrap();
        pipeline
            .accept_traces("org_fast", &request, &SamplingPolicy::default(), &[])
            .await
            .unwrap();

        let import = tokio::time::timeout(Duration::from_millis(300), rx.recv())
            .await
            .expect("full batch must flush promptly instead of sleeping for 2s batch_max_wait")
            .expect("fake Tinybird channel should stay open");
        assert_eq!(import.datasource, "traces");
        assert!(
            started.elapsed() < Duration::from_millis(300),
            "full batch flush took {:?}",
            started.elapsed()
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn backoff_duration_applies_equal_jitter_within_bounds() {
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..32 {
            let d = backoff_duration(2);
            // attempt=2 -> base_ms = 250 * 4 = 1000 -> equal jitter in [500ms, 1000ms]
            assert!(d >= Duration::from_millis(500), "got {d:?}");
            assert!(d <= Duration::from_millis(1000), "got {d:?}");
            seen.insert(d);
        }
        assert!(seen.len() > 1, "expected jittered backoff values, got {seen:?}");
    }

    #[tokio::test]
    async fn segments_left_on_disk_by_the_last_boot_are_shipped_at_recovery() {
        // A boot opens a fresh segment above the ones it found, and the shipper
        // only hears about segments sealed after it attaches.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let queue_dir = unique_test_dir("wal-leftover-segments");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let leftover = {
            let wal = ShardedWal::open(&cfg).expect("open WAL");
            wal.append(0, &wal_test_frame(64)).await.expect("append").0
        };

        let wal = ShardedWal::open(&cfg).expect("reopen WAL");
        let store = test_wal_store(&endpoint);
        wal.recover_orphans(&cfg, &store).await;

        let shipped = format!(
            "wal/v1/segments/{}/shard-000-tinybird/{leftover:012}.seg",
            store.owner()
        );
        assert!(bucket.get(&shipped).is_some(), "{:?}", bucket.keys());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn a_segment_that_fails_to_re_ship_keeps_its_source() {
        // Deleting the source after a failed re-ship left the frames only on this
        // task's disk, which is exactly what the durability tier rules out.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let keys = stage_dead_owner(&bucket, "task-that-died", &[3, 4]);

        let queue_dir = unique_test_dir("wal-reship-fails");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        bucket.fail_puts_under(&format!("wal/v1/segments/{}/", store.owner()));
        wal.recover_orphans(&cfg, &store).await;

        assert_eq!(
            wal.replay(0).await.expect("replay").len(),
            2,
            "the frames are still committed locally"
        );
        let remaining = bucket.keys();
        assert!(remaining.contains(&keys[0]), "{remaining:?}");
        assert!(remaining.contains(&keys[1]), "{remaining:?}");
        assert!(
            !bucket.requests().contains(&format!("GET {}", keys[1])),
            "recovery of the owner stops at the first failed re-ship"
        );
        assert!(
            remaining.contains(&"wal/v1/owners/task-that-died".to_owned()),
            "the owner stays discoverable for a later retry: {remaining:?}"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn only_one_task_can_claim_an_owner() {
        // Two tasks booting into the same bucket at once must not both replay the
        // same segments. The conditional PUT is what makes that exclusive.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        bucket.put_aged(
            "wal/v1/owners/task-that-died",
            Vec::new(),
            chrono::Duration::hours(1),
        );

        let first = test_wal_store(&endpoint);
        let second = test_wal_store(&endpoint);
        let now = Utc::now();

        assert!(
            first.claim("task-that-died", now).await.unwrap().is_some(),
            "the first claimant wins"
        );
        assert!(
            second.claim("task-that-died", now).await.unwrap().is_none(),
            "the second is told someone else has it"
        );
    }

    #[tokio::test]
    async fn a_heartbeat_lands_and_makes_its_owner_claimable_once_stale() {
        // The heartbeat is an EMPTY PUT, the one request shape the fake used to
        // accept and S3 refused. Without it no owner object exists, so a dead
        // task is never seen as stale and nothing it shipped is ever recovered.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat PUT succeeds");

        let owner_key = format!("wal/v1/owners/{}", store.owner());
        assert!(bucket.get(&owner_key).is_some(), "heartbeat object exists");

        let successor = test_wal_store(&endpoint);
        let later = Utc::now() + chrono::Duration::hours(1);
        assert_eq!(
            successor.stale_owners(later).await.unwrap(),
            vec![store.owner().to_owned()],
            "a heartbeat that stops refreshing is found as a stale owner"
        );
    }

    #[tokio::test]
    async fn a_clean_drain_ships_nothing_but_an_unexported_tail_still_ships() {
        // The shutdown seal leaves the cursor parked at the end of a segment it
        // fully exported; shipping that one only buys duplicates on recovery.
        let queue_dir = unique_test_dir("wal-clean-drain");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        wal.attach_object_store(&test_wal_store(&endpoint));
        let frame = wal_test_frame(200);

        let (seq, _, end) = wal.append(0, &frame).await.expect("append");
        wal.mark_exported(0, SegmentCursor { seq, offset: end }, end)
            .await
            .expect("mark_exported");
        assert_eq!(
            wal.flush_to_object_store().await,
            0,
            "a drained lane owes nothing"
        );

        let (_, _, tail) = wal.append(0, &frame).await.expect("append tail");
        assert_eq!(
            wal.flush_to_object_store().await,
            tail,
            "the unexported tail ships"
        );
        sleep(Duration::from_millis(100)).await;
        let segments: Vec<_> = bucket
            .keys()
            .into_iter()
            .filter(|key| key.contains("/segments/"))
            .collect();
        assert_eq!(
            segments.len(),
            1,
            "only the tail is in the bucket: {segments:?}"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn segments_shipped_at_shutdown_are_claimed_by_the_next_boot() {
        // Retiring used to only delete the heartbeat, which left the owner
        // invisible to recovery and its shutdown segments stranded in the bucket.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let frame = wal_test_frame(64);

        let old_dir = unique_test_dir("wal-retired-owner");
        std::fs::create_dir_all(&old_dir).unwrap();
        let old_cfg = segmented_cfg(old_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let old_wal = ShardedWal::open(&old_cfg).expect("open WAL");
        // No shipper attached, so its async upload cannot race the cleanup.
        let old_store = test_wal_store(&endpoint);
        old_store.heartbeat().await.expect("heartbeat");
        old_wal.append(0, &frame).await.expect("append");
        assert!(
            old_wal.flush_segments_to(&old_store).await > 0,
            "the undrained tail ships"
        );
        old_store.retire().await.expect("retire");
        let retired = old_store.owner().to_owned();

        // Booting right away: no staleness window to wait out.
        let new_dir = unique_test_dir("wal-retired-successor");
        std::fs::create_dir_all(&new_dir).unwrap();
        let new_cfg = segmented_cfg(new_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let new_wal = ShardedWal::open(&new_cfg).expect("open WAL");
        new_wal
            .recover_orphans(&new_cfg, &test_wal_store(&endpoint))
            .await;

        let replayed = new_wal.replay(0).await.expect("replay");
        assert_eq!(replayed.len(), 1, "the shipped frame is recovered");
        let keys = bucket.keys();
        assert!(
            keys.iter().all(|key| !key.contains(&retired)),
            "the retired owner's segments and markers are cleaned up: {keys:?}"
        );

        drop(std::fs::remove_dir_all(old_dir));
        drop(std::fs::remove_dir_all(new_dir));
    }

    #[tokio::test]
    async fn an_owner_with_unrecovered_segments_stays_claimable() {
        // Releasing the owner after a partial recovery dropped its last discovery
        // path, so the segments it still held were never retried.
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let frame = wal_test_frame(64);

        let old_dir = unique_test_dir("wal-partial-owner");
        std::fs::create_dir_all(&old_dir).unwrap();
        let old_cfg = segmented_cfg(old_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let old_wal = ShardedWal::open(&old_cfg).expect("open WAL");
        let old_store = test_wal_store(&endpoint);
        old_store.heartbeat().await.expect("heartbeat");
        old_wal.append(0, &frame).await.expect("append");
        assert!(old_wal.flush_segments_to(&old_store).await > 0);
        // A lane this binary cannot place, so recovery has to leave it behind.
        old_store
            .put_segment("shard-000-unknown", 0, b"unplaceable".to_vec())
            .await
            .expect("put unknown-lane segment");
        old_store.retire().await.expect("retire");
        let retired = old_store.owner().to_owned();

        let new_dir = unique_test_dir("wal-partial-successor");
        std::fs::create_dir_all(&new_dir).unwrap();
        let new_cfg = segmented_cfg(new_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        let new_wal = ShardedWal::open(&new_cfg).expect("open WAL");
        new_wal
            .recover_orphans(&new_cfg, &test_wal_store(&endpoint))
            .await;

        assert_eq!(new_wal.replay(0).await.expect("replay").len(), 1);
        let keys = bucket.keys();
        assert!(
            keys.iter()
                .any(|key| key.ends_with(&format!("/retired/{retired}"))),
            "the retired marker survives while a segment is left: {keys:?}"
        );

        drop(std::fs::remove_dir_all(old_dir));
        drop(std::fs::remove_dir_all(new_dir));
    }

    #[tokio::test]
    async fn flush_segments_to_skips_confirmed_and_uploads_newest_first() {
        let queue_dir = unique_test_dir("wal-flush-order");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        assert!(store.heartbeat().await.expect("heartbeat"));
        let owner = store.owner().to_owned();

        let frame = wal_test_frame(200);
        for _ in 0..6 {
            wal.append(0, &frame).await.expect("append");
        }
        // Pre-confirm segment 0 as already uploaded so flush_segments_to skips it.
        let seg0_bytes = wal.lanes[0].read_segment(0).expect("seg 0");
        store
            .put_segment("shard-000-tinybird", 0, seg0_bytes)
            .await
            .expect("pre-upload seg 0");
        assert!(store.is_confirmed_uploaded("shard-000-tinybird", 0));

        // Hold each segment PUT long enough that the first concurrent wave (4 segments:
        // 5,4,3,2) is cleanly admitted before the remaining older segment (1).
        bucket.slow_puts_under("wal/v1/segments/", Duration::from_millis(200));
        let shipped = wal.flush_segments_to(&store).await;
        assert!(shipped > 0);

        let key = |seq: u64| format!("wal/v1/segments/{owner}/shard-000-tinybird/{seq:012}.seg");
        let requests = bucket.requests();
        let seg0_puts = requests
            .iter()
            .filter(|req| **req == format!("PUT {}", key(0)))
            .count();
        assert_eq!(seg0_puts, 1, "confirmed segment 0 must not be re-uploaded");
        for seq in 1..=5 {
            assert!(bucket.get(&key(seq)).is_some(), "segment {seq} shipped");
        }
        let flush_seg_order: Vec<u64> = requests
            .iter()
            .filter_map(|req| (1..=5).find(|seq| *req == format!("PUT {}", key(*seq))))
            .collect();
        assert_eq!(flush_seg_order.len(), 5);
        assert!(
            flush_seg_order[..4].contains(&5),
            "active tail segment 5 must be admitted in the first concurrent wave: {flush_seg_order:?}"
        );
        assert_eq!(
            flush_seg_order[4], 1,
            "oldest segment 1 must be admitted after the newest-first first wave: {flush_seg_order:?}"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn replay_with_corrupt_tail_drains_cleanly_and_reclaims_segment() {
        let (tinybird, mut imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("wal-replay-corrupt-tail");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird;
        cfg.batch_max_wait = Duration::from_millis(10);

        // Write one valid frame, close WAL, then append corrupt trailing bytes.
        {
            let wal = ShardedWal::open(&cfg).expect("open WAL");
            let mut frame = wal_test_frame(0);
            frame.payload = Bytes::from_static(b"{\"x\":1}\n");
            wal.append(0, &frame).await.expect("append");
        }
        let seg0 = segment_path(&lane_dir(&queue_dir), 0);
        OpenOptions::new()
            .append(true)
            .open(&seg0)
            .expect("open seg0")
            .write_all(b"corrupt-tail-data")
            .expect("append corrupt tail");

        let pipeline = TelemetryPipeline::new(cfg, Client::new())
            .await
            .expect("pipeline");
        let imported = tokio::time::timeout(Duration::from_secs(5), imports.recv())
            .await
            .expect("export valid frame")
            .expect("channel open");
        assert_eq!(imported.datasource, "traces");

        assert_eq!(
            pipeline.drain_wal(Duration::from_secs(5)).await,
            0,
            "corrupt tail must not leave permanent WAL backlog"
        );
        assert_eq!(pipeline.wal_backlog_bytes(), 0);
        assert!(
            !seg0.exists(),
            "segment with corrupt tail must be deleted after its valid prefix exports"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn replay_with_all_corrupt_segment_advances_cursor_and_reclaims() {
        let (tinybird, _imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("wal-replay-all-corrupt");
        let dir = lane_dir(&queue_dir);
        std::fs::create_dir_all(&dir).unwrap();
        let seg0 = segment_path(&dir, 0);
        std::fs::write(&seg0, b"not-a-valid-wal-segment").expect("write corrupt seg");

        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird;
        let pipeline = TelemetryPipeline::new(cfg, Client::new())
            .await
            .expect("pipeline");

        assert_eq!(pipeline.wal_backlog_bytes(), 0);
        assert_eq!(
            pipeline.drain_wal(Duration::from_millis(50)).await,
            0,
            "drain_wal must complete immediately when segment has no valid frames"
        );
        assert!(
            !seg0.exists(),
            "all-corrupt segment must be reclaimed during replay"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn recover_orphans_stops_at_local_wal_disk_cap() {
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let keys = stage_dead_owner(&bucket, "task-that-died", &[1, 2, 3, 4, 5]);

        let queue_dir = unique_test_dir("wal-recovery-disk-cap");
        std::fs::create_dir_all(&queue_dir).unwrap();
        // Small cap (~400 bytes) so recovery stops after 1-2 segments instead of filling disk.
        let cfg = segmented_cfg(queue_dir.clone(), 400, WAL_SEGMENT_MAX_BYTES);
        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        wal.recover_orphans(&cfg, &store).await;

        let remaining_source: Vec<_> = keys
            .iter()
            .filter(|key| bucket.get(key).is_some())
            .collect();
        assert!(
            !remaining_source.is_empty(),
            "recovery must stop once local WAL hits queue_max_bytes"
        );
        assert!(
            remaining_source.len() < keys.len(),
            "recovery should recover at least one segment before hitting the cap"
        );
        assert!(
            bucket.get("wal/v1/owners/task-that-died").is_some(),
            "owner stays claimable while unrecovered segments remain"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn shipper_does_not_retry_non_retryable_put_error() {
        let queue_dir = unique_test_dir("wal-ship-no-retry-4xx");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        bucket.reject_puts_under("wal/v1/segments/");

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat");
        let owner = store.owner().to_owned();
        let (events, receiver) = mpsc::channel(8);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_segment_shipper(
            wal.lanes.clone(),
            store,
            receiver,
            shutdown_rx,
        ));

        let frame = wal_test_frame(200);
        let (seg_a, _, _) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");
        events
            .send(SegmentEvent::Sealed {
                lane: 0,
                seq: seg_a,
            })
            .await
            .unwrap();

        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");
        wait_for("first rejected PUT", || {
            bucket.requests().contains(&format!("PUT {key}"))
        })
        .await;
        sleep(Duration::from_millis(800)).await;
        let put_count = bucket
            .requests()
            .iter()
            .filter(|req| **req == format!("PUT {key}"))
            .count();
        assert_eq!(put_count, 1, "403 is non-retryable and must not be retried");

        drop(shutdown_tx.send(true));
        handle.await.unwrap();
        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn shipper_deletes_segment_exported_during_put_and_retries_delete() {
        let queue_dir = unique_test_dir("wal-ship-export-race-delete-retry");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 240);
        let (endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        bucket.slow_puts_under("wal/v1/segments/", Duration::from_millis(250));
        // Fail the first DELETE with 500 so delete_segment_with_retry retries and succeeds.
        bucket.fail_next_deletes(1);

        let wal = ShardedWal::open(&cfg).expect("open WAL");
        let store = test_wal_store(&endpoint);
        store.heartbeat().await.expect("heartbeat");
        let owner = store.owner().to_owned();

        let frame = wal_test_frame(200);
        let (seg_a, _, end_a) = wal.append(0, &frame).await.expect("append a");
        wal.append(0, &frame).await.expect("append b");
        let key = format!("wal/v1/segments/{owner}/shard-000-tinybird/{seg_a:012}.seg");

        let export_mid_put = async {
            wait_for("ship PUT in flight", || {
                bucket.requests().contains(&format!("PUT {key}"))
            })
            .await;
            wal.mark_exported(
                0,
                SegmentCursor {
                    seq: seg_a,
                    offset: end_a,
                },
                end_a,
            )
            .await
            .expect("mark_exported");
        };
        let (outcome, ()) = tokio::join!(
            ship_sealed_segment(&wal.lanes[0], &store, seg_a),
            export_mid_put
        );
        assert_eq!(outcome, ShipOutcome::Done);
        assert_eq!(
            bucket.get(&key),
            None,
            "segment exported mid-PUT must be deleted even after a transient 500 DELETE"
        );
        let deletes = bucket
            .requests()
            .iter()
            .filter(|req| **req == format!("DELETE {key}"))
            .count();
        assert_eq!(deletes, 2, "one failed DELETE followed by one retry");

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn ship_retry_delay_applies_bounded_exponential_jitter() {
        for _ in 0..16 {
            let d1 = ship_retry_delay(1);
            assert!(d1 >= Duration::from_millis(250) && d1 <= Duration::from_millis(500));
            let d2 = ship_retry_delay(2);
            assert!(d2 >= Duration::from_millis(500) && d2 <= Duration::from_millis(1000));
            let d_max = ship_retry_delay(10);
            assert!(
                d_max >= Duration::from_millis(2000) && d_max <= SEGMENT_SHIP_RETRY_MAX
            );
        }
    }

    #[tokio::test]
    async fn flush_wal_to_object_store_stops_background_workers_before_retire() {
        let (tinybird, _imports) = spawn_fake_tinybird().await;
        let (endpoint, _bucket) = fake_s3::spawn("maple-wal-test").await;
        let queue_dir = unique_test_dir("wal-shutdown-stops-workers");
        let mut cfg = test_cfg();
        cfg.endpoint = tinybird;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;

        let store = test_wal_store(&endpoint);
        let pipeline = TelemetryPipeline::new_with_object_store(
            cfg,
            Client::new(),
            None,
            true,
            Some(Arc::clone(&store)),
        )
        .await
        .expect("pipeline");

        assert!(!pipeline.inner.worker_handles.lock().await.is_empty());
        assert!(!pipeline.inner.wal.shipper_handles.lock().unwrap().is_empty());

        pipeline.flush_wal_to_object_store().await;

        assert!(*pipeline.inner.wal.shutdown.borrow());
        assert!(pipeline.inner.worker_handles.lock().await.is_empty());
        assert!(pipeline.inner.wal.shipper_handles.lock().unwrap().is_empty());
        assert!(store.is_retired());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    /// Cross-language contract with the Prometheus scraper (apps/scraper).
    ///
    /// The scraper converts scraped exposition text into OTLP/JSON
    /// (`convertFamiliesToOtlp` in lib/prometheus-otlp, with the scraper's
    /// `otlpContext`) and POSTs it to this gateway's `/v1/metrics` with the
    /// org's public ingest key, so scraped metrics are billed and
    /// warehouse-routed like customer traffic. The fixture below is pinned on
    /// the TS side in apps/scraper/src/Scraper.test.ts ("gateway contract
    /// fixture"). If either side changes shape, both tests must be updated
    /// together.
    mod scraper_contract {
        use super::*;

        const SCRAPER_FIXTURE: &str =
            include_str!("../../scraper/src/__fixtures__/otlp-export.json");

        fn rows_by_datasource(frames: Vec<EncodedFrame>) -> BTreeMap<String, Vec<Value>> {
            frames
                .into_iter()
                .map(|frame| {
                    let payload = std::str::from_utf8(&frame.payload)
                        .unwrap()
                        .trim()
                        .to_owned();
                    let rows = payload
                        .lines()
                        .map(|line| serde_json::from_str(line).unwrap())
                        .collect();
                    (frame.datasource, rows)
                })
                .collect()
        }

        /// Integer points sent over OTLP/JSON, as a number or a decimal string,
        /// must reach the row as that value. They used to land as 0.
        #[test]
        fn otlp_json_int_points_encode_their_value() {
            let mut json: Value = serde_json::from_str(
                r#"{"resourceMetrics":[{"resource":{"attributes":[{"key":"maple_org_id","value":{"stringValue":"org_1"}}]},"scopeMetrics":[{"metrics":[{"name":"probe.gauge","gauge":{"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":42},{"timeUnixNano":"1753660000000000001","asInt":"43"}]}},{"name":"probe.sum","sum":{"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1753660000000000000","asInt":44},{"timeUnixNano":"1753660000000000001","asInt":"45"}]}}]}]}]}"#,
            )
            .unwrap();
            crate::otlp_json::normalize(&mut json, "resourceMetrics");
            let request: ExportMetricsServiceRequest = serde_json::from_value(json).unwrap();

            let (frames, _) = encode_metrics(&test_cfg().datasources, "org_1", &request).unwrap();
            let rows = rows_by_datasource(frames);
            let values = |datasource: &str| {
                rows[datasource]
                    .iter()
                    .map(|row| row["value"].clone())
                    .collect::<Vec<_>>()
            };
            assert_eq!(values("metrics_gauge"), vec![json!(42.0), json!(43.0)]);
            assert_eq!(values("metrics_sum"), vec![json!(44.0), json!(45.0)]);
        }

        #[test]
        fn scraper_otlp_json_decodes_with_gateway_serde_and_encodes_to_rows() {
            // The deserialization itself is half the contract: it pins string
            // `timeUnixNano`, numeric histogram `count`/`bucketCounts`,
            // flattened oneofs, and camelCase keys.
            let mut request: ExportMetricsServiceRequest = serde_json::from_str(SCRAPER_FIXTURE)
                .expect("scraper OTLP JSON must deserialize with the gateway's serde types");

            // Org attribution is injected by the request handler
            // (`enrich_metrics_request` in main.rs, binary-side) from the
            // resolved ingest key — mirror that here so the row assertions
            // match what production emits.
            for resource_metric in &mut request.resource_metrics {
                let resource = resource_metric
                    .resource
                    .get_or_insert_with(Resource::default);
                resource.attributes.push(KeyValue {
                    key: "maple_org_id".to_owned(),
                    key_strindex: 0,
                    value: Some(AnyValue {
                        value: Some(any_value::Value::StringValue("org_scraper".to_owned())),
                    }),
                });
            }

            let (frames, _) =
                encode_metrics(&test_cfg().datasources, "org_scraper", &request).unwrap();
            let rows = rows_by_datasource(frames);

            // Counter + summary `_sum`/`_count` land in metrics_sum.
            let sums = &rows["metrics_sum"];
            assert_eq!(sums.len(), 3, "expected counter + summary sum/count rows");
            let counter = sums
                .iter()
                .find(|row| row["metric_name"] == "http_requests_total")
                .expect("counter row");
            assert_eq!(counter["value"], 100.0);
            assert_eq!(counter["is_monotonic"], true);
            assert_eq!(counter["aggregation_temporality"], 2);
            assert_eq!(counter["service_name"], "node");
            assert_eq!(counter["metric_attributes"]["code"], "200");
            assert_eq!(counter["metric_attributes"]["job"], "node");
            assert_eq!(counter["metric_attributes"]["env"], "prod");
            // scrapeTimeMs 1750000000000 in the fixture context.
            assert_eq!(counter["timestamp"], "2025-06-15 15:06:40.000000000");
            assert_eq!(counter["start_timestamp"], "1970-01-01 00:00:00.000000000");
            // org attribution comes from the gateway, never the scraper.
            assert_eq!(
                counter["resource_attributes"]["maple_org_id"],
                "org_scraper"
            );
            assert_eq!(
                counter["resource_attributes"]["maple_scrape_target_id"],
                "11111111-1111-4111-8111-111111111111"
            );
            let summary_count = sums
                .iter()
                .find(|row| row["metric_name"] == "rpc_count")
                .expect("summary count row");
            assert_eq!(summary_count["is_monotonic"], true);
            let summary_sum = sums
                .iter()
                .find(|row| row["metric_name"] == "rpc_sum")
                .expect("summary sum row");
            assert_eq!(summary_sum["is_monotonic"], false);

            // Gauge + summary quantile land in metrics_gauge.
            let gauges = &rows["metrics_gauge"];
            assert_eq!(gauges.len(), 2, "expected up + quantile gauge rows");
            let quantile = gauges
                .iter()
                .find(|row| row["metric_name"] == "rpc")
                .expect("quantile gauge row");
            assert_eq!(quantile["metric_attributes"]["quantile"], "0.5");

            // De-cumulated histogram lands in metrics_histogram.
            let histograms = &rows["metrics_histogram"];
            assert_eq!(histograms.len(), 1);
            let histogram = &histograms[0];
            assert_eq!(histogram["metric_name"], "lat");
            assert_eq!(histogram["count"], 10);
            assert_eq!(histogram["sum"], 42.5);
            assert_eq!(histogram["bucket_counts"], serde_json::json!([1, 9]));
            assert_eq!(histogram["explicit_bounds"], serde_json::json!([0.1]));
        }
    }
    /// Rows carry `retention_days`, a frame holds one period and an export batch one.
    mod retention_stamps {
        use super::*;
        use opentelemetry_proto::tonic::logs::v1::{ResourceLogs, ScopeLogs};
        use std::collections::BTreeSet;

        const OWN_SOURCE: &str = "src_own";
        const SHORT_SOURCE: &str = "src_short";
        const LONG_SOURCE: &str = "src_long";

        /// A default-key request's periods: its own source keeps 30 days, and the
        /// two integration sources it may name keep 7 and 90.
        fn named() -> Vec<(String, u16)> {
            vec![(SHORT_SOURCE.to_owned(), 7), (LONG_SOURCE.to_owned(), 90)]
        }

        fn log(body: &str) -> LogRecord {
            LogRecord {
                time_unix_nano: 1_700_000_001_000_000_000,
                body: Some(AnyValue {
                    value: Some(any_value::Value::StringValue(body.to_owned())),
                }),
                ..Default::default()
            }
        }

        fn resource_logs(source_id: &str, bodies: &[&str]) -> ResourceLogs {
            ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![
                        string_kv("service.name", "api"),
                        string_kv(SOURCE_ID_ATTRIBUTE, source_id),
                    ],
                    dropped_attributes_count: 0,
                    entity_refs: Vec::new(),
                }),
                scope_logs: vec![ScopeLogs {
                    scope: None,
                    log_records: bodies.iter().map(|body| log(body)).collect(),
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }
        }

        fn rows(payload: &[u8]) -> Vec<Value> {
            payload
                .split(|byte| *byte == b'\n')
                .filter(|line| !line.is_empty())
                .map(|line| serde_json::from_slice(line).expect("each line is a row"))
                .collect()
        }

        /// Every piece of `plan`, encoded as a request's are: (stamp, body) per row,
        /// each frame checked against the stamp it is queued under.
        fn encoded_logs(request: &ExportLogsServiceRequest, plan: &RowPlan) -> Vec<Vec<(u64, String)>> {
            let source = RowSource::Logs(request);
            plan.pieces
                .iter()
                .map(|piece| {
                    let encoded = source.encode(&DatasourceNames::defaults(), "org", plan, piece);
                    let (frames, _) = within_estimate(&piece.estimate, encoded).expect("encode");
                    frames
                        .iter()
                        .flat_map(|frame| {
                            assert_eq!(frame.retention_days, Some(piece.retention_days));
                            rows(&frame.payload)
                        })
                        .map(|row| {
                            let stamp = row["retention_days"].as_u64().expect("a stamp");
                            (stamp, row["body"].as_str().unwrap_or_default().to_owned())
                        })
                        .collect()
                })
                .collect()
        }

        fn stamps_of(frames: &[EncodedFrame]) -> BTreeSet<(String, Option<u16>, Option<u64>)> {
            frames
                .iter()
                .flat_map(|frame| {
                    rows(&frame.payload).into_iter().map(|row| {
                        (
                            frame.datasource.clone(),
                            frame.retention_days,
                            row["retention_days"].as_u64(),
                        )
                    })
                })
                .collect()
        }

        fn every_datasource(stamp: u16) -> BTreeSet<(String, Option<u16>, Option<u64>)> {
            [
                "traces",
                "logs",
                "metrics_gauge",
                "metrics_sum",
                "metrics_histogram",
                "metrics_exponential_histogram",
            ]
            .into_iter()
            .map(|datasource| (datasource.to_owned(), Some(stamp), Some(u64::from(stamp))))
            .collect()
        }

        fn encode_all(source: RowSource<'_>, plan: &RowPlan) -> Vec<EncodedFrame> {
            plan.pieces
                .iter()
                .flat_map(|piece| {
                    let encoded = source.encode(&DatasourceNames::defaults(), "org", plan, piece);
                    within_estimate(&piece.estimate, encoded).expect("encode").0
                })
                .collect()
        }

        #[test]
        fn every_otlp_row_is_stamped_with_the_period_resolved_for_its_source() {
            let traces = populated_trace_request();
            let logs = populated_log_request();
            let metrics = one_of_each_metric_request();
            let policy = SamplingPolicy::default();
            let sources = [
                RowSource::Traces {
                    request: &traces,
                    policy: &policy,
                    mappings: &[],
                },
                RowSource::Logs(&logs),
                RowSource::Metrics(&metrics),
            ];
            // The longest and the shortest stamp: the row estimate covers both.
            for stamp in [800_u16, 3] {
                let mut written = BTreeSet::new();
                for source in sources {
                    let plan = source.plan_stamped("org", u64::MAX, SourceStamps::uniform(stamp));
                    written.extend(stamps_of(&encode_all(source, &plan)));
                }
                assert_eq!(written, every_datasource(stamp));
            }
        }

        #[test]
        fn a_request_with_no_policy_resolved_is_stamped_with_its_signals_default() {
            let traces = populated_trace_request();
            let logs = populated_log_request();
            let metrics = one_of_each_metric_request();
            let policy = SamplingPolicy::default();
            let stamps = |source: RowSource<'_>| -> BTreeSet<Option<u64>> {
                let frames = encode_all(source, &source.plan("org", u64::MAX));
                stamps_of(&frames).into_iter().map(|row| row.2).collect()
            };
            let traces = RowSource::Traces {
                request: &traces,
                policy: &policy,
                mappings: &[],
            };
            assert_eq!(stamps(traces), BTreeSet::from([Some(30)]));
            assert_eq!(stamps(RowSource::Logs(&logs)), BTreeSet::from([Some(30)]));
            assert_eq!(stamps(RowSource::Metrics(&metrics)), BTreeSet::from([Some(90)]));
        }

        #[test]
        fn a_request_naming_several_sources_is_planned_as_a_piece_per_period() {
            let request = ExportLogsServiceRequest {
                resource_logs: vec![
                    resource_logs(SHORT_SOURCE, &["a", "b"]),
                    resource_logs(OWN_SOURCE, &["c"]),
                    // Stores nothing, so it starts no piece of its own.
                    resource_logs(LONG_SOURCE, &[]),
                    resource_logs(SHORT_SOURCE, &["d"]),
                    resource_logs("src_unverified", &["e"]),
                    resource_logs(LONG_SOURCE, &["f"]),
                ],
            };
            let named = named();
            let plan = RowSource::Logs(&request).plan_stamped(
                "org",
                u64::MAX,
                SourceStamps::new(30, &named),
            );
            let row = |stamp: u64, body: &str| (stamp, body.to_owned());
            assert_eq!(
                encoded_logs(&request, &plan),
                vec![
                    vec![row(7, "a"), row(7, "b")],
                    vec![row(30, "c")],
                    vec![row(7, "d")],
                    // A source the request names but the org does not own keeps its key's period.
                    vec![row(30, "e")],
                    vec![row(90, "f")],
                ]
            );
        }

        #[test]
        fn pieces_split_by_size_keep_the_period_of_their_resource() {
            let request = ExportLogsServiceRequest {
                resource_logs: vec![
                    resource_logs(SHORT_SOURCE, &["a", "b", "c"]),
                    resource_logs(LONG_SOURCE, &["d", "e"]),
                ],
            };
            let named = named();
            // A piece of one byte: every row is a piece of its own.
            let plan = RowSource::Logs(&request).plan_stamped("org", 1, SourceStamps::new(30, &named));
            let stamps: Vec<Vec<u64>> = encoded_logs(&request, &plan)
                .into_iter()
                .map(|piece| piece.into_iter().map(|(stamp, _)| stamp).collect())
                .collect();
            assert_eq!(stamps, vec![vec![7], vec![7], vec![7], vec![90], vec![90]]);
        }

        #[test]
        fn a_sender_cannot_set_the_period_its_rows_are_stored_for() {
            let mut logs = populated_log_request();
            let resource = &mut logs.resource_logs[0];
            resource
                .resource
                .get_or_insert_with(Resource::default)
                .attributes
                .push(string_kv("retention_days", "800"));
            let record = &mut resource.scope_logs[0].log_records[0];
            record.attributes.push(string_kv("retention_days", "800"));
            let source = RowSource::Logs(&logs);
            let frames = encode_all(source, &source.plan_stamped("org", u64::MAX, SourceStamps::uniform(7)));
            let row = &rows(&frames[0].payload)[0];
            assert_eq!(row["retention_days"], 7);
            // What the sender sent under that name stays an attribute, nothing more.
            assert_eq!(row["resource_attributes"]["retention_days"], "800");
            assert_eq!(row["log_attributes"]["retention_days"], "800");

            let mut traces = populated_trace_request();
            let span = &mut traces.resource_spans[0].scope_spans[0].spans[0];
            span.attributes.push(string_kv("retention_days", "800"));
            let policy = SamplingPolicy::default();
            let source = RowSource::Traces {
                request: &traces,
                policy: &policy,
                mappings: &[],
            };
            let frames = encode_all(source, &source.plan_stamped("org", u64::MAX, SourceStamps::uniform(7)));
            let row = &rows(&frames[0].payload)[0];
            assert_eq!(row["retention_days"], 7);
            assert_eq!(row["span_attributes"]["retention_days"], "800");
        }

        /// The populated trace request under `source_id`, a sender's own
        /// `events_retention_days` on its resource and span.
        fn trace_resource(source_id: &str) -> ResourceSpans {
            let mut resource_spans = populated_trace_request().resource_spans.remove(0);
            let resource = resource_spans.resource.get_or_insert_with(Resource::default);
            resource.attributes.extend([
                string_kv(SOURCE_ID_ATTRIBUTE, source_id),
                string_kv("events_retention_days", "800"),
            ]);
            resource_spans.scope_spans[0].spans[0]
                .attributes
                .push(string_kv("events_retention_days", "800"));
            resource_spans
        }

        #[test]
        fn trace_rows_carry_their_sources_events_period_whatever_the_sender_sent() {
            let request = ExportTraceServiceRequest {
                resource_spans: vec![trace_resource(SHORT_SOURCE), trace_resource("src_unnamed")],
            };
            let policy = SamplingPolicy::default();
            let source = RowSource::Traces {
                request: &request,
                policy: &policy,
                mappings: &[],
            };
            // The short source keeps events 30 days; any other resource the key's own 365.
            let events = EventsStamps::new(365, vec![(SHORT_SOURCE.to_owned(), 30)]);
            let plan = source
                .plan_stamped("org", u64::MAX, SourceStamps::uniform(7))
                .with_events(events);
            let stamps: Vec<(String, u64, u64)> = encode_all(source, &plan)
                .iter()
                .flat_map(|frame| rows(&frame.payload))
                .map(|row| {
                    (
                        row["resource_attributes"][SOURCE_ID_ATTRIBUTE]
                            .as_str()
                            .expect("a source")
                            .to_owned(),
                        row["events_retention_days"].as_u64().expect("an events stamp"),
                        row["retention_days"].as_u64().expect("a stamp"),
                    )
                })
                .collect();
            assert_eq!(
                stamps,
                vec![
                    (SHORT_SOURCE.to_owned(), 30, 7),
                    ("src_unnamed".to_owned(), 365, 7),
                ]
            );
        }

        #[test]
        fn trace_rows_planned_without_events_keep_the_events_default() {
            let request = populated_trace_request();
            let policy = SamplingPolicy::default();
            let source = RowSource::Traces {
                request: &request,
                policy: &policy,
                mappings: &[],
            };
            let frames = encode_all(source, &source.plan("org", u64::MAX));
            let row = &rows(&frames[0].payload)[0];
            assert_eq!(
                row["events_retention_days"],
                RetentionSignal::Events.default_stamp()
            );
        }

        fn frame(signal: TelemetrySignal, datasource: &str, lines: &[&str]) -> EncodedFrame {
            let mut payload = lines.join("\n").into_bytes();
            payload.push(b'\n');
            EncodedFrame {
                routing_key: 0,
                org_id: "org_replay".to_owned(),
                signal,
                destination: ExportDestination::Tinybird,
                datasource: datasource.to_owned(),
                // Not written to the WAL: replay has only the rows to go by.
                retention_days: None,
                row_count: lines.len(),
                payload: payload.into(),
            }
        }

        #[tokio::test]
        async fn a_replayed_frame_reads_its_period_back_from_its_first_row() {
            let queue_dir = unique_test_dir("wal-replay-stamps");
            std::fs::create_dir_all(&queue_dir).unwrap();
            let cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, 4 * 1024);
            let unstamped = r#"{"body":"an older build's row"}"#;
            let frames = [
                frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"a","retention_days":7}"#]),
                frame(TelemetrySignal::Traces, "traces", &[r#"{"retention_days":550,"span_name":"a"}"#]),
                // A nested key of that name is not the row's stamp.
                frame(
                    TelemetrySignal::Logs,
                    "logs",
                    &[r#"{"body":"b","resource_attributes":{"retention_days":"800"}}"#],
                ),
                frame(TelemetrySignal::Traces, "traces", &[unstamped]),
                frame(TelemetrySignal::Metrics, "metrics_sum", &[unstamped]),
                frame(TelemetrySignal::SessionReplays, "session_replays", &[unstamped]),
                frame(TelemetrySignal::SessionEvents, "session_events", &[unstamped]),
                frame(TelemetrySignal::ProductEvents, "product_events", &[unstamped]),
                frame(TelemetrySignal::Profiles, "profiles", &[unstamped]),
                frame(TelemetrySignal::AuditTrail, "audit_trail_events", &[unstamped]),
            ];
            {
                let wal = ShardedWal::open(&cfg).expect("open WAL");
                for frame in &frames {
                    wal.append(0, frame).await.expect("append");
                }
            }

            let wal = ShardedWal::open(&cfg).expect("reopen WAL");
            let replayed: Vec<(String, Option<u16>)> = wal
                .replay(0)
                .await
                .expect("replay")
                .into_iter()
                .map(|frame| (frame.datasource, frame.retention_days))
                .collect();
            let expected = [
                ("logs", Some(7)),
                ("traces", Some(550)),
                ("logs", Some(30)),
                ("traces", Some(30)),
                ("metrics_sum", Some(90)),
                ("session_replays", Some(30)),
                ("session_events", Some(30)),
                ("product_events", Some(365)),
                ("profiles", Some(14)),
                ("audit_trail_events", None),
            ]
            .map(|(datasource, stamp)| (datasource.to_owned(), stamp));
            assert_eq!(replayed, expected);
            drop(std::fs::remove_dir_all(queue_dir));
        }

        /// A fake Tinybird, and a pipeline on `queue_dir` that exports to it. The
        /// worker waits long enough for a request's frames to share a batch.
        async fn exporting_pipeline(
            queue_dir: PathBuf,
        ) -> (TelemetryPipeline, mpsc::UnboundedReceiver<FakeTinybirdImport>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new()
                .route("/v0/events", post(fake_tinybird_import))
                .with_state(tx);
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let mut cfg = test_cfg();
            cfg.endpoint = format!("http://{addr}");
            cfg.queue_dir = queue_dir;
            cfg.wal_shards = 1;
            cfg.batch_max_wait = Duration::from_millis(250);
            let client = Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            (TelemetryPipeline::new(cfg, client).await.unwrap(), rx)
        }

        /// The next `/v0/events` bodies holding `row_count` rows between them: each as
        /// (datasource, the distinct stamps of its rows, its row count).
        async fn exported(
            rx: &mut mpsc::UnboundedReceiver<FakeTinybirdImport>,
            row_count: usize,
        ) -> Vec<(String, Vec<Option<u64>>, usize)> {
            let mut bodies = Vec::new();
            let mut seen = 0;
            while seen < row_count {
                let import = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                    .await
                    .expect("the fake Tinybird should receive the batch")
                    .expect("the fake Tinybird channel should stay open");
                let rows = rows(import.body.as_bytes());
                seen += rows.len();
                let stamps: BTreeSet<Option<u64>> =
                    rows.iter().map(|row| row["retention_days"].as_u64()).collect();
                bodies.push((import.datasource, stamps.into_iter().collect(), rows.len()));
            }
            bodies.sort();
            bodies
        }

        #[tokio::test]
        async fn an_export_batch_holds_the_rows_of_one_period() {
            let queue_dir = unique_test_dir("export-one-stamp");
            let (pipeline, mut rx) = exporting_pipeline(queue_dir.clone()).await;
            let request = ExportLogsServiceRequest {
                resource_logs: vec![
                    resource_logs(SHORT_SOURCE, &["a", "b"]),
                    resource_logs(OWN_SOURCE, &["c"]),
                    resource_logs(SHORT_SOURCE, &["d"]),
                    resource_logs(LONG_SOURCE, &["e", "f"]),
                ],
            };
            let named = named();
            let source = RowSource::Logs(&request);
            let plan = source.plan_stamped("org", u64::MAX, SourceStamps::new(30, &named));
            let frames: usize = plan.pieces.len();
            assert_eq!(frames, 4, "one frame per run of one period");
            let stats = pipeline
                .accept_planned("org_stamps", source, ExportDestination::Tinybird, &plan)
                .await
                .expect("the request is accepted");
            assert_eq!(stats.rows, 6);

            // Four frames of one datasource reach Tinybird as one body per period.
            let logs = |stamp: u64, rows: usize| ("logs".to_owned(), vec![Some(stamp)], rows);
            assert_eq!(
                exported(&mut rx, 6).await,
                vec![logs(7, 3), logs(30, 1), logs(90, 2)]
            );
            drop(std::fs::remove_dir_all(queue_dir));
        }

        #[tokio::test]
        async fn a_recovered_backlog_exports_in_batches_of_one_period() {
            let queue_dir = unique_test_dir("replay-one-stamp");
            std::fs::create_dir_all(&queue_dir).unwrap();
            let mut cfg = test_cfg();
            cfg.queue_dir.clone_from(&queue_dir);
            cfg.wal_shards = 1;
            let old = r#"{"body":"an older build's row"}"#;
            {
                let wal = ShardedWal::open(&cfg).expect("open WAL");
                for frame in [
                    frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"a","retention_days":7}"#]),
                    frame(TelemetrySignal::Logs, "logs", &[old, old]),
                    frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"b","retention_days":30}"#]),
                    frame(TelemetrySignal::Logs, "logs", &[r#"{"body":"c","retention_days":7}"#]),
                    frame(TelemetrySignal::Traces, "traces", &[r#"{"retention_days":7}"#]),
                ] {
                    wal.append(0, &frame).await.expect("append");
                }
            }

            // A restart: the pipeline replays the lane and exports what it holds.
            let (_pipeline, mut rx) = exporting_pipeline(queue_dir.clone()).await;
            assert_eq!(
                exported(&mut rx, 6).await,
                vec![
                    // Rows without the field are stored for the table's own period,
                    // the logs default, so they travel with the 30-day rows.
                    ("logs".to_owned(), vec![None, Some(30)], 3),
                    ("logs".to_owned(), vec![Some(7)], 2),
                    ("traces".to_owned(), vec![Some(7)], 1),
                ]
            );
            drop(std::fs::remove_dir_all(queue_dir));
        }

        /// An org's own ClickHouse, recording each insert's settings and rows.
        async fn fake_clickhouse(
            State(tx): State<mpsc::UnboundedSender<(HashMap<String, String>, String)>>,
            Query(query): Query<HashMap<String, String>>,
            body: Bytes,
        ) -> StatusCode {
            drop(tx.send((query, gunzip_text(&body))));
            StatusCode::OK
        }

        #[tokio::test]
        async fn an_orgs_own_clickhouse_is_told_to_skip_the_stamp_it_has_no_column_for() {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .unwrap();
            let addr = listener.local_addr().unwrap();
            let app = Router::new().route("/", post(fake_clickhouse)).with_state(tx);
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let queue_dir = unique_test_dir("clickhouse-skips-stamp");
            let mut cfg = test_cfg();
            cfg.queue_dir.clone_from(&queue_dir);
            cfg.wal_shards = 1;
            cfg.batch_max_wait = Duration::from_millis(1);
            cfg.export_max_attempts = 1;
            let provider = Arc::new(StaticClickHouseTargetProvider {
                target: ClickHouseTarget {
                    endpoint: format!("http://{addr}"),
                    user: "ingest".to_owned(),
                    password: String::new(),
                    database: "maple".to_owned(),
                },
            });
            let client = Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let pipeline = TelemetryPipeline::new_with_clickhouse(cfg, client, Some(provider))
                .await
                .unwrap();
            pipeline
                .accept_logs_to("org_own", &populated_log_request(), ExportDestination::ClickHouse)
                .await
                .unwrap();

            let (query, body) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .expect("the fake ClickHouse should receive the insert")
                .expect("the fake ClickHouse channel should stay open");
            // The rows carry the stamp, the insert names no column for it, and the
            // setting is what lets ClickHouse read past the key.
            assert_eq!(rows(body.as_bytes())[0]["retention_days"], 30);
            let insert = query["query"].to_lowercase();
            assert!(insert.starts_with("insert into logs "), "{insert}");
            assert!(!insert.contains("retention"), "{insert}");
            assert_eq!(query["input_format_skip_unknown_fields"], "1");
            drop(std::fs::remove_dir_all(queue_dir));
        }

        #[test]
        fn a_resource_is_stamped_by_the_source_the_gateway_set_on_it() {
            let named = named();
            let stamps = SourceStamps::new(30, &named);
            let resource = |attributes: Vec<KeyValue>| Resource {
                attributes,
                dropped_attributes_count: 0,
                entity_refs: Vec::new(),
            };
            let of = |attributes: Vec<KeyValue>| stamps.of(Some(&resource(attributes)));
            assert_eq!(of(vec![string_kv(SOURCE_ID_ATTRIBUTE, LONG_SOURCE)]), 90);
            assert_eq!(of(vec![string_kv(SOURCE_ID_ATTRIBUTE, OWN_SOURCE)]), 30);
            assert_eq!(of(vec![bool_kv(SOURCE_ID_ATTRIBUTE, true)]), 30);
            assert_eq!(of(vec![string_kv("service.name", SHORT_SOURCE)]), 30);
            assert_eq!(stamps.of(None), 30);
            assert!(!stamps.is_uniform());
            // Sources that all keep what the key's own source keeps need no lookup.
            let same = [(SHORT_SOURCE.to_owned(), 30)];
            assert!(SourceStamps::new(30, &same).is_uniform());
        }
    }

    #[test]
    fn export_queue_payload_budget_spills_to_disk_and_never_exceeds_cap() {
        let budget = Arc::new(ExportQueuePayloadBudget::new(256));
        let p1 = FramePayload::from_bytes(Bytes::from(vec![b'a'; 128]), Some(&budget));
        let p2 = FramePayload::from_bytes(Bytes::from(vec![b'b'; 128]), Some(&budget));
        let p3 = FramePayload::from_bytes(Bytes::from(vec![b'c'; 64]), Some(&budget));

        assert_eq!(p1.as_inline().map(Bytes::len), Some(128));
        assert_eq!(p2.as_inline().map(Bytes::len), Some(128));
        assert!(p3.is_on_disk(), "third frame must spill to disk once cap is hit");
        assert_eq!(budget.used_bytes(), 256);

        drop(p1);
        assert_eq!(budget.used_bytes(), 128, "dropping an inline payload releases its bytes");

        let p4 = FramePayload::from_bytes(Bytes::from(vec![b'd'; 64]), Some(&budget));
        assert_eq!(p4.as_inline().map(Bytes::len), Some(64));
        assert_eq!(budget.used_bytes(), 192);

        drop(p2);
        drop(p3);
        drop(p4);
        assert_eq!(budget.used_bytes(), 0);
    }

    #[tokio::test]
    async fn export_worker_transparently_reloads_on_disk_frames_from_wal() {
        let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("export-queue-disk-spill");
        let mut cfg = test_cfg();
        cfg.endpoint = tinybird_url;
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(50);
        cfg.queue_channel_capacity = 64;

        // Tiny 256-byte RAM cap forces almost all frames to spill to FramePayload::OnDisk.
        let cap = 256u64;
        let pipeline = TelemetryPipeline::new_with_object_store_and_payload_budget(
            cfg,
            Client::new(),
            None,
            true,
            None,
            cap,
        )
        .await
        .unwrap();

        let expected_rows: Vec<String> = (0..12)
            .map(|i| {
                format!(
                    r#"{{"body":"spill-row-{i:02}","retention_days":30,"pad":"{}"}}"#,
                    "x".repeat(80)
                )
            })
            .collect();
        for row in &expected_rows {
            pipeline
                .accept_rows_to(
                    "org_spill",
                    "logs".to_owned(),
                    vec![row.as_bytes().to_vec()],
                    TelemetrySignal::Logs,
                    ExportDestination::Tinybird,
                    Some(30),
                )
                .await
                .unwrap();
            assert!(
                pipeline.inner.export_queue_payload_budget.used_bytes() <= cap,
                "inline payload bytes must never exceed the configured cap"
            );
        }

        let mut received_lines = Vec::new();
        while received_lines.len() < expected_rows.len() {
            let import = tokio::time::timeout(Duration::from_secs(5), imports.recv())
                .await
                .expect("fake Tinybird should receive all spilled frames")
                .expect("fake Tinybird channel open");
            assert_eq!(import.datasource, "logs");
            for line in import.body.lines() {
                if !line.is_empty() {
                    received_lines.push(line.to_owned());
                }
            }
        }
        assert_eq!(received_lines, expected_rows);
        assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
        for _ in 0..200 {
            if pipeline.inner.export_queue_payload_budget.used_bytes() == 0
                && pipeline.inner.org_queue_bytes.is_empty()
            {
                break;
            }
            sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(pipeline.inner.export_queue_payload_budget.used_bytes(), 0);
        assert!(
            pipeline.inner.org_queue_bytes.is_empty(),
            "zero-count org_queue_bytes entries should be pruned"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn replay_committed_frames_spills_to_disk_and_streams_past_channel_capacity() {
        let queue_dir = unique_test_dir("replay-spill-stream");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut seed_cfg = test_cfg();
        seed_cfg.queue_dir = queue_dir.clone();
        seed_cfg.wal_shards = 1;
        seed_cfg.wal_segment_max_bytes = 512;

        let total_frames = 20usize;
        let expected_rows: Vec<String> = (0..total_frames)
            .map(|i| format!(r#"{{"body":"replayed-{i:02}","pad":"{}"}}"#, "y".repeat(90)))
            .collect();
        {
            let wal = ShardedWal::open(&seed_cfg).expect("open seed WAL");
            let lane = lane_index(0, ExportDestination::Tinybird);
            for row in &expected_rows {
                let encoded = EncodedFrame {
                    routing_key: 0,
                    org_id: "org_replay".to_owned(),
                    signal: TelemetrySignal::Logs,
                    destination: ExportDestination::Tinybird,
                    datasource: "logs".to_owned(),
                    retention_days: Some(30),
                    row_count: 1,
                    payload: Bytes::from(format!("{row}\n")),
                };
                wal.append(lane, &encoded).await.expect("seed append");
            }
            wal.seal_all();
        }

        let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
        let mut boot_cfg = seed_cfg;
        boot_cfg.endpoint = tinybird_url;
        // Strictly smaller than `total_frames` (20) so boot replay MUST stream
        // the overflow in the background without deadlocking startup.
        boot_cfg.queue_channel_capacity = 4;
        boot_cfg.batch_max_wait = Duration::from_millis(5);

        let cap = 256u64;
        let pipeline = tokio::time::timeout(
            Duration::from_secs(5),
            TelemetryPipeline::new_with_object_store_and_payload_budget(
                boot_cfg,
                Client::new(),
                None,
                true,
                None,
                cap,
            ),
        )
        .await
        .expect("startup replay must not deadlock when backlog exceeds channel capacity")
        .unwrap();

        assert!(
            pipeline.inner.export_queue_payload_budget.used_bytes() <= cap,
            "replayed inline payload bytes must stay strictly under the RAM cap"
        );

        let mut received_lines = Vec::new();
        while received_lines.len() < expected_rows.len() {
            let import = tokio::time::timeout(Duration::from_secs(5), imports.recv())
                .await
                .expect("all replayed frames should export")
                .expect("fake Tinybird channel open");
            for line in import.body.lines() {
                if !line.is_empty() {
                    received_lines.push(line.to_owned());
                }
            }
        }
        assert_eq!(received_lines, expected_rows);
        assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
        for _ in 0..200 {
            if pipeline.inner.export_queue_payload_budget.used_bytes() == 0
                && pipeline.inner.org_queue_bytes.is_empty()
            {
                break;
            }
            sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(pipeline.inner.export_queue_payload_budget.used_bytes(), 0);
        assert!(pipeline.inner.org_queue_bytes.is_empty());

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn export_and_mark_releases_org_queue_bytes_and_backlog_on_gzip_error() {
        let (tinybird_url, _imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("export-gzip-error-accounting");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird_url;

        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        let mut frame = wal_test_frame(0);
        frame.org_id = "org_gzip_err".to_owned();
        frame.payload = Bytes::from_static(b"{\"x\":1}\n");
        wal.append(0, &frame).await.expect("append");
        wal.seal_all();
        let frames = wal.replay(0).await.expect("replay");
        assert_eq!(frames.len(), 1);
        assert!(wal.backlog_bytes() > 0);

        let mut worker = fencing_export_worker(cfg, Arc::clone(&wal));
        worker.fail_gzip = true;
        add_org_queue_bytes(&worker.org_queue_bytes, "org_gzip_err", frames[0].queued_bytes);
        assert_eq!(
            worker
                .org_queue_bytes
                .get("org_gzip_err")
                .unwrap()
                .load(Ordering::Relaxed),
            frames[0].queued_bytes
        );

        let mut progress = BatchProgress::from(vec![false; frames.len()]);
        let err = worker
            .export_and_mark(&frames, &mut progress)
            .await
            .expect_err("injected gzip failure must return Err");
        assert!(err.contains("gzip"), "unexpected error: {err}");
        assert!(
            worker.org_queue_bytes.is_empty(),
            "RAII guard must release and prune org_queue_bytes on gzip error"
        );
        assert_eq!(
            wal.backlog_bytes(),
            0,
            "wal_backlog_bytes must reconcile to 0 when a batch leaves memory on error"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn export_and_mark_releases_org_queue_bytes_and_backlog_on_disk_reload_error() {
        let (tinybird_url, _imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("export-ondisk-error-accounting");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird_url;

        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        let mut frame = wal_test_frame(0);
        frame.org_id = "org_disk_err".to_owned();
        frame.payload = Bytes::from_static(b"{\"x\":2}\n");
        let (seq, _, _) = wal.append(0, &frame).await.expect("append");
        wal.seal_all();

        let zero_budget = Arc::new(ExportQueuePayloadBudget::new(0));
        let frames = wal
            .replay_segment(0, seq, 0, Some(zero_budget))
            .await
            .expect("replay as on-disk");
        assert_eq!(frames.len(), 1);
        assert!(frames[0].payload.is_on_disk());

        // Remove the segment file so lazy on-disk reload fails inside `combine_frames`.
        std::fs::remove_file(segment_path(&wal.lanes[0].dir, seq)).unwrap();

        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        add_org_queue_bytes(&worker.org_queue_bytes, "org_disk_err", frames[0].queued_bytes);

        let mut progress = BatchProgress::from(vec![false; frames.len()]);
        let result = worker.export_and_mark(&frames, &mut progress).await;
        assert!(result.is_err(), "missing on-disk segment must return Err");
        assert!(
            worker.org_queue_bytes.is_empty(),
            "RAII guard must release org_queue_bytes on on-disk reload error"
        );
        assert_eq!(wal.backlog_bytes(), 0);

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn export_batch_exports_distinct_clickhouse_tenants_concurrently() {
        #[derive(Clone)]
        struct BarrierState {
            fast_done: Arc<tokio::sync::Notify>,
            slow_finished: Arc<AtomicBool>,
            fast_finished: Arc<AtomicBool>,
        }

        async fn barrier_clickhouse_handler(
            State(state): State<BarrierState>,
            uri: axum::http::Uri,
            _body: Bytes,
        ) -> StatusCode {
            let query = uri.query().unwrap_or_default();
            if query.contains("org_a_slow") {
                // Blocks until `org_b_fast` completes. With serial export, `org_a_slow`
                // sorts first in BTreeMap and would time out before `org_b_fast` starts.
                let unblocked = tokio::time::timeout(
                    Duration::from_secs(2),
                    state.fast_done.notified(),
                )
                .await
                .is_ok();
                if unblocked {
                    state.slow_finished.store(true, Ordering::SeqCst);
                    StatusCode::OK
                } else {
                    StatusCode::GATEWAY_TIMEOUT
                }
            } else {
                state.fast_finished.store(true, Ordering::SeqCst);
                state.fast_done.notify_one();
                StatusCode::OK
            }
        }

        let state = BarrierState {
            fast_done: Arc::new(tokio::sync::Notify::new()),
            slow_finished: Arc::new(AtomicBool::new(false)),
            fast_finished: Arc::new(AtomicBool::new(false)),
        };
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/", post(barrier_clickhouse_handler))
            .with_state(state.clone());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("ch-concurrent-groups");
        let mut cfg = test_cfg();
        cfg.endpoint = String::new();
        cfg.token = String::new();
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        // Wait long enough for both tenants to enter the same export batch.
        cfg.batch_max_wait = Duration::from_millis(150);
        cfg.export_max_attempts = 1;

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline =
            TelemetryPipeline::new_with_clickhouse_validation(cfg, Client::new(), Some(provider), false)
                .await
                .unwrap();

        pipeline
            .accept_logs_to(
                "org_a_slow",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();
        pipeline
            .accept_logs_to(
                "org_b_fast",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();

        assert_eq!(pipeline.drain_wal(Duration::from_secs(5)).await, 0);
        assert!(
            state.fast_finished.load(Ordering::SeqCst),
            "fast tenant must export concurrently"
        );
        assert!(
            state.slow_finished.load(Ordering::SeqCst),
            "slow tenant must unblock once fast tenant completes concurrently"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[test]
    fn clickhouse_breaker_deferral_window_is_strictly_below_cooldown() {
        let registry = breaker(2, Duration::from_secs(30));
        // Production defaults (cooldown=30s, queue_max_age=300s): capped at 10s < 30s.
        let prod_window = registry.deferral_window(Duration::from_secs(300));
        assert_eq!(prod_window, Duration::from_secs(10));
        assert!(prod_window < Duration::from_secs(30));

        // Short cooldown (4s): cooldown / 2 = 2s < 4s.
        let short_registry = breaker(2, Duration::from_secs(4));
        assert_eq!(
            short_registry.deferral_window(Duration::from_secs(300)),
            Duration::from_secs(2)
        );

        // Tight queue_max_age (4s): queue_max_age / 4 = 1s.
        assert_eq!(
            registry.deferral_window(Duration::from_secs(4)),
            Duration::from_secs(1)
        );

        // Zero queue_max_age still honors MAX_BREAKER_DEFERRAL (10s) for long cooldowns,
        // while keeping short cooldowns intact for recovery-hold semantics.
        assert_eq!(registry.deferral_window(Duration::ZERO), Duration::from_secs(10));
        let tiny = breaker(2, Duration::from_millis(400));
        assert_eq!(tiny.deferral_window(Duration::ZERO), Duration::from_millis(400));
    }

    #[test]
    fn clickhouse_breaker_marks_deferral_spent_when_deferred_probe_fails() {
        let cooldown = Duration::from_secs(30);
        let registry = breaker(2, cooldown);
        let t0 = Instant::now();
        permit(&registry, t0).fail(t0);
        permit(&registry, t0).fail(t0);

        // A batch that deferred until cooldown elapsed gets the half-open probe
        // with `window_spent = true` and fails; the re-opened breaker must keep
        // `deferral_spent = true` so subsequent batches shed immediately.
        let t1 = t0 + cooldown;
        let probe = match registry.admit("org", "otel_logs", t1, true) {
            Admission::Attempt(p) => p,
            other => panic!("expected half-open probe, got {:?}", seen(&other)),
        };
        assert!(probe.probe.is_some());
        probe.fail_with_deferral(t1, true);

        assert_eq!(
            state(&registry),
            BreakerState::Open {
                opened_at: t1,
                deferral_spent: true,
            }
        );
        assert_eq!(
            check(&registry, t1 + Duration::from_secs(1), false),
            Seen::Shed,
            "later batches must shed immediately instead of stalling another window"
        );
    }

    #[test]
    fn clickhouse_breaker_sheds_persistent_config_faults_and_recovers_after_cooldown() {
        let cooldown = Duration::from_secs(30);
        let registry = breaker(2, cooldown);
        let t0 = Instant::now();

        // Isolated config faults below threshold do not shed yet.
        for _ in 0..(CONFIG_FAULT_THRESHOLD - 1) {
            permit(&registry, t0).fail_config(t0);
            assert_eq!(check(&registry, t0, false), Seen::Attempt);
        }

        // Reaching CONFIG_FAULT_THRESHOLD enters immediate fast-shed cooldown
        // for the broken table only; healthy tables for the same org keep exporting.
        permit(&registry, t0).fail_config(t0);
        assert_eq!(
            check(&registry, t0 + Duration::from_secs(1), false),
            Seen::Shed
        );
        assert_eq!(
            seen(&registry.admit("org", "otel_traces", t0 + Duration::from_secs(1), false)),
            Seen::Attempt,
            "config fault on one datasource must not silence healthy datasources for the same org"
        );
        assert_eq!(
            check(&registry, t0 + Duration::from_secs(29), false),
            Seen::Shed
        );

        // Once cooldown elapses, exactly one probe is admitted while concurrent callers shed.
        let t1 = t0 + cooldown;
        let probe = permit(&registry, t1);
        assert_eq!(
            check(&registry, t1, false),
            Seen::Shed,
            "concurrent callers must shed while the config-fault probe is in flight"
        );

        // If the config fault persists, one failure immediately re-arms shedding.
        probe.fail_config(t1);
        assert_eq!(
            check(&registry, t1 + Duration::from_secs(1), false),
            Seen::Shed
        );

        // When the tenant fixes their config and a later probe succeeds, state clears.
        let t2 = t1 + cooldown;
        permit(&registry, t2).succeed();
        assert!(registry.config_faults.is_empty());
        assert_eq!(check(&registry, t2, false), Seen::Attempt);
    }

    #[test]
    fn clickhouse_breaker_and_org_queue_bytes_prune_idle_and_zero_entries() {
        let cooldown = Duration::from_secs(30);
        let registry = breaker(3, cooldown);
        let t0 = Instant::now();

        // A single transient failure inserts state; a subsequent success prunes it immediately.
        permit(&registry, t0).fail(t0);
        assert_eq!(registry.states.len(), 1);
        permit(&registry, t0).succeed();
        assert!(
            registry.states.is_empty(),
            "succeed() must prune closed zero-failure breaker state"
        );
        assert!(registry.last_activity.is_empty());

        // Idle partial-failure and config-fault entries are pruned after idle_ttl.
        permit(&registry, t0).fail(t0);
        permit(&registry, t0).fail_config(t0);
        assert_eq!(registry.states.len(), 1);
        assert_eq!(registry.config_faults.len(), 1);
        let after_ttl = t0 + registry.idle_ttl() + Duration::from_secs(1);
        registry.prune_idle(after_ttl);
        assert!(registry.states.is_empty());
        assert!(registry.last_activity.is_empty());
        assert!(registry.config_faults.is_empty());

        // org_queue_bytes prunes entries once their counter reaches 0.
        let counters = Arc::new(DashMap::new());
        add_org_queue_bytes(&counters, "org_ephemeral", 1024);
        assert_eq!(counters.len(), 1);
        release_org_queue_bytes(&counters, "org_ephemeral", 512);
        assert_eq!(counters.len(), 1);
        release_org_queue_bytes(&counters, "org_ephemeral", 512);
        assert!(
            counters.is_empty(),
            "zero-count org_queue_bytes entry must be pruned"
        );
    }

    #[test]
    fn clickhouse_url_validation_enforces_https_no_userinfo_no_query_and_public_hosts() {
        let mk = |endpoint: &str, password: &str| ClickHouseTarget {
            endpoint: endpoint.to_owned(),
            user: "ingest".to_owned(),
            password: password.to_owned(),
            database: "maple".to_owned(),
        };

        // Managed mode (!allow_private_endpoints) blocks private literal hosts and
        // rejects passworded http (matching OrgClickHouseSettingsService), while
        // still permitting already-connected public passwordless http endpoints.
        assert!(
            validate_and_build_clickhouse_url(&mk("http://ch.example.com:8123", ""), "SELECT 1", false)
                .is_ok()
        );
        assert!(matches!(
            validate_and_build_clickhouse_url(
                &mk("http://ch.example.com:8123", "secret"),
                "SELECT 1",
                false
            ),
            Err(ClickHouseUrlError::InsecureEndpoint(_))
        ));
        assert!(matches!(
            validate_and_build_clickhouse_url(&mk("https://127.0.0.1:8443", ""), "SELECT 1", false),
            Err(ClickHouseUrlError::BlockedAddress(_))
        ));

        // Self-hosted mode allows passwordless http, but still requires https when passworded.
        assert!(
            validate_and_build_clickhouse_url(&mk("http://127.0.0.1:8123", ""), "SELECT 1", true)
                .is_ok()
        );
        assert!(matches!(
            validate_and_build_clickhouse_url(&mk("http://127.0.0.1:8123", "secret"), "SELECT 1", true),
            Err(ClickHouseUrlError::InsecureEndpoint(_))
        ));

        // Embedded userinfo credentials are rejected in all modes.
        for allow_private in [false, true] {
            assert_eq!(
                validate_and_build_clickhouse_url(
                    &mk("https://user:pass@ch.example.com:8443", ""),
                    "SELECT 1",
                    allow_private,
                ),
                Err(ClickHouseUrlError::UrlCredentialsForbidden)
            );
            assert_eq!(
                validate_and_build_clickhouse_url(
                    &mk("https://user@ch.example.com:8443", ""),
                    "SELECT 1",
                    allow_private,
                ),
                Err(ClickHouseUrlError::UrlCredentialsForbidden)
            );
            // Unexpected pre-existing query parameters are rejected in all modes.
            assert_eq!(
                validate_and_build_clickhouse_url(
                    &mk("https://ch.example.com:8443/?user=default", ""),
                    "SELECT 1",
                    allow_private,
                ),
                Err(ClickHouseUrlError::UnexpectedQueryParams)
            );
            // Non-http(s) schemes are rejected.
            assert!(matches!(
                validate_and_build_clickhouse_url(
                    &mk("ftp://ch.example.com:21", ""),
                    "SELECT 1",
                    allow_private,
                ),
                Err(ClickHouseUrlError::InvalidUrl(_))
            ));
        }

        // Valid HTTPS URL strips fragments and appends only the expected ClickHouse params.
        let built = validate_and_build_clickhouse_url(
            &mk("https://ch.example.com:8443/#ignored", "secret"),
            "INSERT INTO logs FORMAT JSONEachRow",
            false,
        )
        .expect("valid https endpoint");
        assert!(built.fragment().is_none());
        let params: BTreeMap<String, String> = built.query_pairs().into_owned().collect();
        assert_eq!(params.get("database").map(String::as_str), Some("maple"));
        assert_eq!(params.get("async_insert").map(String::as_str), Some("1"));
        assert_eq!(
            params.get("wait_for_async_insert").map(String::as_str),
            Some("1")
        );
        assert_eq!(
            params
                .get("input_format_skip_unknown_fields")
                .map(String::as_str),
            Some("1")
        );
        assert_eq!(
            params.get("date_time_input_format").map(String::as_str),
            Some("best_effort")
        );
        assert_eq!(
            params.get("query").map(String::as_str),
            Some("INSERT INTO logs FORMAT JSONEachRow")
        );
    }

    #[test]
    fn audit_trail_keeps_full_retry_budget_when_throttled() {
        assert_eq!(
            tinybird_attempt_budget_for_signal(20, true, false),
            TINYBIRD_THROTTLE_MAX_ATTEMPTS
        );
        assert_eq!(
            tinybird_attempt_budget_for_signal(20, true, true),
            20,
            "AuditTrail must not be truncated to the short throttle cap"
        );
        assert_eq!(tinybird_attempt_budget_for_signal(3, true, true), 3);
    }

    #[tokio::test]
    async fn exhausted_audit_trail_and_telemetry_batches_quarantine_to_s3_dlq() {
        async fn always_429_handler(
            State(count): State<Arc<AtomicUsize>>,
            _body: Bytes,
        ) -> StatusCode {
            count.fetch_add(1, Ordering::SeqCst);
            StatusCode::TOO_MANY_REQUESTS
        }

        let tb_attempts = Arc::new(AtomicUsize::new(0));
        let tb_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let tb_addr = tb_listener.local_addr().unwrap();
        let tb_app = Router::new()
            .route("/v0/events", post(always_429_handler))
            .with_state(Arc::clone(&tb_attempts));
        tokio::spawn(async move {
            axum::serve(tb_listener, tb_app).await.unwrap();
        });

        let ch_attempts = Arc::new(AtomicUsize::new(0));
        let ch_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let ch_addr = ch_listener.local_addr().unwrap();
        let ch_app = Router::new()
            .route("/", post(counting_failing_clickhouse_handler))
            .with_state(Arc::clone(&ch_attempts));
        tokio::spawn(async move {
            axum::serve(ch_listener, ch_app).await.unwrap();
        });

        let (s3_endpoint, bucket) = fake_s3::spawn("maple-wal-test").await;
        let store = test_wal_store(&s3_endpoint);

        let queue_dir = unique_test_dir("dlq-quarantine");
        let mut cfg = test_cfg();
        cfg.endpoint = format!("http://{tb_addr}");
        cfg.queue_dir = queue_dir.clone();
        cfg.wal_shards = 1;
        cfg.batch_max_wait = Duration::from_millis(1);
        cfg.export_max_attempts = 2;
        cfg.clickhouse_breaker = ClickHouseBreakerConfig {
            failure_threshold: 0,
            cooldown: Duration::from_secs(30),
        };

        let provider = Arc::new(StaticClickHouseTargetProvider {
            target: ClickHouseTarget {
                endpoint: format!("http://{ch_addr}"),
                user: "ingest".to_owned(),
                password: String::new(),
                database: "maple".to_owned(),
            },
        });
        let pipeline = TelemetryPipeline::new_with_object_store(
            cfg,
            Client::new(),
            Some(provider),
            true,
            Some(store),
        )
        .await
        .unwrap();

        let audit_row = r#"{"event_id":"evt-1","action":"role.changed"}"#;
        pipeline
            .accept_rows_to(
                "org_audit",
                "audit_trail_events".to_owned(),
                vec![audit_row.as_bytes().to_vec()],
                TelemetrySignal::AuditTrail,
                ExportDestination::Tinybird,
                None,
            )
            .await
            .unwrap();
        pipeline
            .accept_logs_to(
                "org_ch_outage",
                &populated_log_request(),
                ExportDestination::ClickHouse,
            )
            .await
            .unwrap();

        assert_eq!(pipeline.drain_wal(Duration::from_secs(10)).await, 0);
        assert_eq!(tb_attempts.load(Ordering::SeqCst), 2);
        assert_eq!(ch_attempts.load(Ordering::SeqCst), 2);

        let keys = bucket.keys();
        let audit_dlq = keys
            .iter()
            .find(|key| {
                key.starts_with("wal/v1/dlq/audit_trail/shard-000-tinybird/")
                    && key.ends_with(".ndjson")
            })
            .unwrap_or_else(|| panic!("expected Tinybird AuditTrail DLQ object, got: {keys:?}"));
        let audit_bytes = bucket.get(audit_dlq).expect("audit DLQ bytes");
        assert_eq!(
            std::str::from_utf8(&audit_bytes).unwrap().trim(),
            audit_row,
            "AuditTrail DLQ object must hold the exact uncompressed NDJSON payload"
        );

        let ch_dlq = keys
            .iter()
            .find(|key| {
                key.starts_with("wal/v1/dlq/logs/shard-000-clickhouse/")
                    && key.ends_with(".ndjson")
            })
            .unwrap_or_else(|| panic!("expected ClickHouse DLQ object, got: {keys:?}"));
        let ch_bytes = bucket.get(ch_dlq).expect("ClickHouse DLQ bytes");
        assert!(
            std::str::from_utf8(&ch_bytes)
                .unwrap()
                .contains("billing-logger"),
            "ClickHouse DLQ object must hold the uncompressed NDJSON rows"
        );

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn distinct_groups_in_one_batch_export_concurrently() {
        async fn barrier_handler(
            State(barrier): State<Arc<tokio::sync::Barrier>>,
            _body: Bytes,
        ) -> StatusCode {
            // Only succeeds if all 3 distinct datasource groups are in flight at once.
            if tokio::time::timeout(Duration::from_secs(2), barrier.wait())
                .await
                .is_err()
            {
                return StatusCode::GATEWAY_TIMEOUT;
            }
            StatusCode::ACCEPTED
        }

        let barrier = Arc::new(tokio::sync::Barrier::new(3));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v0/events", post(barrier_handler))
            .with_state(Arc::clone(&barrier));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let queue_dir = unique_test_dir("concurrent-group-export");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = format!("http://{addr}");

        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        for datasource in ["otel_traces", "otel_logs", "otel_metrics_sum"] {
            let mut frame = wal_test_frame(0);
            frame.datasource = datasource.to_owned();
            frame.payload = Bytes::from_static(b"{\"k\":1}\n");
            wal.append(0, &frame).await.expect("append");
        }
        wal.seal_all();
        let frames = wal.replay(0).await.expect("replay");
        assert_eq!(frames.len(), 3);

        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        let mut progress = BatchProgress::from(vec![false; frames.len()]);
        let result = worker
            .export_and_mark(&frames, &mut progress)
            .await
            .expect("3 distinct groups in one batch must run concurrently and pass the barrier");
        assert_eq!(result, ExportPass::Done);
        assert!(progress.acked.iter().all(|done| *done));

        drop(std::fs::remove_dir_all(queue_dir));
    }

    #[tokio::test]
    async fn spill_reload_error_in_one_group_still_delivers_healthy_groups_in_batch() {
        let (tinybird_url, mut imports) = spawn_fake_tinybird().await;
        let queue_dir = unique_test_dir("spill-reload-preserves-healthy-group");
        std::fs::create_dir_all(&queue_dir).unwrap();
        let mut cfg = segmented_cfg(queue_dir.clone(), 64 * 1024, WAL_SEGMENT_MAX_BYTES);
        cfg.endpoint = tinybird_url;

        let wal = Arc::new(ShardedWal::open(&cfg).expect("open WAL"));
        let mut broken = wal_test_frame(0);
        broken.org_id = "org_broken".to_owned();
        broken.datasource = "otel_logs".to_owned();
        broken.payload = Bytes::from_static(b"{\"msg\":\"broken\"}\n");
        let (broken_seq, _, _) = wal.append(0, &broken).await.expect("append broken");
        wal.seal_all();

        let mut healthy = wal_test_frame(0);
        healthy.org_id = "org_healthy".to_owned();
        healthy.datasource = "otel_traces".to_owned();
        healthy.payload = Bytes::from_static(b"{\"msg\":\"healthy\"}\n");
        let (healthy_seq, _, _) = wal.append(0, &healthy).await.expect("append healthy");
        wal.seal_all();

        let zero_budget = Arc::new(ExportQueuePayloadBudget::new(0));
        let mut frames = wal
            .replay_segment(0, broken_seq, 0, Some(zero_budget))
            .await
            .expect("replay broken as on-disk");
        let mut healthy_frames = wal
            .replay_segment(0, healthy_seq, 0, None)
            .await
            .expect("replay healthy inline");
        frames.append(&mut healthy_frames);
        assert_eq!(frames.len(), 2);
        assert!(frames[0].payload.is_on_disk());
        assert!(!frames[1].payload.is_on_disk());

        // Delete the spilled segment for the first group while keeping the second group readable.
        std::fs::remove_file(segment_path(&wal.lanes[0].dir, broken_seq)).unwrap();

        let worker = fencing_export_worker(cfg, Arc::clone(&wal));
        for frame in &frames {
            add_org_queue_bytes(&worker.org_queue_bytes, &frame.org_id, frame.queued_bytes);
        }

        let mut progress = BatchProgress::from(vec![false; frames.len()]);
        let result = worker.export_and_mark(&frames, &mut progress).await;
        assert!(result.is_err(), "broken spilled group must return Err");
        assert!(
            progress.acked[1],
            "healthy group in the same batch must still be exported and acknowledged"
        );
        let delivered = tokio::time::timeout(Duration::from_secs(2), imports.recv())
            .await
            .expect("healthy group must be delivered to Tinybird")
            .expect("fake Tinybird channel open");
        assert!(delivered.body.contains("healthy"));
        assert!(worker.org_queue_bytes.is_empty());
        assert_eq!(wal.backlog_bytes(), 0);

        drop(std::fs::remove_dir_all(queue_dir));
    }
}
