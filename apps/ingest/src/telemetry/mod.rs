use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::metrics;
use crate::otel::{
    encode_rows_internal_span, record_stage_error, wal_commit_internal_span,
    wal_replay_internal_span,
};
use crate::outbound;
use crate::retention::RetentionSignal;
use crate::row_budget::{self, RowEstimate, RowPiece, RowPlan};
use crate::wal_store::WalSegmentStore;
use bytes::Bytes;
use dashmap::DashMap;
use opentelemetry::trace::{SpanContext, TraceContextExt};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::any_value;
use opentelemetry_proto::tonic::resource::v1::Resource;
use tokio::sync::{mpsc, watch};
use tokio::time::sleep;
use tracing::{error, info, warn, Instrument};
use tracing_opentelemetry::OpenTelemetrySpanExt;

mod breaker;
mod encode;
mod export;
mod wal;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod wal_crash_props;

pub use breaker::{ClickHouseBreakerConfig, ClickHouseTarget, ClickHouseTargetProvider};
pub use encode::{
    encode_frames, encode_log_rows, encode_metric_rows, encode_pieces, encode_trace_rows,
    ROWS_OVER_ESTIMATE,
};
pub use wal::{PlannedFailure, WalLaneBench, WalSync, WAL_SEGMENT_MAX_BYTES};

pub(crate) use encode::{
    any_value_string, bytes_hex, empty_row_len, format_timestamp_nano, is_quantile_family, keeps_span,
    lift_log_event_name, log_routing_key, metric_routing_key, scaled_sample_rate,
    trace_routing_key, RowKind, EXPORTED_PREFIX, QUANTILE_ATTR, SAMPLE_RATE_ATTR, SUMMARY_COUNT_SUFFIX,
    UNKNOWN_SERVICE,
};

use breaker::ClickHouseBreakerRegistry;
use encode::{encode_logs, encode_metrics, encode_traces, hash64, rows_to_frames, FrameStamp};
use export::{add_org_queue_bytes, backoff_duration, ExportWorker, OrgBytesReservation};
use wal::{
    queued_delivery, run_owner_heartbeat, wait_for_shutdown, wal_frame_head, PieceProgress,
    PlanGrant, PlanReserve, SegmentCursor, ShardedWal, WAL_V3_HEADER_LEN,
};

/// The shared outbound HTTP client type: plain `reqwest::Client` in normal
/// builds, hotpath's instrumented wrapper (same request API) under
/// `--features hotpath`.
pub use hotpath::wrap::reqwest::Client as HttpClient;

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
    span.record("maple.ingest.non_finite_dropped", stats.non_finite);
    span.record(
        "maple.ingest.payload_bytes",
        frames
            .iter()
            .map(|frame| frame.payload.len())
            .sum::<usize>(),
    );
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

#[derive(Clone)]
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

/// Hand-written so `token` is not one `{:?}` away from a log line.
impl std::fmt::Debug for TinybirdConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TinybirdConfig")
            .field("endpoint", &self.endpoint)
            .field("token", &"[REDACTED]")
            .field("queue_dir", &self.queue_dir)
            .field("queue_max_bytes", &self.queue_max_bytes)
            .field("org_queue_max_bytes", &self.org_queue_max_bytes)
            .field("queue_channel_capacity", &self.queue_channel_capacity)
            .field("wal_shards", &self.wal_shards)
            .field("wal_segment_max_bytes", &self.wal_segment_max_bytes)
            .field(
                "wal_store_heartbeat_interval",
                &self.wal_store_heartbeat_interval,
            )
            .field("queue_max_age", &self.queue_max_age)
            .field("batch_max_rows", &self.batch_max_rows)
            .field("batch_max_bytes", &self.batch_max_bytes)
            .field("batch_max_wait", &self.batch_max_wait)
            .field("export_max_attempts", &self.export_max_attempts)
            .field("clickhouse_export_timeout", &self.clickhouse_export_timeout)
            .field("clickhouse_breaker", &self.clickhouse_breaker)
            .field(
                "clickhouse_allow_private_endpoints",
                &self.clickhouse_allow_private_endpoints,
            )
            .field("datasources", &self.datasources)
            .field(
                "datasource_session_replays",
                &self.datasource_session_replays,
            )
            .field(
                "datasource_session_replay_events",
                &self.datasource_session_replay_events,
            )
            .field("datasource_session_events", &self.datasource_session_events)
            .field("datasource_product_events", &self.datasource_product_events)
            .field("datasource_profiles", &self.datasource_profiles)
            .finish()
    }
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
    /// In lockstep with `api_error_from_pipeline` in delivery.rs, whose reply gives the server
    /// span the same status. `TooLarge` is the exception: the caller's, and an error span,
    /// as its data is lost. Asserted in `pipeline_error_fault_split_matches_the_server_span`.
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
    /// Spans sampled out.
    pub dropped: usize,
    /// Metric points left out because their value or sum is NaN or infinite.
    pub non_finite: usize,
}

impl AcceptStats {
    fn add(&mut self, other: &Self) {
        self.rows += other.rows;
        self.dropped += other.dropped;
        self.non_finite += other.non_finite;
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
            Self::Logs(request) => encode_logs(datasources, org_id, request, plan, piece),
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
    /// until replay finishes (for good if it cannot), so newer frames in
    /// `active_seq` never enter the channel ahead of older replayed segments and
    /// advance the cursor past them.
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
pub(super) const SHIPPER_SHUTDOWN_SETTLE_TIMEOUT: Duration = Duration::from_secs(5);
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
            ..AcceptStats::default()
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
            ..AcceptStats::default()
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
            #[cfg(test)]
            read_failures: Arc::new(AtomicUsize::new(0)),
        };
        let span = wal_replay_internal_span(lane);
        let handle = tokio::spawn(background.run().instrument(span));
        self.inner.worker_handles.lock().await.push(handle);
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
    /// Failed segment reads so far, for tests to wait on.
    #[cfg(test)]
    read_failures: Arc<AtomicUsize>,
}

impl BackgroundReplay {
    async fn run(mut self) {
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
            let Some(frames) = self.read_segment(seq, start_offset).await else {
                return;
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
        // Only a finished replay opens the lane. Opened earlier, the next live export would
        // move the cursor past the segments still unread and delete them.
        self.replaying.store(false, Ordering::Release);
        tracing::Span::current().record("maple.ingest.replayed_frames", self.total_replayed);
        if self.total_replayed > 0 {
            info!(
                lane = self.lane,
                frames = self.total_replayed,
                "Replaying committed ingest WAL frames"
            );
        }
    }

    /// Reads one segment, retrying until it succeeds. Its frames were acknowledged, so a
    /// failed read holds the lane closed (senders get a retryable refusal) rather than
    /// skipping them. `None` on shutdown, which leaves the segments for the next boot.
    async fn read_segment(&mut self, seq: u64, start_offset: u64) -> Option<Vec<QueuedFrame>> {
        let mut attempt = 0u32;
        loop {
            let error = match self
                .wal
                .replay_segment(
                    self.lane,
                    seq,
                    start_offset,
                    Some(Arc::clone(&self.payload_budget)),
                )
                .await
            {
                Ok(frames) => return Some(frames),
                Err(error) => error,
            };
            attempt = attempt.saturating_add(1);
            let destination = ExportDestination::ALL[self.lane % LANES_PER_SHARD];
            metrics::wal_replay_read_failed(self.lane / LANES_PER_SHARD, destination.as_str());
            error!(
                lane = self.lane,
                segment = seq,
                attempt,
                error = %error,
                "Failed to read ingest WAL segment for replay; keeping its lane closed and retrying"
            );
            // The span exports only once the replay ends; the counter and log above are what
            // show a lane that is stuck now.
            record_stage_error(&tracing::Span::current(), "wal_replay", &error, true);
            #[cfg(test)]
            self.read_failures.fetch_add(1, Ordering::AcqRel);
            tokio::select! {
                biased;
                () = wait_for_shutdown(&mut self.shutdown) => return None,
                () = sleep(backoff_duration(attempt)) => {}
            }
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
