use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::outbound;
use dashmap::DashMap;

#[derive(Clone, Eq, PartialEq)]
pub struct ClickHouseTarget {
    pub endpoint: String,
    pub user: String,
    pub password: String,
    pub database: String,
}

/// Hand-written so `password` is not one `{:?}` away from a log line.
impl std::fmt::Debug for ClickHouseTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClickHouseTarget")
            .field("endpoint", &self.endpoint)
            .field("user", &self.user)
            .field("password", &"[REDACTED]")
            .field("database", &self.database)
            .finish()
    }
}

#[async_trait::async_trait]
pub trait ClickHouseTargetProvider: Send + Sync {
    async fn resolve_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTarget>, String>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ClickHouseExportOutcome {
    Delivered,
    Dropped,
}

/// Upper bound on how long one batch waits on an open breaker before shedding.
/// Kept well below the 30s default cooldown so a newly opened breaker defers
/// briefly and sheds cleanly instead of colliding with the half-open probe window.
const MAX_BREAKER_DEFERRAL: Duration = Duration::from_secs(10);

/// Consecutive config-class faults (4xx, redirects, blocked addresses, invalid
/// or insecure URLs) before a tenant's ClickHouse target enters fast-shed cooldown.
pub(super) const CONFIG_FAULT_THRESHOLD: u32 = 3;

/// Number of breaker map entries above which idle pruning triggers automatically.
const BREAKER_PRUNE_THRESHOLD: usize = 1024;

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
pub(super) struct ProbeTicket {
    id: u64,
    started_at: Instant,
}

/// Per-org breaker state. Each variant carries only the fields that mean something
/// in it, so a probe on a closed breaker or a spent deferral without an outage cannot exist.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum BreakerState {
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
pub(super) struct ConfigFaultState {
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
pub(super) enum Admission<'a> {
    Attempt(ExportPermit<'a>),
    Defer,
    Shed,
}

/// One admitted export attempt. Settle it with `succeed`, `fail`,
/// `fail_with_deferral`, or `fail_config`; dropping it unsettled (e.g. a
/// cancelled future) releases a half-open probe without a target health verdict.
#[must_use]
pub(super) struct ExportPermit<'a> {
    registry: &'a ClickHouseBreakerRegistry,
    org_id: &'a str,
    datasource: &'a str,
    pub(super) probe: Option<u64>,
    settled: bool,
}

impl ExportPermit<'_> {
    pub(super) fn succeed(mut self) {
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
    pub(super) fn fail(self, now: Instant) {
        self.fail_with_deferral(now, false);
    }

    pub(super) fn fail_with_deferral(mut self, now: Instant, deferred: bool) {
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
    pub(super) fn fail_config(mut self, now: Instant) {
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

pub(super) fn lock_state(state: &Mutex<BreakerState>) -> std::sync::MutexGuard<'_, BreakerState> {
    state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Per-org ClickHouse circuit breakers. An org's CH frames may span several
/// shards (traces shard by trace id), so breaker state is shared across all
/// lane workers rather than living inside one worker; the first worker to
/// observe an unhealthy target trips it for the rest.
pub(super) struct ClickHouseBreakerRegistry {
    cfg: ClickHouseBreakerConfig,
    pub(super) states: DashMap<String, Arc<Mutex<BreakerState>>>,
    pub(super) last_activity: DashMap<String, Instant>,
    pub(super) config_faults: DashMap<(String, String), ConfigFaultState>,
    next_probe_id: AtomicU64,
}

impl ClickHouseBreakerRegistry {
    pub(super) fn new(cfg: ClickHouseBreakerConfig) -> Self {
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
    pub(super) fn deferral_window(&self, queue_max_age: Duration) -> Duration {
        if queue_max_age.is_zero() {
            self.cfg.cooldown.min(MAX_BREAKER_DEFERRAL)
        } else {
            (self.cfg.cooldown / 2)
                .min(MAX_BREAKER_DEFERRAL)
                .min(queue_max_age / 4)
        }
    }

    /// How often a breaker-deferred batch re-checks for a half-open probe slot.
    pub(super) fn poll_interval(&self) -> Duration {
        self.cfg
            .cooldown
            .min(Duration::from_secs(1))
            .max(Duration::from_millis(10))
    }

    pub(super) fn idle_ttl(&self) -> Duration {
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

    pub(super) fn prune_idle(&self, now: Instant) {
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
    pub(super) fn admit<'a>(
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

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum ClickHouseUrlError {
    InvalidUrl(String),
    InsecureEndpoint(&'static str),
    UrlCredentialsForbidden,
    UnexpectedQueryParams,
    BlockedAddress(String),
}

impl ClickHouseUrlError {
    pub(super) const fn reason(&self) -> &'static str {
        match self {
            Self::InvalidUrl(_) => "invalid_url",
            Self::InsecureEndpoint(_) => "insecure_endpoint",
            Self::UrlCredentialsForbidden => "url_credentials_forbidden",
            Self::UnexpectedQueryParams => "unexpected_query_params",
            Self::BlockedAddress(_) => "blocked_address",
        }
    }

    pub(super) fn message(&self) -> &str {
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

pub(super) fn validate_and_build_clickhouse_url(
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
