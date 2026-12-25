//! Unit and fake-backend tests of the gateway binary, with the fixtures they share.
mod audit_trail_ingest;
mod aws_firehose;
mod cloudflare_logpush;
mod cookieless_visitors;
mod credentials;
mod delivery;
mod enrichment;
mod gcp_logpush;
mod grpc;
mod hardening_tests;
mod ingest_rules;
mod otlp_ingest;
/// What OTLP says a receiver answers with: retryable throttles, permanent
/// refusals, export responses and `Status` bodies.
mod otlp_protocol;
mod payload;
mod product_events;
mod profile_exports;
/// Prometheus remote write, posted over HTTP to the gateway's own routes.
mod prometheus_write;
mod replay_blob;
mod replay_meta;
mod resolvers;
/// The retention policy read with a key, and the stamp it puts on every row.
mod retention_stamps;
mod secret_keyring;
mod session_events;

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE, RETRY_AFTER};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use dashmap::DashMap;
use flate2::write::GzEncoder;
use flate2::Compression;
use maple_ingest::decode_budget::DecodeMemory;
use maple_ingest::decompress::gunzip_bounded;
use maple_ingest::gcp_logging;
use maple_ingest::gcp_push_auth::GooglePushAuth;
use maple_ingest::otel::rejection_loses_data;
use maple_ingest::retention::{RetentionOverrides, RetentionStamps};
use maple_ingest::row_budget::ROW_PIECE_BYTES;
use maple_ingest::telemetry::{
    ClickHouseBreakerConfig, DatasourceNames, PipelineError, TelemetryPipeline, TinybirdConfig,
};
use moka::future::Cache;
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_sdk::trace::{SamplingDecision, SamplingResult, ShouldSample};
use prost::Message;
use reqwest::Client;
use serde_json::Value as JsonValue;
use tracing_subscriber::layer::SubscriberExt;

use crate::admission::{ApiError, OrgInFlightLimiter};
use crate::autumn::{AutumnEntitlements, AutumnTracker, BillingOrgResolver};
use crate::aws_firehose::{
    handle_aws_firehose, FIREHOSE_ACCESS_KEY_HEADER, FIREHOSE_REQUEST_ID_HEADER,
};
use crate::config::{
    clickhouse_allow_private_endpoints, hash_ingest_key, invalid_ingest_key_message,
    parse_fleet_size, parse_sample_ratio, AppConfig, KeyStoreBackend, WriteMode,
    DEFAULT_MAX_ROW_EXPANSION, DEFAULT_PUBLIC_KEY_RATE_LIMIT_RPS,
};
use crate::cookieless_visitors::CookielessVisitors;
use crate::credentials::LogpushQuery;
use crate::delivery::api_error_from_pipeline;
use crate::enrichment::{enrich_decoded_payload, source_id_claim};
use crate::gcp_logpush::handle_gcp_logpush;
use crate::grpc::GRPC_LOGS_SERVICE;
use crate::key_store::{
    postgres_client_span, AttributeMappingRow, AwsConnectionRow, ClickHouseTargetRow, ConnectorRow,
    GcpConnectorRow, KeyRow, KeyStore, OrgKeyRow, OrgRouting, PostgresKeyStore, PostgresTarget,
    PullSourceRow, RetentionRow, SamplingPolicyRow, SourceRow,
};
use crate::payload::{decode_otlp_payload, DecodedPayload, PayloadFormat};
use crate::replay_blob::ReplaySessionBudget;
use crate::resolvers::{
    ingest_key_last_known_cache, ingest_key_refresh_backoff_cache, key_lookup_semaphore,
    key_refresh_semaphore, org_routing_last_known_cache, org_routing_refresh_backoff_cache,
    recent_key_rejections_cache, recent_key_uses_cache, source_claims_cache,
    AttributeMappingResolver, AwsConnectionResolver, ClickHouseTargetResolver,
    CloudflareConnectorResolver, GcpConnectorResolver, IngestKeyResolver, OrgRoutingResolver,
    SamplingPolicyResolver, VercelProjectNameResolver, INGEST_KEY_REFRESH_BACKOFF,
    INGEST_KEY_STALE_GRACE, ORG_ROUTING_READ_TIMEOUT, VERCEL_PROJECT_NAMES_TTL,
};
use crate::rules_gateway::{
    IngestRuleResolver, IngestRuleRows, IngestRuleStatRow, IngestRuleStatsSink,
};
use crate::self_telemetry::{
    SelfTraceSampler, SkipMemoryHits, LOG_FILTER_DIRECTIVES, SPAN_FILTER_DIRECTIVES,
};
use crate::sources::{self, PauseWindow, SourceConfigRow, SourceRateLimiter};
use crate::storage_ledger::{LedgerWriteError, StorageLedgerRow, StorageLedgerSink};
use crate::{
    cors_layer, current_time_millis, otel_status_for_rejection, request_timeout_middleware,
    AppState, IngestKeyType, ResolvedIngestKey, Signal,
};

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

/// Counts the spans that reach the exporter.
#[derive(Clone, Debug, Default)]
struct ExportedCount(Arc<AtomicU64>);

impl opentelemetry_sdk::trace::SpanProcessor for ExportedCount {
    fn on_start(&self, _: &mut opentelemetry_sdk::trace::Span, _: &opentelemetry::Context) {}

    fn on_end(&self, _: opentelemetry_sdk::trace::SpanData) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }

    fn force_flush(&self) -> opentelemetry_sdk::error::OTelSdkResult {
        Ok(())
    }

    fn shutdown_with_timeout(&self, _: Duration) -> opentelemetry_sdk::error::OTelSdkResult {
        Ok(())
    }
}

#[test]
fn only_plain_memory_hits_are_left_out_of_self_traces() {
    use opentelemetry::trace::{Span as _, Status, Tracer as _, TracerProvider as _};
    use opentelemetry::KeyValue;

    const HIT: (&str, bool) = ("maple.ingest.cache_hit", true);
    const AUTH: &str = "ingest.authenticate";
    const BILLING: &str = "ingest.entitlement_check";

    let exported = |name: &'static str, attributes: &[(&'static str, bool)], micros, status| {
        let count = ExportedCount::default();
        let provider = opentelemetry_sdk::trace::SdkTracerProvider::builder()
            .with_span_processor(SkipMemoryHits(count.clone()))
            .build();
        let tracer = provider.tracer("test");
        let start = std::time::UNIX_EPOCH;
        let mut span = tracer
            .span_builder(name)
            .with_start_time(start)
            .with_attributes(attributes.iter().map(|(key, value)| KeyValue::new(*key, *value)))
            .start(&tracer);
        span.set_status(status);
        span.end_with_timestamp(start + Duration::from_micros(micros));
        count.0.load(Ordering::Relaxed) == 1
    };

    assert!(!exported(AUTH, &[HIT], 20, Status::Unset));
    assert!(!exported(BILLING, &[HIT, ("maple.billing.allowed", true)], 20, Status::Unset));

    assert!(exported("ingest.decode", &[HIT], 20, Status::Unset), "another stage");
    assert!(exported(AUTH, &[("maple.ingest.cache_hit", false)], 20, Status::Unset), "a miss");
    assert!(exported(AUTH, &[HIT], 1_000, Status::Unset), "a slow hit");
    assert!(exported(AUTH, &[HIT], 20, Status::Ok), "a refused key");
    assert!(exported(AUTH, &[HIT], 20, Status::error("down")), "an error");
    assert!(exported(AUTH, &[HIT, ("maple.ingest.auth.stale", true)], 20, Status::Unset));
    assert!(exported(BILLING, &[HIT, ("maple.billing.stale", true)], 20, Status::Unset));
    assert!(exported(BILLING, &[HIT, ("maple.billing.allowed", false)], 20, Status::Unset));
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

fn decode_json(signal: Signal, payload: &str) -> Result<DecodedPayload, ApiError> {
    decode_otlp_payload(signal, PayloadFormat::Json, payload.as_bytes()).map(|(mut decoded, _)| {
        enrich_decoded_payload(&mut decoded, &test_key(), &[]);
        decoded
    })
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
            usage_mirror: None,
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

/// A logs export of one record carrying `attributes` empty attributes: two
/// bytes each on the wire, a whole `KeyValue` each once decoded.
fn many_empty_attributes(attributes: usize) -> ExportLogsServiceRequest {
    let mut request = test_log_request("many attributes");
    request.resource_logs[0].scope_logs[0].log_records[0].attributes =
        vec![KeyValue::default(); attributes];
    request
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

fn gzip_headers(raw_key: &str) -> HeaderMap {
    let mut headers = test_headers(raw_key);
    headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
    headers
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
fn postgres_key_store_builds_pool_with_timeouts() {
    let store = PostgresKeyStore::new("postgres://user:pass@127.0.0.1:5432/maple", false);
    assert!(
        store.is_ok(),
        "deadpool pool with timeouts must build cleanly with Tokio1 runtime: {:?}",
        store.err()
    );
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

const GCP_PUSH_TEST_KEY_N: &str = include_str!("../testdata/gcp-push-test-key.n");

fn gcp_push_test_keys() -> maple_ingest::gcp_push_auth::Keys {
    maple_ingest::gcp_push_auth::Keys::from([(
        "key-1".to_owned(),
        maple_ingest::gcp_push_auth::RsaKey {
            n: URL_SAFE_NO_PAD.decode(GCP_PUSH_TEST_KEY_N.trim()).unwrap(),
            e: vec![1, 0, 1],
        },
    )])
}

const AWS_CONNECTION: &str = "6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e5f";
const AWS_STREAM_SECRET: &str = "aws-stream-secret";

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

/// A body no decoder accepts, so a billing refusal for it means the
/// entitlement gate answered before any decoder saw it.
const UNDECODABLE_BODY: &[u8] = b"neither gzip nor protobuf nor json";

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

// A v3 envelope sealed by SecretBox.ts for org "org_fixture" and `ch_url` = CH_URL under
// FIXTURE_KEY. The same triple is opened in packages/backend/src/platform/secret-slots.test.ts.
const CH_URL: &str = "https://ch.example.com:8443";
const V3_CIPHERTEXT: &str = "v3.IGjfnBNl.xeDTFXH6xa2O+HjUIA==";
const V3_IV: &str = "AAECAwQFBgcICQoL";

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

const DEFAULT_SOURCE_UUID: &str = "5b1d3c7e-9a2f-4b6d-8e0c-1f2a3b4c5d6e";
const INTEGRATION_SOURCE_UUID: &str = "7c2e4d8f-0b3a-4c7e-9f1d-2a3b4c5d6e7f";

fn public_id(uuid: &str) -> String {
    sources::public_source_id(uuid).expect("a uuid")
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

const CLOUDFLARE_BATCH: &[u8] =
    b"{\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":200}\n";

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

async fn next_forwarded_logs(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<Bytes>,
) -> ExportLogsServiceRequest {
    let body = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("forwarded")
        .expect("forward channel should stay open");
    ExportLogsServiceRequest::decode(body).expect("protobuf")
}
