use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use maple_ingest::gcp_logging;
use maple_ingest::gcp_push_auth::{GooglePushAuth, PushAuthError};
use maple_ingest::retention::RetentionOverrides;
use maple_ingest::telemetry::{
    AttributeMappingRule, ClickHouseTarget, ClickHouseTargetProvider, MappingOperation,
    MappingSourceContext, SamplingPolicy,
};
use moka::future::Cache;
use tracing::{debug, warn, Instrument, Span};

use crate::config::{hash_ingest_key, SecretKeyring};
use crate::credentials::{MAX_CONNECTOR_SECRET_LEN, MAX_INGEST_KEY_LEN};
use crate::gcp_logpush::{gcp_push_service_account, MAX_GCP_OIDC_TOKEN_LEN};
use crate::key_store::{
    schema_revision_is_compatible, AttributeMappingRow, AwsConnectionIdentity,
    CloudflareConnectorIdentity, GcpConnectorIdentity, IngestKeyIdentity, KeyStore, OrgRouting,
    PullSourceRow, CLOUDFLARE_CONNECTORS_TABLE, GCP_CONNECTORS_TABLE,
};
use crate::sources::{self, PauseWindow, SourcePolicy, SourceRef, SOURCE_TOKEN_PREFIX};
use crate::{
    current_time_millis, IngestKeyType, ResolvedAwsConnection, ResolvedCloudflareConnector,
    ResolvedGcpConnector, ResolvedIngestKey,
};

/// Caps concurrent cold (first-time / unknown) ingest-key DB lookups so an
/// unknown-key flood cannot starve refreshes or the rest of the 8-connection
/// `read_pool` (routing, rules, and policy queries).
pub(crate) const MAX_CONCURRENT_COLD_KEY_LOOKUPS: usize = 4;
/// Dedicated DB lookup slots for refreshing previously-valid ingest keys after
/// their positive cache TTL expires, so legitimate orgs never queue behind an
/// unknown-key flood. `4 + 2 = 6`, preserving at least 2 `read_pool` connections.
pub(crate) const MAX_CONCURRENT_REFRESH_KEY_LOOKUPS: usize = 2;
pub(crate) const KEY_LOOKUP_SEMAPHORE_TIMEOUT: Duration = Duration::from_secs(2);
/// Bounds a refresh read itself, so a stalled connection still leaves time to serve
/// the stale fallback well inside the request deadline.
pub(crate) const KEY_REFRESH_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Bounds an org routing read, so a connection that stops answering falls back to
/// last-known routing instead of holding the request until its deadline.
pub(crate) const ORG_ROUTING_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum grace window past the positive cache TTL during which a previously-valid
/// ingest key may be served stale when its refresh fails with a transient store or
/// timeout error. Bounded by `time_to_live` from the last verified DB read, never
/// extended by stale reads, and immediately cleared on an authoritative miss/revocation.
pub(crate) const INGEST_KEY_STALE_GRACE: Duration = Duration::from_secs(10 * 60);
pub(crate) const INGEST_KEY_LAST_KNOWN_MAX_CAPACITY: u64 = 10_000;
/// Cooldown after a failed refresh of a previously-valid key before probing the
/// store again, preventing hot keys from hammering the refresh slots back-to-back
/// during a store outage.
pub(crate) const INGEST_KEY_REFRESH_BACKOFF: Duration = Duration::from_secs(5);

pub(crate) fn key_lookup_semaphore() -> Arc<tokio::sync::Semaphore> {
    Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_COLD_KEY_LOOKUPS))
}

pub(crate) fn key_refresh_semaphore() -> Arc<tokio::sync::Semaphore> {
    Arc::new(tokio::sync::Semaphore::new(
        MAX_CONCURRENT_REFRESH_KEY_LOOKUPS,
    ))
}

pub(crate) fn ingest_key_last_known_cache(ttl: Duration) -> Cache<String, IngestKeyIdentity> {
    Cache::builder()
        .time_to_live(ttl)
        .max_capacity(INGEST_KEY_LAST_KNOWN_MAX_CAPACITY)
        .build()
}

pub(crate) fn ingest_key_refresh_backoff_cache(ttl: Duration) -> Cache<String, ()> {
    Cache::builder()
        .time_to_live(ttl)
        .max_capacity(INGEST_KEY_LAST_KNOWN_MAX_CAPACITY)
        .build()
}

/// Distinguishes an authoritative miss ("not found / disabled") from a store
/// error inside Moka `try_get_with` singleflight lookups.
#[derive(Clone, Debug)]
pub(crate) enum KeyLookupError {
    NotFound,
    Store(String),
}

/// Releases an in-flight deduplication claim when the spawned background write
/// finishes or is cancelled.
pub(crate) struct InFlightClaim {
    pub(crate) map: Arc<DashMap<String, ()>>,
    pub(crate) key: String,
}

impl Drop for InFlightClaim {
    fn drop(&mut self) {
        drop(self.map.remove(&self.key));
    }
}

pub(crate) struct IngestKeyResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) lookup_hmac_key: String,
    /// Keyed on `key_hash` so raw plaintext ingest keys are never retained in heap cache keys.
    pub(crate) cache: Cache<String, IngestKeyIdentity>,
    /// Bounded stale fallback for previously-valid keys (TTL = positive TTL + grace).
    /// Only populated from positive DB reads, so unknown-key floods cannot evict entries,
    /// and immediately invalidated on an authoritative "not found / revoked" response.
    pub(crate) last_known: Cache<String, IngestKeyIdentity>,
    /// Short backoff after a transient refresh failure for a previously-valid key so hot
    /// keys serve stale without continuously stalling the refresh slots during an outage.
    pub(crate) refresh_backoff: Cache<String, ()>,
    // Authoritative "no such key" results keyed on `key_hash`, so an unknown-key flood
    // is absorbed here instead of amplifying into a Postgres lookup per request.
    pub(crate) negative_cache: Cache<String, ()>,
    pub(crate) routing: Arc<OrgRoutingResolver>,
    /// Source ids whose `last_used_at` was written recently, each held for its write interval.
    pub(crate) recent_key_uses: Cache<String, Duration>,
    /// Token source ids whose `last_rejected_at` was written within the last minute.
    pub(crate) recent_key_rejections: Cache<String, ()>,
    /// Synchronous deduplication guards for background `record_source_used` spawns.
    pub(crate) in_flight_key_uses: Arc<DashMap<String, ()>>,
    /// Synchronous deduplication guards for background `record_source_rejected` spawns.
    pub(crate) in_flight_key_rejections: Arc<DashMap<String, ()>>,
    /// Bounds concurrent cold (first-time / unknown) DB lookups for ingest keys.
    pub(crate) lookup_semaphore: Arc<tokio::sync::Semaphore>,
    /// Dedicated DB lookup slots for refreshing previously-valid ingest keys.
    pub(crate) refresh_lookup_semaphore: Arc<tokio::sync::Semaphore>,
    /// (org id, claim as received) to whether it names one of the org's pull sources,
    /// for `maple_source_id` values sent with the default keys.
    pub(crate) source_claims: Cache<(String, String), SourceClaim>,
    /// Emergency block list, checked before any cache or store lookup.
    pub(crate) blocked_keys: Arc<HashSet<String>>,
}

/// How often one token source's `last_used_at` is rewritten per gateway instance.
pub(crate) const SOURCE_USE_WRITE_INTERVAL: Duration = Duration::from_mins(1);
/// The same for a default source, which every public/private key request touches.
pub(crate) const DEFAULT_SOURCE_USE_WRITE_INTERVAL: Duration = Duration::from_mins(5);
/// Distinct `maple_source_id` claims checked per request; the rest stay unverified.
pub(crate) const MAX_SOURCE_CLAIMS: usize = 8;

/// Expires each recent-use entry after the interval stored as its value.
pub(crate) struct SourceUseExpiry;

impl moka::Expiry<String, Duration> for SourceUseExpiry {
    fn expire_after_create(
        &self,
        _key: &String,
        interval: &Duration,
        _created_at: Instant,
    ) -> Option<Duration> {
        Some(*interval)
    }

    /// An insert over an expired, not yet evicted entry is an update. moka's default keeps the
    /// old remaining time, which is none once expired, so the entry would never expire again.
    fn expire_after_update(
        &self,
        _key: &String,
        interval: &Duration,
        _updated_at: Instant,
        _duration_until_expiry: Option<Duration>,
    ) -> Option<Duration> {
        Some(*interval)
    }
}

/// A cached answer for one `maple_source_id` claim. The pause window is kept
/// rather than a verdict, so a timed pause ends at its deadline while cached.
/// The source's own retention overrides ride along, to stamp the rows it is named on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SourceClaim {
    Unclaimable,
    Claimable(PauseWindow, RetentionOverrides),
}

/// A source a default-key request named and the org owns: its `maple_source_id` as
/// stamped on the resource, and its own retention overrides.
pub(crate) type NamedSource = (String, RetentionOverrides);

/// Verified claims split by whether their source is paused right now.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct VerifiedClaims {
    pub(crate) active: Vec<String>,
    /// Each `active` claim with its source's own retention overrides, set or not: a
    /// source that sets none inherits from the org, never from the default source.
    pub(crate) retention: Vec<NamedSource>,
    pub(crate) paused: Vec<String>,
    /// The store could not be asked: a claim in neither list may still be the org's.
    pub(crate) unresolved: bool,
}

pub(crate) fn source_claims_cache(ttl: Duration) -> Cache<(String, String), SourceClaim> {
    Cache::builder()
        .time_to_live(ttl)
        .max_capacity(50_000)
        .build()
}

pub(crate) fn recent_key_uses_cache() -> Cache<String, Duration> {
    Cache::builder()
        .expire_after(SourceUseExpiry)
        .max_capacity(50_000)
        .build()
}

pub(crate) fn recent_key_rejections_cache() -> Cache<String, ()> {
    Cache::builder()
        .time_to_live(SOURCE_USE_WRITE_INTERVAL)
        .max_capacity(50_000)
        .build()
}

/// How often one Cloudflare connector's health columns are rewritten per outcome.
pub(crate) const CLOUDFLARE_CONNECTOR_HEALTH_WRITE_INTERVAL: Duration = Duration::from_mins(1);
/// Negative cache TTL when no Cloudflare connector row matches `(id, secret_hash)`.
pub(crate) const CLOUDFLARE_MISSING_NEGATIVE_TTL: Duration = Duration::from_secs(30);
/// Short negative cache TTL when a Cloudflare connector exists but is disabled,
/// bounding DB traffic from a still-pushing Logpush job while allowing quick re-enable.
pub(crate) const CLOUDFLARE_DISABLED_NEGATIVE_TTL: Duration = Duration::from_secs(10);

pub(crate) struct CloudflareNegativeExpiry;

impl moka::Expiry<(String, String), Duration> for CloudflareNegativeExpiry {
    fn expire_after_create(
        &self,
        _key: &(String, String),
        interval: &Duration,
        _created_at: Instant,
    ) -> Option<Duration> {
        Some(*interval)
    }

    fn expire_after_update(
        &self,
        _key: &(String, String),
        interval: &Duration,
        _updated_at: Instant,
        _duration_until_expiry: Option<Duration>,
    ) -> Option<Duration> {
        Some(*interval)
    }
}

pub(crate) struct CloudflareConnectorResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) lookup_hmac_key: String,
    /// Keyed on (connector id, secret hash).
    pub(crate) cache: Cache<(String, String), CloudflareConnectorIdentity>,
    // A deleted, misconfigured, or disabled connector keeps pushing and retrying each 401;
    // this keeps that off Postgres (30s for missing rows, 10s for disabled connectors).
    pub(crate) negative_cache: Cache<(String, String), Duration>,
    pub(crate) routing: Arc<OrgRoutingResolver>,
    /// (connector id, succeeded) pairs already written within
    /// `CLOUDFLARE_CONNECTOR_HEALTH_WRITE_INTERVAL`.
    pub(crate) recent_health_writes: Cache<(String, bool), ()>,
}

/// How often one connector's health columns are rewritten per outcome. Pub/Sub
/// pushes one log entry per request, so an unthrottled write is one UPDATE per
/// log line.
pub(crate) const GCP_CONNECTOR_HEALTH_WRITE_INTERVAL: Duration = Duration::from_mins(1);

/// Setup reports one connector may write per `GCP_SETUP_REPORT_WINDOW`. A run
/// sends at most two (logs, metrics); the rest is headroom for runs pasted
/// again and Pub/Sub redeliveries. Each report is a Postgres write on the pool
/// key resolution uses, so a connector that sends more is refused.
pub(crate) const GCP_SETUP_REPORTS_PER_WINDOW: u32 = 10;
pub(crate) const GCP_SETUP_REPORT_WINDOW: Duration = Duration::from_mins(1);

pub(crate) struct GcpConnectorResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) lookup_hmac_key: String,
    /// Keyed on (connector id, secret hash).
    pub(crate) cache: Cache<(String, String), GcpConnectorIdentity>,
    // A deleted connector's subscription keeps pushing every log line, and
    // Pub/Sub redelivers each 401; this keeps that off Postgres.
    pub(crate) negative_cache: Cache<(String, String), ()>,
    pub(crate) routing: Arc<OrgRoutingResolver>,
    /// (connector id, succeeded) pairs already written within
    /// `GCP_CONNECTOR_HEALTH_WRITE_INTERVAL`.
    pub(crate) recent_health_writes: Cache<(String, bool), ()>,
    /// Setup reports per connector in the current `GCP_SETUP_REPORT_WINDOW`.
    pub(crate) recent_setup_reports: Cache<String, Arc<AtomicU32>>,
    /// Verifies the ID tokens Pub/Sub signs pushes with.
    pub(crate) push_auth: GooglePushAuth,
    /// Optional canonical `scheme://host[:port]` expected in Pub/Sub OIDC `aud` claims.
    pub(crate) public_origin: Option<String>,
    /// Require `https://` in Pub/Sub OIDC `aud` claims (enabled in non-development envs).
    pub(crate) require_https_audience: bool,
}

/// How often one AWS connection's stream health columns are rewritten per
/// outcome. A busy stream delivers every few seconds.
pub(crate) const AWS_STREAM_HEALTH_WRITE_INTERVAL: Duration = Duration::from_mins(1);

pub(crate) struct AwsConnectionResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) lookup_hmac_key: String,
    /// Keyed on (connection id, stream secret hash).
    pub(crate) cache: Cache<(String, String), AwsConnectionIdentity>,
    // A deleted connection's Firehose keeps delivering and retrying each 401;
    // this keeps that off Postgres.
    pub(crate) negative_cache: Cache<(String, String), ()>,
    pub(crate) routing: Arc<OrgRoutingResolver>,
    /// (connection id, succeeded) pairs already written within
    /// `AWS_STREAM_HEALTH_WRITE_INTERVAL`.
    pub(crate) recent_health_writes: Cache<(String, bool), ()>,
}

/// Bounded retention for stale org routing fallback during DB outages.
pub(crate) const ORG_ROUTING_LAST_KNOWN_TTI: Duration = Duration::from_secs(24 * 60 * 60);
pub(crate) const ORG_ROUTING_LAST_KNOWN_MAX_CAPACITY: u64 = 10_000;

/// Cooldown after a failed routing read before the store is probed again.
pub(crate) const ORG_ROUTING_REFRESH_BACKOFF: Duration = Duration::from_secs(5);

pub(crate) fn org_routing_refresh_backoff_cache() -> Cache<String, ()> {
    Cache::builder()
        .time_to_live(ORG_ROUTING_REFRESH_BACKOFF)
        .max_capacity(ORG_ROUTING_LAST_KNOWN_MAX_CAPACITY)
        .build()
}

pub(crate) fn org_routing_last_known_cache() -> Cache<String, OrgRouting> {
    Cache::builder()
        .time_to_idle(ORG_ROUTING_LAST_KNOWN_TTI)
        .max_capacity(ORG_ROUTING_LAST_KNOWN_MAX_CAPACITY)
        .build()
}

pub(crate) struct OrgRoutingResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) cache: Cache<String, OrgRouting>,
    pub(crate) last_known: Cache<String, OrgRouting>,
    /// Orgs whose routing read just failed while last-known routing was served, so
    /// an outage does not cost a Postgres read on every request.
    pub(crate) refresh_backoff: Cache<String, ()>,
    /// Deadline on one routing read; `ORG_ROUTING_READ_TIMEOUT` outside tests.
    pub(crate) read_timeout: Duration,
}

pub(crate) struct SamplingPolicyResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) cache: Cache<String, SamplingPolicy>,
}

pub(crate) struct AttributeMappingResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) cache: Cache<String, Arc<Vec<AttributeMappingRule>>>,
}

/// Each org's Vercel project names by project id, for `vercel_traces::restate`.
pub(crate) struct VercelProjectNameResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) cache: Cache<String, Arc<HashMap<String, String>>>,
}

/// Short enough that a project the API's hourly poller discovers is named soon after.
pub(crate) const VERCEL_PROJECT_NAMES_TTL: Duration = Duration::from_mins(5);

pub(crate) struct ClickHouseTargetResolver {
    pub(crate) store: Arc<dyn KeyStore>,
    pub(crate) keyring: Option<SecretKeyring>,
    pub(crate) cache: Cache<String, ClickHouseTarget>,
    /// Orgs that resolved to "no ready target" — no row, or a row stamped with a
    /// schema revision this binary predates.
    ///
    /// Without this, `None` was the one outcome nothing remembered, so the export
    /// retry loop re-queried Postgres on every one of its
    /// `INGEST_EXPORT_MAX_ATTEMPTS` attempts, for every batch, for as long as the
    /// org stayed unresolvable — against the same pool (`max_size(8)`, no checkout
    /// timeout) the accept path resolves ingest keys through. The TTL is short
    /// because the fix for an unresolvable org is a row change that should take
    /// effect without a deploy.
    pub(crate) negative_cache: Cache<String, ()>,
}

/// How long a resolved ClickHouse target is reused.
pub(crate) const CLICKHOUSE_TARGET_TTL: Duration = Duration::from_mins(1);
/// How long "no ready ClickHouse target" is remembered. Matches the ingest-key
/// negative cache: long enough to collapse a retry storm, short enough that
/// provisioning an org's target takes effect promptly.
pub(crate) const CLICKHOUSE_TARGET_NEGATIVE_TTL: Duration = Duration::from_secs(30);

impl ClickHouseTargetResolver {
    pub(crate) fn new(
        store: Arc<dyn KeyStore>,
        keyring: Option<SecretKeyring>,
        capacity: u64,
    ) -> Self {
        Self {
            store,
            keyring,
            cache: Cache::builder()
                .time_to_live(CLICKHOUSE_TARGET_TTL)
                .max_capacity(capacity)
                .build(),
            negative_cache: Cache::builder()
                .time_to_live(CLICKHOUSE_TARGET_NEGATIVE_TTL)
                .max_capacity(capacity)
                .build(),
        }
    }
}

/// Marks the current auth span (HTTP `ingest.authenticate` or `ingest.grpc`) as served
/// from a last-known key identity or org routing during a key-store outage.
fn record_stale_auth() {
    Span::current().record("maple.ingest.auth.stale", true);
}

impl OrgRoutingResolver {
    pub(crate) async fn resolve_org_routing(&self, org_id: &str) -> Result<OrgRouting, String> {
        if let Some(routing) = self.cache.get(org_id).await {
            return Ok(routing);
        }
        if self.refresh_backoff.contains_key(org_id) {
            if let Some(stale) = self.last_known.get(org_id).await {
                record_stale_auth();
                return Ok(stale);
            }
        }
        match self
            .cache
            .try_get_with_by_ref(org_id, async {
                let row = tokio::time::timeout(
                    self.read_timeout,
                    self.store.fetch_org_routing(org_id),
                )
                .await
                .map_err(|_| "org routing read timed out".to_owned())??;
                let routing = row.unwrap_or_default();
                self.refresh_backoff.invalidate(org_id).await;
                self.last_known
                    .insert(org_id.to_owned(), routing.clone())
                    .await;
                Ok::<OrgRouting, String>(routing)
            })
            .await
        {
            Ok(routing) => Ok(routing),
            Err(error) => {
                if let Some(stale) = self.last_known.get(org_id).await {
                    self.refresh_backoff.insert(org_id.to_owned(), ()).await;
                    warn!(
                        org_id,
                        error = %error,
                        "Org routing refresh failed; serving last-known routing"
                    );
                    record_stale_auth();
                    Ok(stale)
                } else {
                    warn!(
                        org_id,
                        error = %error,
                        "Org routing lookup failed with no last-known routing; failing closed"
                    );
                    Err((*error).clone())
                }
            }
        }
    }

    pub(crate) async fn remember_org_routing(&self, org_id: &str, routing: OrgRouting) {
        self.refresh_backoff.invalidate(org_id).await;
        self.last_known
            .insert(org_id.to_owned(), routing.clone())
            .await;
        self.cache.insert(org_id.to_owned(), routing).await;
    }
}

impl IngestKeyResolver {
    /// The claimed `src_` ids that name one of the org's pull sources. Only the
    /// first `MAX_SOURCE_CLAIMS` distinct claims count; uncached ones are checked in
    /// one query. Answers are cached; a store error leaves the rest unverified.
    /// Pause is judged against the current clock, not when the answer was cached.
    pub(crate) async fn verify_source_claims(
        &self,
        org_id: &str,
        claims: Vec<String>,
    ) -> VerifiedClaims {
        let now_ms = current_time_millis();
        let mut verified = VerifiedClaims::default();
        let mut keep = |claim: String, pause: PauseWindow, retention: RetentionOverrides| {
            if pause.is_paused(now_ms) {
                verified.paused.push(claim);
            } else {
                verified.retention.push((claim.clone(), retention));
                verified.active.push(claim);
            }
        };
        // (claim as received, its uuid) for claims the cache has no answer for.
        let mut unknown: Vec<(String, String)> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for claim in claims {
            if seen.len() == MAX_SOURCE_CLAIMS {
                break;
            }
            if seen.contains(&claim) {
                continue;
            }
            seen.push(claim.clone());
            let cache_key = (org_id.to_owned(), claim);
            match self.source_claims.get(&cache_key).await {
                Some(SourceClaim::Claimable(pause, retention)) => {
                    keep(cache_key.1, pause, retention);
                }
                Some(SourceClaim::Unclaimable) => {}
                None => match sources::source_uuid_from_public_id(&cache_key.1) {
                    Some(uuid) => unknown.push((cache_key.1, uuid)),
                    None => {
                        self.source_claims
                            .insert(cache_key, SourceClaim::Unclaimable)
                            .await;
                    }
                },
            }
        }
        if unknown.is_empty() {
            return verified;
        }
        let uuids: Vec<String> = unknown.iter().map(|(_, uuid)| uuid.clone()).collect();
        let found = match self.store.claimable_source_ids(org_id, &uuids).await {
            Ok(found) => found,
            Err(error) => {
                warn!(
                    org_id,
                    error, "Source claim lookup failed; replacing the claims"
                );
                verified.unresolved = true;
                return verified;
            }
        };
        for (claim, uuid) in unknown {
            let answer = found
                .iter()
                .find(|row| row.id == uuid)
                .map_or(SourceClaim::Unclaimable, |row| {
                    SourceClaim::Claimable(row.pause, row.retention)
                });
            if let SourceClaim::Claimable(pause, retention) = answer {
                keep(claim.clone(), pause, retention);
            }
            self.source_claims
                .insert((org_id.to_owned(), claim), answer)
                .await;
        }
        verified
    }

    /// The `claims` the cache already knows as paused pull sources of the org. No
    /// store lookup, so claims past the cap stay bounded yet cannot bypass a pause.
    pub(crate) async fn cached_paused_claims(
        &self,
        org_id: &str,
        claims: Vec<String>,
    ) -> Vec<String> {
        let now_ms = current_time_millis();
        let mut paused = Vec::new();
        for claim in claims {
            let cache_key = (org_id.to_owned(), claim);
            if let Some(SourceClaim::Claimable(pause, _)) = self.source_claims.get(&cache_key).await
            {
                if pause.is_paused(now_ms) {
                    paused.push(cache_key.1);
                }
            }
        }
        paused
    }

    /// Stamps `last_used_at` for the source whose data was accepted (token, default
    /// or a connector's), at most once per write interval and off the request path. A batch
    /// that kept a verified claim (a poller) does not count as default-source use.
    pub(crate) fn note_source_use(&self, resolved: &ResolvedIngestKey, kept_claim: bool) {
        if kept_claim {
            return;
        }
        let Some(source_id) = resolved.source_row_id() else {
            return;
        };
        let interval = if resolved.accepts_source_claims() {
            DEFAULT_SOURCE_USE_WRITE_INTERVAL
        } else {
            SOURCE_USE_WRITE_INTERVAL
        };
        self.record_source_use(source_id, interval);
    }

    /// Stamps `last_used_at` for each verified integration source a batch kept data for.
    pub(crate) fn note_claimed_source_use(&self, source_ids: &[String]) {
        for source_id in source_ids {
            self.record_source_use(source_id, SOURCE_USE_WRITE_INTERVAL);
        }
    }

    /// Writes `last_used_at` off the request path, at most once per `interval` per source.
    pub(crate) fn record_source_use(&self, source_id: &str, interval: Duration) {
        // Most requests land inside the window; skip them without spawning.
        if self.recent_key_uses.contains_key(source_id) {
            return;
        }
        // Synchronously deduplicate bursts for the same source before spawning.
        let mut claimed = false;
        self.in_flight_key_uses
            .entry(source_id.to_owned())
            .or_insert_with(|| {
                claimed = true;
            });
        if !claimed {
            return;
        }
        let claim = InFlightClaim {
            map: Arc::clone(&self.in_flight_key_uses),
            key: source_id.to_owned(),
        };
        let store = Arc::clone(&self.store);
        let recent = self.recent_key_uses.clone();
        let key_id = source_id.to_owned();
        // Its own root span, so the request span does not wait on this write.
        let span = tracing::info_span!(parent: None, "record_source_use");
        span.follows_from(Span::current().id());
        tokio::spawn(
            async move {
                let _claim = claim;
                if !recent
                    .entry(key_id.clone())
                    .or_insert(interval)
                    .await
                    .is_fresh()
                {
                    return;
                }
                if let Err(error) = store
                    .record_source_used(&key_id, current_time_millis())
                    .await
                {
                    debug!(key_id, error, "Failed to record source use");
                }
            }
            .instrument(span),
        );
    }

    /// Stamps why a token source's request was refused, at most once a minute per source and
    /// off the request path, so its health turns Failing until data is accepted again.
    pub(crate) fn note_source_rejection(&self, resolved: &ResolvedIngestKey, reason: String) {
        let Some(source) = &resolved.source else {
            return;
        };
        if self.recent_key_rejections.contains_key(&source.id) {
            return;
        }
        // Synchronously deduplicate bursts for the same source before spawning.
        let mut claimed = false;
        self.in_flight_key_rejections
            .entry(source.id.clone())
            .or_insert_with(|| {
                claimed = true;
            });
        if !claimed {
            return;
        }
        let claim = InFlightClaim {
            map: Arc::clone(&self.in_flight_key_rejections),
            key: source.id.clone(),
        };
        let store = Arc::clone(&self.store);
        let recent = self.recent_key_rejections.clone();
        let key_id = source.id.clone();
        let span = tracing::info_span!(parent: None, "record_source_rejection");
        span.follows_from(Span::current().id());
        tokio::spawn(
            async move {
                let _claim = claim;
                if !recent.entry(key_id.clone()).or_insert(()).await.is_fresh() {
                    return;
                }
                if let Err(error) = store
                    .record_source_rejected(&key_id, current_time_millis(), &reason)
                    .await
                {
                    debug!(key_id, error, "Failed to record source rejection");
                }
            }
            .instrument(span),
        );
    }

    async fn fetch_key_identity(
        &self,
        key_type: IngestKeyType,
        key_hash: &str,
    ) -> Result<Option<(IngestKeyIdentity, OrgRouting)>, KeyLookupError> {
        // LEFT JOIN against org_clickhouse_settings so the initial routing state
        // is resolved in the same roundtrip as org_id. Warm auth-cache hits keep
        // the key identity cached while the separate org-routing cache refreshes
        // ClickHouse readiness on its own TTL.
        let found = match key_type {
            IngestKeyType::Public | IngestKeyType::Private => {
                let hash_column = if matches!(key_type, IngestKeyType::Public) {
                    "public_key_hash"
                } else {
                    "private_key_hash"
                };
                self.store
                    .fetch_ingest_key(key_hash, hash_column)
                    .await
                    .map_err(KeyLookupError::Store)?
                    .map(|row| (row.key, None, row.default_source_id, row.retention))
            }
            IngestKeyType::Source => self
                .store
                .fetch_source_by_token_hash(key_hash)
                .await
                .map_err(KeyLookupError::Store)?
                .map(|row| (row.key, row.config, None, row.retention)),
            IngestKeyType::Connector => return Err(KeyLookupError::NotFound),
        };
        let Some((row, source_config_row, default_source_id, retention)) = found else {
            return Ok(None);
        };

        let routing = OrgRouting::from_key_row(&row);
        // Read with the key and cached with it; a missing row stamps nothing.
        let default_source = default_source_id.and_then(SourceRef::from_id);
        let identity = IngestKeyIdentity {
            org_id: row.org_id,
            key_type,
            key_id: key_hash.chars().take(16).collect(),
            source: source_config_row
                .as_ref()
                .map(|config| Arc::new(SourcePolicy::from_row(config))),
            default_source,
            retention,
        };
        Ok(Some((identity, routing)))
    }

    async fn load_key_identity(
        &self,
        key_type: IngestKeyType,
        key_hash: &str,
        is_refresh: bool,
        initial_routing: &mut Option<OrgRouting>,
    ) -> Result<IngestKeyIdentity, KeyLookupError> {
        if self.negative_cache.get(key_hash).await.is_some() {
            return Err(KeyLookupError::NotFound);
        }
        // A refresh that failed while this request was deciding sets backoff; honor it.
        if is_refresh && self.refresh_backoff.contains_key(key_hash) {
            return Err(KeyLookupError::Store(
                "ingest key refresh is in backoff".to_owned(),
            ));
        }
        let semaphore = if is_refresh {
            &self.refresh_lookup_semaphore
        } else {
            &self.lookup_semaphore
        };
        let lookup_result = async {
            let _permit = tokio::time::timeout(KEY_LOOKUP_SEMAPHORE_TIMEOUT, semaphore.acquire())
                .await
                .map_err(|_| {
                    KeyLookupError::Store(
                        "ingest key lookup concurrency limit timed out".to_owned(),
                    )
                })?
                .map_err(|_| {
                    KeyLookupError::Store("ingest key lookup semaphore closed".to_owned())
                })?;

            if !is_refresh {
                return self.fetch_key_identity(key_type, key_hash).await;
            }
            tokio::time::timeout(
                KEY_REFRESH_READ_TIMEOUT,
                self.fetch_key_identity(key_type, key_hash),
            )
            .await
            .map_err(|_| KeyLookupError::Store("ingest key refresh read timed out".to_owned()))?
        }
        .await;

        match lookup_result {
            Ok(Some((identity, routing))) => {
                self.last_known
                    .insert(key_hash.to_owned(), identity.clone())
                    .await;
                self.refresh_backoff.invalidate(key_hash).await;
                self.routing
                    .remember_org_routing(&identity.org_id, routing.clone())
                    .await;
                *initial_routing = Some(routing);
                Ok(identity)
            }
            Ok(None) => {
                // Authoritative "no row / revoked": clear any stale entry first
                // so a revoked key is never served stale, then negative-cache.
                self.last_known.invalidate(key_hash).await;
                self.refresh_backoff.invalidate(key_hash).await;
                self.negative_cache.insert(key_hash.to_owned(), ()).await;
                Err(KeyLookupError::NotFound)
            }
            Err(KeyLookupError::NotFound) => {
                self.last_known.invalidate(key_hash).await;
                self.refresh_backoff.invalidate(key_hash).await;
                Err(KeyLookupError::NotFound)
            }
            Err(KeyLookupError::Store(message)) => {
                if is_refresh && self.last_known.contains_key(key_hash) {
                    self.refresh_backoff.insert(key_hash.to_owned(), ()).await;
                    warn!(
                        error = %message,
                        "Ingest key refresh failed; serving bounded last-known identity"
                    );
                }
                Err(KeyLookupError::Store(message))
            }
        }
    }

    #[hotpath::measure]
    pub(crate) async fn resolve_ingest_key(
        &self,
        raw_key: &str,
    ) -> Result<Option<ResolvedIngestKey>, String> {
        // `raw_key` is already normalized by `extract_ingest_key`, so no header
        // spelling the edge rule misses can carry a blocked key past this.
        if self.blocked_keys.contains(raw_key) {
            return Ok(None);
        }
        let Some(key_type) = infer_ingest_key_type(raw_key) else {
            return Ok(None);
        };
        if matches!(key_type, IngestKeyType::Connector) {
            return Ok(None);
        }

        // Key positive, stale, and negative caches by HMAC hash so raw plaintext
        // keys are never retained in heap cache keys.
        let key_hash = hash_ingest_key(raw_key, &self.lookup_hmac_key)?;

        // Recorded on `ingest.authenticate` when this runs under the HTTP path;
        // a no-op elsewhere (the field is only declared on that span).
        if let Some(identity) = self.cache.get(&key_hash).await {
            Span::current().record("maple.ingest.cache_hit", true);
            let routing = self.routing.resolve_org_routing(&identity.org_id).await?;
            return Ok(Some(identity.into_resolved(&routing)));
        }
        Span::current().record("maple.ingest.cache_hit", false);

        if self.negative_cache.get(&key_hash).await.is_some() {
            return Ok(None);
        }

        // If this key was previously valid and its last refresh just failed with a
        // transient store error, serve the bounded stale identity during the short
        // backoff instead of immediately stalling another refresh slot.
        let is_refresh = match self.last_known.get(&key_hash).await {
            Some(stale) if self.refresh_backoff.get(&key_hash).await.is_some() => {
                match self.resolve_stale(&key_hash, stale).await {
                    Ok(Some(resolved)) => return Ok(Some(resolved)),
                    // Routing failed: the joined key read can still supply it, so lift
                    // the backoff that would otherwise short-circuit this refresh.
                    Err(_) => {
                        self.refresh_backoff.invalidate(&key_hash).await;
                        self.last_known.contains_key(&key_hash)
                    }
                    Ok(None) => false,
                }
            }
            Some(_) => true,
            None => false,
        };

        // Singleflight concurrent cache misses for the same key hash, using dedicated
        // refresh slots for previously-valid keys so unknown-key floods cannot starve them.
        let mut initial_routing: Option<OrgRouting> = None;
        let result = self
            .cache
            .try_get_with(
                key_hash.clone(),
                self.load_key_identity(key_type, &key_hash, is_refresh, &mut initial_routing),
            )
            .await;

        match result {
            Ok(identity) => {
                let routing = match initial_routing {
                    Some(routing) => routing,
                    None => self.routing.resolve_org_routing(&identity.org_id).await?,
                };
                Ok(Some(identity.into_resolved(&routing)))
            }
            Err(error) => match error.as_ref() {
                KeyLookupError::NotFound => Ok(None),
                KeyLookupError::Store(message) => match self.last_known.get(&key_hash).await {
                    Some(stale) => match self.resolve_stale(&key_hash, stale).await? {
                        Some(resolved) => Ok(Some(resolved)),
                        // A revocation recorded during the routing await is a rejection.
                        None if self.negative_cache.contains_key(&key_hash) => Ok(None),
                        None => Err(message.clone()),
                    },
                    None => Err(message.clone()),
                },
            },
        }
    }

    /// Resolves a stale identity's routing, then serves the identity current after the
    /// await: a refresh during it wins, and so do the grace deadline and a revocation.
    pub(crate) async fn resolve_stale(
        &self,
        key_hash: &str,
        stale: IngestKeyIdentity,
    ) -> Result<Option<ResolvedIngestKey>, String> {
        let mut routing = match self.routing.resolve_org_routing(&stale.org_id).await {
            Ok(routing) => routing,
            // A miss recorded while routing was pending is a rejection, not a retryable error.
            Err(_) if self.negative_cache.contains_key(key_hash) => return Ok(None),
            Err(error) => return Err(error),
        };
        let current = match self.cache.get(key_hash).await {
            Some(fresh) => fresh,
            None => match self.last_known.get(key_hash).await {
                Some(known) => {
                    record_stale_auth();
                    known
                }
                None => return Ok(None),
            },
        };
        if current.org_id != stale.org_id {
            routing = self.routing.resolve_org_routing(&current.org_id).await?;
        }
        Ok(Some(current.into_resolved(&routing)))
    }
}

impl CloudflareConnectorResolver {
    pub(crate) fn new(
        store: Arc<dyn KeyStore>,
        lookup_hmac_key: String,
        routing: Arc<OrgRoutingResolver>,
        cache_ttl: Duration,
    ) -> Self {
        Self {
            store,
            lookup_hmac_key,
            cache: Cache::builder()
                .time_to_live(cache_ttl)
                .max_capacity(10_000)
                .build(),
            negative_cache: Cache::builder()
                .expire_after(CloudflareNegativeExpiry)
                .max_capacity(10_000)
                .build(),
            routing,
            recent_health_writes: Cache::builder()
                .time_to_live(CLOUDFLARE_CONNECTOR_HEALTH_WRITE_INTERVAL)
                .max_capacity(20_000)
                .build(),
        }
    }

    pub(crate) async fn resolve_connector(
        &self,
        connector_id: &str,
        raw_secret: &str,
    ) -> Result<Option<ResolvedCloudflareConnector>, String> {
        if raw_secret.len() > MAX_CONNECTOR_SECRET_LEN {
            return Ok(None);
        }
        let secret_hash = hash_ingest_key(raw_secret, &self.lookup_hmac_key)?;
        let cache_key = (connector_id.to_owned(), secret_hash);
        if let Some(identity) = self.cache.get(&cache_key).await {
            let routing = self.routing.resolve_org_routing(&identity.org_id).await?;
            return Ok(Some(identity.into_resolved(&routing)));
        }
        if self.negative_cache.get(&cache_key).await.is_some() {
            return Ok(None);
        }

        let mut initial_routing: Option<OrgRouting> = None;
        let result = self
            .cache
            .try_get_with(cache_key.clone(), async {
                if self.negative_cache.get(&cache_key).await.is_some() {
                    return Err(KeyLookupError::NotFound);
                }
                let Some(row) = self
                    .store
                    .fetch_connector(connector_id, &cache_key.1)
                    .await
                    .map_err(KeyLookupError::Store)?
                else {
                    self.negative_cache
                        .insert(cache_key.clone(), CLOUDFLARE_MISSING_NEGATIVE_TTL)
                        .await;
                    return Err(KeyLookupError::NotFound);
                };
                // Cache disabled connectors briefly (10s) so a still-pushing Logpush job
                // cannot hammer Postgres on every request while re-enabling stays prompt.
                if !row.enabled {
                    self.negative_cache
                        .insert(cache_key.clone(), CLOUDFLARE_DISABLED_NEGATIVE_TTL)
                        .await;
                    return Err(KeyLookupError::NotFound);
                }

                let routing = OrgRouting::from_connector_row(&row);
                let retention = PullSourceRow::retention(row.source.as_ref(), row.org_retention);
                let (source, source_pause) = PullSourceRow::stamped(row.source);
                let identity = CloudflareConnectorIdentity {
                    connector_id: connector_id.to_owned(),
                    org_id: row.org_id,
                    service_name: row.service_name,
                    zone_name: row.zone_name,
                    dataset: row.dataset,
                    secret_key_id: cache_key.1.chars().take(16).collect(),
                    source,
                    source_pause,
                    retention,
                };
                self.routing
                    .remember_org_routing(&identity.org_id, routing.clone())
                    .await;
                initial_routing = Some(routing);
                Ok(identity)
            })
            .await;

        match result {
            Ok(identity) => {
                let routing = match initial_routing {
                    Some(routing) => routing,
                    None => self.routing.resolve_org_routing(&identity.org_id).await?,
                };
                Ok(Some(identity.into_resolved(&routing)))
            }
            Err(error) => match error.as_ref() {
                KeyLookupError::NotFound => Ok(None),
                KeyLookupError::Store(message) => Err(message.clone()),
            },
        }
    }

    /// Connector health bookkeeping is best-effort and throttled per connector
    /// and outcome: every caller is on a path that has already decided the
    /// request's outcome, so a failed write is logged here rather than propagated.
    pub(crate) async fn record_success(&self, connector_id: &str) {
        let throttle = self
            .recent_health_writes
            .entry((connector_id.to_owned(), true))
            .or_insert(());
        if !throttle.await.is_fresh() {
            return;
        }
        if let Err(error) = self
            .store
            .record_connector_success(
                CLOUDFLARE_CONNECTORS_TABLE,
                connector_id,
                current_time_millis(),
            )
            .await
        {
            debug!(connector_id, error, "Failed to record connector success");
        }
    }

    pub(crate) async fn record_failure(&self, connector_id: &str, error_message: &str) {
        let throttle = self
            .recent_health_writes
            .entry((connector_id.to_owned(), false))
            .or_insert(());
        if !throttle.await.is_fresh() {
            return;
        }
        // Let the next success clear the error promptly after recovery.
        self.recent_health_writes
            .invalidate(&(connector_id.to_owned(), true))
            .await;
        if let Err(error) = self
            .store
            .record_connector_failure(
                CLOUDFLARE_CONNECTORS_TABLE,
                connector_id,
                error_message,
                current_time_millis(),
            )
            .await
        {
            debug!(connector_id, error, "Failed to record connector failure");
        }
    }
}

/// Verifies a Google Pub/Sub OIDC `aud` claim against the connector route,
/// optional configured public origin (`scheme + host + port`), and HTTPS policy.
pub(crate) fn gcp_audience_matches(
    audience: &str,
    connector_id: &str,
    expected_origin: Option<&str>,
    require_https: bool,
) -> bool {
    let Ok(parsed) = url::Url::parse(audience) else {
        return false;
    };
    let valid_scheme = if require_https {
        parsed.scheme() == "https"
    } else {
        matches!(parsed.scheme(), "http" | "https")
    };
    if !valid_scheme {
        return false;
    }
    if parsed.host_str().is_none() || parsed.query().is_some() || parsed.fragment().is_some() {
        return false;
    }
    if expected_origin.is_some_and(|expected| parsed.origin().ascii_serialization() != expected) {
        return false;
    }
    parsed.path() == format!("/v1/logpush/gcp/{connector_id}")
}

impl GcpConnectorResolver {
    pub(crate) fn new(
        store: Arc<dyn KeyStore>,
        lookup_hmac_key: String,
        routing: Arc<OrgRoutingResolver>,
        cache_ttl: Duration,
        push_auth: GooglePushAuth,
    ) -> Self {
        Self {
            store,
            lookup_hmac_key,
            cache: Cache::builder()
                .time_to_live(cache_ttl)
                .max_capacity(10_000)
                .build(),
            negative_cache: Cache::builder()
                .time_to_live(Duration::from_secs(30))
                .max_capacity(10_000)
                .build(),
            routing,
            recent_health_writes: Cache::builder()
                .time_to_live(GCP_CONNECTOR_HEALTH_WRITE_INTERVAL)
                .max_capacity(20_000)
                .build(),
            // The TTL runs from the first report, so each entry is one window.
            recent_setup_reports: Cache::builder()
                .time_to_live(GCP_SETUP_REPORT_WINDOW)
                .max_capacity(10_000)
                .build(),
            push_auth,
            public_origin: None,
            require_https_audience: false,
        }
    }

    pub(crate) fn with_audience_policy(
        mut self,
        public_origin: Option<String>,
        require_https_audience: bool,
    ) -> Self {
        self.public_origin = public_origin;
        self.require_https_audience = require_https_audience;
        self
    }

    /// Whether this connector may write another setup report in this window.
    pub(crate) async fn take_setup_report_slot(&self, connector_id: &str) -> bool {
        let count = self
            .recent_setup_reports
            .get_with_by_ref(connector_id, async { Arc::new(AtomicU32::new(0)) })
            .await;
        count.fetch_add(1, Ordering::Relaxed) < GCP_SETUP_REPORTS_PER_WINDOW
    }

    pub(crate) async fn resolve_connector(
        &self,
        connector_id: &str,
        raw_secret: &str,
    ) -> Result<Option<ResolvedGcpConnector>, String> {
        if raw_secret.len() > MAX_CONNECTOR_SECRET_LEN {
            return Ok(None);
        }
        let secret_hash = hash_ingest_key(raw_secret, &self.lookup_hmac_key)?;
        let cache_key = (connector_id.to_owned(), secret_hash);
        if let Some(identity) = self.cache.get(&cache_key).await {
            let routing = self.routing.resolve_org_routing(&identity.org_id).await?;
            return Ok(Some(identity.into_resolved(&routing)));
        }
        if self.negative_cache.get(&cache_key).await.is_some() {
            return Ok(None);
        }

        let mut initial_routing: Option<OrgRouting> = None;
        let result = self
            .cache
            .try_get_with(cache_key.clone(), async {
                if self.negative_cache.get(&cache_key).await.is_some() {
                    return Err(KeyLookupError::NotFound);
                }
                let Some(row) = self
                    .store
                    .fetch_gcp_connector(connector_id, &cache_key.1)
                    .await
                    .map_err(KeyLookupError::Store)?
                else {
                    self.negative_cache.insert(cache_key.clone(), ()).await;
                    return Err(KeyLookupError::NotFound);
                };

                let routing = OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                };
                let retention = PullSourceRow::retention(row.source.as_ref(), row.org_retention);
                let (source, source_pause) = PullSourceRow::stamped(row.source);
                let identity = GcpConnectorIdentity {
                    org_id: row.org_id,
                    secret_key_id: cache_key.1.chars().take(16).collect(),
                    logs_enabled: row.logs_enabled,
                    confirms_log_forwarding: false,
                    source,
                    source_pause,
                    retention,
                };
                self.routing
                    .remember_org_routing(&identity.org_id, routing.clone())
                    .await;
                initial_routing = Some(routing);
                Ok(identity)
            })
            .await;

        match result {
            Ok(identity) => {
                let routing = match initial_routing {
                    Some(routing) => routing,
                    None => self.routing.resolve_org_routing(&identity.org_id).await?,
                };
                Ok(Some(identity.into_resolved(&routing)))
            }
            Err(error) => match error.as_ref() {
                KeyLookupError::NotFound => Ok(None),
                KeyLookupError::Store(message) => Err(message.clone()),
            },
        }
    }

    /// A push Pub/Sub signed as the connector's push service account, for an
    /// audience naming this connector. `Err` only when Google's keys can't be
    /// fetched, which a redelivery may get past.
    pub(crate) async fn resolve_connector_by_token(
        &self,
        connector_id: &str,
        token: &str,
    ) -> Result<Option<ResolvedGcpConnector>, String> {
        if token.len() > MAX_GCP_OIDC_TOKEN_LEN {
            return Ok(None);
        }
        let now_secs = u64::try_from(current_time_millis() / 1000).unwrap_or_default();
        let push = match self.push_auth.verify(token, now_secs).await {
            Ok(push) => push,
            Err(PushAuthError::Invalid(reason)) => {
                debug!(connector_id, reason, "GCP push token refused");
                return Ok(None);
            }
            Err(PushAuthError::KeysUnavailable(error)) => return Err(error),
        };
        if !gcp_audience_matches(
            &push.audience,
            connector_id,
            self.public_origin.as_deref(),
            self.require_https_audience,
        ) {
            debug!(connector_id, "GCP push token is for another audience");
            return Ok(None);
        }

        let cache_key = (connector_id.to_owned(), format!("oidc:{}", push.email));
        if let Some(identity) = self.cache.get(&cache_key).await {
            let routing = self.routing.resolve_org_routing(&identity.org_id).await?;
            return Ok(Some(identity.into_resolved(&routing)));
        }
        if self.negative_cache.get(&cache_key).await.is_some() {
            return Ok(None);
        }

        let mut initial_routing: Option<OrgRouting> = None;
        let result = self
            .cache
            .try_get_with(cache_key.clone(), async {
                if self.negative_cache.get(&cache_key).await.is_some() {
                    return Err(KeyLookupError::NotFound);
                }
                let row = self
                    .store
                    .fetch_gcp_connector_by_id(connector_id)
                    .await
                    .map_err(KeyLookupError::Store)?
                    .filter(|row| {
                        push.email == gcp_push_service_account(connector_id, &row.project_id)
                    });
                let Some(row) = row else {
                    self.negative_cache.insert(cache_key.clone(), ()).await;
                    return Err(KeyLookupError::NotFound);
                };

                let retention = PullSourceRow::retention(row.source.as_ref(), row.org_retention);
                let (source, source_pause) = PullSourceRow::stamped(row.source);
                let routing = OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                };
                let identity = GcpConnectorIdentity {
                    org_id: row.org_id,
                    // Names the signing account, as a secret's hash prefix names the secret.
                    secret_key_id: push.email.chars().take(16).collect(),
                    logs_enabled: row.logs_enabled,
                    confirms_log_forwarding: row.applied_logs_enabled.is_none(),
                    source,
                    source_pause,
                    retention,
                };
                self.routing
                    .remember_org_routing(&identity.org_id, routing.clone())
                    .await;
                initial_routing = Some(routing);
                Ok(identity)
            })
            .await;

        match result {
            Ok(identity) => {
                let routing = match initial_routing {
                    Some(routing) => routing,
                    None => self.routing.resolve_org_routing(&identity.org_id).await?,
                };
                Ok(Some(identity.into_resolved(&routing)))
            }
            Err(error) => match error.as_ref() {
                KeyLookupError::NotFound => Ok(None),
                KeyLookupError::Store(message) => Err(message.clone()),
            },
        }
    }

    /// Records log forwarding as set up, once. The cached identities stop
    /// asking first, so a busy sink writes once rather than once per entry
    /// until the write lands; a failed write lets a later push try again.
    pub(crate) async fn confirm_log_forwarding(&self, connector_id: &str) {
        // Collected first: the cache's iterator is not held across an await.
        let pending: Vec<_> = self
            .cache
            .iter()
            .filter(|(key, identity)| key.0 == connector_id && identity.confirms_log_forwarding)
            .collect();
        for (key, identity) in &pending {
            let confirmed = GcpConnectorIdentity {
                confirms_log_forwarding: false,
                ..identity.clone()
            };
            self.cache.insert((**key).clone(), confirmed).await;
        }
        let report = gcp_logging::SetupReport {
            logs: Some(true),
            metrics: None,
        };
        if let Err(error) = self
            .store
            .record_gcp_setup_report(connector_id, report, current_time_millis())
            .await
        {
            warn!(error = %error, connector_id, "Failed to record GCP log forwarding as set up");
            for (key, _) in &pending {
                self.cache.invalidate(&**key).await;
            }
        }
    }

    /// Writes `last_received_at` (`error == None`) or `last_error`, at most
    /// once per connector and outcome per interval. Best-effort: the request's
    /// outcome is already decided, so a failed write is only logged.
    ///
    /// A written failure lets the next success through, so the error does not
    /// outlive the entry Pub/Sub delivers again: at most one failure and two
    /// successes are written per interval.
    pub(crate) async fn record_health(&self, connector_id: &str, error: Option<&str>) {
        let throttle_key = (connector_id.to_owned(), error.is_none());
        let throttle = self.recent_health_writes.entry(throttle_key).or_insert(());
        if !throttle.await.is_fresh() {
            return;
        }

        let now_ms = current_time_millis();
        let written = match error {
            None => {
                self.store
                    .record_connector_success(GCP_CONNECTORS_TABLE, connector_id, now_ms)
                    .await
            }
            Some(error) => {
                self.recent_health_writes
                    .invalidate(&(connector_id.to_owned(), true))
                    .await;
                self.store
                    .record_connector_failure(GCP_CONNECTORS_TABLE, connector_id, error, now_ms)
                    .await
            }
        };
        if let Err(error) = written {
            debug!(connector_id, error, "Failed to record GCP connector health");
        }
    }
}

impl AwsConnectionResolver {
    pub(crate) fn new(
        store: Arc<dyn KeyStore>,
        lookup_hmac_key: String,
        routing: Arc<OrgRoutingResolver>,
        cache_ttl: Duration,
    ) -> Self {
        Self {
            store,
            lookup_hmac_key,
            cache: Cache::builder()
                .time_to_live(cache_ttl)
                .max_capacity(10_000)
                .build(),
            negative_cache: Cache::builder()
                .time_to_live(Duration::from_secs(30))
                .max_capacity(10_000)
                .build(),
            routing,
            recent_health_writes: Cache::builder()
                .time_to_live(AWS_STREAM_HEALTH_WRITE_INTERVAL)
                .max_capacity(20_000)
                .build(),
        }
    }

    pub(crate) async fn resolve_connection(
        &self,
        connection_id: &str,
        raw_secret: &str,
    ) -> Result<Option<ResolvedAwsConnection>, String> {
        if raw_secret.len() > MAX_CONNECTOR_SECRET_LEN {
            return Ok(None);
        }
        let secret_hash = hash_ingest_key(raw_secret, &self.lookup_hmac_key)?;
        let cache_key = (connection_id.to_owned(), secret_hash);
        if let Some(identity) = self.cache.get(&cache_key).await {
            let routing = self.routing.resolve_org_routing(&identity.org_id).await?;
            return Ok(Some(identity.into_resolved(&routing)));
        }
        if self.negative_cache.get(&cache_key).await.is_some() {
            return Ok(None);
        }

        let mut initial_routing: Option<OrgRouting> = None;
        let result = self
            .cache
            .try_get_with(cache_key.clone(), async {
                if self.negative_cache.get(&cache_key).await.is_some() {
                    return Err(KeyLookupError::NotFound);
                }
                let Some(row) = self
                    .store
                    .fetch_aws_connection(connection_id, &cache_key.1)
                    .await
                    .map_err(KeyLookupError::Store)?
                else {
                    self.negative_cache.insert(cache_key.clone(), ()).await;
                    return Err(KeyLookupError::NotFound);
                };

                let routing = OrgRouting {
                    self_managed: row.self_managed,
                    clickhouse_ready: row.clickhouse_ready,
                };
                let retention = PullSourceRow::retention(row.source.as_ref(), row.org_retention);
                let (source, source_pause) = PullSourceRow::stamped(row.source);
                let identity = AwsConnectionIdentity {
                    org_id: row.org_id,
                    secret_key_id: cache_key.1.chars().take(16).collect(),
                    source,
                    source_pause,
                    retention,
                };
                self.routing
                    .remember_org_routing(&identity.org_id, routing.clone())
                    .await;
                initial_routing = Some(routing);
                Ok(identity)
            })
            .await;

        match result {
            Ok(identity) => {
                let routing = match initial_routing {
                    Some(routing) => routing,
                    None => self.routing.resolve_org_routing(&identity.org_id).await?,
                };
                Ok(Some(identity.into_resolved(&routing)))
            }
            Err(error) => match error.as_ref() {
                KeyLookupError::NotFound => Ok(None),
                KeyLookupError::Store(message) => Err(message.clone()),
            },
        }
    }

    /// Writes `stream_last_received_at` (`error == None`) or `stream_last_error`,
    /// at most once per connection and outcome per interval. Best-effort, like
    /// `GcpConnectorResolver::record_health`: a written failure lets the next
    /// success through so the error does not outlive the retried delivery.
    pub(crate) async fn record_health(&self, connection_id: &str, error: Option<&str>) {
        let throttle_key = (connection_id.to_owned(), error.is_none());
        let throttle = self.recent_health_writes.entry(throttle_key).or_insert(());
        if !throttle.await.is_fresh() {
            return;
        }
        if error.is_some() {
            self.recent_health_writes
                .invalidate(&(connection_id.to_owned(), true))
                .await;
        }
        if let Err(write_error) = self
            .store
            .record_aws_stream_health(connection_id, error, current_time_millis())
            .await
        {
            debug!(
                connection_id,
                error = write_error,
                "Failed to record AWS stream health"
            );
        }
    }
}

impl SamplingPolicyResolver {
    #[hotpath::measure]
    pub(crate) async fn resolve_policy(&self, org_id: &str) -> SamplingPolicy {
        match self
            .cache
            .try_get_with_by_ref(org_id, async {
                let row = self.store.fetch_sampling_policy(org_id).await?;
                let policy = match row {
                    Some(row) => SamplingPolicy {
                        trace_sample_ratio: row.trace_sample_ratio,
                        always_keep_error_spans: row.always_keep_error_spans,
                        always_keep_slow_spans_ms: row.always_keep_slow_spans_ms,
                    },
                    None => SamplingPolicy::default(),
                };
                Ok::<SamplingPolicy, String>(policy)
            })
            .await
        {
            Ok(policy) => policy,
            Err(error) => {
                warn!(
                    org_id,
                    error = %error,
                    "Sampling policy lookup failed; using unsampled default"
                );
                SamplingPolicy::default()
            }
        }
    }
}

/// Translates a stored mapping row into a usable rule, dropping rows whose
/// `source_context` / `operation` strings fall outside the known enums.
pub(crate) fn parse_attribute_mapping_row(
    row: AttributeMappingRow,
) -> Option<AttributeMappingRule> {
    let source_context = match row.source_context.as_str() {
        "span" => MappingSourceContext::Span,
        "resource" => MappingSourceContext::Resource,
        other => {
            warn!(
                source_context = other,
                "Skipping attribute mapping with unknown source context"
            );
            return None;
        }
    };
    let operation = match row.operation.as_str() {
        "move" => MappingOperation::Move,
        "copy" => MappingOperation::Copy,
        other => {
            warn!(
                operation = other,
                "Skipping attribute mapping with unknown operation"
            );
            return None;
        }
    };
    Some(AttributeMappingRule {
        source_context,
        source_key: row.source_key,
        target_key: row.target_key,
        operation,
    })
}

/// Mapping rules an org's spans get, and the bytes of their keys in all. Each rule can
/// copy a value into every span, so the count bounds how much a span grows.
pub(crate) const MAX_ATTRIBUTE_MAPPINGS: usize = 64;
pub(crate) const MAX_ATTRIBUTE_MAPPING_BYTES: usize = 16 * 1024;

/// The rules in order, up to the first that would pass either cap.
pub(crate) fn cap_attribute_mappings(
    org_id: &str,
    rules: impl Iterator<Item = AttributeMappingRule>,
) -> Vec<AttributeMappingRule> {
    let mut kept = Vec::new();
    let mut bytes = 0usize;
    for rule in rules {
        let size = rule.source_key.len() + rule.target_key.len();
        if kept.len() == MAX_ATTRIBUTE_MAPPINGS || bytes + size > MAX_ATTRIBUTE_MAPPING_BYTES {
            warn!(
                org_id,
                kept = kept.len(),
                "Attribute mappings past the gateway's cap are not applied"
            );
            break;
        }
        bytes += size;
        kept.push(rule);
    }
    kept
}

impl AttributeMappingResolver {
    #[hotpath::measure]
    pub(crate) async fn resolve_mappings(&self, org_id: &str) -> Arc<Vec<AttributeMappingRule>> {
        match self
            .cache
            .try_get_with_by_ref(org_id, async {
                let rows = self.store.fetch_attribute_mappings(org_id).await?;
                Ok::<Arc<Vec<AttributeMappingRule>>, String>(Arc::new(cap_attribute_mappings(
                    org_id,
                    rows.into_iter().filter_map(parse_attribute_mapping_row),
                )))
            })
            .await
        {
            Ok(rules) => rules,
            Err(error) => {
                warn!(
                    org_id,
                    error = %error,
                    "Attribute mapping lookup failed; ingesting without remapping"
                );
                Arc::new(Vec::new())
            }
        }
    }
}

impl VercelProjectNameResolver {
    /// A failed lookup is not cached, and names nothing: the spans keep Vercel's service.
    pub(crate) async fn resolve(&self, org_id: &str) -> Arc<HashMap<String, String>> {
        match self
            .cache
            .try_get_with_by_ref(org_id, async {
                let rows = self.store.fetch_vercel_project_names(org_id).await?;
                Ok::<Arc<HashMap<String, String>>, String>(Arc::new(
                    rows.into_iter().collect::<HashMap<_, _>>(),
                ))
            })
            .await
        {
            Ok(names) => names,
            Err(error) => {
                warn!(
                    org_id,
                    error = %error,
                    "Vercel project name lookup failed; keeping Vercel's runtime service name"
                );
                Arc::default()
            }
        }
    }
}

#[async_trait::async_trait]
impl ClickHouseTargetProvider for ClickHouseTargetResolver {
    async fn resolve_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTarget>, String> {
        if let Some(target) = self.cache.get(org_id).await {
            return Ok(Some(target));
        }
        // Checked after the positive cache so a resolvable org never pays for it.
        if self.negative_cache.get(org_id).await.is_some() {
            return Ok(None);
        }

        let result = self
            .cache
            .try_get_with_by_ref(org_id, async {
                if self.negative_cache.get(org_id).await.is_some() {
                    return Err(KeyLookupError::NotFound);
                }
                let Some(row) = self
                    .store
                    .fetch_clickhouse_target(org_id)
                    .await
                    .map_err(KeyLookupError::Store)?
                else {
                    self.negative_cache.insert(org_id.to_owned(), ()).await;
                    return Err(KeyLookupError::NotFound);
                };
                if !schema_revision_is_compatible(&row.schema_version) {
                    self.negative_cache.insert(org_id.to_owned(), ()).await;
                    return Err(KeyLookupError::NotFound);
                }

                let password = match (
                    row.ch_password_ciphertext.as_deref(),
                    row.ch_password_iv.as_deref(),
                    row.ch_password_tag.as_deref(),
                ) {
                    (Some(ciphertext), Some(iv), Some(tag)) => {
                        let keyring = self.keyring.as_ref().ok_or_else(|| {
                            KeyLookupError::Store(
                                "MAPLE_INGEST_CH_PASSWORD_SLOT_KEYS or MAPLE_INGEST_KEY_ENCRYPTION_KEY is required to decrypt ClickHouse credentials".to_owned(),
                            )
                        })?;
                        keyring
                            .open_clickhouse_password(org_id, &row.ch_url, ciphertext, iv, tag)
                            .map_err(KeyLookupError::Store)?
                    }
                    (None, None, None) => String::new(),
                    _ => {
                        return Err(KeyLookupError::Store(
                            "ClickHouse password encryption fields must be all present or all null"
                                .to_owned(),
                        ));
                    }
                };

                let target = ClickHouseTarget {
                    endpoint: row.ch_url.trim().trim_end_matches('/').to_owned(),
                    user: row.ch_user,
                    password,
                    database: row.ch_database,
                };
                if target.endpoint.is_empty()
                    || target.user.is_empty()
                    || target.database.is_empty()
                {
                    return Err(KeyLookupError::Store(
                        "ClickHouse target is missing url, user, or database".to_owned(),
                    ));
                }
                let endpoint_url = url::Url::parse(&target.endpoint).map_err(|error| {
                    KeyLookupError::Store(format!("ClickHouse target endpoint URL is invalid: {error}"))
                })?;
                if !target.password.is_empty() && endpoint_url.scheme() != "https" {
                    return Err(KeyLookupError::Store(
                        "ClickHouse target endpoint must use https when a password is configured"
                            .to_owned(),
                    ));
                }
                Ok(target)
            })
            .await;

        match result {
            Ok(target) => Ok(Some(target)),
            Err(error) => match error.as_ref() {
                KeyLookupError::NotFound => Ok(None),
                KeyLookupError::Store(message) => Err(message.clone()),
            },
        }
    }
}

pub(crate) fn infer_ingest_key_type(raw_key: &str) -> Option<IngestKeyType> {
    if raw_key.len() > MAX_INGEST_KEY_LEN {
        return None;
    }

    let (key_type, suffix) = if let Some(suffix) = raw_key.strip_prefix("maple_pk_") {
        (IngestKeyType::Public, suffix)
    } else if let Some(suffix) = raw_key.strip_prefix("maple_sk_") {
        (IngestKeyType::Private, suffix)
    } else if let Some(suffix) = raw_key.strip_prefix(SOURCE_TOKEN_PREFIX) {
        (IngestKeyType::Source, suffix)
    } else {
        return None;
    };

    // Every minted key carries a non-empty base64url body (`[A-Za-z0-9_-]+`);
    // reject bare prefixes (including `maple_src_pk_`) and malformed tokens before
    // HMAC hashing or taking a lookup slot.
    if suffix.is_empty()
        || (matches!(key_type, IngestKeyType::Source) && suffix == "pk_")
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return None;
    }

    Some(key_type)
}
