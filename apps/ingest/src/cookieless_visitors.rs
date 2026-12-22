//! Visitor ids and billable visits for cookieless sessions.
use std::sync::Arc;
use std::time::Duration;

use axum::http::HeaderMap;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use maple_ingest::cookieless;
use maple_ingest::metrics;
use tracing::warn;

use crate::key_store::KeyStore;
use crate::self_telemetry::wait_for_shutdown;
use crate::{current_time_millis, replay_header};

/// Cookieless visitor ids (`maple_ingest::cookieless`): the day's salt, shared through the
/// key store, and the visit claims that bill one browser session per cookieless visit.
pub(crate) struct CookielessVisitors {
    store: Arc<dyn KeyStore>,
    /// Behind an async lock so a new day's salt is read once per task, not once per request.
    salt: tokio::sync::Mutex<CookielessSaltCache>,
    local_visits: std::sync::Mutex<cookieless::LocalVisits>,
    touch_throttle: std::sync::Mutex<cookieless::TouchThrottle>,
}

#[derive(Default)]
struct CookielessSaltCache {
    day: String,
    salt: Option<Arc<[u8]>>,
    /// After a failed read, no retry before this, so an outage costs one query per window.
    retry_at_ms: i64,
}

const COOKIELESS_SALT_RETRY_MS: i64 = 30_000;
/// A slow Postgres sends rows unidentified and unbilled rather than stalling the request.
const COOKIELESS_STORE_TIMEOUT: Duration = Duration::from_millis(500);
/// How often each task deletes stale salts and visit claims, so deletion never waits on traffic.
const COOKIELESS_PRUNE_INTERVAL: Duration = Duration::from_hours(1);
const DAY_MS: i64 = 86_400_000;

/// What a row's `visitor_id` turned out to be.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CookielessRow {
    NotCookieless,
    /// Cookieless, but no trusted client IP or no salt: sent with no visitor id.
    Unidentified,
    Visitor(String),
}

impl CookielessVisitors {
    pub(crate) fn new(store: Arc<dyn KeyStore>) -> Self {
        Self {
            store,
            salt: tokio::sync::Mutex::new(CookielessSaltCache::default()),
            local_visits: std::sync::Mutex::new(cookieless::LocalVisits::default()),
            touch_throttle: std::sync::Mutex::new(cookieless::TouchThrottle::default()),
        }
    }

    async fn salt(&self, now_ms: i64) -> Option<Arc<[u8]>> {
        let day = cookieless::utc_day(now_ms);
        let mut cache = self.salt.lock().await;
        if cache.day == day && (cache.salt.is_some() || now_ms < cache.retry_at_ms) {
            return cache.salt.clone();
        }
        // Recorded before awaiting, so a request cancelled mid-fetch still leaves the backoff.
        *cache = CookielessSaltCache {
            day: day.clone(),
            salt: None,
            retry_at_ms: now_ms + COOKIELESS_SALT_RETRY_MS,
        };
        let mut candidate = [0u8; 32];
        let minted =
            ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut candidate);
        let stored = match minted {
            Ok(()) => tokio::time::timeout(
                COOKIELESS_STORE_TIMEOUT,
                self.store
                    .cookieless_salt(&day, &STANDARD.encode(candidate)),
            )
            .await
            .unwrap_or_else(|_| Err("cookieless salt read timed out".to_owned())),
            Err(_) => Err("no system randomness for a cookieless salt".to_owned()),
        };
        let salt = match stored {
            Ok(Some(encoded)) => STANDARD
                .decode(encoded)
                .map_err(|error| format!("stored cookieless salt is not base64: {error}")),
            Ok(None) => Ok(candidate.to_vec()),
            Err(error) => Err(error),
        };
        match salt {
            Ok(bytes) => {
                let salt: Arc<[u8]> = bytes.into();
                *cache = CookielessSaltCache {
                    day,
                    salt: Some(Arc::clone(&salt)),
                    retry_at_ms: 0,
                };
                Some(salt)
            }
            Err(error) => {
                warn!(error = %error, "cookieless salt unavailable");
                metrics::cookieless_failed("salt");
                None
            }
        }
    }

    /// Deletes salts older than yesterday and day-old visit claims, every hour for the process.
    pub(crate) fn spawn_pruner(
        &self,
        mut stop: tokio::sync::watch::Receiver<bool>,
    ) -> tokio::task::JoinHandle<()> {
        let store = Arc::clone(&self.store);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(COOKIELESS_PRUNE_INTERVAL);
            loop {
                tokio::select! {
                    () = wait_for_shutdown(&mut stop) => return,
                    _ = interval.tick() => {
                        let keep_from_day = cookieless::utc_day(current_time_millis() - DAY_MS);
                        if let Err(error) = store.prune_cookieless(&keep_from_day).await {
                            warn!(error = %error, "cookieless prune failed");
                        }
                    }
                }
            }
        })
    }

    /// The visitor id for a request's cookieless rows. Needs the client IP from the trusted
    /// proxy (the same trust `derive_country` needs); the IP is hashed, never kept.
    pub(crate) async fn visitor_id(
        &self,
        headers: &HeaderMap,
        trust_proxy: bool,
        org_id: &str,
    ) -> Option<String> {
        if !trust_proxy {
            return None;
        }
        let ip = cookieless::client_ip(|name| replay_header(headers, name))?;
        let user_agent = headers
            .get("user-agent")
            .map(|value| String::from_utf8_lossy(value.as_bytes()).trim().to_owned())
            .unwrap_or_default();
        let salt = self.salt(current_time_millis()).await?;
        Some(cookieless::visitor_id(&salt, org_id, &ip, &user_agent))
    }

    /// Extends the visitor's open visit from a heartbeat, at most once per interval per task.
    /// Heartbeats stop 30 idle minutes after the last input, which bounds how far this
    /// stretches a visit, and only ever toward billing less.
    pub(crate) async fn touch_visit(&self, org_id: &str, visitor_id: &str) {
        let now_ms = current_time_millis();
        let due = self
            .touch_throttle
            .lock()
            .is_ok_and(|mut throttle| throttle.due(org_id, visitor_id, now_ms));
        if !due {
            return;
        }
        let touched = tokio::time::timeout(
            COOKIELESS_STORE_TIMEOUT,
            self.store
                .touch_cookieless_visit(org_id, visitor_id, cookieless::VISIT_WINDOW_MS),
        )
        .await
        .unwrap_or_else(|_| Err("cookieless visit touch timed out".to_owned()));
        match touched {
            Ok(true) => {}
            Ok(false) => {
                if let Ok(mut visits) = self.local_visits.lock() {
                    visits.touch(org_id, visitor_id, now_ms);
                }
            }
            Err(error) => {
                warn!(error = %error, "cookieless visit touch failed");
                metrics::cookieless_failed("touch");
            }
        }
    }

    /// Whether a cookieless session start bills: only a visit's first does. A failed claim
    /// does not bill, so a customer never pays for the gateway's own outage.
    pub(crate) async fn claim_visit(&self, org_id: &str, visitor_id: &str) -> bool {
        let claim = tokio::time::timeout(
            COOKIELESS_STORE_TIMEOUT,
            self.store
                .claim_cookieless_visit(org_id, visitor_id, cookieless::VISIT_WINDOW_MS),
        )
        .await
        .unwrap_or_else(|_| Err("cookieless visit claim timed out".to_owned()));
        match claim {
            Ok(Some(new_visit)) => new_visit,
            Ok(None) => self
                .local_visits
                .lock()
                .is_ok_and(|mut visits| visits.claim(org_id, visitor_id, current_time_millis())),
            Err(error) => {
                warn!(error = %error, "cookieless visit claim failed; not billed");
                metrics::cookieless_failed("claim");
                false
            }
        }
    }
}
