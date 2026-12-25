use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use futures_util::stream::{self, StreamExt};
use maple_ingest::metrics;
use moka::future::Cache;
use reqwest::Client;
use serde::Serialize;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::{debug, error, info, warn, Instrument};
use uuid::Uuid;

const AUTUMN_API_VERSION: &str = "2.3.0";
const AUTUMN_TRACK_PATH: &str = "/v1/balances.track";
const AUTUMN_CHECK_PATH: &str = "/v1/balances.check";
const AUTUMN_TRACK_TIMEOUT: Duration = Duration::from_secs(10);
const AUTUMN_FLUSH_CONCURRENCY: usize = 16;

/// Where an org's usage is billed: `org_billing_links.billing_org_id`, or `None`
/// when the org has no link and bills as itself.
#[async_trait::async_trait]
pub(crate) trait BillingOrgLookup: Send + Sync {
    async fn fetch_billing_org_id(&self, org_id: &str) -> Result<Option<String>, String>;
}

/// Maps an org to the Autumn customer that pays for it. Successes are cached for
/// the TTL, "no link" included; failures are not, so the next caller retries.
/// A failed or slow refresh serves the last answer seen, so a Postgres outage
/// changes nothing for an org this process has already resolved.
#[derive(Clone)]
pub(crate) struct BillingOrgResolver {
    lookup: Arc<dyn BillingOrgLookup>,
    customers: Cache<String, String>,
    last_known: Cache<String, String>,
    /// Orgs whose lookup just failed: they skip Postgres briefly, so an outage
    /// costs one timeout per org rather than one per request.
    recent_failures: Cache<String, String>,
}

/// Bounds the Postgres read; past it the last-known answer is served.
const BILLING_LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a failed lookup is remembered before Postgres is tried again.
const BILLING_FAILURE_TTL: Duration = Duration::from_secs(10);

impl BillingOrgResolver {
    pub(crate) fn new(lookup: Arc<dyn BillingOrgLookup>, ttl: Duration) -> Self {
        Self::with_failure_ttl(lookup, ttl, BILLING_FAILURE_TTL)
    }

    fn with_failure_ttl(
        lookup: Arc<dyn BillingOrgLookup>,
        ttl: Duration,
        failure_ttl: Duration,
    ) -> Self {
        Self {
            lookup,
            customers: Cache::builder()
                .time_to_live(ttl)
                .max_capacity(10_000)
                .build(),
            last_known: Cache::builder()
                .time_to_idle(Duration::from_secs(24 * 60 * 60))
                .max_capacity(10_000)
                .build(),
            recent_failures: Cache::builder()
                .time_to_live(failure_ttl)
                .max_capacity(10_000)
                .build(),
        }
    }

    /// The Autumn `customer_id` for `org_id`. Concurrent misses share one lookup.
    pub(crate) async fn resolve(&self, org_id: &str) -> Result<String, String> {
        let fresh = match self.recent_failures.get(org_id).await {
            // Inside a failure's window: no Postgres, and the window is not extended.
            Some(error) => Err(error),
            None => {
                let looked_up = self
                    .customers
                    .try_get_with_by_ref(org_id, async {
                        let customer_id = tokio::time::timeout(
                            BILLING_LOOKUP_TIMEOUT,
                            self.lookup.fetch_billing_org_id(org_id),
                        )
                        .await
                        .map_err(|_| "billing org lookup timed out".to_owned())??
                        .unwrap_or_else(|| org_id.to_owned());
                        // Only on a real lookup: a cache hit on the request path writes nothing.
                        self.last_known
                            .insert(org_id.to_owned(), customer_id.clone())
                            .await;
                        Ok::<_, String>(customer_id)
                    })
                    .await
                    .map_err(|error| error.as_ref().clone());
                if let Err(error) = &looked_up {
                    // Once per failure window, not per request.
                    warn!(org_id, error = %error, "Billing org lookup failed");
                    self.recent_failures
                        .insert(org_id.to_owned(), error.clone())
                        .await;
                }
                looked_up
            }
        };
        match fresh {
            Ok(customer_id) => Ok(customer_id),
            Err(error) => match self.last_known.get(org_id).await {
                Some(stale) => {
                    tracing::Span::current().record("maple.billing.stale", true);
                    // Per request while Postgres is down; the failure is logged once per window above.
                    debug!(org_id, error = %error, "Billing org lookup failed; serving last-known");
                    Ok(stale)
                }
                None => Err(error),
            },
        }
    }

    /// Every org bills as itself, as with no `org_billing_links` rows.
    #[cfg(test)]
    pub(crate) fn unlinked() -> Self {
        Self::new(Arc::new(NoBillingLinks), Duration::from_secs(60))
    }
}

#[cfg(test)]
struct NoBillingLinks;

#[cfg(test)]
#[async_trait::async_trait]
impl BillingOrgLookup for NoBillingLinks {
    async fn fetch_billing_org_id(&self, _org_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

#[derive(Clone)]
pub(crate) struct AutumnTracker {
    accumulator: Arc<DashMap<AccumulatorKey, PendingUsage>>,
    /// Taken by the first `shutdown`; every clone shares it.
    stop: Arc<Mutex<Option<FlushLoopHandle>>>,
}

type FlushLoopHandle = (oneshot::Sender<()>, JoinHandle<()>);

#[derive(Serialize)]
struct TrackRequest<'a> {
    customer_id: &'a str,
    feature_id: &'a str,
    value: f64,
    idempotency_key: String,
}

impl AutumnTracker {
    pub(crate) fn spawn(
        secret_key: String,
        api_url: &str,
        flush_interval_secs: u64,
        billing: BillingOrgResolver,
    ) -> Self {
        let accumulator = Arc::new(DashMap::new());
        let api_url = api_url.trim_end_matches('/').to_owned();
        let flush_interval = Duration::from_secs(flush_interval_secs);
        #[expect(
            clippy::expect_used,
            reason = "Client::builder only fails on TLS init, where Client::new() would panic anyway"
        )]
        let client = Client::builder()
            .timeout(AUTUMN_TRACK_TIMEOUT)
            .connect_timeout(Duration::from_secs(5))
            .build()
            .expect("failed to build Autumn HTTP client");

        let flusher = UsageFlusher {
            client,
            secret_key,
            api_url,
            billing,
        };
        let (stop_tx, stop_rx) = oneshot::channel();
        let task = tokio::spawn(flush_loop(
            Arc::clone(&accumulator),
            stop_rx,
            flusher,
            flush_interval,
        ));

        info!(flush_interval_secs, "Autumn usage tracker started");

        Self {
            accumulator,
            stop: Arc::new(Mutex::new(Some((stop_tx, task)))),
        }
    }

    /// Sends what is still pending and waits for it, up to `deadline`. The
    /// loop never ends on its own: `AppState` keeps a tracker alive until exit.
    pub(crate) async fn shutdown(&self, deadline: Duration) {
        let Some((stop, task)) = self.stop.lock().ok().and_then(|mut slot| slot.take()) else {
            return;
        };
        // Err only means the loop already ended; the join below still waits for it.
        stop.send(()).ok();
        if tokio::time::timeout(deadline, task).await.is_err() {
            error!(
                deadline_secs = deadline.as_secs(),
                "Autumn final flush hit its deadline; pending usage was not sent"
            );
        }
    }

    pub(crate) fn track(&self, org_id: &str, feature_id: &'static str, value: f64) {
        let mut pending = self
            .accumulator
            .entry((org_id.to_owned(), feature_id))
            .or_insert_with(|| PendingUsage::new(0.0));
        if pending.customer_id.is_some() {
            pending.queued_value += value;
        } else {
            pending.value += value;
        }
    }
}

type AccumulatorKey = (String, &'static str); // (org_id, feature_id)

/// Usage accumulated for one `(org_id, feature_id)` since the last successful
/// flush, together with the idempotency key that identifies it to Autumn.
///
/// The key is minted once, when the entry is created, and reused for every
/// retry of that entry. That is the whole point: a flush whose response is lost
/// (timeout, reset, 5xx after commit) leaves the entry in the accumulator to be
/// re-sent, and only a stable key lets Autumn recognize the retry instead of
/// billing it twice. It is dropped with the entry on success, so usage that
/// arrives afterwards starts a new entry under a new key.
struct PendingUsage {
    value: f64,
    idempotency_key: String,
    /// Once a batch has been attempted, its value, key and customer are
    /// immutable. New usage waits here until that batch succeeds, then starts
    /// under a new key.
    queued_value: f64,
    /// The billing customer resolved when the batch was sealed. `Some` means
    /// sealed; retries reuse it so a key never moves to another customer.
    customer_id: Option<String>,
}

impl PendingUsage {
    fn new(value: f64) -> Self {
        Self {
            value,
            idempotency_key: Uuid::new_v4().to_string(),
            queued_value: 0.0,
            customer_id: None,
        }
    }

    fn total(&self) -> f64 {
        self.value + self.queued_value
    }
}

/// Everything a flush needs to send usage to Autumn.
struct UsageFlusher {
    client: Client,
    secret_key: String,
    api_url: String,
    billing: BillingOrgResolver,
}

fn total_pending_usage(accumulator: &DashMap<AccumulatorKey, PendingUsage>) -> f64 {
    accumulator.iter().map(|entry| entry.value().total()).sum()
}

#[expect(
    clippy::cognitive_complexity,
    reason = "a `select!` loop whose arms are the accumulator's whole state machine; splitting an \
              arm out hides which branch mutates what"
)]
async fn flush_loop(
    accumulator: Arc<DashMap<AccumulatorKey, PendingUsage>>,
    mut stop: oneshot::Receiver<()>,
    flusher: UsageFlusher,
    flush_interval: Duration,
) {
    let mut consecutive_failures: u64 = 0;
    // ~5 minutes of failures, but never a single blip on a long interval.
    let critical_threshold: u64 = (300 / flush_interval.as_secs().max(1)).max(2);

    let mut interval = tokio::time::interval_at(Instant::now() + flush_interval, flush_interval);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            _ = interval.tick() => {
                if accumulator.is_empty() {
                    continue;
                }

                let flush_start = Instant::now();
                let outcome = flusher.flush(&accumulator).await;
                let flush_duration = flush_start.elapsed();

                if outcome.had_retryable_failure {
                    consecutive_failures += 1;
                    metrics::autumn_flush("error", flush_duration.as_secs_f64());

                    if consecutive_failures >= critical_threshold {
                        let total_pending_gb = total_pending_usage(&accumulator);
                        error!(
                            consecutive_failures,
                            pending_entries = accumulator.len(),
                            total_pending_gb,
                            "CRITICAL: Autumn tracking has failed for ~5 minutes. Usage data is accumulating in memory."
                        );
                    }
                } else {
                    consecutive_failures = 0;
                    let status = if outcome.had_permanent_drop {
                        "dropped"
                    } else {
                        "ok"
                    };
                    metrics::autumn_flush(status, flush_duration.as_secs_f64());
                }

                // Update pending gauge. Note: this now sums mixed units across
                // features (GB for logs/traces/metrics, counts for browser_sessions
                // and product_events);
                // the metric name is kept as-is to avoid breaking existing dashboards.
                metrics::autumn_pending_gb(total_pending_usage(&accumulator));
            }

            _ = &mut stop => {
                break;
            }
        }
    }

    // A send re-queues usage that arrived behind a sealed batch, so a few
    // passes are needed before everything has gone out.
    for _ in 0..3 {
        if accumulator.is_empty() {
            break;
        }
        info!(
            pending_entries = accumulator.len(),
            "Autumn tracker shutting down, attempting final flush"
        );
        let before = total_pending_usage(&accumulator);
        flusher.flush(&accumulator).await;
        // One org's failure must not strand another's re-queued usage: stop only on no progress.
        let after = total_pending_usage(&accumulator);
        if after >= before {
            break;
        }
    }
    // Not billed to the org's own id: a sub-org has no plan of its own. Logged
    // one entry per line so the usage can be tracked by hand.
    for entry in accumulator.iter() {
        let (org_id, feature_id) = entry.key();
        let pending = entry.value();
        error!(
            org_id = %org_id,
            feature_id,
            value = pending.total(),
            billing_org_id = pending.customer_id.as_deref().unwrap_or(""),
            idempotency_key = %pending.idempotency_key,
            "Autumn usage dropped at shutdown"
        );
    }
}

/// Outcome of one `/v1/balances.track` attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SendOutcome {
    /// Autumn accepted the batch.
    Delivered,
    /// Permanent malformed-payload 4xx client error (400/422): retrying the identical
    /// payload will never succeed, so drop this sealed batch rather than looping forever.
    PermanentClientError,
    /// Transient failure (401/402/403/404/408/429, 5xx, transport): keep sealed and retry with
    /// the same idempotency key.
    Retryable,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FlushOutcome {
    /// At least one lookup or send failed transiently and remains pending for retry.
    had_retryable_failure: bool,
    /// At least one batch was permanently rejected (400/422) and discarded.
    had_permanent_drop: bool,
}

impl UsageFlusher {
    /// Seals each unsealed entry under its org's billing customer, then sends
    /// every sealed entry with bounded concurrency. An entry whose lookup fails
    /// stays unsealed and keeps accumulating for the next flush.
    async fn flush(&self, accumulator: &DashMap<AccumulatorKey, PendingUsage>) -> FlushOutcome {
        let mut flush_outcome = FlushOutcome::default();

        let unresolved: HashSet<String> = accumulator
            .iter()
            .filter(|entry| entry.value().customer_id.is_none())
            .map(|entry| entry.key().0.clone())
            .collect();
        // Concurrently: one slow lookup must not hold the whole flush.
        let mut lookups = tokio::task::JoinSet::new();
        for org_id in unresolved {
            let billing = self.billing.clone();
            lookups.spawn(async move {
                let result = billing.resolve(&org_id).await;
                (org_id, result)
            });
        }
        let mut resolved: HashMap<String, String> = HashMap::new();
        while let Some(joined) = lookups.join_next().await {
            let Ok((org_id, result)) = joined else {
                flush_outcome.had_retryable_failure = true;
                continue;
            };
            match result {
                Ok(customer_id) => {
                    resolved.insert(org_id, customer_id);
                }
                Err(error) => {
                    warn!(
                        org_id,
                        error = %error,
                        "Billing org lookup failed; keeping usage for the next flush"
                    );
                    flush_outcome.had_retryable_failure = true;
                }
            }
        }

        struct FlushEntry {
            key: AccumulatorKey,
            customer_id: String,
            value: f64,
            idempotency_key: String,
        }

        let keys: Vec<AccumulatorKey> = accumulator.iter().map(|entry| entry.key().clone()).collect();
        let mut entries: Vec<FlushEntry> = Vec::with_capacity(keys.len());
        for key in keys {
            let Some(mut pending) = accumulator.get_mut(&key) else {
                continue;
            };
            if pending.customer_id.is_none() {
                let Some(customer_id) = resolved.get(&key.0) else {
                    continue;
                };
                pending.customer_id = Some(customer_id.clone());
            }
            let Some(customer_id) = pending.customer_id.clone() else {
                continue;
            };
            entries.push(FlushEntry {
                key,
                customer_id,
                value: pending.value,
                idempotency_key: pending.idempotency_key.clone(),
            });
        }

        let results: Vec<(AccumulatorKey, SendOutcome)> = stream::iter(entries)
            .map(|entry| async move {
                let body = TrackRequest {
                    customer_id: &entry.customer_id,
                    feature_id: entry.key.1,
                    value: entry.value,
                    idempotency_key: entry.idempotency_key,
                };
                let outcome = self.send(&entry.key.0, &body).await;
                (entry.key, outcome)
            })
            .buffer_unordered(AUTUMN_FLUSH_CONCURRENCY)
            .collect()
            .await;

        for (key, outcome) in results {
            match outcome {
                SendOutcome::Delivered | SendOutcome::PermanentClientError => {
                    if let Entry::Occupied(mut occupied) = accumulator.entry(key) {
                        let queued = occupied.get().queued_value;
                        if queued > 0.0 {
                            occupied.insert(PendingUsage::new(queued));
                        } else {
                            occupied.remove();
                        }
                    }
                    if outcome == SendOutcome::PermanentClientError {
                        flush_outcome.had_permanent_drop = true;
                    }
                }
                SendOutcome::Retryable => {
                    flush_outcome.had_retryable_failure = true;
                }
            }
        }

        flush_outcome
    }

    async fn send(&self, org_id: &str, body: &TrackRequest<'_>) -> SendOutcome {
        let feature_id = body.feature_id;
        let billing_org_id = body.customer_id;
        let span = tracing::info_span!(
            "autumn.track",
            otel.kind = "client",
            "http.request.method" = "POST",
            "server.address" = "api.useautumn.com",
            "peer.service" = "autumn",
            "maple.billing_org_id" = billing_org_id,
        );
        let result: Result<reqwest::Response, reqwest::Error> = self
            .client
            .post(format!("{}{AUTUMN_TRACK_PATH}", self.api_url))
            .header("Authorization", format!("Bearer {}", self.secret_key))
            .header("x-api-version", AUTUMN_API_VERSION)
            .json(body)
            .send()
            .instrument(span)
            .await;

        match result {
            Ok(resp) if resp.status().is_success() => SendOutcome::Delivered,
            Ok(resp) => {
                let status = resp.status();
                let body_text = resp.text().await.unwrap_or_default();
                let is_permanent_client_error = matches!(
                    status,
                    reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::UNPROCESSABLE_ENTITY
                );
                if is_permanent_client_error {
                    warn!(
                        org_id,
                        billing_org_id,
                        feature_id,
                        value = body.value,
                        idempotency_key = %body.idempotency_key,
                        status = %status,
                        body = %body_text,
                        "Autumn track request rejected with permanent client error; dropping batch"
                    );
                    SendOutcome::PermanentClientError
                } else {
                    warn!(
                        org_id,
                        billing_org_id,
                        feature_id,
                        status = %status,
                        body = %body_text,
                        "Autumn track request failed"
                    );
                    SendOutcome::Retryable
                }
            }
            Err(err) => {
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    error = %err,
                    "Autumn track request failed"
                );
                SendOutcome::Retryable
            }
        }
    }
}

/// Autumn-native entitlement gate, in front of a short-lived decision cache.
///
/// Autumn is asked whether an org may ingest a feature at most once per
/// `allow_ttl`; every other request for that `(org, feature)` is answered from
/// memory. Usage itself is never sent from here — `AutumnTracker` accumulates it
/// and flushes on its own interval, which is the only path that bills.
///
/// This deliberately trades exactness for latency. An org that crosses a hard
/// cap keeps ingesting for up to one TTL, so caps are soft by that much; denials
/// carry a much shorter TTL so a customer who has just paid is not held at 402.
/// An expired decision that admits is served for one more allow TTL while a
/// background check replaces it, so an active org never waits on Autumn; a
/// denial is never served past its TTL.
/// The alternative — a `balances.check` lock plus a `balances.finalize` on every
/// request — put two blocking round trips to a third party in the ingest hot
/// path, and failed open on any of them anyway.
#[derive(Clone)]
pub(crate) struct AutumnEntitlements {
    client: maple_ingest::telemetry::HttpClient,
    secret_key: String,
    api_url: String,
    billing: BillingOrgResolver,
    decisions: Cache<DecisionKey, CachedDecision>,
    /// Per-key single-flight lock for cache misses and stale-entry refreshes,
    /// stored in an un-evicted `DashMap` and pruned via RAII once the last
    /// active caller/waiter finishes so active locks cannot be evicted mid-flight.
    refresh_locks: Arc<DashMap<DecisionKey, Arc<tokio::sync::Mutex<()>>>>,
    /// Keys with a background refresh in flight, so a stale entry starts one at a time.
    background_refreshes: Arc<DashMap<DecisionKey, ()>>,
    allow_ttl: Duration,
    deny_ttl: Duration,
}

/// A key's refresh lock. Dropping the last holder removes it from the map, so
/// active locks are never evicted mid-flight and idle ones do not accumulate.
struct RefreshLock {
    locks: Arc<DashMap<DecisionKey, Arc<tokio::sync::Mutex<()>>>>,
    key: DecisionKey,
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl Drop for RefreshLock {
    fn drop(&mut self) {
        self.locks.remove_if(&self.key, |_, existing| {
            Arc::ptr_eq(existing, &self.lock) && Arc::strong_count(existing) == 2
        });
    }
}

/// `(billing customer, feature)`: sub-orgs sharing a billing org share its decision.
/// `&'static str` because every feature id is a const or `Signal::path()`; it
/// keeps the cache key allocation-free on the hot side.
type DecisionKey = (String, &'static str);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Decision {
    Allow,
    Deny,
    /// Autumn gave no usable answer. Ingest proceeds (the fail-open rule this
    /// service has always had), but the entry expires on the short TTL so a
    /// blip resolves quickly instead of pinning an org open for a full minute.
    Unavailable,
}

impl Decision {
    const fn allowed(self) -> bool {
        !matches!(self, Self::Deny)
    }
}

/// A decision with its own deadline. `is_allowed` checks the deadline itself, so a
/// cache entry that outlives its TTL is still re-fetched: moka 0.12.13 left a
/// decision written over an expired one without any expiry, and an EU org was
/// held at 402 for a day after Autumn allowed it again.
#[derive(Clone, Copy, Debug)]
struct CachedDecision {
    decision: Decision,
    expires_at: Instant,
    /// Until when an expired decision may still answer while it is refreshed in
    /// the background; `expires_at` for a denial, which must never outlive its TTL.
    stale_until: Instant,
}

impl CachedDecision {
    fn is_fresh(&self) -> bool {
        Instant::now() < self.expires_at
    }

    fn is_servable_stale(&self) -> bool {
        Instant::now() < self.stale_until
    }
}

/// Evicts each entry at its own deadline; the deadline itself is what counts.
struct DecisionExpiry;

impl moka::Expiry<DecisionKey, CachedDecision> for DecisionExpiry {
    fn expire_after_create(
        &self,
        _key: &DecisionKey,
        value: &CachedDecision,
        _created_at: std::time::Instant,
    ) -> Option<Duration> {
        Some(value.stale_until.saturating_duration_since(Instant::now()))
    }

    fn expire_after_update(
        &self,
        key: &DecisionKey,
        value: &CachedDecision,
        updated_at: std::time::Instant,
        _duration_until_expiry: Option<Duration>,
    ) -> Option<Duration> {
        self.expire_after_create(key, value, updated_at)
    }
}

#[derive(Serialize)]
struct CheckRequest<'a> {
    customer_id: &'a str,
    feature_id: &'a str,
}

impl AutumnEntitlements {
    pub(crate) fn new(
        client: impl Into<maple_ingest::telemetry::HttpClient>,
        secret_key: String,
        api_url: &str,
        allow_ttl_secs: u64,
        deny_ttl_secs: u64,
        billing: BillingOrgResolver,
    ) -> Self {
        let client = client.into();
        let api_url = api_url.trim_end_matches('/').to_owned();
        info!(
            allow_ttl_secs,
            deny_ttl_secs, "Autumn native billing enforcement enabled"
        );

        Self {
            client,
            secret_key,
            api_url,
            billing,
            decisions: Cache::builder()
                .expire_after(DecisionExpiry)
                .max_capacity(10_000)
                .build(),
            refresh_locks: Arc::new(DashMap::new()),
            background_refreshes: Arc::new(DashMap::new()),
            allow_ttl: Duration::from_secs(allow_ttl_secs),
            deny_ttl: Duration::from_secs(deny_ttl_secs),
        }
    }

    /// Allows are cached for the long TTL, denials and fail-opens for the short one.
    /// A decision that admits stays servable for one more allow TTL while it is
    /// refreshed; a denial is not, so a customer who has just paid is never held
    /// at 402 by a stale entry.
    fn cached(&self, decision: Decision) -> CachedDecision {
        let ttl = match decision {
            Decision::Allow => self.allow_ttl,
            Decision::Deny | Decision::Unavailable => self.deny_ttl,
        };
        let expires_at = Instant::now() + ttl;
        let stale_until = if decision.allowed() {
            expires_at + self.allow_ttl
        } else {
            expires_at
        };
        CachedDecision {
            decision,
            expires_at,
            stale_until,
        }
    }

    /// Asks Autumn and turns the answer into a cache entry.
    async fn check(&self, org_id: &str, key: &DecisionKey) -> CachedDecision {
        self.cached(match self.post_check(org_id, &key.0, key.1).await {
            Some(true) => Decision::Allow,
            Some(false) => Decision::Deny,
            None => Decision::Unavailable,
        })
    }

    /// Replaces an expired entry from a detached task, one at a time per key; the
    /// request that noticed it is answered from the stale entry and does not wait.
    fn refresh_in_background(&self, org_id: &str, key: DecisionKey) {
        if self.background_refreshes.insert(key.clone(), ()).is_some() {
            return;
        }
        struct InFlight {
            refreshes: Arc<DashMap<DecisionKey, ()>>,
            key: DecisionKey,
        }
        impl Drop for InFlight {
            fn drop(&mut self) {
                self.refreshes.remove(&self.key);
            }
        }
        let in_flight = InFlight {
            refreshes: Arc::clone(&self.background_refreshes),
            key,
        };
        let this = self.clone();
        let org_id = org_id.to_owned();
        let span = tracing::info_span!(
            parent: None,
            "ingest.entitlement_refresh",
            otel.kind = "internal",
            "maple.billing_org_id" = in_flight.key.0.as_str(),
            "maple.signal" = in_flight.key.1,
        );
        tokio::spawn(
            async move {
                // Same per-key lock as a blocking miss, so the two never race to write.
                let lock = this.refresh_lock(&in_flight.key);
                let _refresh_guard = lock.lock.lock().await;
                let key = &in_flight.key;
                if this.decisions.get(key).await.is_some_and(|c| c.is_fresh()) {
                    return;
                }
                let fresh = this.check(&org_id, key).await;
                this.decisions.insert(key.clone(), fresh).await;
            }
            .instrument(span),
        );
    }

    /// The key's refresh lock, pinned in the map until the last holder or waiter drops it.
    fn refresh_lock(&self, key: &DecisionKey) -> RefreshLock {
        let lock = Arc::clone(
            self.refresh_locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .value(),
        );
        RefreshLock {
            locks: Arc::clone(&self.refresh_locks),
            key: key.clone(),
            lock,
        }
    }

    /// Whether `org_id` may ingest `feature_id`, from cache when it is warm.
    ///
    /// Concurrent misses for the same key collapse into one request: moka's
    /// `get_with` runs the initializer once and hands the result to every
    /// waiter, so a cold whale org does not open a connection per request.
    pub(crate) async fn is_allowed(&self, org_id: &str, feature_id: &'static str) -> bool {
        let customer_id = match self.billing.resolve(org_id).await {
            Ok(customer_id) => customer_id,
            Err(error) => {
                // A sub-org has no plan of its own, so checking it as itself
                // would 402 its data. Fail open like any other billing outage.
                debug!(
                    org_id,
                    feature_id,
                    error = %error,
                    "Billing org lookup failed; failing open"
                );
                return true;
            }
        };
        tracing::Span::current().record("maple.billing_org_id", customer_id.as_str());

        let key = (customer_id, feature_id);
        match self.decisions.get(&key).await {
            Some(cached) if cached.is_fresh() => {
                tracing::Span::current().record("maple.ingest.cache_hit", true);
                metrics::autumn_entitlement_decision("hit");
                return cached.decision.allowed();
            }
            Some(cached) if cached.is_servable_stale() => {
                let span = tracing::Span::current();
                span.record("maple.ingest.cache_hit", true);
                span.record("maple.billing.stale", true);
                metrics::autumn_entitlement_decision("stale");
                let allowed = cached.decision.allowed();
                self.refresh_in_background(org_id, key);
                return allowed;
            }
            _ => {}
        }

        // Serialize refresh per key, background refreshes included, so concurrent
        // callers never overwrite a sibling's newer decision with an older answer.
        let lock_guard = self.refresh_lock(&key);
        let _refresh_guard = lock_guard.lock.lock().await;
        if let Some(cached) = self.decisions.get(&key).await.filter(CachedDecision::is_fresh) {
            tracing::Span::current().record("maple.ingest.cache_hit", true);
            metrics::autumn_entitlement_decision("hit");
            return cached.decision.allowed();
        }

        tracing::Span::current().record("maple.ingest.cache_hit", false);
        metrics::autumn_entitlement_decision("miss");
        let fresh = self.check(org_id, &key).await;
        self.decisions.insert(key, fresh).await;
        fresh.decision.allowed()
    }

    #[expect(
        clippy::cognitive_complexity,
        reason = "one HTTP round trip plus the response classification it exists to do"
    )]
    async fn post_check(
        &self,
        org_id: &str,
        billing_org_id: &str,
        feature_id: &str,
    ) -> Option<bool> {
        let body = CheckRequest {
            customer_id: billing_org_id,
            feature_id,
        };

        let span = tracing::info_span!(
            "autumn.check",
            otel.kind = "client",
            "http.request.method" = "POST",
            "server.address" = "api.useautumn.com",
            "peer.service" = "autumn",
            "maple.billing_org_id" = billing_org_id,
        );
        let result = self
            .client
            .post(format!("{}{}", self.api_url, AUTUMN_CHECK_PATH))
            .header("Authorization", format!("Bearer {}", self.secret_key))
            .header("x-api-version", AUTUMN_API_VERSION)
            .timeout(Duration::from_secs(5))
            .json(&body)
            .send()
            .instrument(span)
            .await;

        let response = match result {
            Ok(resp) if resp.status().is_success() => resp,
            Ok(resp) => {
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    status = %resp.status(),
                    "Autumn check returned non-success; failing open"
                );
                return None;
            }
            Err(err) => {
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    error = %err,
                    "Autumn check request failed; failing open"
                );
                return None;
            }
        };

        // Parse to an untyped Value rather than a fixed struct: Autumn's
        // `/v1/balances.check` body has shifted shape across versions (the
        // hosted REST body is flat with a numeric `balance`; the SDK's typed
        // view nests a `balance` object with `remaining`). A struct that assumes
        // one shape fails to decode the other and silently fails us open —
        // exactly the bug this replaces. Value parsing only fails on non-JSON.
        let text = match response.text().await {
            Ok(text) => text,
            Err(err) => {
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    error = %err,
                    "Failed to read Autumn check response body; failing open"
                );
                return None;
            }
        };

        let value = match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(value) => value,
            Err(err) => {
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    error = %err,
                    body = %truncate_for_log(&text),
                    "Autumn check response is not JSON; failing open"
                );
                return None;
            }
        };

        let decision = decide_allowed(&value);
        match decision {
            None => {
                // Valid JSON we didn't recognize. Fail open, but log the body so
                // the real shape is visible and we can adapt decide_allowed.
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    body = %truncate_for_log(&text),
                    "Unrecognized Autumn check response shape; failing open"
                );
            }
            Some(false) => {
                // A denial turns into a customer-visible 402 for up to one deny
                // TTL, so record what Autumn actually said. `allowed:false`
                // alone cannot distinguish "no subscription" from "in overage"
                // from "spend limit hit" — and those want opposite handling.
                warn!(
                    org_id,
                    billing_org_id,
                    feature_id,
                    body = %truncate_for_log(&text),
                    "Autumn denied ingestion; recording response body for the denial reason"
                );
            }
            Some(true) => {}
        }
        decision
    }
}

fn truncate_for_log(body: &str) -> String {
    const MAX: usize = 512;
    if body.len() <= MAX {
        return body.to_owned();
    }
    // Step back to a char boundary so we never slice through a UTF-8 sequence.
    let mut end = MAX;
    while end > 0 && !body.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &body[..end])
}

/// Decide whether an org may ingest, from Autumn's `/v1/balances.check` body.
/// Tolerant of both the flat hosted REST shape (`balance` is a number,
/// `unlimited` / `overage_allowed` top-level) and the SDK's nested shape
/// (`balance` is an object carrying `remaining` / `unlimited` /
/// `overage_allowed`).
///
/// Returns `None` when the JSON carries none of the fields we understand, so the
/// caller can log the body and fail open rather than guess.
///
/// Autumn's explicit `allowed` field is authoritative. This matters for native
/// customer spend limits: a plan can allow overage generally while a customer
/// control denies the next event. Older response shapes without `allowed` fall
/// back to unlimited/overage/remaining for compatibility.
fn decide_allowed(value: &serde_json::Value) -> Option<bool> {
    let as_bool =
        |v: &serde_json::Value, key: &str| v.get(key).and_then(serde_json::Value::as_bool);

    if let Some(allowed) = as_bool(value, "allowed") {
        return Some(allowed);
    }

    let mut understood = false;
    let mut unlimited = as_bool(value, "unlimited").unwrap_or(false);
    let mut overage = as_bool(value, "overage_allowed").unwrap_or(false);
    let mut remaining: Option<f64> = None;

    if unlimited || overage {
        understood = true;
    }

    match value.get("balance") {
        Some(serde_json::Value::Number(n)) => {
            understood = true;
            remaining = n.as_f64();
        }
        Some(serde_json::Value::Object(obj)) => {
            understood = true;
            if obj.get("unlimited").and_then(serde_json::Value::as_bool) == Some(true) {
                unlimited = true;
            }
            if obj
                .get("overage_allowed")
                .and_then(serde_json::Value::as_bool)
                == Some(true)
            {
                overage = true;
            }
            remaining = obj.get("remaining").and_then(serde_json::Value::as_f64);
        }
        _ => {}
    }

    if !understood {
        return None;
    }

    if unlimited || overage {
        return Some(true);
    }
    if let Some(remaining) = remaining {
        return Some(remaining > 0.0);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::routing::post;
    use axum::Router;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::sync::mpsc;

    fn decide(json: &str) -> Option<bool> {
        let value = serde_json::from_str::<serde_json::Value>(json).expect("valid json");
        decide_allowed(&value)
    }

    // --- Flat hosted REST shape: `balance` is a number; unlimited /
    // overage_allowed are top-level. This is the shape that broke decode before. ---

    #[test]
    fn flat_hardcap_with_remaining_allows() {
        assert_eq!(
            decide(
                r#"{"allowed": true, "balance": 12.5, "unlimited": false, "overage_allowed": false}"#
            ),
            Some(true)
        );
    }

    #[test]
    fn flat_hardcap_depleted_blocks() {
        // allowed:false at remaining 0 — and even if `allowed` lagged, remaining
        // gates the decision.
        assert_eq!(
            decide(
                r#"{"allowed": false, "balance": 0, "unlimited": false, "overage_allowed": false}"#
            ),
            Some(false)
        );
    }

    #[test]
    fn explicit_denial_wins_even_when_balance_remains() {
        assert_eq!(
            decide(
                r#"{"allowed": false, "balance": 0.5, "unlimited": false, "overage_allowed": false}"#
            ),
            Some(false)
        );
    }

    #[test]
    fn flat_unlimited_allows() {
        assert_eq!(
            decide(
                r#"{"allowed": true, "balance": 0, "unlimited": true, "overage_allowed": false}"#
            ),
            Some(true)
        );
    }

    #[test]
    fn flat_overage_allows() {
        // Usage-based `startup` plan: never blocked even when over included.
        assert_eq!(
            decide(
                r#"{"allowed": true, "balance": -5, "unlimited": false, "overage_allowed": true}"#
            ),
            Some(true)
        );
    }

    // The SDK shape nests `remaining` under `balance`.

    #[test]
    fn nested_balance_object_with_remaining_allows() {
        let json = r#"{
            "allowed": true,
            "customer_id": "org_123",
            "balance": {
                "feature_id": "logs",
                "granted": 50,
                "remaining": 12.5,
                "usage": 37.5,
                "unlimited": false,
                "overage_allowed": false,
                "next_reset_at": 1234567890
            },
            "flag": null
        }"#;
        assert_eq!(decide(json), Some(true));
    }

    #[test]
    fn nested_balance_object_depleted_blocks() {
        let json = r#"{"allowed": false, "balance": {"remaining": 0, "unlimited": false, "overage_allowed": false}, "flag": null}"#;
        assert_eq!(decide(json), Some(false));
    }

    #[test]
    fn native_customer_cap_denial_wins_over_plan_overage() {
        let json = r#"{"allowed": false, "balance": {"remaining": -5, "unlimited": false, "overage_allowed": true}}"#;
        assert_eq!(decide(json), Some(false));
    }

    // Without a balance or subscription, defer to `allowed`.

    #[test]
    fn null_balance_no_subscription_blocks() {
        assert_eq!(
            decide(r#"{"allowed": false, "balance": null, "flag": null}"#),
            Some(false)
        );
    }

    #[test]
    fn allowed_only_no_balance_field() {
        assert_eq!(decide(r#"{"allowed": true}"#), Some(true));
        assert_eq!(decide(r#"{"allowed": false}"#), Some(false));
    }

    // Unknown shapes return None so the caller logs and fails open.

    #[test]
    fn unrecognized_shape_returns_none() {
        assert_eq!(decide(r#"{"error": "internal", "code": 500}"#), None);
        assert_eq!(decide(r"{}"), None);
    }

    #[tokio::test]
    async fn fails_open_on_transport_error() {
        // Port 1 is closed => connection refused => we must fail open (allow),
        // never dropping customer data on a billing-provider outage.
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            "http://127.0.0.1:1",
            60,
            5,
            BillingOrgResolver::unlinked(),
        );
        assert!(entitlements.is_allowed("org_123", "logs").await);
    }

    async fn record_check(
        State(tx): State<mpsc::UnboundedSender<(serde_json::Value, Option<String>)>>,
        headers: axum::http::HeaderMap,
        body: String,
    ) -> axum::Json<serde_json::Value> {
        let api_version = headers
            .get("x-api-version")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        drop(tx.send((serde_json::from_str(&body).unwrap(), api_version)));
        axum::Json(serde_json::json!({
            "allowed": true,
            "balance": {
                "remaining": 12.5,
                "unlimited": false,
                "overage_allowed": false
            }
        }))
    }

    #[tokio::test]
    async fn check_uses_v23_canonical_route_and_header() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(AUTUMN_CHECK_PATH, post(record_check))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &format!("http://{addr}"),
            60,
            5,
            BillingOrgResolver::unlinked(),
        );
        assert!(entitlements.is_allowed("org_123", "logs").await);

        let (body, api_version) = rx.recv().await.expect("check request");
        assert_eq!(body["customer_id"], "org_123");
        assert_eq!(body["feature_id"], "logs");
        assert_eq!(api_version.as_deref(), Some(AUTUMN_API_VERSION));
    }

    /// A `/v1/balances.check` stub that counts calls and answers `allowed` from
    /// a flag the test can flip, so a test can prove both that a decision was
    /// reused and that it was eventually re-fetched.
    #[derive(Clone)]
    struct CheckStub {
        calls: Arc<AtomicUsize>,
        allow: Arc<AtomicBool>,
        delay: Duration,
    }

    async fn record_counted_check(State(stub): State<CheckStub>) -> axum::Json<serde_json::Value> {
        stub.calls.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(stub.delay).await;
        axum::Json(serde_json::json!({
            "allowed": stub.allow.load(Ordering::SeqCst),
            "balance": { "remaining": 12.5, "unlimited": false, "overage_allowed": false }
        }))
    }

    async fn spawn_check_stub(allow: bool, delay: Duration) -> (String, CheckStub) {
        let stub = CheckStub {
            calls: Arc::new(AtomicUsize::new(0)),
            allow: Arc::new(AtomicBool::new(allow)),
            delay,
        };
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(AUTUMN_CHECK_PATH, post(record_counted_check))
            .with_state(stub.clone());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), stub)
    }

    #[tokio::test]
    async fn repeated_checks_hit_autumn_once_per_ttl() {
        // The whole point of the change: ingest requests after the first are
        // answered from memory, not from a blocking call to a third party.
        let (api_url, stub) = spawn_check_stub(true, Duration::ZERO).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            60,
            5,
            BillingOrgResolver::unlinked(),
        );

        for _ in 0..25 {
            assert!(entitlements.is_allowed("org_cached", "logs").await);
        }

        assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn decisions_are_scoped_to_the_org_and_feature() {
        let (api_url, stub) = spawn_check_stub(true, Duration::ZERO).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            60,
            5,
            BillingOrgResolver::unlinked(),
        );

        assert!(entitlements.is_allowed("org_a", "logs").await);
        assert!(entitlements.is_allowed("org_a", "traces").await);
        assert!(entitlements.is_allowed("org_b", "logs").await);
        assert!(entitlements.is_allowed("org_a", "logs").await);

        assert_eq!(stub.calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn concurrent_misses_collapse_into_one_check() {
        // Without single-flight, a cold whale org opens one connection per
        // in-flight request the moment its entry expires.
        let (api_url, stub) = spawn_check_stub(true, Duration::from_millis(50)).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            60,
            5,
            BillingOrgResolver::unlinked(),
        );

        let mut handles = Vec::new();
        for _ in 0..32 {
            let entitlements = entitlements.clone();
            handles.push(tokio::spawn(async move {
                entitlements.is_allowed("org_stampede", "traces").await
            }));
        }
        for handle in handles {
            assert!(handle.await.unwrap());
        }

        assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_denial_expires_on_the_short_ttl_so_a_paying_org_recovers() {
        // The asymmetry that makes the cache safe to ship: an org that has just
        // paid is held at 402 for the deny TTL, not the allow TTL.
        let (api_url, stub) = spawn_check_stub(false, Duration::ZERO).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            3_600,
            1,
            BillingOrgResolver::unlinked(),
        );

        assert!(!entitlements.is_allowed("org_lapsed", "logs").await);
        assert!(!entitlements.is_allowed("org_lapsed", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 1, "denial is cached too");

        stub.allow.store(true, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(1_200)).await;

        assert!(entitlements.is_allowed("org_lapsed", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 2);

        // ...and the allow it just learned rides the hour-long TTL.
        assert!(entitlements.is_allowed("org_lapsed", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 2);
    }

    async fn wait_for_calls(stub: &CheckStub, calls: usize) {
        for _ in 0..200 {
            if stub.calls.load(Ordering::SeqCst) >= calls {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("Autumn was not called {calls} times");
    }

    #[tokio::test]
    async fn an_expired_allow_answers_at_once_and_refreshes_in_the_background() {
        // Prod 2026-12-14: every active org waited ~20 ms on Autumn once per allow
        // TTL per signal. Now the request that finds the entry expired is answered
        // from it, and the check runs behind it.
        let (api_url, stub) = spawn_check_stub(true, Duration::from_millis(300)).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            1,
            1,
            BillingOrgResolver::unlinked(),
        );

        assert!(entitlements.is_allowed("org_active", "logs").await);
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        stub.allow.store(false, Ordering::SeqCst);

        let started = Instant::now();
        assert!(entitlements.is_allowed("org_active", "logs").await);
        assert!(
            started.elapsed() < Duration::from_millis(150),
            "a stale allow must not wait on Autumn"
        );

        // The background check lands, and its denial applies to the next request.
        wait_for_calls(&stub, 2).await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(!entitlements.is_allowed("org_active", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn concurrent_stale_hits_start_one_refresh() {
        let (api_url, stub) = spawn_check_stub(true, Duration::from_millis(200)).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            1,
            1,
            BillingOrgResolver::unlinked(),
        );

        assert!(entitlements.is_allowed("org_whale", "traces").await);
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        let started = Instant::now();
        let mut handles = Vec::new();
        for _ in 0..32 {
            let entitlements = entitlements.clone();
            handles.push(tokio::spawn(async move {
                entitlements.is_allowed("org_whale", "traces").await
            }));
        }
        for handle in handles {
            assert!(handle.await.unwrap());
        }
        assert!(
            started.elapsed() < Duration::from_millis(150),
            "no caller waits on the refresh"
        );

        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(stub.calls.load(Ordering::SeqCst), 2);
        assert!(entitlements.background_refreshes.is_empty());
    }

    #[tokio::test]
    async fn a_miss_past_the_stale_window_joins_an_in_flight_background_refresh() {
        // A background check still running when the stale window closes must not
        // race a blocking check: the miss waits on it and reuses its answer.
        let (api_url, stub) = spawn_check_stub(true, Duration::from_millis(800)).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            1,
            1,
            BillingOrgResolver::unlinked(),
        );

        // Fresh until ~1.8s, servable stale until ~2.8s.
        assert!(entitlements.is_allowed("org_crossing", "logs").await);
        tokio::time::sleep(Duration::from_millis(1_850)).await;
        assert!(entitlements.is_allowed("org_crossing", "logs").await);
        tokio::time::sleep(Duration::from_millis(300)).await;

        assert!(entitlements.is_allowed("org_crossing", "logs").await);
        assert_eq!(
            stub.calls.load(Ordering::SeqCst),
            2,
            "one check per refresh"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(entitlements.refresh_locks.is_empty());
    }

    #[tokio::test]
    async fn an_allow_past_its_stale_window_waits_for_a_fresh_check() {
        // The stale window is one more allow TTL: an org idle longer than that is
        // checked before it is admitted, so a lapsed plan is not waved through.
        let (api_url, stub) = spawn_check_stub(true, Duration::ZERO).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            1,
            1,
            BillingOrgResolver::unlinked(),
        );

        assert!(entitlements.is_allowed("org_idle", "metrics").await);
        stub.allow.store(false, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(2_200)).await;

        assert!(!entitlements.is_allowed("org_idle", "metrics").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_decision_written_over_an_expired_one_still_expires() {
        // Production 2026-11-29: a denial re-fetched over an expired entry that
        // housekeeping had not evicted yet never expired (moka 0.12.13 cleared its
        // expiry on that update), so an EU org stayed at 402 for a day after
        // Autumn allowed it again. The write goes straight to the cache because a
        // read first would let housekeeping evict the expired entry.
        let (api_url, stub) = spawn_check_stub(false, Duration::ZERO).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            3_600,
            1,
            BillingOrgResolver::unlinked(),
        );
        let key = ("org_pinned".to_owned(), "metrics");

        assert!(!entitlements.is_allowed("org_pinned", "metrics").await);
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        entitlements
            .decisions
            .insert(key, entitlements.cached(Decision::Deny))
            .await;

        stub.allow.store(true, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        assert!(entitlements.is_allowed("org_pinned", "metrics").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn an_unreachable_autumn_fails_open_without_pinning_the_org_open() {
        // Port 1 is closed => connection refused => allow, but on the SHORT TTL:
        // a fail-open must not hold an org open for a full allow window.
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            "http://127.0.0.1:1",
            3_600,
            1,
            BillingOrgResolver::unlinked(),
        );
        assert!(entitlements.is_allowed("org_outage", "logs").await);
        assert_eq!(
            entitlements
                .decisions
                .get(&("org_outage".to_owned(), "logs"))
                .await
                .map(|cached| cached.decision),
            Some(Decision::Unavailable)
        );
    }

    /// Every fake Autumn handler reports what it received down the same channel:
    /// the decoded body, plus the `x-api-version` header if the client sent one.
    type TrackSender = mpsc::UnboundedSender<(serde_json::Value, Option<String>)>;

    // One stable idempotency key per accumulated entry across retries.

    /// Stand-in for Autumn's `/v1/balances.track`. Records every body and API
    /// version it receives and answers with `status`, so a test can drive the
    /// flush loop through a failure and inspect what the retry sent.
    async fn record_track(
        State((tx, status)): State<(TrackSender, StatusCode)>,

        headers: axum::http::HeaderMap,
        body: String,
    ) -> StatusCode {
        let api_version = headers
            .get("x-api-version")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        drop(tx.send((serde_json::from_str(&body).unwrap(), api_version)));
        status
    }

    async fn spawn_autumn_stub(
        status: StatusCode,
    ) -> (
        String,
        mpsc::UnboundedReceiver<(serde_json::Value, Option<String>)>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(AUTUMN_TRACK_PATH, post(record_track))
            .with_state((tx, status));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), rx)
    }

    async fn record_track_fail_once(
        State((tx, attempts)): State<(TrackSender, Arc<AtomicUsize>)>,

        headers: axum::http::HeaderMap,
        body: String,
    ) -> StatusCode {
        let api_version = headers
            .get("x-api-version")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        drop(tx.send((serde_json::from_str(&body).unwrap(), api_version)));
        if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
            StatusCode::INTERNAL_SERVER_ERROR
        } else {
            StatusCode::OK
        }
    }

    async fn spawn_fail_once_autumn_stub() -> (
        String,
        mpsc::UnboundedReceiver<(serde_json::Value, Option<String>)>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(AUTUMN_TRACK_PATH, post(record_track_fail_once))
            .with_state((tx, Arc::new(AtomicUsize::new(0))));
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), rx)
    }

    #[tokio::test]
    async fn a_failed_flush_retries_under_the_same_idempotency_key() {
        // The bug this pins: a per-attempt key means Autumn cannot recognize the
        // retry of a track it already committed, and bills the usage twice.
        let (api_url, mut rx) = spawn_autumn_stub(StatusCode::INTERNAL_SERVER_ERROR).await;
        let tracker = AutumnTracker::spawn(
            "sk_test".to_owned(),
            &api_url,
            1,
            BillingOrgResolver::unlinked(),
        );
        tracker.track("org_retry", "logs", 1.5);

        let (first, first_api_version) = rx.recv().await.expect("first flush attempt");
        let (second, second_api_version) = rx.recv().await.expect("retry after the 500");

        assert_eq!(
            first["idempotency_key"], second["idempotency_key"],
            "retry must reuse the key so Autumn can dedupe it"
        );
        // The entry survived the failure intact, so the retry re-sends the same
        // accumulated value rather than a fragment of it.
        assert_eq!(first["value"], second["value"]);
        assert_eq!(first["customer_id"], "org_retry");
        assert_eq!(first["feature_id"], "logs");
        assert_eq!(first_api_version.as_deref(), Some(AUTUMN_API_VERSION));
        assert_eq!(second_api_version.as_deref(), Some(AUTUMN_API_VERSION));
    }

    #[tokio::test]
    async fn shutdown_sends_usage_still_pending() {
        let (api_url, mut rx) = spawn_autumn_stub(StatusCode::OK).await;
        // An interval long enough that only the shutdown can send it.
        let tracker = AutumnTracker::spawn(
            "sk_test".to_owned(),
            &api_url,
            3600,
            BillingOrgResolver::unlinked(),
        );
        tracker.track("org_shutdown", "logs", 4.0);
        tracker.shutdown(Duration::from_secs(5)).await;

        let (sent, _) = rx.try_recv().expect("the shutdown flush sent the usage");
        assert_eq!(sent["customer_id"], "org_shutdown");
        assert_eq!(sent["value"], 4.0);
    }

    #[tokio::test]
    async fn usage_after_a_successful_flush_gets_a_fresh_key() {
        // The other half: once an entry is acknowledged it is gone, so later
        // usage for the same (org, feature) must not reuse its key — Autumn
        // would dedupe it away and we'd under-bill.
        let (api_url, mut rx) = spawn_autumn_stub(StatusCode::OK).await;
        let tracker = AutumnTracker::spawn(
            "sk_test".to_owned(),
            &api_url,
            1,
            BillingOrgResolver::unlinked(),
        );

        tracker.track("org_fresh", "traces", 2.0);
        let (first, first_api_version) = rx.recv().await.expect("first flush");
        tracker.track("org_fresh", "traces", 3.0);
        let (second, second_api_version) = rx.recv().await.expect("second flush");

        assert_ne!(first["idempotency_key"], second["idempotency_key"]);
        assert_eq!(first["value"], 2.0);
        assert_eq!(second["value"], 3.0);
        assert_eq!(first_api_version.as_deref(), Some(AUTUMN_API_VERSION));
        assert_eq!(second_api_version.as_deref(), Some(AUTUMN_API_VERSION));
    }

    #[tokio::test]
    async fn usage_after_a_failed_flush_waits_for_a_fresh_batch_key() {
        let (api_url, mut rx) = spawn_fail_once_autumn_stub().await;
        let tracker = AutumnTracker::spawn(
            "sk_test".to_owned(),
            &api_url,
            1,
            BillingOrgResolver::unlinked(),
        );

        tracker.track("org_queued", "metrics", 1.5);
        let (failed, _) = rx.recv().await.expect("failed first flush");
        tokio::time::sleep(Duration::from_millis(50)).await;
        tracker.track("org_queued", "metrics", 2.0);

        let (retry, _) = rx.recv().await.expect("retry of sealed batch");
        let (queued, _) = rx
            .recv()
            .await
            .expect("fresh batch for newly arrived usage");

        assert_eq!(failed["idempotency_key"], retry["idempotency_key"]);
        assert_eq!(failed["value"], 1.5);
        assert_eq!(retry["value"], 1.5);
        assert_ne!(retry["idempotency_key"], queued["idempotency_key"]);
        assert_eq!(queued["value"], 2.0);
    }

    /// `org_billing_links` in memory, with a switch that fails every lookup.
    #[derive(Default)]
    struct StubLinks {
        links: std::sync::Mutex<HashMap<String, String>>,
        failing: AtomicBool,
        calls: AtomicUsize,
    }

    #[async_trait::async_trait]
    impl BillingOrgLookup for StubLinks {
        async fn fetch_billing_org_id(&self, org_id: &str) -> Result<Option<String>, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.failing.load(Ordering::SeqCst) {
                return Err("simulated postgres outage".to_owned());
            }
            Ok(self.links.lock().unwrap().get(org_id).cloned())
        }
    }

    fn stub_links(links: &[(&str, &str)]) -> Arc<StubLinks> {
        let stub = StubLinks::default();
        stub.links.lock().unwrap().extend(
            links
                .iter()
                .map(|(org, billing)| ((*org).to_owned(), (*billing).to_owned())),
        );
        Arc::new(stub)
    }

    /// Failures are remembered for 50ms, so a test sees the next lookup recover.
    fn resolver_over(links: &Arc<StubLinks>) -> BillingOrgResolver {
        BillingOrgResolver::with_failure_ttl(
            Arc::<StubLinks>::clone(links),
            Duration::from_secs(60),
            Duration::from_millis(50),
        )
    }

    #[tokio::test]
    async fn resolver_caches_successes_but_not_failures() {
        let links = stub_links(&[("org_sub", "org_main")]);
        let resolver = resolver_over(&links);

        links.failing.store(true, Ordering::SeqCst);
        assert!(resolver.resolve("org_sub").await.is_err());
        links.failing.store(false, Ordering::SeqCst);
        // A failure is remembered briefly: the retry right after it skips Postgres.
        assert!(resolver.resolve("org_sub").await.is_err());
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(resolver.resolve("org_sub").await.unwrap(), "org_main");
        assert_eq!(resolver.resolve("org_sub").await.unwrap(), "org_main");
        assert_eq!(
            links.calls.load(Ordering::SeqCst),
            2,
            "only the success is cached"
        );

        // "No link" is a success too: the org bills as itself, from cache.
        assert_eq!(resolver.resolve("org_solo").await.unwrap(), "org_solo");
        assert_eq!(resolver.resolve("org_solo").await.unwrap(), "org_solo");
        assert_eq!(links.calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_failure_window_is_not_extended_by_requests_inside_it() {
        let links = stub_links(&[("org_sub", "org_main")]);
        // A 600ms window, checked at 200ms (inside) and 700ms: past the window measured from the
        // failure, but before one restarted by the 200ms check would close (800ms). 100ms margins.
        let resolver = BillingOrgResolver::with_failure_ttl(
            Arc::<StubLinks>::clone(&links),
            Duration::from_secs(60),
            Duration::from_millis(600),
        );
        links.failing.store(true, Ordering::SeqCst);
        assert!(resolver.resolve("org_sub").await.is_err());
        links.failing.store(false, Ordering::SeqCst);

        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            resolver.resolve("org_sub").await.is_err(),
            "still inside the window"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(resolver.resolve("org_sub").await.unwrap(), "org_main");
    }

    #[tokio::test]
    async fn a_failed_refresh_serves_the_last_known_billing_org() {
        let links = stub_links(&[("org_sub", "org_main")]);
        let resolver =
            BillingOrgResolver::new(Arc::<StubLinks>::clone(&links), Duration::from_millis(20));
        assert_eq!(resolver.resolve("org_sub").await.unwrap(), "org_main");

        tokio::time::sleep(Duration::from_millis(60)).await;
        links.failing.store(true, Ordering::SeqCst);
        assert_eq!(resolver.resolve("org_sub").await.unwrap(), "org_main");
        // An org never resolved has nothing to fall back to.
        assert!(resolver.resolve("org_new").await.is_err());
    }

    #[tokio::test]
    async fn an_unlinked_org_tracks_to_itself() {
        let (api_url, mut rx) = spawn_autumn_stub(StatusCode::OK).await;
        let links = stub_links(&[("org_sub", "org_main")]);
        let tracker =
            AutumnTracker::spawn("sk_test".to_owned(), &api_url, 1, resolver_over(&links));

        tracker.track("org_solo", "logs", 1.0);
        let (body, _) = rx.recv().await.expect("track");

        assert_eq!(body["customer_id"], "org_solo");
        assert_eq!(body["value"], 1.0);
    }

    #[tokio::test]
    async fn a_linked_org_tracks_to_its_billing_org() {
        let (api_url, mut rx) = spawn_autumn_stub(StatusCode::OK).await;
        let links = stub_links(&[("org_sub", "org_main")]);
        let tracker =
            AutumnTracker::spawn("sk_test".to_owned(), &api_url, 1, resolver_over(&links));

        tracker.track("org_sub", "traces", 2.5);
        let (body, _) = rx.recv().await.expect("track");

        assert_eq!(body["customer_id"], "org_main");
        assert_eq!(body["feature_id"], "traces");
        assert_eq!(body["value"], 2.5);
    }

    #[tokio::test]
    async fn a_failed_billing_lookup_keeps_usage_for_the_next_flush() {
        let (api_url, mut rx) = spawn_autumn_stub(StatusCode::OK).await;
        let links = stub_links(&[("org_sub", "org_main")]);
        links.failing.store(true, Ordering::SeqCst);
        let tracker =
            AutumnTracker::spawn("sk_test".to_owned(), &api_url, 1, resolver_over(&links));

        tracker.track("org_sub", "logs", 1.5);
        tokio::time::sleep(Duration::from_millis(1_300)).await;
        assert!(
            links.calls.load(Ordering::SeqCst) >= 1,
            "a flush tried the lookup"
        );
        assert!(
            rx.try_recv().is_err(),
            "nothing is sent without a billing org"
        );

        tracker.track("org_sub", "logs", 2.0);
        links.failing.store(false, Ordering::SeqCst);
        let (body, _) = rx.recv().await.expect("track once the lookup recovers");

        assert_eq!(body["customer_id"], "org_main");
        assert_eq!(
            body["value"], 3.5,
            "the held usage was neither dropped nor split"
        );
    }

    #[tokio::test]
    async fn a_linked_org_is_checked_against_its_billing_org() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(AUTUMN_CHECK_PATH, post(record_check))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let links = stub_links(&[("org_sub", "org_main")]);
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &format!("http://{addr}"),
            60,
            5,
            resolver_over(&links),
        );

        assert!(entitlements.is_allowed("org_sub", "logs").await);

        let (body, _) = rx.recv().await.expect("check request");
        assert_eq!(body["customer_id"], "org_main");
    }

    #[tokio::test]
    async fn sub_orgs_of_one_billing_org_share_its_decision() {
        let (api_url, stub) = spawn_check_stub(false, Duration::ZERO).await;
        let links = stub_links(&[("org_sub_a", "org_main"), ("org_sub_b", "org_main")]);
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            60,
            60,
            resolver_over(&links),
        );

        assert!(!entitlements.is_allowed("org_sub_a", "logs").await);
        assert!(!entitlements.is_allowed("org_sub_b", "logs").await);
        assert!(!entitlements.is_allowed("org_main", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_failed_billing_lookup_fails_open_without_checking() {
        // Checking the sub-org as itself would 402 it: it has no plan of its own.
        let (api_url, stub) = spawn_check_stub(false, Duration::ZERO).await;
        let links = stub_links(&[("org_sub", "org_main")]);
        links.failing.store(true, Ordering::SeqCst);
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            60,
            60,
            resolver_over(&links),
        );

        assert!(entitlements.is_allowed("org_sub", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 0);

        // Only the failure's short window is remembered; after it, the next request checks for real.
        links.failing.store(false, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(!entitlements.is_allowed("org_sub", "logs").await);
        assert_eq!(stub.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn flush_sends_entries_concurrently() {
        async fn slow_track(
            State(tx): State<mpsc::UnboundedSender<String>>,
            body: String,
        ) -> StatusCode {
            tokio::time::sleep(Duration::from_millis(120)).await;
            drop(tx.send(body));
            StatusCode::OK
        }

        let (tx, mut rx) = mpsc::unbounded_channel();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route(AUTUMN_TRACK_PATH, post(slow_track))
            .with_state(tx);
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let tracker = AutumnTracker::spawn(
            "sk_test".to_owned(),
            &format!("http://{addr}"),
            3600,
            BillingOrgResolver::unlinked(),
        );
        for i in 0..6 {
            tracker.track(&format!("org_{i}"), "logs", 1.0);
        }
        let started = Instant::now();
        tracker.shutdown(Duration::from_secs(5)).await;
        let elapsed = started.elapsed();

        let mut received = 0usize;
        while rx.try_recv().is_ok() {
            received += 1;
        }
        assert_eq!(received, 6);
        assert!(
            elapsed < Duration::from_millis(450),
            "6 x 120ms tracks should flush concurrently, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn permanent_4xx_is_dropped_while_429_retries() {
        for status in [StatusCode::BAD_REQUEST, StatusCode::UNPROCESSABLE_ENTITY] {
            let (api_url, mut rx) = spawn_autumn_stub(status).await;
            let tracker = AutumnTracker::spawn(
                "sk_test".to_owned(),
                &api_url,
                1,
                BillingOrgResolver::unlinked(),
            );
            tracker.track("org_perm_4xx", "logs", 1.5);

            let (first, _) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .expect("initial flush attempt")
                .expect("stub alive");
            assert_eq!(first["customer_id"], "org_perm_4xx");

            // Must NOT retry the permanent 4xx batch on the next 1s flush tick.
            assert!(
                tokio::time::timeout(Duration::from_millis(1_500), rx.recv())
                    .await
                    .is_err(),
                "status {status} must be dropped instead of retried"
            );
            tracker.shutdown(Duration::from_secs(2)).await;
        }

        // Credential/billing/routing 4xx (401/402/403/404) and 429 must stay sealed and
        // retry with the same idempotency key so rotated keys, misrouted URLs, or
        // not-yet-provisioned customers never drop billable usage.
        for status in [
            StatusCode::UNAUTHORIZED,
            StatusCode::PAYMENT_REQUIRED,
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
            StatusCode::TOO_MANY_REQUESTS,
        ] {
            let (api_url, mut rx) = spawn_autumn_stub(status).await;
            let tracker = AutumnTracker::spawn(
                "sk_test".to_owned(),
                &api_url,
                1,
                BillingOrgResolver::unlinked(),
            );
            tracker.track("org_retryable_4xx", "logs", 2.0);
            let (first, _) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .expect("first retryable 4xx attempt")
                .expect("stub alive");
            let (second, _) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .expect("retry after retryable 4xx")
                .expect("stub alive");
            assert_eq!(
                first["idempotency_key"], second["idempotency_key"],
                "status {status} must retry under the same idempotency key"
            );
            tracker.shutdown(Duration::from_secs(2)).await;
        }
    }

    #[tokio::test]
    async fn concurrent_refresh_of_expired_decision_collapses_without_toctou() {
        let (api_url, stub) = spawn_check_stub(true, Duration::from_millis(50)).await;
        let entitlements = AutumnEntitlements::new(
            Client::new(),
            "sk_test".to_owned(),
            &api_url,
            60,
            5,
            BillingOrgResolver::unlinked(),
        );

        // Seed an already-expired decision that housekeeping has not evicted yet.
        let key = ("org_expired_race".to_owned(), "logs");
        entitlements
            .decisions
            .insert(
                key,
                CachedDecision {
                    decision: Decision::Deny,
                    expires_at: Instant::now(),
                    stale_until: Instant::now(),
                },
            )
            .await;
        tokio::time::sleep(Duration::from_millis(5)).await;

        let mut handles = Vec::new();
        for _ in 0..32 {
            let entitlements = entitlements.clone();
            handles.push(tokio::spawn(async move {
                entitlements.is_allowed("org_expired_race", "logs").await
            }));
        }
        for handle in handles {
            assert!(handle.await.unwrap());
        }

        assert_eq!(
            stub.calls.load(Ordering::SeqCst),
            1,
            "concurrent refreshes of a stale entry must collapse into one Autumn check"
        );
    }

    #[tokio::test]
    async fn permanent_4xx_drop_does_not_count_as_retryable_flush_failure() {
        let (api_url, _rx) = spawn_autumn_stub(StatusCode::UNPROCESSABLE_ENTITY).await;
        let flusher = UsageFlusher {
            client: Client::new(),
            secret_key: "sk_test".to_owned(),
            api_url,
            billing: BillingOrgResolver::unlinked(),
        };
        let accumulator: DashMap<AccumulatorKey, PendingUsage> = DashMap::new();
        accumulator.insert(
            ("org_bad_payload".to_owned(), "logs"),
            PendingUsage::new(1.5),
        );

        let outcome = flusher.flush(&accumulator).await;
        assert_eq!(
            outcome,
            FlushOutcome {
                had_retryable_failure: false,
                had_permanent_drop: true,
            }
        );
        assert!(
            accumulator.is_empty(),
            "permanently rejected batch must be discarded from memory"
        );
    }
}
