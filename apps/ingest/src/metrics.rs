//! Operational metrics for the ingest gateway, emitted via OpenTelemetry.
//!
//! Every metric the gateway records is defined here as a lazily-initialised
//! OTLP instrument bound to the global meter provider (configured by
//! `init_metrics` in `main.rs`). Call sites use the thin facade functions
//! below — e.g. `metrics::requests_total(signal, "ok", "none")` — so the
//! attribute keys live in one place and no `KeyValue` plumbing leaks into
//! request handlers or `Drop` impls.
//!
//! Instruments created before `init_metrics` runs (or when it is skipped in
//! local dev) bind to the default no-op meter, so every function here is a
//! cheap no-op until the OTLP pipeline is wired up.

use std::collections::HashMap;
use std::sync::{LazyLock, OnceLock};

use opentelemetry::metrics::{Counter, Gauge, Histogram, Meter, MeterProvider as _, UpDownCounter};
use opentelemetry::{global, KeyValue};
use opentelemetry_sdk::metrics::{Instrument, SdkMeterProvider, Stream};

/// Instrumentation scope for per-org operational instruments exported with
/// delta temporality and an explicit cardinality cap.
pub const ORG_OPERATIONAL_METER_NAME: &str = "maple-ingest-org";

/// Per-interval series ceiling for per-org operational counters on the delta
/// provider. Past this limit the SDK folds excess series into an
/// `otel.metric.overflow=true` bucket rather than growing unboundedly.
pub const ORG_OPERATIONAL_CARDINALITY_LIMIT: usize = 4_096;

/// Series ceiling for cumulative operational instruments on the global provider.
pub const OPERATIONAL_CARDINALITY_LIMIT: usize = 2_048;

static METER: LazyLock<Meter> = LazyLock::new(|| global::meter("maple-ingest"));

static ORG_METER_PROVIDER: OnceLock<SdkMeterProvider> = OnceLock::new();

/// Registers the delta meter provider used by per-org operational counters.
/// Call once during startup before request handlers emit metrics.
pub fn set_org_meter_provider(provider: SdkMeterProvider) {
    drop(ORG_METER_PROVIDER.set(provider));
}

/// View bounding per-interval cardinality on the delta per-org operational
/// meter provider.
pub fn org_operational_cardinality_view(_instrument: &Instrument) -> Option<Stream> {
    Stream::builder()
        .with_cardinality_limit(ORG_OPERATIONAL_CARDINALITY_LIMIT)
        .build()
        .ok()
}

/// View bounding series cardinality on the cumulative operational meter
/// provider.
pub fn operational_cardinality_view(_instrument: &Instrument) -> Option<Stream> {
    Stream::builder()
        .with_cardinality_limit(OPERATIONAL_CARDINALITY_LIMIT)
        .build()
        .ok()
}

/// Bounds for every `_seconds` histogram, from a 0.1 ms fsync to the 300 s max queue age.
/// The SDK's defaults are sized for milliseconds: in seconds they put nearly everything
/// in one bucket, so quantiles read the same whatever the latency.
const SECONDS_BOUNDS: [f64; 19] = [
    0.0001, 0.000_25, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5,
    5.0, 10.0, 30.0, 60.0, 300.0,
];

/// Bounds for every byte-size histogram, 256 B to 64 MiB in steps of four.
const BYTES_BOUNDS: [f64; 10] = [
    256.0,
    1_024.0,
    4_096.0,
    16_384.0,
    65_536.0,
    262_144.0,
    1_048_576.0,
    4_194_304.0,
    16_777_216.0,
    67_108_864.0,
];

fn seconds_histogram(
    meter: &Meter,
    name: &'static str,
    description: &'static str,
) -> Histogram<f64> {
    meter
        .f64_histogram(name)
        .with_unit("s")
        .with_description(description)
        .with_boundaries(SECONDS_BOUNDS.to_vec())
        .build()
}

fn bytes_histogram(
    meter: &Meter,
    name: &'static str,
    description: &'static str,
) -> Histogram<u64> {
    meter
        .u64_histogram(name)
        .with_unit("By")
        .with_description(description)
        .with_boundaries(BYTES_BOUNDS.to_vec())
        .build()
}

static ORG_METER: LazyLock<Meter> = LazyLock::new(|| {
    ORG_METER_PROVIDER.get().map_or_else(
        || global::meter(ORG_OPERATIONAL_METER_NAME),
        |provider| provider.meter(ORG_OPERATIONAL_METER_NAME),
    )
});

static REQUESTS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_requests_total")
        .with_description("Ingest requests processed, by signal and outcome")
        .build()
});

static ITEMS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_items_total")
        .with_description("Telemetry items (spans, logs, metric points) accepted")
        .build()
});

static ORG_THROTTLED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_org_throttled_total")
        .with_description("Requests rejected by per-org limits")
        .build()
});

static ORG_DATA_LOSS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_org_data_loss_total")
        .with_description(
            "Requests rejected in a way that loses the sender's telemetry, by org and signal",
        )
        .build()
});

static PARTIAL_WRITE_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_partial_write_total")
        .with_description(
            "Requests that failed after part of their rows were durable, by signal and reason",
        )
        .build()
});

static BACKPRESSURE_SHED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_backpressure_shed_total")
        .with_description("Frames shed because a lane's bounded export channel was full")
        .build()
});

static REPLAY_SESSION_TRUNCATED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_replay_session_truncated_total")
        .with_description("Replay sessions that reached their maximum recorded byte size")
        .build()
});

static REPLAY_SESSION_CHUNK_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_replay_session_chunk_dropped_total")
        .with_description("Replay chunks rejected because their session was already truncated")
        .build()
});

static REPLAY_BLOB_PUT_FAILED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_replay_blob_put_failed_total")
        .with_description("Replay chunks rejected because their payload could not be stored")
        .build()
});

static COOKIELESS_FAILED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_cookieless_failed_total")
        .with_description("Cookieless salt reads, visit claims and touches that failed or timed out")
        .build()
});

static CLOUDFLARE_BATCHES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_cloudflare_batches_total")
        .with_description("Cloudflare Logpush batches received")
        .build()
});

static CLOUDFLARE_VALIDATION_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_cloudflare_validation_total")
        .with_description("Cloudflare Logpush validation pings received")
        .build()
});

static CLOUDFLARE_AUTH_FAILURES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_cloudflare_auth_failures_total")
        .with_description("Cloudflare Logpush requests rejected for bad auth")
        .build()
});

static CLOUDFLARE_PARSE_FAILURES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_cloudflare_parse_failures_total")
        .with_description("Cloudflare Logpush requests rejected for unparseable payloads")
        .build()
});

static CLOUDFLARE_RECORDS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_cloudflare_records_total")
        .with_description("Cloudflare Logpush log records parsed")
        .build()
});

static GCP_ENTRIES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_gcp_entries_total")
        .with_description("Cloud Logging entries accepted from GCP Pub/Sub pushes")
        .build()
});

static GCP_AUTH_FAILURES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_gcp_auth_failures_total")
        .with_description("GCP Pub/Sub pushes rejected for bad auth")
        .build()
});

static GCP_PARSE_FAILURES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_gcp_parse_failures_total")
        .with_description("GCP Pub/Sub pushes acked and dropped: body was not a LogEntry")
        .build()
});

static GCP_DISABLED_DROPS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_gcp_disabled_drops_total")
        .with_description("GCP Pub/Sub pushes acked and dropped: log forwarding is off")
        .build()
});

static PROMETHEUS_REQUESTS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_prometheus_requests_total")
        .with_description("Prometheus remote write requests processed, by outcome")
        .build()
});

static PROMETHEUS_SAMPLES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_prometheus_samples_total")
        .with_description("Prometheus remote write samples accepted as metric data points")
        .build()
});

static PROMETHEUS_SAMPLES_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_prometheus_samples_dropped_total")
        .with_description(
            "Prometheus remote write samples, native histograms and exemplars not stored, by reason",
        )
        .build()
});

static SOURCE_PAUSED_DROPS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_source_paused_drops_total")
        .with_description("Requests from a paused source, answered with success and dropped")
        .build()
});

static INGEST_RULES_FETCH_FAILED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_rules_fetch_failed_total")
        .with_description("Ingest rule lookups that failed; the last-known rules were served")
        .build()
});

static INGEST_RULES_INVALID_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_rules_invalid_total")
        .with_description("Stored ingest rules that failed to parse or compile and were skipped")
        .build()
});

static INGEST_RULES_DROPPED_BYTES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_rules_dropped_bytes_total")
        .with_description("Encoded bytes of records an ingest drop rule removed before storage")
        .build()
});

static NON_FINITE_POINTS_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_non_finite_points_dropped_total")
        .with_description("Metric points not stored because their value or sum is NaN or infinite")
        .build()
});

static INGEST_RULE_STATS_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_rule_stats_dropped_total")
        .with_description("Ingest rule stat rows discarded after repeated failed flushes")
        .build()
});

static SENTINEL_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_sentinel_total")
        .with_description("Requests authenticated with the sentinel test token")
        .build()
});

/// Requests abandoned by the gateway deadline. The signal that saturation is
/// being shed rather than queued — before this existed the same condition was
/// invisible in error rates because a hung request never fails.
static REQUEST_TIMEOUTS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_request_timeouts_total")
        .with_description("Requests abandoned after exceeding the gateway request timeout")
        .build()
});

/// Frames dropped for exceeding `INGEST_QUEUE_MAX_AGE_SECS`. This is deliberate
/// data loss and must be alertable: non-zero means a downstream target stalled
/// long enough that the gateway chose to cut the backlog rather than let the
/// accept path keep queueing behind it.
static QUEUE_AGE_SHED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    ORG_METER
        .u64_counter("ingest_queue_age_shed_total")
        .with_description("Rows shed because their frame exceeded the lane's max queue age")
        .build()
});

static WAL_SHARD_FULL_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_shard_full_total")
        .with_description("WAL appends rejected because the shard file was full")
        .build()
});

static WAL_SEGMENTS_SEALED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_segments_sealed_total")
        .with_description("WAL segments closed at the size threshold and replaced by a new one")
        .build()
});

static WAL_SHIPPED_BYTES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_shipped_bytes_total")
        .with_description("WAL segment bytes uploaded to the durability object store")
        .build()
});

static WAL_SHIP_OUTCOMES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_ship_outcomes_total")
        .with_description(
            "Sealed WAL segments by ship outcome: shipped, exported inside the ship grace, \
             dropped because the shipper queue was full, or a failed upload attempt",
        )
        .build()
});

static WAL_FRAMES_RECOVERED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_frames_recovered_total")
        .with_description("Frames re-committed from another task's orphaned WAL segments")
        .build()
});

static WAL_REPLAY_READ_FAILURES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_replay_read_failures_total")
        .with_description("Failed reads of a WAL segment during replay; its lane stays closed")
        .build()
});

static EXPORT_BATCH_HELD_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_export_batch_held_total")
        .with_description("Failed attempts to build an export batch; its lane waits and retries")
        .build()
});

static WAL_RECLAIMED_BYTES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_reclaimed_bytes_total")
        .with_description("WAL bytes freed by deleting fully exported segments")
        .build()
});

static WAL_DLQ_ROWS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_wal_dlq_rows_total")
        .with_description(
            "Exhausted export batch rows routed to the S3 dead-letter store, by outcome",
        )
        .build()
});

static EXPORT_QUEUE_PAYLOAD_BYTES: LazyLock<Gauge<u64>> = LazyLock::new(|| {
    METER
        .u64_gauge("ingest_export_queue_payload_bytes")
        .with_unit("By")
        .with_description("Inline frame payload bytes currently held in export lane channels")
        .build()
});

static FORWARD_RESPONSES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_forward_responses_total")
        .with_description("Responses from the downstream collector, by status bucket")
        .build()
});

static NATIVE_ROWS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_native_rows_total")
        .with_description("Rows accepted by the native warehouse pipeline")
        .build()
});

static NATIVE_SAMPLED_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_native_sampled_dropped_total")
        .with_description("Rows dropped by sampling in the native pipeline")
        .build()
});

static TINYBIRD_EXPORT_ROWS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_tinybird_export_rows_total")
        .with_description("Rows successfully exported to Tinybird")
        .build()
});

static TINYBIRD_EXPORT_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_tinybird_export_dropped_total")
        .with_description("Rows dropped while exporting to Tinybird")
        .build()
});

static TINYBIRD_EXPORT_RETRIES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_tinybird_export_retries_total")
        .with_description("Retry attempts while exporting to Tinybird")
        .build()
});

static CLICKHOUSE_EXPORT_ROWS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_clickhouse_export_rows_total")
        .with_description("Rows successfully exported to self-managed ClickHouse")
        .build()
});

static CLICKHOUSE_EXPORT_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_clickhouse_export_dropped_total")
        .with_description("Rows dropped while exporting to self-managed ClickHouse")
        .build()
});

static CLICKHOUSE_EXPORT_RETRIES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_clickhouse_export_retries_total")
        .with_description("Retry attempts while exporting to self-managed ClickHouse")
        .build()
});

static AUTUMN_ENTITLEMENT_DECISIONS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("autumn_entitlement_decisions_total")
        .with_description("Autumn entitlement decisions, by cache outcome")
        .build()
});

static SELF_TRACE_SPANS_DROPPED_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("ingest_self_trace_spans_dropped_total")
        .with_description("Gateway spans not exported because memory answered, by span name")
        .build()
});

static AUTUMN_FLUSHES_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("autumn_track_flushes_total")
        .with_description("Autumn usage-tracking flush cycles, by outcome")
        .build()
});

static REQUESTS_IN_FLIGHT: LazyLock<UpDownCounter<i64>> = LazyLock::new(|| {
    METER
        .i64_up_down_counter("ingest_requests_in_flight")
        .with_description("In-flight ingest requests")
        .build()
});

static DECODE_MEMORY_RESERVED_BYTES: LazyLock<Gauge<u64>> = LazyLock::new(|| {
    METER
        .u64_gauge("ingest_decode_memory_reserved_bytes")
        .with_description("Memory reserved by request bodies being decoded, process-wide")
        .with_unit("By")
        .build()
});

static ORG_REQUESTS_IN_FLIGHT: LazyLock<Gauge<u64>> = LazyLock::new(|| {
    METER
        .u64_gauge("ingest_org_requests_in_flight")
        .with_description("In-flight ingest requests per org")
        .build()
});

static ORG_QUEUE_BYTES: LazyLock<Gauge<u64>> = LazyLock::new(|| {
    METER
        .u64_gauge("ingest_org_queue_bytes")
        .with_unit("By")
        .with_description("Bytes queued for export per org")
        .build()
});

static WAL_SHARD_BYTES: LazyLock<Gauge<u64>> = LazyLock::new(|| {
    METER
        .u64_gauge("ingest_wal_shard_bytes")
        .with_unit("By")
        .with_description("Bytes held by a WAL lane's segments on disk")
        .build()
});

static STORAGE_LEDGER_DROPPED_ROWS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("storage_ledger_dropped_rows_total")
        .with_description("Storage ledger rows dropped unwritten because too many were pending")
        .build()
});

static STORAGE_LEDGER_UNCONFIRMED_ROWS_TOTAL: LazyLock<Counter<u64>> = LazyLock::new(|| {
    METER
        .u64_counter("storage_ledger_unconfirmed_rows_total")
        .with_description("Storage ledger rows whose write may have committed, so they were not retried")
        .build()
});

static AUTUMN_PENDING_GB: LazyLock<Gauge<f64>> = LazyLock::new(|| {
    METER
        .f64_gauge("autumn_track_pending_gb")
        .with_description("Unflushed Autumn usage accumulated in memory, in GB")
        .build()
});

static REQUEST_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_request_duration_seconds",
        "Ingest request handling latency",
    )
});

static KEY_RESOLUTION_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_key_resolution_duration_seconds",
        "Ingest key resolution latency",
    )
});

static REQUEST_BODY_BYTES: LazyLock<Histogram<u64>> = LazyLock::new(|| {
    bytes_histogram(
        &METER,
        "ingest_request_body_bytes",
        "Raw (possibly compressed) request body size",
    )
});

static DECODED_BODY_BYTES: LazyLock<Histogram<u64>> = LazyLock::new(|| {
    bytes_histogram(
        &METER,
        "ingest_decoded_body_bytes",
        "Decompressed request payload size",
    )
});

static WAL_COMMIT_BYTES: LazyLock<Histogram<u64>> = LazyLock::new(|| {
    bytes_histogram(
        &METER,
        "ingest_wal_commit_bytes",
        "Bytes committed per WAL append",
    )
});

/// How long frames actually waited in their lane before export. The companion
/// to `ingest_queue_age_shed_total`: this shows the backlog building, that one
/// shows it being cut.
static QUEUE_AGE_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_queue_age_seconds",
        "Age of a frame when its export batch was assembled",
    )
});

/// Split three ways on purpose. A WAL append is `lock -> write -> fsync`, and
/// when `ingest.wal_commit` blows up these are the only numbers that say which
/// of the three it was: lock wait dominating means the lane count is the ceiling
/// (more lanes / more vCPU helps), fsync dominating means the device is the
/// ceiling (more lanes just redistribute the same IO). Without this split the
/// only way to tell them apart was to read the source.
static WAL_APPEND_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_wal_append_duration_seconds",
        "Total WAL append latency: lock wait, write and the covering sync",
    )
});

/// From an append's write to the sync that covers it: the in-flight sync it
/// queued behind, plus its own batch's sync.
static WAL_SYNC_WAIT_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_wal_sync_wait_duration_seconds",
        "Time a written WAL frame waited for the sync that made it durable",
    )
});

/// Frames one group-commit sync made durable. Its count is the fsync count.
static WAL_SYNC_BATCH_FRAMES: LazyLock<Histogram<u64>> = LazyLock::new(|| {
    METER
        .u64_histogram("ingest_wal_sync_batch_frames")
        .with_description("WAL frames made durable by one group-commit sync")
        .with_boundaries(vec![1.0, 2.0, 4.0, 8.0, 16.0, 32.0, 64.0, 128.0, 256.0])
        .build()
});

static WAL_LOCK_WAIT_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_wal_lock_wait_duration_seconds",
        "Time spent waiting for a WAL lane's append mutex",
    )
});

static WAL_FSYNC_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_wal_fsync_duration_seconds",
        "Time spent in one sync_data on a WAL segment, once per batch",
    )
});

static EXPORT_BATCH_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_export_batch_duration_seconds",
        "WAL export batch processing latency",
    )
});

static WAL_EXPORTED_BYTES: LazyLock<Histogram<u64>> = LazyLock::new(|| {
    bytes_histogram(
        &METER,
        "ingest_wal_exported_bytes",
        "Bytes drained from the WAL per export batch",
    )
});

static FORWARD_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_forward_duration_seconds",
        "Downstream collector forward latency",
    )
});

static NATIVE_ACCEPT_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_native_accept_duration_seconds",
        "Native warehouse pipeline accept latency",
    )
});

static TINYBIRD_EXPORT_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_tinybird_export_duration_seconds",
        "Tinybird export request latency",
    )
});

static CLICKHOUSE_EXPORT_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "ingest_clickhouse_export_duration_seconds",
        "Self-managed ClickHouse export request latency",
    )
});

static AUTUMN_FLUSH_DURATION_SECONDS: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds_histogram(
        &METER,
        "autumn_track_flush_duration_seconds",
        "Autumn usage-tracking flush cycle latency",
    )
});

/// A request entered the gateway; pair with [`request_finished`].
pub fn request_started() {
    REQUESTS_IN_FLIGHT.add(1, &[]);
}

/// A request left the gateway; pair with [`request_started`].
pub fn request_finished() {
    REQUESTS_IN_FLIGHT.add(-1, &[]);
}

/// Records a completed request: its latency and a counter increment.
pub fn request_completed(signal: &str, status: &str, error_kind: &str, duration_secs: f64) {
    REQUEST_DURATION_SECONDS.record(
        duration_secs,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("status", status.to_owned()),
        ],
    );
    REQUESTS_TOTAL.add(
        1,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("status", status.to_owned()),
            KeyValue::new("error_kind", error_kind.to_owned()),
        ],
    );
}

/// Telemetry items accepted from a request payload.
pub fn items_accepted(signal: &str, count: u64) {
    ITEMS_TOTAL.add(count, &[KeyValue::new("signal", signal.to_owned())]);
}

/// A request was rejected by a per-org limit (`reason` is `in_flight` or `queue_bytes`).
pub fn org_throttled(org_id: &str, reason: &'static str) {
    ORG_THROTTLED_TOTAL.add(
        1,
        &[
            KeyValue::new("org_id", org_id.to_owned()),
            KeyValue::new("reason", reason),
        ],
    );
}

/// A request was rejected in a way that destroys the sender's telemetry — an
/// undecodable body or an invalid OTLP payload (see `rejection_loses_data`).
///
/// Carries `org_id`, which `ingest_requests_total` deliberately does not. That
/// omission is why a bug rejecting 99.2% of one org's logs read as a diffuse
/// platform-wide ~19% and nobody looked: the shape of the failure — *one* tenant
/// at *total* loss — was averaged away. Labeling is affordable here precisely
/// because this counter only moves when something is broken; a healthy fleet
/// emits no series at all.
/// `ingest_org_data_loss_total` by `error_kind` since start, readable in-process so
/// tests can see a refusal was counted.
static DATA_LOSS_BY_KIND: LazyLock<std::sync::Mutex<HashMap<String, u64>>> =
    LazyLock::new(Default::default);

pub fn data_loss_count(error_kind: &str) -> u64 {
    DATA_LOSS_BY_KIND
        .lock()
        .map_or(0, |counts| counts.get(error_kind).copied().unwrap_or(0))
}

pub fn org_data_loss(org_id: &str, signal: &str, error_kind: &str) {
    org_data_loss_count(org_id, signal, error_kind, 1);
}

/// Records `count` items one request lost under `error_kind`.
pub fn org_data_loss_count(org_id: &str, signal: &str, error_kind: &str, count: u64) {
    if let Ok(mut counts) = DATA_LOSS_BY_KIND.lock() {
        *counts.entry(error_kind.to_owned()).or_default() += count;
    }
    ORG_DATA_LOSS_TOTAL.add(
        count,
        &[
            KeyValue::new("org_id", org_id.to_owned()),
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("error_kind", error_kind.to_owned()),
        ],
    );
}

/// A frame was shed because its export lane's bounded channel was full
/// (backpressure) — typically a stalled destination that cannot drain fast
/// enough. Counted per shed event, symmetric with `org_throttled`.
pub fn backpressure_shed(org_id: &str, destination: &str, signal: &str) {
    BACKPRESSURE_SHED_TOTAL.add(
        1,
        &[
            KeyValue::new("org_id", org_id.to_owned()),
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("signal", signal.to_owned()),
        ],
    );
}

/// A replay session crossed its byte ceiling — counted once, on the chunk that
/// crossed it. Recording stops here; every later chunk lands in
/// `replay_session_chunk_dropped`.
pub fn replay_session_truncated(org_id: &str) {
    REPLAY_SESSION_TRUNCATED_TOTAL.add(1, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// A chunk was rejected because its session had already been truncated. A high
/// ratio against `replay_session_truncated` means one org keeps recording long
/// after it stopped being stored — worth an SDK-side sampling conversation.
pub fn replay_session_chunk_dropped(org_id: &str) {
    REPLAY_SESSION_CHUNK_DROPPED_TOTAL.add(1, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// A replay chunk's payload could not be written to the blob store, so the
/// chunk was rejected and no index row was enqueued. The SDK does not retry, so
/// every increment here is a permanent gap in a recording — this should sit at
/// zero, and it is the signal to watch during the R2 cutover.
pub fn replay_blob_put_failed(org_id: &str) {
    REPLAY_BLOB_PUT_FAILED_TOTAL.add(1, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// A cookieless store call failed (`stage`: `salt`, `claim` or `touch`). A failed salt
/// sends rows unidentified and a failed claim bills nothing, so this should sit at zero.
pub fn cookieless_failed(stage: &'static str) {
    COOKIELESS_FAILED_TOTAL.add(1, &[KeyValue::new("stage", stage)]);
}

/// Memory request bodies being decoded hold right now; requests are shed near the budget.
pub fn decode_memory_reserved(bytes: u64) {
    DECODE_MEMORY_RESERVED_BYTES.record(bytes, &[]);
}

fn record_org_requests_in_flight(gauge: &Gauge<u64>, org_id: &str, value: u64) {
    gauge.record(value, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// Current in-flight request count observed on an org limiter. Uses the
/// cumulative operational meter (`operational_cardinality_view`) so sustained
/// load stays visible across export intervals while bounding series cardinality.
pub fn org_requests_in_flight(org_id: &str, value: u64) {
    record_org_requests_in_flight(&ORG_REQUESTS_IN_FLIGHT, org_id, value);
}

/// A paused source's request was accepted and its data dropped.
pub fn source_paused_drop(org_id: &str, signal: &str) {
    SOURCE_PAUSED_DROPS_TOTAL.add(
        1,
        &[
            KeyValue::new("org_id", org_id.to_owned()),
            KeyValue::new("signal", signal.to_owned()),
        ],
    );
}

/// An org's ingest rules could not be loaded.
pub fn ingest_rules_fetch_failed(org_id: &str) {
    INGEST_RULES_FETCH_FAILED_TOTAL.add(1, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// Stored rules of an org that were skipped as invalid.
pub fn ingest_rules_invalid(org_id: &str, count: u64) {
    INGEST_RULES_INVALID_TOTAL.add(count, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// Bytes an org's drop rules removed from one payload.
pub fn ingest_rules_dropped_bytes(org_id: &str, signal: &str, bytes: u64) {
    INGEST_RULES_DROPPED_BYTES_TOTAL.add(
        bytes,
        &[
            KeyValue::new("org_id", org_id.to_owned()),
            KeyValue::new("signal", signal.to_owned()),
        ],
    );
}

/// Metric points of `org_id` left out because JSON cannot carry their number.
pub fn non_finite_points_dropped(org_id: &str, count: u64) {
    NON_FINITE_POINTS_DROPPED_TOTAL.add(count, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// Rule stat rows given up on after repeated failed flushes.
pub fn ingest_rule_stats_dropped(rows: u64) {
    INGEST_RULE_STATS_DROPPED_TOTAL.add(rows, &[]);
}

/// A request used the sentinel test token.
pub fn sentinel(signal: &str) {
    SENTINEL_TOTAL.add(1, &[KeyValue::new("signal", signal.to_owned())]);
}

/// Ingest key resolution latency.
pub fn key_resolution_duration(duration_secs: f64) {
    KEY_RESOLUTION_DURATION_SECONDS.record(duration_secs, &[]);
}

/// Raw request body size.
pub fn request_body_bytes(signal: &str, bytes: u64) {
    REQUEST_BODY_BYTES.record(bytes, &[KeyValue::new("signal", signal.to_owned())]);
}

/// Decompressed request payload size.
pub fn decoded_body_bytes(signal: &str, bytes: u64) {
    DECODED_BODY_BYTES.record(bytes, &[KeyValue::new("signal", signal.to_owned())]);
}

/// A Cloudflare Logpush batch was received.
pub fn cloudflare_batch(dataset: &str, is_validation: bool) {
    CLOUDFLARE_BATCHES_TOTAL.add(
        1,
        &[
            KeyValue::new("dataset", dataset.to_owned()),
            KeyValue::new("validation", if is_validation { "true" } else { "false" }),
        ],
    );
    if is_validation {
        CLOUDFLARE_VALIDATION_TOTAL.add(1, &[KeyValue::new("dataset", dataset.to_owned())]);
    }
}

/// A Cloudflare Logpush request failed authentication.
pub fn cloudflare_auth_failure(dataset: &str) {
    CLOUDFLARE_AUTH_FAILURES_TOTAL.add(1, &[KeyValue::new("dataset", dataset.to_owned())]);
}

/// A Cloudflare Logpush request failed parsing.
pub fn cloudflare_parse_failure(dataset: &str) {
    CLOUDFLARE_PARSE_FAILURES_TOTAL.add(1, &[KeyValue::new("dataset", dataset.to_owned())]);
}

/// Log records parsed from a Cloudflare Logpush batch.
pub fn cloudflare_records(dataset: &str, count: u64) {
    CLOUDFLARE_RECORDS_TOTAL.add(count, &[KeyValue::new("dataset", dataset.to_owned())]);
}

/// A Prometheus remote write request completed (`status` is `ok` or `error`).
pub fn prometheus_request(status: &'static str, error_kind: &str) {
    PROMETHEUS_REQUESTS_TOTAL.add(
        1,
        &[
            KeyValue::new("status", status),
            KeyValue::new("error_kind", error_kind.to_owned()),
        ],
    );
}

/// What one Prometheus remote write request carried: the samples that became
/// data points, and what was not stored by `reason`.
pub fn prometheus_samples(accepted: u64, dropped: &[(&'static str, u64)]) {
    if accepted > 0 {
        PROMETHEUS_SAMPLES_TOTAL.add(accepted, &[]);
    }
    for (reason, count) in dropped {
        if *count > 0 {
            PROMETHEUS_SAMPLES_DROPPED_TOTAL.add(*count, &[KeyValue::new("reason", *reason)]);
        }
    }
}

/// A Cloud Logging entry pushed by GCP Pub/Sub was accepted.
pub fn gcp_entry() {
    GCP_ENTRIES_TOTAL.add(1, &[]);
}

/// A GCP Pub/Sub push failed authentication.
pub fn gcp_auth_failure() {
    GCP_AUTH_FAILURES_TOTAL.add(1, &[]);
}

/// A GCP Pub/Sub push was acked and dropped because its body was not a LogEntry.
pub fn gcp_parse_failure() {
    GCP_PARSE_FAILURES_TOTAL.add(1, &[]);
}

/// A GCP Pub/Sub push was acked and dropped because the connector has log
/// forwarding turned off.
pub fn gcp_disabled_drop() {
    GCP_DISABLED_DROPS_TOTAL.add(1, &[]);
}

static PARTIAL_WRITE_BY_REASON: LazyLock<std::sync::Mutex<HashMap<String, u64>>> =
    LazyLock::new(Default::default);

/// Partial writes counted for `reason` in this process, for tests.
pub fn partial_write_count(reason: &str) -> u64 {
    PARTIAL_WRITE_BY_REASON
        .lock()
        .map_or(0, |counts| counts.get(reason).copied().unwrap_or(0))
}

/// A request failed or was dropped after part of its rows were written, so that
/// part is exported and a resend stores it again.
pub fn partial_write(signal: &str, reason: &str) {
    if let Ok(mut counts) = PARTIAL_WRITE_BY_REASON.lock() {
        *counts.entry(reason.to_owned()).or_default() += 1;
    }
    PARTIAL_WRITE_TOTAL.add(
        1,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("reason", reason.to_owned()),
        ],
    );
}

/// A WAL append was rejected because the lane file is full. `shard` is the real
/// shard; `destination` distinguishes the per-destination lane within it.
pub fn wal_shard_full(shard: usize, destination: &str) {
    WAL_SHARD_FULL_TOTAL.add(
        1,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// Bytes committed in a single WAL append.
pub fn wal_commit_bytes(shard: usize, destination: &str, bytes: u64) {
    WAL_COMMIT_BYTES.record(
        bytes,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// A request was abandoned by the gateway deadline. `route` is the matched route
/// pattern, never a raw URI — one ingest route carries a path parameter, and a
/// label per connector id is unbounded cardinality.
pub fn request_timed_out(route: &str) {
    REQUEST_TIMEOUTS_TOTAL.add(1, &[KeyValue::new("route", route.to_owned())]);
}

/// Age of a frame at the moment its export batch was assembled.
pub fn queue_age(destination: &str, signal: &str, seconds: f64) {
    QUEUE_AGE_SECONDS.record(
        seconds,
        &[
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("signal", signal.to_owned()),
        ],
    );
}

/// Rows shed because their frame exceeded the lane's max queue age.
pub fn queue_age_shed(org_id: &str, destination: &str, datasource: &str, rows: u64) {
    QUEUE_AGE_SHED_TOTAL.add(
        rows,
        &[
            KeyValue::new("org_id", org_id.to_owned()),
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("datasource", datasource.to_owned()),
        ],
    );
}

/// The three phases of one WAL append, recorded together so their ratio is
/// readable on a single dashboard. See `WAL_APPEND_DURATION_SECONDS`.
pub fn wal_append_durations(
    shard: usize,
    destination: &str,
    lock_wait_seconds: f64,
    sync_wait_seconds: f64,
    total_seconds: f64,
) {
    let labels = [
        KeyValue::new("shard", shard.to_string()),
        KeyValue::new("destination", destination.to_owned()),
    ];
    WAL_LOCK_WAIT_DURATION_SECONDS.record(lock_wait_seconds, &labels);
    WAL_SYNC_WAIT_DURATION_SECONDS.record(sync_wait_seconds, &labels);
    WAL_APPEND_DURATION_SECONDS.record(total_seconds, &labels);
}

/// One group-commit sync on a WAL lane and how many frames it covered.
pub fn wal_sync(shard: usize, destination: &str, fsync_seconds: f64, frames: u64) {
    let labels = [
        KeyValue::new("shard", shard.to_string()),
        KeyValue::new("destination", destination.to_owned()),
    ];
    WAL_FSYNC_DURATION_SECONDS.record(fsync_seconds, &labels);
    WAL_SYNC_BATCH_FRAMES.record(frames, &labels);
}

/// Bytes a WAL lane currently holds on disk, exported prefix included.
pub fn wal_shard_bytes(shard: usize, destination: &str, bytes: u64) {
    WAL_SHARD_BYTES.record(
        bytes,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// A lane sealed its active segment and opened the next one.
pub fn wal_segment_sealed(shard: usize, destination: &str) {
    WAL_SEGMENTS_SEALED_TOTAL.add(
        1,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// A sealed WAL segment reached the durability object store. Counted as an
/// outcome too, so the uploaded share of sealed segments reads off one metric.
pub fn wal_segment_shipped(shard: usize, destination: &str, bytes: u64) {
    WAL_SHIPPED_BYTES_TOTAL.add(
        bytes,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
    wal_ship_outcome(shard, destination, "shipped", String::new());
}

fn wal_ship_outcome(shard: usize, destination: &str, outcome: &'static str, detail: String) {
    WAL_SHIP_OUTCOMES_TOTAL.add(
        1,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("outcome", outcome),
            KeyValue::new("error.type", detail),
        ],
    );
}

/// The segment exported inside the ship grace, so there was nothing to protect.
/// The expected outcome for nearly every segment in a healthy pipeline.
pub fn wal_ship_skipped(shard: usize, destination: &str) {
    wal_ship_outcome(shard, destination, "exported_first", String::new());
}

/// The shipper queue was full, so this segment stays local-only. Sustained
/// non-zero means the object store cannot keep up with segment rotation.
pub fn wal_ship_dropped(shard: usize, destination: &str) {
    wal_ship_outcome(shard, destination, "queue_full", String::new());
}

/// An upload or delete against the object store failed.
pub fn wal_ship_failed(shard: usize, destination: &str, error_kind: &str) {
    wal_ship_outcome(shard, destination, "failed", error_kind.to_owned());
}

/// Frames re-committed from a dead task's orphaned segments.
pub fn wal_frames_recovered(frames: u64) {
    WAL_FRAMES_RECOVERED_TOTAL.add(frames, &[]);
}

/// One failed read of a segment the background replay is retrying. Its lane refuses
/// requests until a read succeeds, so a steady rate means a host with a bad disk.
pub fn wal_replay_read_failed(shard: usize, destination: &str) {
    WAL_REPLAY_READ_FAILURES_TOTAL.add(
        1,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// One failed attempt to read or build a batch the export worker is holding its lane for.
/// A steady rate means a lane that exports nothing until its reads succeed.
pub fn export_batch_held(shard: usize, destination: &str) {
    EXPORT_BATCH_HELD_TOTAL.add(
        1,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// Bytes freed by deleting segments the export cursor has moved past.
pub fn wal_segments_reclaimed(shard: usize, destination: &str, reclaimed_bytes: u64) {
    WAL_RECLAIMED_BYTES_TOTAL.add(
        reclaimed_bytes,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// Exhausted export batch rows handled by the S3 dead-letter store
/// (`outcome` is `quarantined`, `unconfigured`, `failed`, or `decompress_failed`).
pub fn wal_dlq_outcome(signal: &str, destination: &str, outcome: &'static str, rows: u64) {
    WAL_DLQ_ROWS_TOTAL.add(
        rows,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("outcome", outcome),
        ],
    );
}

/// Inline frame payload bytes currently resident in RAM across all export lane channels.
pub fn export_queue_payload_bytes(bytes: u64) {
    EXPORT_QUEUE_PAYLOAD_BYTES.record(bytes, &[]);
}

fn record_org_queue_bytes(gauge: &Gauge<u64>, org_id: &str, bytes: u64) {
    gauge.record(bytes, &[KeyValue::new("org_id", org_id.to_owned())]);
}

/// Current bytes queued for export observed on an org limiter. Uses the
/// cumulative operational meter (`operational_cardinality_view`) so sustained
/// backlog stays visible across export intervals while bounding series cardinality.
pub fn org_queue_bytes(org_id: &str, bytes: u64) {
    record_org_queue_bytes(&ORG_QUEUE_BYTES, org_id, bytes);
}

/// Latency and exported-byte size of a completed WAL export batch.
///
/// `destination` separates the Tinybird and ClickHouse lanes of one shard, which
/// otherwise drain into the same series.
pub fn export_batch_completed(
    shard: usize,
    destination: &str,
    signal: &str,
    duration_secs: f64,
    exported_bytes: u64,
) {
    EXPORT_BATCH_DURATION_SECONDS.record(
        duration_secs,
        &[
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
    WAL_EXPORTED_BYTES.record(
        exported_bytes,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("shard", shard.to_string()),
            KeyValue::new("destination", destination.to_owned()),
        ],
    );
}

/// A response was received from the downstream collector.
pub fn forward_response(signal: &str, upstream_status: &'static str, upstream_pool: &str) {
    FORWARD_RESPONSES_TOTAL.add(
        1,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("upstream_status", upstream_status),
            KeyValue::new("upstream_pool", upstream_pool.to_owned()),
        ],
    );
}

/// Downstream collector forward latency.
pub fn forward_duration(signal: &str, upstream_pool: &str, duration_secs: f64) {
    FORWARD_DURATION_SECONDS.record(
        duration_secs,
        &[
            KeyValue::new("signal", signal.to_owned()),
            KeyValue::new("upstream_pool", upstream_pool.to_owned()),
        ],
    );
}

/// Native warehouse pipeline accept latency.
pub fn native_accept_duration(signal: &str, duration_secs: f64) {
    NATIVE_ACCEPT_DURATION_SECONDS
        .record(duration_secs, &[KeyValue::new("signal", signal.to_owned())]);
}

/// Rows accepted by the native warehouse pipeline.
pub fn native_rows(signal: &str, count: u64) {
    NATIVE_ROWS_TOTAL.add(count, &[KeyValue::new("signal", signal.to_owned())]);
}

/// Rows dropped by sampling in the native pipeline.
pub fn native_sampled_dropped(signal: &str, count: u64) {
    NATIVE_SAMPLED_DROPPED_TOTAL.add(count, &[KeyValue::new("signal", signal.to_owned())]);
}

/// A successful Tinybird export: latency and exported row count.
///
/// `destination` is always `tinybird`; the label is kept because the export
/// path is per-lane and the dashboards query it.
pub fn tinybird_export_succeeded(
    destination: &str,
    datasource: &str,
    retention_days: Option<u16>,
    duration_secs: f64,
    rows: u64,
) {
    TINYBIRD_EXPORT_DURATION_SECONDS.record(
        duration_secs,
        &[
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("datasource", datasource.to_owned()),
            KeyValue::new("status", "2xx"),
        ],
    );
    TINYBIRD_EXPORT_ROWS_TOTAL.add(
        rows,
        &[
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("datasource", datasource.to_owned()),
            KeyValue::new("retention_days", retention_days_label(retention_days)),
        ],
    );
}

/// The stamp a batch's rows carry: one of the ten ladder periods, or `none` for a
/// table no retention policy reaches.
fn retention_days_label(retention_days: Option<u16>) -> String {
    retention_days.map_or_else(|| "none".to_owned(), |days| days.to_string())
}

/// Rows dropped while exporting to Tinybird (`status` is an HTTP code or `retries_exhausted`).
pub fn tinybird_export_dropped(
    destination: &str,
    datasource: &str,
    retention_days: Option<u16>,
    status: &str,
    rows: u64,
) {
    TINYBIRD_EXPORT_DROPPED_TOTAL.add(
        rows,
        &[
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("datasource", datasource.to_owned()),
            KeyValue::new("retention_days", retention_days_label(retention_days)),
            KeyValue::new("status", status.to_owned()),
        ],
    );
}

/// A Tinybird export attempt was retried (`status` is an HTTP code or `transport`).
pub fn tinybird_export_retry(destination: &str, datasource: &str, status: &str) {
    TINYBIRD_EXPORT_RETRIES_TOTAL.add(
        1,
        &[
            KeyValue::new("destination", destination.to_owned()),
            KeyValue::new("datasource", datasource.to_owned()),
            KeyValue::new("status", status.to_owned()),
        ],
    );
}

/// A successful ClickHouse export: latency and exported row count.
pub fn clickhouse_export_succeeded(datasource: &str, status: &str, duration_secs: f64, rows: u64) {
    let attrs = [
        KeyValue::new("datasource", datasource.to_owned()),
        KeyValue::new("status", status.to_owned()),
    ];
    CLICKHOUSE_EXPORT_DURATION_SECONDS.record(duration_secs, &attrs);
    CLICKHOUSE_EXPORT_ROWS_TOTAL.add(rows, &attrs);
}

/// Rows dropped while exporting to ClickHouse (`status` is a bucket or internal reason).
pub fn clickhouse_export_dropped(datasource: &str, status: &str, rows: u64) {
    CLICKHOUSE_EXPORT_DROPPED_TOTAL.add(
        rows,
        &[
            KeyValue::new("datasource", datasource.to_owned()),
            KeyValue::new("status", status.to_owned()),
        ],
    );
}

/// A ClickHouse export attempt was retried (`status` is a bucket or internal reason).
pub fn clickhouse_export_retry(datasource: &str, status: &str) {
    CLICKHOUSE_EXPORT_RETRIES_TOTAL.add(
        1,
        &[
            KeyValue::new("datasource", datasource.to_owned()),
            KeyValue::new("status", status.to_owned()),
        ],
    );
}

/// An Autumn usage-tracking flush cycle completed (`status` is `ok`, `dropped`, or `error`).
pub fn autumn_flush(status: &'static str, duration_secs: f64) {
    AUTUMN_FLUSH_DURATION_SECONDS.record(duration_secs, &[]);
    AUTUMN_FLUSHES_TOTAL.add(1, &[KeyValue::new("status", status)]);
}

/// An entitlement decision was served (`source` is `hit` or `miss`). The miss
/// rate is what says whether the decision cache is doing its job.
pub fn autumn_entitlement_decision(source: &'static str) {
    AUTUMN_ENTITLEMENT_DECISIONS_TOTAL.add(1, &[KeyValue::new("source", source)]);
}

/// One of the gateway's own spans was left out of the export (`span` is its name).
/// A jump against the request count means the drop rule matches too much.
pub fn self_trace_span_dropped(span: String) {
    SELF_TRACE_SPANS_DROPPED_TOTAL.add(1, &[KeyValue::new("span", span)]);
}

/// Storage ledger rows dropped unwritten: the store failed long enough to pass the pending cap.
pub fn storage_ledger_dropped_rows(rows: u64) {
    STORAGE_LEDGER_DROPPED_ROWS_TOTAL.add(rows, &[]);
}

/// Storage ledger rows logged and not retried: the write may have committed, so its bytes are unconfirmed.
pub fn storage_ledger_unconfirmed_rows(rows: u64) {
    STORAGE_LEDGER_UNCONFIRMED_ROWS_TOTAL.add(rows, &[]);
}

/// Unflushed Autumn usage currently held in memory, in GB.
pub fn autumn_pending_gb(value: f64) {
    AUTUMN_PENDING_GB.record(value, &[]);
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry_sdk::error::OTelSdkResult;
    use opentelemetry_sdk::metrics::data::{AggregatedMetrics, MetricData, ResourceMetrics, ScopeMetrics};
    use opentelemetry_sdk::metrics::exporter::PushMetricExporter;
    use opentelemetry_sdk::metrics::periodic_reader_with_async_runtime::PeriodicReader;
    use opentelemetry_sdk::metrics::Temporality;
    use opentelemetry_sdk::runtime::Tokio as OtelTokio;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    #[derive(Clone, Debug)]
    struct ExportedPoint {
        metric: String,
        org_id: Option<String>,
        value: u64,
        overflow: bool,
        temporality: Option<Temporality>,
    }

    #[derive(Clone)]
    struct CaptureExporter {
        points: Arc<Mutex<Vec<ExportedPoint>>>,
        temporality: Temporality,
    }

    impl CaptureExporter {
        fn new(temporality: Temporality) -> Self {
            Self {
                points: Arc::new(Mutex::new(Vec::new())),
                temporality,
            }
        }

        fn drain(&self) -> Vec<ExportedPoint> {
            self.points
                .lock()
                .map(|mut guard| guard.drain(..).collect())
                .unwrap_or_default()
        }
    }

    impl PushMetricExporter for CaptureExporter {
        async fn export(&self, metrics: &ResourceMetrics) -> OTelSdkResult {
            if let Ok(mut points) = self.points.lock() {
                for scope in metrics.scope_metrics() {
                    for metric in scope.metrics() {
                        match metric.data() {
                            AggregatedMetrics::U64(MetricData::Sum(sum)) => {
                                for point in sum.data_points() {
                                    points.push(ExportedPoint {
                                        metric: metric.name().to_owned(),
                                        org_id: point
                                            .attributes()
                                            .find(|kv| kv.key.as_str() == "org_id")
                                            .map(|kv| kv.value.as_str().into_owned()),
                                        value: point.value(),
                                        overflow: point
                                            .attributes()
                                            .any(|kv| kv.key.as_str() == "otel.metric.overflow"),
                                        temporality: Some(sum.temporality()),
                                    });
                                }
                            }
                            AggregatedMetrics::U64(MetricData::Gauge(gauge)) => {
                                for point in gauge.data_points() {
                                    points.push(ExportedPoint {
                                        metric: metric.name().to_owned(),
                                        org_id: point
                                            .attributes()
                                            .find(|kv| kv.key.as_str() == "org_id")
                                            .map(|kv| kv.value.as_str().into_owned()),
                                        value: point.value(),
                                        overflow: point
                                            .attributes()
                                            .any(|kv| kv.key.as_str() == "otel.metric.overflow"),
                                        temporality: None,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            Ok(())
        }

        fn force_flush(&self) -> OTelSdkResult {
            Ok(())
        }

        fn shutdown_with_timeout(&self, _timeout: Duration) -> OTelSdkResult {
            Ok(())
        }

        fn temporality(&self) -> Temporality {
            self.temporality
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn org_operational_cardinality_view_caps_series_and_uses_delta() {
        let exporter = CaptureExporter::new(Temporality::Delta);
        let reader = PeriodicReader::builder(exporter.clone(), OtelTokio)
            .with_interval(Duration::from_hours(1))
            .build();
        let provider = SdkMeterProvider::builder()
            .with_reader(reader)
            .with_view(org_operational_cardinality_view)
            .build();
        let counter = provider
            .meter(ORG_OPERATIONAL_METER_NAME)
            .u64_counter("ingest_org_throttled_total")
            .build();

        for i in 0..(ORG_OPERATIONAL_CARDINALITY_LIMIT + 25) {
            counter.add(
                1,
                &[
                    KeyValue::new("org_id", format!("org_{i}")),
                    KeyValue::new("reason", "in_flight"),
                ],
            );
        }
        provider.force_flush().expect("force_flush");

        let points = exporter.drain();
        assert!(
            points
                .iter()
                .all(|point| point.temporality == Some(Temporality::Delta)),
            "org operational counters must export delta"
        );
        assert!(
            points.iter().any(|point| point.overflow),
            "series past ORG_OPERATIONAL_CARDINALITY_LIMIT must fold into overflow"
        );
        assert!(
            points.len() <= ORG_OPERATIONAL_CARDINALITY_LIMIT + 1,
            "series count must stay bounded by ORG_OPERATIONAL_CARDINALITY_LIMIT"
        );
        drop(provider.shutdown());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn org_gauges_preserve_org_id_label_and_bound_cardinality() {
        let exporter = CaptureExporter::new(Temporality::Cumulative);
        let reader = PeriodicReader::builder(exporter.clone(), OtelTokio)
            .with_interval(Duration::from_hours(1))
            .build();
        let provider = SdkMeterProvider::builder()
            .with_reader(reader)
            .with_view(operational_cardinality_view)
            .build();
        let meter = provider.meter("maple-ingest-test");
        let in_flight_gauge = meter.u64_gauge("ingest_org_requests_in_flight").build();
        let queue_bytes_gauge = meter.u64_gauge("ingest_org_queue_bytes").build();

        record_org_requests_in_flight(&in_flight_gauge, "org_a", 3);
        record_org_requests_in_flight(&in_flight_gauge, "org_b", 5);
        record_org_queue_bytes(&queue_bytes_gauge, "org_a", 1024);
        record_org_queue_bytes(&queue_bytes_gauge, "org_b", 2048);

        // Two consecutive flushes with no intervening writes must both export the
        // held gauge values so sustained load never disappears from dashboards.
        for _ in 0..2 {
            provider.force_flush().expect("force_flush");
            let points = exporter.drain();
            let in_flight: HashMap<String, u64> = points
                .iter()
                .filter(|point| point.metric == "ingest_org_requests_in_flight")
                .filter_map(|point| Some((point.org_id.clone()?, point.value)))
                .collect();
            let queue_bytes: HashMap<String, u64> = points
                .iter()
                .filter(|point| point.metric == "ingest_org_queue_bytes")
                .filter_map(|point| Some((point.org_id.clone()?, point.value)))
                .collect();
            assert_eq!(in_flight.get("org_a"), Some(&3));
            assert_eq!(in_flight.get("org_b"), Some(&5));
            assert_eq!(queue_bytes.get("org_a"), Some(&1024));
            assert_eq!(queue_bytes.get("org_b"), Some(&2048));
        }

        for i in 0..(OPERATIONAL_CARDINALITY_LIMIT + 15) {
            record_org_requests_in_flight(&in_flight_gauge, &format!("org_{i}"), 1);
        }
        provider.force_flush().expect("force_flush");
        let capped: Vec<_> = exporter
            .drain()
            .into_iter()
            .filter(|point| point.metric == "ingest_org_requests_in_flight")
            .collect();
        assert!(
            capped.iter().any(|point| point.overflow),
            "per-org gauge series past OPERATIONAL_CARDINALITY_LIMIT must fold into overflow"
        );
        assert!(
            capped.len() <= OPERATIONAL_CARDINALITY_LIMIT + 1,
            "per-org gauge series count must stay bounded"
        );
        drop(provider.shutdown());
    }

    /// Collects each histogram's bounds and bucket counts by metric name.
    #[derive(Clone, Default)]
    struct BucketExporter(Arc<Mutex<HashMap<String, (Vec<f64>, Vec<u64>)>>>);

    impl PushMetricExporter for BucketExporter {
        async fn export(&self, metrics: &ResourceMetrics) -> OTelSdkResult {
            let mut seen = self.0.lock().unwrap();
            for metric in metrics.scope_metrics().flat_map(ScopeMetrics::metrics) {
                let buckets = match metric.data() {
                    AggregatedMetrics::F64(MetricData::Histogram(histogram)) => histogram
                        .data_points()
                        .next()
                        .map(|point| (point.bounds().collect(), point.bucket_counts().collect())),
                    AggregatedMetrics::U64(MetricData::Histogram(histogram)) => histogram
                        .data_points()
                        .next()
                        .map(|point| (point.bounds().collect(), point.bucket_counts().collect())),
                    _ => None,
                };
                if let Some(buckets) = buckets {
                    seen.insert(metric.name().to_owned(), buckets);
                }
            }
            Ok(())
        }

        fn force_flush(&self) -> OTelSdkResult {
            Ok(())
        }

        fn shutdown_with_timeout(&self, _timeout: Duration) -> OTelSdkResult {
            Ok(())
        }

        fn temporality(&self) -> Temporality {
            Temporality::Cumulative
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn histogram_bounds_survive_the_view_and_separate_real_values() {
        let exporter = BucketExporter::default();
        let reader = PeriodicReader::builder(exporter.clone(), OtelTokio)
            .with_interval(Duration::from_hours(1))
            .build();
        // The view production registers: it must not reset the bounds to the defaults.
        let provider = SdkMeterProvider::builder()
            .with_reader(reader)
            .with_view(operational_cardinality_view)
            .build();
        let meter = provider.meter("maple-ingest-test");
        let seconds = seconds_histogram(&meter, "latency_seconds", "latency");
        // A fast fsync, a slow one, a Tinybird export and a slow request.
        for value in [0.0002, 0.002, 0.11, 4.0] {
            seconds.record(value, &[]);
        }
        let bytes = bytes_histogram(&meter, "size_bytes", "size");
        for value in [700, 144_000, 4_000_000] {
            bytes.record(value, &[]);
        }
        provider.force_flush().expect("force_flush");

        let seen = exporter.0.lock().unwrap().clone();
        for (name, bounds, values) in [
            ("latency_seconds", SECONDS_BOUNDS.as_slice(), 4),
            ("size_bytes", BYTES_BOUNDS.as_slice(), 3),
        ] {
            let (exported, counts) = &seen[name];
            assert_eq!(exported, bounds, "{name}");
            assert_eq!(
                counts.iter().filter(|count| **count == 1).count(),
                values,
                "{name}: every value gets its own bucket, got {counts:?}"
            );
        }
        drop(provider.shutdown());
    }
}
