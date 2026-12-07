//! ECS task scale-in protection driven by WAL backlog.
//!
//! The WAL lives on the EC2 host's instance store (`/mnt/wal`), which is wiped
//! when the instance stops or is replaced, so a scale-in that lands on a task
//! holding unexported frames puts them at risk. Backlog is largest exactly
//! when the autoscaler wants to scale in (after a burst or a warehouse
//! outage), so this loop marks the task protected via the ECS agent's
//! task-protection endpoint while the primary lanes hold meaningful backlog,
//! and releases it once they drain.
//!
//! The endpoint is signed by the agent itself; the task role only needs
//! `ecs:UpdateTaskProtection` (granted in `apps/ingest/alchemy.run.ts`).
//! Off-ECS (local dev, tests) `ECS_AGENT_URI` is absent and nothing spawns.

use std::time::{Duration, Instant};

use maple_ingest::telemetry::TelemetryPipeline;
use serde::Serialize;
use tracing::{info, warn};

const POLL_INTERVAL: Duration = Duration::from_secs(15);

/// Backlog below this is steady-state churn — frames sitting between append
/// and export for a few milliseconds. Protecting on it would flap a protection
/// update against the ECS API on every poll.
const PROTECT_THRESHOLD_BYTES: u64 = 8 * 1024 * 1024;

/// Protection lease sent to the ECS agent; `PROTECT_REFRESH_INTERVAL` refreshes
/// well before this expires while backlogged.
const PROTECT_EXPIRES_MINUTES: u32 = 15;

/// How often to refresh protection while still backlogged, avoiding an ECS API
/// call on every 15s poll.
const PROTECT_REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Polls this many times below the threshold before releasing protection, so
/// a backlog oscillating around the threshold doesn't flap the ECS API.
const RELEASE_AFTER_CLEAR_POLLS: u32 = 2;

#[derive(Debug, Default)]
struct ProtectionState {
    protected: bool,
    last_protected_at: Option<Instant>,
    clear_polls: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ProtectionAction {
    None,
    Protect,
    Release,
}

impl ProtectionState {
    fn evaluate(&mut self, backlog: u64, now: Instant) -> ProtectionAction {
        if backlog >= PROTECT_THRESHOLD_BYTES {
            self.clear_polls = 0;
            let needs_update = !self.protected
                || self.last_protected_at.is_none_or(|last| {
                    now.saturating_duration_since(last) >= PROTECT_REFRESH_INTERVAL
                });
            if needs_update {
                ProtectionAction::Protect
            } else {
                ProtectionAction::None
            }
        } else if self.protected {
            self.clear_polls += 1;
            if self.clear_polls >= RELEASE_AFTER_CLEAR_POLLS {
                ProtectionAction::Release
            } else {
                ProtectionAction::None
            }
        } else {
            ProtectionAction::None
        }
    }

    /// Record a successful `Protect` call; returns `true` on initial acquisition.
    fn mark_protected(&mut self, now: Instant) -> bool {
        let acquired = !self.protected;
        self.protected = true;
        self.last_protected_at = Some(now);
        acquired
    }

    fn mark_released(&mut self) {
        self.protected = false;
        self.last_protected_at = None;
        self.clear_polls = 0;
    }

    /// A failed or timed-out release may have already taken effect at the agent.
    /// Keep `protected = true` so subsequent clear polls retry Release, but clear
    /// `last_protected_at` so returning backlog re-acquires Protect immediately
    /// instead of waiting for `PROTECT_REFRESH_INTERVAL`.
    fn mark_release_failed(&mut self) {
        self.last_protected_at = None;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct ProtectionRequest {
    protection_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_in_minutes: Option<u32>,
}

pub(crate) fn spawn(pipeline: TelemetryPipeline) {
    let Some(agent_uri) = std::env::var("ECS_AGENT_URI")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_owned())
        .filter(|v| !v.is_empty())
    else {
        return;
    };
    let endpoint = format!("{agent_uri}/task-protection/v1/state");
    info!(endpoint = %endpoint, "WAL-backlog scale-in protection started");
    tokio::spawn(run(pipeline, endpoint));
}

async fn run(pipeline: TelemetryPipeline, endpoint: String) {
    let Ok(client) = reqwest::Client::builder().no_proxy().build() else {
        warn!("Failed to build HTTP client for ECS task protection");
        return;
    };
    let mut state = ProtectionState::default();
    loop {
        tokio::time::sleep(POLL_INTERVAL).await;
        let backlog = pipeline.wal_backlog_bytes();
        let now = Instant::now();
        match state.evaluate(backlog, now) {
            ProtectionAction::None => {}
            ProtectionAction::Protect => {
                if set_protection(&client, &endpoint, true, backlog).await
                    && state.mark_protected(now)
                {
                    info!(
                        backlog_bytes = backlog,
                        "WAL backlog above threshold; task protected from scale-in"
                    );
                }
            }
            ProtectionAction::Release => {
                if set_protection(&client, &endpoint, false, backlog).await {
                    state.mark_released();
                    info!("WAL drained; task scale-in protection released");
                } else {
                    state.mark_release_failed();
                }
            }
        }
    }
}

/// Returns whether the agent accepted the state change. Failures are logged
/// and retried on the next poll — protection is an optimization over losing
/// data, not a correctness gate, so it must never take the process down.
async fn set_protection(
    client: &reqwest::Client,
    endpoint: &str,
    enabled: bool,
    backlog_bytes: u64,
) -> bool {
    let body = ProtectionRequest {
        protection_enabled: enabled,
        expires_in_minutes: enabled.then_some(PROTECT_EXPIRES_MINUTES),
    };
    let result = client
        .put(endpoint)
        .timeout(Duration::from_secs(5))
        .json(&body)
        .send()
        .await;
    match result {
        Ok(response) if response.status().is_success() => true,
        Ok(response) => {
            let status = response.status();
            let body_text = response.text().await.unwrap_or_default();
            warn!(
                enabled,
                backlog_bytes,
                status = %status,
                body = %body_text,
                "ECS task-protection update rejected"
            );
            false
        }
        Err(error) => {
            warn!(enabled, backlog_bytes, error = %error, "ECS task-protection update failed");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acquires_skips_within_refresh_interval_refreshes_after_and_releases() {
        let mut state = ProtectionState::default();
        let t0 = Instant::now();

        // Below threshold while unprotected: no-op.
        assert_eq!(state.evaluate(0, t0), ProtectionAction::None);

        // Backlog crosses threshold: acquire protection.
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t0),
            ProtectionAction::Protect
        );
        assert!(state.mark_protected(t0));

        // Polls within PROTECT_REFRESH_INTERVAL skip calling ECS again.
        let t1 = t0 + POLL_INTERVAL;
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t1),
            ProtectionAction::None
        );
        let t2 = t0 + PROTECT_REFRESH_INTERVAL - Duration::from_secs(1);
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t2),
            ProtectionAction::None
        );

        // Once PROTECT_REFRESH_INTERVAL elapses, refresh protection.
        let t3 = t0 + PROTECT_REFRESH_INTERVAL;
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t3),
            ProtectionAction::Protect
        );
        assert!(
            !state.mark_protected(t3),
            "refreshing existing protection does not report a fresh acquire"
        );
        // Immediately after refresh, polls skip again.
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t3 + POLL_INTERVAL),
            ProtectionAction::None
        );

        // First poll below threshold waits for hysteresis before releasing.
        let t4 = t3 + POLL_INTERVAL * 2;
        assert_eq!(state.evaluate(0, t4), ProtectionAction::None);

        // A backlog spike resets clear_polls so transient dips do not flap.
        let t5 = t4 + POLL_INTERVAL;
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t5),
            ProtectionAction::None
        );

        // Two consecutive clear polls release protection.
        let t6 = t5 + POLL_INTERVAL;
        assert_eq!(state.evaluate(0, t6), ProtectionAction::None);
        let t7 = t6 + POLL_INTERVAL;
        assert_eq!(state.evaluate(0, t7), ProtectionAction::Release);
        state.mark_released();

        // Subsequent clear polls stay no-op, and a new spike re-acquires.
        let t8 = t7 + POLL_INTERVAL;
        assert_eq!(state.evaluate(0, t8), ProtectionAction::None);
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t8),
            ProtectionAction::Protect
        );
        assert!(state.mark_protected(t8));
    }

    #[test]
    fn failed_update_retries_on_next_poll() {
        let mut state = ProtectionState::default();
        let t0 = Instant::now();

        // Initial acquire fails (mark_protected not called): next poll retries.
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t0),
            ProtectionAction::Protect
        );
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, t0 + POLL_INTERVAL),
            ProtectionAction::Protect
        );
        assert!(state.mark_protected(t0 + POLL_INTERVAL));

        // Refresh due but fails: next poll retries instead of waiting another interval.
        let due = t0 + POLL_INTERVAL + PROTECT_REFRESH_INTERVAL;
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, due),
            ProtectionAction::Protect
        );
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, due + POLL_INTERVAL),
            ProtectionAction::Protect
        );
        assert!(!state.mark_protected(due + POLL_INTERVAL));

        // A timed-out or failed Release still retries Release on clear polls,
        // while allowing immediate Protect if backlog returns before refresh interval.
        let c1 = due + POLL_INTERVAL * 2;
        assert_eq!(state.evaluate(0, c1), ProtectionAction::None);
        let c2 = c1 + POLL_INTERVAL;
        assert_eq!(state.evaluate(0, c2), ProtectionAction::Release);
        state.mark_release_failed();
        assert_eq!(
            state.evaluate(0, c2 + POLL_INTERVAL),
            ProtectionAction::Release,
            "failed release must still retry on subsequent clear polls"
        );
        assert_eq!(
            state.evaluate(PROTECT_THRESHOLD_BYTES, c2 + POLL_INTERVAL * 2),
            ProtectionAction::Protect,
            "returning backlog after a failed release must re-protect immediately"
        );
    }
}
