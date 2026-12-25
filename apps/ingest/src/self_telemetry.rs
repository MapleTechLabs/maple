use std::collections::HashMap;
use std::time::{Duration, Instant};

use maple_ingest::metrics;
use maple_ingest::otel::{build_resource, ResourceConfig};
use maple_ingest::usage_metrics::{usage_cardinality_view, UsageMetrics};
use opentelemetry::trace::TracerProvider as _;
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::{
    Compression as OtlpCompression, ExporterBuildError, LogExporter, MetricExporter, Protocol,
    SpanExporter, WithExportConfig, WithHttpConfig,
};
use opentelemetry_sdk::error::OTelSdkResult;
use opentelemetry_sdk::logs::log_processor_with_async_runtime::BatchLogProcessor;
use opentelemetry_sdk::logs::SdkLoggerProvider;
use opentelemetry_sdk::metrics::periodic_reader_with_async_runtime::PeriodicReader;
use opentelemetry_sdk::metrics::{SdkMeterProvider, Temporality};
use opentelemetry_sdk::runtime::Tokio as OtelTokio;
use opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor;
use opentelemetry_sdk::trace::{
    BatchConfigBuilder, Sampler, SamplingDecision, SamplingResult, SdkTracerProvider, ShouldSample,
    SpanData, SpanProcessor,
};
use opentelemetry_sdk::Resource;
use tracing::warn;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::Layer as _;

use crate::config::{AppConfig, UsageMirror};

/// Resolve the deployment environment in maple's canonical priority order.
/// MAPLE_ENVIRONMENT is what apps/api/alchemy.run.ts and friends set via
/// resolveDeploymentEnvironment(stage); DEPLOYMENT_ENV is a manual override of last resort.
pub(crate) fn resolve_deployment_env() -> String {
    std::env::var("MAPLE_ENVIRONMENT")
        .or_else(|_| std::env::var("DEPLOYMENT_ENV"))
        .unwrap_or_else(|_| "development".to_owned())
}

pub(crate) struct TelemetryProviders {
    pub(crate) tracer: SdkTracerProvider,
    pub(crate) logger: SdkLoggerProvider,
}

/// Registry-wide filter: what reaches the OTel span layer. Spans are always
/// `info`, so this must stay at `info` regardless of log verbosity.
pub(crate) const SPAN_FILTER_DIRECTIVES: &str = "maple_ingest=info,tower_http=info";
/// Default per-layer filter for the stdout and OTLP-log layers (`RUST_LOG`
/// overrides). Hot-path `info!` logs are dropped in production by default.
pub(crate) const LOG_FILTER_DIRECTIVES: &str = "maple_ingest=warn,tower_http=warn";

#[expect(
    clippy::too_many_lines,
    reason = "linear construction of one OTel pipeline; every step feeds the next"
)]
pub(crate) fn init_tracing(
    config: &AppConfig,
    service_instance_id: &str,
    host_attributes: &[opentelemetry::KeyValue],
) -> Option<TelemetryProviders> {
    // Two filters on purpose. The registry-wide filter is pinned at `info`
    // because every gateway span (`ingest`, `ingest.authenticate`, the Postgres
    // client spans, …) is an `info_span!`; a global `warn` filter discards them
    // before `tracing_opentelemetry` ever sees them and the gateway goes silent
    // in its own traces. Log verbosity is a per-layer filter on the stdout and
    // OTLP-log layers only: `RUST_LOG` still overrides it, default `warn`.
    let env_filter = tracing_subscriber::EnvFilter::new(SPAN_FILTER_DIRECTIVES);
    let log_filter = || {
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| LOG_FILTER_DIRECTIVES.into())
    };

    let fmt_layer = tracing_subscriber::fmt::layer()
        .with_target(false)
        .compact()
        .with_filter(log_filter());

    let deployment_env = resolve_deployment_env();
    let forward_endpoint = &config.forward_endpoint;
    let loopback =
        endpoint_loopback_to_self(forward_endpoint, config.port, config.otlp_grpc_port);

    if !should_export_self_telemetry(
        config.forward_endpoint_configured,
        forward_endpoint,
        config.port,
        config.otlp_grpc_port,
    ) {
        if config.forward_endpoint_configured && loopback {
            eprintln!(
                "INGEST_FORWARD_OTLP_ENDPOINT={forward_endpoint} resolves to this server's bind port; skipping OTel exporter to avoid recursion"
            );
        }
        tracing_subscriber::registry()
            .with(env_filter)
            .with(fmt_layer)
            .init();
        return None;
    }

    let resource = build_resource(ResourceConfig {
        service_name: "ingest",
        service_namespace: "core",
        service_version: env!("CARGO_PKG_VERSION"),
        service_instance_id: service_instance_id.to_owned(),
        deployment_env,
        internal_org_id: config.internal_org_id.clone(),
        host_attributes: host_attributes.to_vec(),
    });

    let exporter = match SpanExporter::builder()
        .with_http()
        .with_endpoint(format!("{forward_endpoint}/v1/traces"))
        .with_protocol(Protocol::HttpBinary)
        .with_compression(OtlpCompression::Gzip)
        .build()
    {
        Ok(exporter) => exporter,
        Err(error) => {
            eprintln!(
                "Failed to build OTLP span exporter: {error}; falling back to stdout-only tracing"
            );
            tracing_subscriber::registry()
                .with(env_filter)
                .with(fmt_layer)
                .init();
            return None;
        }
    };
    let log_exporter = match LogExporter::builder()
        .with_http()
        .with_endpoint(format!("{forward_endpoint}/v1/logs"))
        .with_protocol(Protocol::HttpBinary)
        .with_compression(OtlpCompression::Gzip)
        .build()
    {
        Ok(exporter) => exporter,
        Err(error) => {
            eprintln!(
                "Failed to build OTLP log exporter: {error}; falling back to stdout-only tracing"
            );
            tracing_subscriber::registry()
                .with(env_filter)
                .with(fmt_layer)
                .init();
            return None;
        }
    };

    // Sized for the per-request child spans (ingest.authenticate / .decode /
    // .parse / .accept / .encode_rows / .wal_commit): a sampled request emits ~7
    // spans, not 1. At 2048 the queue held only a few seconds of that volume, so
    // a brief export stall silently dropped spans, parents and children alike.
    // Head volume is INGEST_SELF_TRACE_SAMPLE_RATIO (see `SelfTraceSampler`);
    // the queue is sized for the unsampled default.
    let batch_config = BatchConfigBuilder::default()
        .with_max_queue_size(8192)
        .with_max_export_batch_size(1024)
        .with_scheduled_delay(Duration::from_secs(5))
        .build();

    let processor = BatchSpanProcessor::builder(exporter, OtelTokio)
        .with_batch_config(batch_config)
        .build();

    let provider = SdkTracerProvider::builder()
        .with_resource(resource.clone())
        .with_sampler(SelfTraceSampler::new(config.self_trace_sample_ratio))
        .with_span_processor(SkipMemoryHits(processor))
        .build();
    // The runtime argument is not optional here: the runtime-less
    // `logs::BatchLogProcessor` drives exports from its own OS thread
    // ("OpenTelemetry.Logs.BatchProcessor"), which has no Tokio reactor, and the
    // reqwest-backed OTLP exporter panics there with "there is no reactor
    // running". Spans and metrics already use their async-runtime variants.
    let log_processor = BatchLogProcessor::builder(log_exporter, OtelTokio)
        .with_batch_config(
            opentelemetry_sdk::logs::BatchConfigBuilder::default()
                .with_max_queue_size(2048)
                .with_max_export_batch_size(512)
                .with_scheduled_delay(Duration::from_secs(5))
                .build(),
        )
        .build();
    let logger_provider = SdkLoggerProvider::builder()
        .with_resource(resource)
        .with_log_processor(log_processor)
        .build();

    let tracer = provider.tracer("maple-ingest");
    let otel_layer = tracing_opentelemetry::layer().with_tracer(tracer);
    let log_layer = OpenTelemetryTracingBridge::new(&logger_provider).with_filter(log_filter());

    tracing_subscriber::registry()
        .with(env_filter)
        .with(fmt_layer)
        .with(log_layer)
        .with(otel_layer)
        .init();

    opentelemetry::global::set_tracer_provider(provider.clone());

    Some(TelemetryProviders {
        tracer: provider,
        logger: logger_provider,
    })
}

/// Head sampler for the gateway's own traces: whole traces by trace id, children
/// following their parent. Sampled spans carry `SampleRate` = 1/ratio, which
/// Maple's throughput math weights by, so request rates still read true.
#[derive(Clone, Debug)]
pub(crate) struct SelfTraceSampler {
    pub(crate) inner: Sampler,
    pub(crate) sample_rate: Option<opentelemetry::KeyValue>,
}

impl SelfTraceSampler {
    pub(crate) fn new(ratio: f64) -> Self {
        Self {
            inner: Sampler::ParentBased(Box::new(Sampler::TraceIdRatioBased(ratio))),
            sample_rate: (ratio < 1.0)
                .then(|| opentelemetry::KeyValue::new("SampleRate", 1.0 / ratio)),
        }
    }
}

impl ShouldSample for SelfTraceSampler {
    fn should_sample(
        &self,
        parent_context: Option<&opentelemetry::Context>,
        trace_id: opentelemetry::trace::TraceId,
        name: &str,
        span_kind: &opentelemetry::trace::SpanKind,
        attributes: &[opentelemetry::KeyValue],
        links: &[opentelemetry::trace::Link],
    ) -> SamplingResult {
        let mut result =
            self.inner
                .should_sample(parent_context, trace_id, name, span_kind, attributes, links);
        if let (SamplingDecision::RecordAndSample, Some(rate)) =
            (&result.decision, &self.sample_rate)
        {
            result.attributes.push(rate.clone());
        }
        result
    }
}

/// A slower check waited on something, so its span is worth keeping. Well under the fastest
/// key store query (about 0.9 ms), so a dropped span is never the parent of one.
const MEMORY_HIT_MAX: Duration = Duration::from_micros(250);

/// Drops the auth and entitlement spans of a check answered from memory: nearly every
/// request has both, and the server span already names the org and the key.
#[derive(Debug)]
pub(crate) struct SkipMemoryHits<P>(pub(crate) P);

impl<P: SpanProcessor> SpanProcessor for SkipMemoryHits<P> {
    fn on_start(&self, span: &mut opentelemetry_sdk::trace::Span, cx: &opentelemetry::Context) {
        self.0.on_start(span, cx);
    }

    fn on_end(&self, span: SpanData) {
        if is_memory_hit(&span) {
            metrics::self_trace_span_dropped(span.name.into_owned());
        } else {
            self.0.on_end(span);
        }
    }

    fn force_flush(&self) -> OTelSdkResult {
        self.0.force_flush()
    }

    fn shutdown_with_timeout(&self, timeout: Duration) -> OTelSdkResult {
        self.0.shutdown_with_timeout(timeout)
    }

    fn set_resource(&mut self, resource: &Resource) {
        self.0.set_resource(resource);
    }
}

/// A refusal, a stale answer or an error is never a plain hit.
fn is_memory_hit(span: &SpanData) -> bool {
    let has = |key: &str, value: bool| {
        span.attributes
            .iter()
            .any(|kv| kv.key.as_str() == key && kv.value == opentelemetry::Value::Bool(value))
    };
    matches!(
        span.name.as_ref(),
        "ingest.authenticate" | "ingest.entitlement_check"
    ) && span.status == opentelemetry::trace::Status::Unset
        && has("maple.ingest.cache_hit", true)
        && !has("maple.ingest.auth.stale", true)
        && !has("maple.billing.stale", true)
        && !has("maple.billing.allowed", false)
        && span
            .end_time
            .duration_since(span.start_time)
            .is_ok_and(|elapsed| elapsed < MEMORY_HIT_MAX)
}

/// Wire up OTLP metric export, mirroring `init_tracing`. The gateway's own
/// operational metrics are pushed to `{forward_endpoint}/v1/metrics` on a
/// periodic interval — the same downstream collector → Tinybird pipeline that
/// carries its traces. Returns `None` (metrics become no-ops) when
/// `INGEST_FORWARD_OTLP_ENDPOINT` is unset or would loop back onto this server.
pub(crate) fn init_metrics(
    config: &AppConfig,
    service_instance_id: &str,
    host_attributes: &[opentelemetry::KeyValue],
) -> Option<SdkMeterProvider> {
    let forward_endpoint = &config.forward_endpoint;
    if !should_export_self_telemetry(
        config.forward_endpoint_configured,
        forward_endpoint,
        config.port,
        config.otlp_grpc_port,
    ) {
        return None;
    }

    let resource = build_resource(ResourceConfig {
        service_name: "ingest",
        service_namespace: "core",
        service_version: env!("CARGO_PKG_VERSION"),
        service_instance_id: service_instance_id.to_owned(),
        deployment_env: resolve_deployment_env(),
        internal_org_id: config.internal_org_id.clone(),
        host_attributes: host_attributes.to_vec(),
    });

    let exporter = match MetricExporter::builder()
        .with_http()
        .with_endpoint(format!("{forward_endpoint}/v1/metrics"))
        .with_protocol(Protocol::HttpBinary)
        .with_compression(OtlpCompression::Gzip)
        .build()
    {
        Ok(exporter) => exporter,
        Err(error) => {
            eprintln!("Failed to build OTLP metric exporter: {error}; metrics disabled");
            return None;
        }
    };

    let reader = PeriodicReader::builder(exporter, OtelTokio)
        .with_interval(Duration::from_secs(30))
        .build();

    let provider = SdkMeterProvider::builder()
        .with_resource(resource)
        .with_reader(reader)
        .with_view(metrics::operational_cardinality_view)
        .build();

    opentelemetry::global::set_meter_provider(provider.clone());

    Some(provider)
}

/// Wire up the delta meter provider for per-org operational counters
/// (`ingest_org_throttled_total`, `ingest_org_data_loss_total`, etc.).
/// Delta temporality resets series each export interval and the cardinality
/// view caps per-interval series so cumulative state cannot grow with tenant churn.
pub(crate) fn init_org_metrics(
    config: &AppConfig,
    service_instance_id: &str,
    host_attributes: &[opentelemetry::KeyValue],
) -> Option<SdkMeterProvider> {
    let forward_endpoint = &config.forward_endpoint;
    if !should_export_self_telemetry(
        config.forward_endpoint_configured,
        forward_endpoint,
        config.port,
        config.otlp_grpc_port,
    ) {
        return None;
    }

    let resource = build_resource(ResourceConfig {
        service_name: "ingest",
        service_namespace: "core",
        service_version: env!("CARGO_PKG_VERSION"),
        service_instance_id: service_instance_id.to_owned(),
        deployment_env: resolve_deployment_env(),
        internal_org_id: config.internal_org_id.clone(),
        host_attributes: host_attributes.to_vec(),
    });

    let exporter = match MetricExporter::builder()
        .with_http()
        .with_endpoint(format!("{forward_endpoint}/v1/metrics"))
        .with_protocol(Protocol::HttpBinary)
        .with_compression(OtlpCompression::Gzip)
        .with_temporality(Temporality::Delta)
        .build()
    {
        Ok(exporter) => exporter,
        Err(error) => {
            eprintln!("Failed to build OTLP org metric exporter: {error}; org metrics disabled");
            return None;
        }
    };

    let reader = PeriodicReader::builder(exporter, OtelTokio)
        .with_interval(Duration::from_secs(30))
        .build();

    let provider = SdkMeterProvider::builder()
        .with_resource(resource)
        .with_reader(reader)
        .with_view(metrics::org_operational_cardinality_view)
        .build();

    metrics::set_org_meter_provider(provider.clone());

    Some(provider)
}

/// Wire up the per-org ingest volume pipeline. Deliberately a *second* meter
/// provider rather than more instruments on the global one, for three reasons:
///
/// - Temporality is an exporter setting in opentelemetry 0.31, and these metrics
///   need [`Temporality::Delta`] to be exact (see `usage_metrics` module docs).
///   Flipping the shared exporter would silently change every operational metric.
/// - It is never installed with `set_meter_provider`, so nothing can accidentally
///   bind a cumulative operational instrument to the delta exporter.
/// - A 60s interval halves the row count versus the operational provider's 30s,
///   which under delta costs nothing but chart granularity below a minute.
///
/// Shares `service_instance_id` with `init_metrics` so both providers describe
/// one process. Skipped under exactly the same conditions as `init_metrics`.
pub(crate) fn init_usage_metrics(
    config: &AppConfig,
    service_instance_id: &str,
    host_attributes: &[opentelemetry::KeyValue],
) -> Option<UsageMetrics> {
    let forward_endpoint = &config.forward_endpoint;
    if !should_export_self_telemetry(
        config.forward_endpoint_configured,
        forward_endpoint,
        config.port,
        config.otlp_grpc_port,
    ) {
        return None;
    }

    let resource = build_resource(ResourceConfig {
        service_name: "ingest",
        service_namespace: "core",
        service_version: env!("CARGO_PKG_VERSION"),
        service_instance_id: service_instance_id.to_owned(),
        deployment_env: resolve_deployment_env(),
        internal_org_id: config.internal_org_id.clone(),
        host_attributes: host_attributes.to_vec(),
    });

    let exporter = match MetricExporter::builder()
        .with_http()
        .with_endpoint(format!("{forward_endpoint}/v1/metrics"))
        .with_protocol(Protocol::HttpBinary)
        .with_compression(OtlpCompression::Gzip)
        .with_temporality(Temporality::Delta)
        .build()
    {
        Ok(exporter) => exporter,
        Err(error) => {
            eprintln!(
                "Failed to build OTLP usage metric exporter: {error}; usage metrics disabled"
            );
            return None;
        }
    };

    let reader = PeriodicReader::builder(exporter, OtelTokio)
        .with_interval(Duration::from_mins(1))
        .build();

    let mut builder = SdkMeterProvider::builder()
        .with_resource(resource)
        .with_reader(reader)
        .with_view(usage_cardinality_view);
    // Each reader keeps its own delta state, so a failing mirror never costs the regional copy.
    if let Some(mirror) = &config.usage_mirror {
        match usage_mirror_exporter(mirror) {
            Ok(exporter) => {
                builder = builder.with_reader(
                    PeriodicReader::builder(exporter, OtelTokio)
                        .with_interval(Duration::from_mins(1))
                        .build(),
                );
            }
            Err(error) => {
                eprintln!("Failed to build usage mirror exporter: {error}; usage is not mirrored");
            }
        }
    }
    let provider = builder.build();

    Some(UsageMetrics::new(provider))
}

/// Sends the usage counters, and nothing else, to another region's public gateway.
fn usage_mirror_exporter(mirror: &UsageMirror) -> Result<MetricExporter, ExporterBuildError> {
    MetricExporter::builder()
        .with_http()
        .with_endpoint(format!("{}/v1/metrics", mirror.endpoint))
        .with_headers(HashMap::from([(
            "authorization".to_owned(),
            format!("Bearer {}", mirror.ingest_key),
        )]))
        .with_protocol(Protocol::HttpBinary)
        .with_compression(OtlpCompression::Gzip)
        .with_temporality(Temporality::Delta)
        .build()
}

pub(crate) fn should_export_self_telemetry(
    forward_endpoint_configured: bool,
    forward_endpoint: &str,
    bind_port: u16,
    otlp_grpc_port: Option<u16>,
) -> bool {
    forward_endpoint_configured
        && !endpoint_loopback_to_self(forward_endpoint, bind_port, otlp_grpc_port)
}

pub(crate) fn endpoint_loopback_to_self(
    forward_endpoint: &str,
    bind_port: u16,
    otlp_grpc_port: Option<u16>,
) -> bool {
    let Ok(parsed) = url::Url::parse(forward_endpoint) else {
        return false;
    };
    let port = parsed.port_or_known_default().unwrap_or(0);
    let port_matches = port == bind_port || otlp_grpc_port.is_some_and(|grpc| port == grpc);
    if !port_matches {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Domain(domain)) => {
            domain.eq_ignore_ascii_case("localhost") || domain.eq_ignore_ascii_case("localhost.")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback()
                || ip.is_unspecified()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|v4| v4.is_loopback() || v4.is_unspecified())
        }
        None => false,
    }
}

/// Resolves once the shared shutdown signal flips to `true` or its sender drops.
pub(crate) async fn wait_for_shutdown(rx: &mut tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

/// Explicit shutdown budget split inside `INGEST_SHUTDOWN_DRAIN_SECS` (90s default):
/// - HTTP + gRPC graceful drain leave `WAL_DRAIN_RESERVE + POST_WAL_FLUSH_RESERVE` (53s)
/// - WAL drain leaves `POST_WAL_FLUSH_RESERVE` (33s)
/// - WAL object-store ship takes at most `WAL_SHIP_SHUTDOWN_TIMEOUT` (8s), leaving
///   `POST_SHIP_FLUSH_RESERVE` (25s)
/// - Autumn shutdown takes at most `AUTUMN_SHUTDOWN_DEADLINE` (10s), leaving
///   `FINAL_FLUSH_RESERVE` (15s)
/// - Background-task wait (`BACKGROUND_TASK_SHUTDOWN_TIMEOUT`, 5s), concurrent final
///   rule-stats + storage-ledger flushes (`FINAL_DB_FLUSH_TIMEOUT`, 5s), and OTel teardown
///   (`OTEL_SHUTDOWN_TIMEOUT`, 5s) each reserve the exact budget of the stages after them.
pub(crate) const WAL_DRAIN_RESERVE: Duration = Duration::from_secs(20);
pub(crate) const WAL_SHIP_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(8);
pub(crate) const OTEL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const FINAL_DB_FLUSH_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const BACKGROUND_TASK_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const FINAL_FLUSH_RESERVE: Duration = Duration::from_secs(
    BACKGROUND_TASK_SHUTDOWN_TIMEOUT.as_secs()
        + FINAL_DB_FLUSH_TIMEOUT.as_secs()
        + OTEL_SHUTDOWN_TIMEOUT.as_secs(),
);
pub(crate) const POST_SHIP_FLUSH_RESERVE: Duration =
    Duration::from_secs(crate::AUTUMN_SHUTDOWN_DEADLINE.as_secs() + FINAL_FLUSH_RESERVE.as_secs());
pub(crate) const POST_WAL_FLUSH_RESERVE: Duration =
    Duration::from_secs(WAL_SHIP_SHUTDOWN_TIMEOUT.as_secs() + POST_SHIP_FLUSH_RESERVE.as_secs());

pub(crate) fn remaining_shutdown_budget(started: Instant, total: Duration) -> Duration {
    total.saturating_sub(started.elapsed())
}

/// Runs a synchronous shutdown hook on a detached OS thread rather than Tokio's
/// `spawn_blocking` pool so a hung OTel exporter cannot block Tokio runtime
/// teardown past the process shutdown deadline.
pub(crate) async fn shutdown_blocking_with_timeout<F>(label: &'static str, budget: Duration, op: F)
where
    F: FnOnce() + Send + 'static,
{
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    if let Err(error) = std::thread::Builder::new()
        .name(format!("shutdown-{label}"))
        .spawn(move || {
            op();
            drop(done_tx.send(()));
        })
    {
        warn!(component = label, %error, "Failed to spawn shutdown thread");
        return;
    }
    if tokio::time::timeout(budget, done_rx).await.is_err() {
        warn!(
            component = label,
            timeout_ms = u64::try_from(budget.as_millis()).unwrap_or(u64::MAX),
            "Timed out waiting for blocking shutdown step"
        );
    }
}

pub(crate) async fn await_shutdown_task(
    label: &'static str,
    handle: tokio::task::JoinHandle<()>,
    budget: Duration,
) {
    let abort_handle = handle.abort_handle();
    if tokio::time::timeout(budget, handle).await.is_err() {
        abort_handle.abort();
        warn!(
            component = label,
            timeout_ms = u64::try_from(budget.as_millis()).unwrap_or(u64::MAX),
            "Timed out waiting for background task to stop; aborted"
        );
    }
}
