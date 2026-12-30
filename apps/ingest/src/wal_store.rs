//! The WAL's durability tier: sealed segments shipped to S3, and the claiming
//! protocol that lets a booting task recover a dead one's.
//!
//! The local WAL lives on the EC2 host's instance store (`/mnt/wal`), which
//! survives a reboot but is wiped when the instance stops or is replaced. A
//! drain on SIGTERM covers a graceful stop; this covers everything else (a
//! crash, a spot reclaim, an AZ event) by keeping every sealed, unexported
//! segment in an object store too.
//!
//! Cost is small because the bucket is a release valve, not a second copy of
//! the traffic: a sealed segment is uploaded only if it is still unexported
//! after `ship_grace`, and its object is deleted once its frames export. A
//! healthy pipeline exports a segment well inside the grace and uploads nothing.
//!
//! Ownership is per boot, not per task ARN: an owner id is a fresh UUID, so a
//! sequence number is never reused across boots and a claim can never race a
//! live writer for the same key.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use tokio::time::Instant;
use tracing::warn;

use crate::aws::{CredentialsProvider, PutCondition, S3Client, S3Error, S3Object};
use crate::telemetry::HttpClient;

/// Object-key scheme version. A future layout change lands under `v2/` while
/// `v1/` keys stay decodable for as long as a task could still be holding them.
const KEY_SCHEME: &str = "v1";

/// Pages of a listing we will walk. A boot lists its own prefix and each dead
/// owner's; 1000 keys a page makes this 100k segments, far past any real
/// backlog, and bounds a pathological prefix instead of hanging startup.
const MAX_LIST_PAGES: usize = 100;

/// How stale an owner's heartbeat must be before its segments are claimable.
///
/// Well past the heartbeat interval: claiming a live task's segments is not
/// unsafe (the frames replay at-least-once, which every destination tolerates)
/// but it is wasted work and duplicated rows, so the bar is deliberately high.
pub const DEFAULT_ORPHAN_AFTER: Duration = Duration::from_secs(10 * 60);

/// How often a live task refreshes its heartbeat object.
pub const DEFAULT_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);

/// How long a sealed segment waits for its export before it is uploaded. Export
/// trails a seal by under a second, so uploading at seal shipped nearly every
/// segment; a host lost while exports lag keeps this much more local-only.
pub const DEFAULT_SHIP_GRACE: Duration = Duration::from_secs(5);

/// How long a claim marker holds an owner before another task may take it over.
///
/// A claimer that dies mid-recovery would otherwise strand those segments
/// forever. Taking over an expired claim can replay frames the first claimer had
/// already exported — at-least-once again, and the alternative is loss.
const CLAIM_LEASE: Duration = Duration::from_secs(30 * 60);

/// How often a claim under recovery is re-stamped. Well inside `CLAIM_LEASE`, so
/// several renewals can fail before a live recovery looks abandoned.
const CLAIM_RENEW_EVERY: Duration = Duration::from_secs(5 * 60);

/// How long `retire` waits for an in-flight heartbeat before deleting the owner
/// key. Short, so a stalled heartbeat cannot eat the shutdown budget; the retired
/// marker is already written by then and alone makes the owner claimable.
const RETIRE_HEARTBEAT_WAIT: Duration = Duration::from_secs(2);

/// How long the shutdown flush waits on one heartbeat to lift a fence, so a
/// heartbeat that only lapsed does not leave the tail local-only.
const SHUTDOWN_HEARTBEAT_WAIT: Duration = Duration::from_secs(5);

/// Whether this owner may still export the frames of a segment it uploaded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SegmentFence {
    /// Not uploaded, or uploaded while this owner can prove it is alive.
    Live,
    /// Uploaded, and no heartbeat has landed for long enough that a peer may
    /// soon judge this owner dead. Wait for one before exporting.
    Hold,
    /// Another task claimed this owner and recovers what it uploaded.
    Claimed,
}

/// Why `put_segment` did not store a segment.
#[derive(Debug)]
pub enum PutSegmentError {
    /// No request was sent: the owner cannot prove it is alive. Retry once a heartbeat lands.
    Fenced,
    /// No request was sent: another task claimed this owner and recovers its segments.
    Claimed,
    /// The PUT itself failed; the object may still have landed.
    Store(S3Error),
}

impl PutSegmentError {
    pub fn error_kind(&self) -> &'static str {
        match self {
            Self::Fenced => "wal_owner_fenced",
            Self::Claimed => "wal_owner_claimed",
            Self::Store(error) => error.error_kind(),
        }
    }
}

impl std::fmt::Display for PutSegmentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Fenced => f.write_str("this WAL owner cannot prove it is alive; not uploading"),
            Self::Claimed => f.write_str("this WAL owner was claimed by another task"),
            Self::Store(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for PutSegmentError {}

/// Body prefix of every heartbeat this owner writes. A claimer's fencing write
/// carries another, which is how a refused heartbeat tells the two apart.
const HEARTBEAT_BODY: &str = "heartbeat";
const CLAIM_FENCE_BODY: &str = "claimed-by";

#[derive(Clone, Debug)]
pub struct WalStoreConfig {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    /// Key prefix inside the bucket, without a trailing slash.
    pub prefix: String,
    pub timeout: Duration,
    pub orphan_after: Duration,
    pub heartbeat_interval: Duration,
    /// See `DEFAULT_SHIP_GRACE`. Zero uploads a segment as soon as it seals.
    pub ship_grace: Duration,
}

impl WalStoreConfig {
    /// A segment PUT admitted just before the fence must end before a peer may
    /// claim, or it can land after the claimer's listing and be recovered by nobody.
    pub fn validate(&self) -> Result<(), String> {
        let fence = fence_after(self.orphan_after);
        if self.timeout >= fence {
            return Err(format!(
                "INGEST_WAL_S3_TIMEOUT_MS ({} ms) must be below half of \
                 INGEST_WAL_S3_ORPHAN_AFTER_SECS ({} ms)",
                self.timeout.as_millis(),
                fence.as_millis()
            ));
        }
        // A tick is the interval plus its request. One failed heartbeat and its
        // retry must both end before the fence, so a single miss never holds exports.
        let one_miss = self.heartbeat_interval * 2 + self.timeout * 3;
        if one_miss >= fence {
            return Err(format!(
                "INGEST_WAL_S3_HEARTBEAT_SECS ({} s) is too long: two heartbeats plus three \
                 INGEST_WAL_S3_TIMEOUT_MS must fit in half of INGEST_WAL_S3_ORPHAN_AFTER_SECS ({} ms)",
                self.heartbeat_interval.as_secs(),
                fence.as_millis()
            ));
        }
        Ok(())
    }
}

/// This task's hold on one dead owner, fenced by the ETag of its last write to
/// the claim object.
///
/// Every renewal is an `If-Match` PUT on that ETag. A task whose claim expired
/// and was taken over learns so on its next renewal (412) instead of
/// overwriting the successor's claim, and from then on stops recovering and
/// leaves the owner's markers alone.
#[derive(Debug)]
pub struct OwnerClaim {
    owner: String,
    etag: std::sync::Mutex<String>,
    lost: AtomicBool,
}

impl OwnerClaim {
    pub fn owner(&self) -> &str {
        &self.owner
    }

    /// A renewal found another task holding the claim. Recovery stops at the
    /// next segment and the owner is left for the holder to clean up.
    pub fn is_lost(&self) -> bool {
        self.lost.load(Ordering::Acquire)
    }

    fn etag(&self) -> String {
        self.etag
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn set_etag(&self, etag: String) {
        *self
            .etag
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = etag;
    }

    fn mark_lost(&self) {
        self.lost.store(true, Ordering::Release);
    }
}

/// What `release_owner` did with a claimed owner.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ClaimRelease {
    /// Markers and claim deleted: the owner is gone.
    Released,
    /// Another task holds the claim now; nothing was deleted.
    Lost,
    /// Segments appeared under the owner since recovery listed it; the markers
    /// stay so a later boot finds them.
    SegmentsRemain,
}

/// A segment a dead owner left in the object store. Recovery fetches its bytes
/// one segment at a time, and deletes the key once its frames are durable
/// locally again.
#[derive(Debug)]
pub struct OrphanedSegment {
    pub key: String,
    /// `shard-NNN-<destination>`, as written by the task that owned it.
    pub lane_key: String,
    /// Listed object size in bytes; used to guard against anomalous 0-byte reads.
    pub size: u64,
}

pub struct WalSegmentStore {
    s3: S3Client,
    prefix: String,
    /// This boot's identity. Fresh per process, so no other task can be writing
    /// under it and its segments are unambiguously ours to delete.
    owner: String,
    orphan_after: Duration,
    ship_grace: Duration,
    /// Set when the shutdown flush starts uploading segments the shipper does not
    /// track, so from then on every export deletes its object.
    flushing: AtomicBool,
    /// Set first thing in `retire`; a heartbeat checks it under `heartbeat_lock`
    /// before its PUT, so none starts once retire has begun.
    retired: AtomicBool,
    /// Held across a heartbeat PUT. `retire` takes it before deleting the owner
    /// key, so an in-flight heartbeat cannot land after the delete. Holds the
    /// ETag of our last heartbeat write, which the next one is `If-Match` on.
    heartbeat_lock: tokio::sync::Mutex<Option<String>>,
    /// Start of the newest heartbeat known to have landed (the first attempt
    /// until one does). The owner key's `LastModified` is never older than this.
    live_since: std::sync::Mutex<Option<Instant>>,
    /// Past `live_since + fence_after` this owner holds what it uploaded, well
    /// before `orphan_after` lets a peer claim it.
    fence_after: Duration,
    /// A claimer rewrote our owner key. Permanent for this boot.
    claimed: AtomicBool,
    /// A heartbeat answered with its ETag. No segment uploads before, so a key a
    /// lost first answer left and a claimer released held nothing to recover.
    heartbeat_confirmed: AtomicBool,
    /// Segments a PUT was started for and not yet deleted, by lane key, and
    /// whether one confirmed it landed. A claimer may recover any of them, so all
    /// are fenced; only confirmed ones are ceded to it.
    uploaded: std::sync::Mutex<HashMap<String, HashMap<u64, bool>>>,
}

impl std::fmt::Debug for WalSegmentStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WalSegmentStore")
            .field("bucket", &self.s3.bucket())
            .field("prefix", &self.prefix)
            .field("owner", &self.owner)
            .finish_non_exhaustive()
    }
}

impl WalSegmentStore {
    pub fn new(
        client: impl Into<HttpClient>,
        cfg: &WalStoreConfig,
        credentials: Arc<CredentialsProvider>,
    ) -> Self {
        let trimmed = cfg.prefix.trim_end_matches('/');
        let prefix = if trimmed.is_empty() && cfg.prefix.starts_with('/') {
            // Preserve the legacy `/v1/...` namespace for `INGEST_WAL_S3_PREFIX=/`
            // so pre-upgrade objects remain discoverable.
            "/".to_owned()
        } else {
            trimmed.to_owned()
        };
        Self {
            s3: S3Client::new(
                client,
                &cfg.endpoint,
                cfg.bucket.clone(),
                cfg.region.clone(),
                credentials,
                cfg.timeout,
            ),
            prefix,
            owner: uuid::Uuid::new_v4().to_string(),
            orphan_after: cfg.orphan_after,
            ship_grace: cfg.ship_grace,
            flushing: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            heartbeat_lock: tokio::sync::Mutex::new(None),
            live_since: std::sync::Mutex::new(None),
            fence_after: fence_after(cfg.orphan_after),
            claimed: AtomicBool::new(false),
            heartbeat_confirmed: AtomicBool::new(false),
            uploaded: std::sync::Mutex::new(HashMap::new()),
        }
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }

    pub const fn ship_grace(&self) -> Duration {
        self.ship_grace
    }

    pub fn begin_shutdown_flush(&self) {
        self.flushing.store(true, Ordering::Release);
    }

    /// Before the shutdown flush: if fenced, try one bounded heartbeat. It is
    /// `If-Match` like any other, so a claim still wins and nothing ships after it.
    pub async fn lift_fence_for_shutdown(&self) -> SegmentFence {
        if self.upload_fence() == SegmentFence::Hold {
            match tokio::time::timeout(SHUTDOWN_HEARTBEAT_WAIT, self.heartbeat()).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => {
                    warn!(error = %error, "WAL heartbeat failed before the shutdown flush");
                }
                Err(_) => warn!("WAL heartbeat timed out before the shutdown flush"),
            }
        }
        self.upload_fence()
    }

    /// Whether a segment the shipper never uploaded may be in the bucket anyway.
    pub fn shutdown_flush_started(&self) -> bool {
        self.flushing.load(Ordering::Acquire)
    }

    fn prefixed(&self, suffix: &str) -> String {
        if self.prefix.is_empty() {
            format!("{KEY_SCHEME}/{suffix}")
        } else if self.prefix == "/" {
            format!("/{KEY_SCHEME}/{suffix}")
        } else {
            format!("{}/{KEY_SCHEME}/{suffix}", self.prefix)
        }
    }

    fn segment_key(&self, owner: &str, lane_key: &str, seq: u64) -> String {
        self.prefixed(&format!("segments/{owner}/{lane_key}/{seq:012}.seg"))
    }

    fn owner_key(&self, owner: &str) -> String {
        self.prefixed(&format!("owners/{owner}"))
    }

    fn claim_key(&self, owner: &str) -> String {
        self.prefixed(&format!("claims/{owner}"))
    }

    fn retired_key(&self, owner: &str) -> String {
        self.prefixed(&format!("retired/{owner}"))
    }

    fn dead_letter_key(&self, signal: &str, lane_key: &str, id: uuid::Uuid) -> String {
        let signal = signal.replace('/', "_");
        let lane_key = lane_key.replace('/', "_");
        self.prefixed(&format!("dlq/{signal}/{lane_key}/{id}.ndjson"))
    }

    fn listing(&self, kind: &str) -> String {
        self.prefixed(&format!("{kind}/"))
    }

    /// Quarantine an exhausted export batch in the durability bucket under
    /// `{prefix}/v1/dlq/{signal}/{lane_key}/{uuid}.ndjson` so sustained
    /// warehouse outages or throttling do not silently discard rows (especially
    /// `AuditTrail` records).
    ///
    /// Unlike `put_segment`, dead-letter objects are immutable, UUID-named, and
    /// never claimed or deleted by another task, so writes are not gated on the
    /// owner heartbeat fence.
    pub async fn put_dead_letter(
        &self,
        lane_key: &str,
        signal: &str,
        datasource: &str,
        org_id: &str,
        payload: Vec<u8>,
    ) -> Result<(), S3Error> {
        let key = self.dead_letter_key(signal, lane_key, uuid::Uuid::new_v4());
        self.s3.put(&key, payload, false).await?;
        warn!(
            key = %key,
            lane_key,
            signal,
            datasource,
            org_id,
            "Quarantined exhausted export batch to WAL S3 dead-letter store"
        );
        Ok(())
    }

    /// Ship one sealed segment. Overwrites unconditionally: the only writer for
    /// this key is this process, and a retry of a partial PUT must win.
    ///
    /// Recorded as uploaded before the PUT, since a failed one may still land;
    /// a first attempt the store refused outright is forgotten again.
    /// Refused once fenced: past that a peer may claim us before the PUT lands.
    pub async fn put_segment(
        &self,
        lane_key: &str,
        seq: u64,
        bytes: Vec<u8>,
    ) -> Result<(), PutSegmentError> {
        if self.is_retired() {
            let tracked = self
                .uploaded_segments()
                .get(lane_key)
                .is_some_and(|lane| lane.contains_key(&seq));
            return Err(if tracked {
                PutSegmentError::Claimed
            } else {
                PutSegmentError::Fenced
            });
        }
        match self.upload_fence() {
            SegmentFence::Live => {}
            SegmentFence::Hold => return Err(PutSegmentError::Fenced),
            SegmentFence::Claimed => return Err(PutSegmentError::Claimed),
        }
        let first_attempt = {
            let mut uploaded = self.uploaded_segments();
            let lane = uploaded.entry(lane_key.to_owned()).or_default();
            let first = !lane.contains_key(&seq);
            lane.entry(seq).or_insert(false);
            first
        };
        let key = self.segment_key(&self.owner, lane_key, seq);
        let result = self.s3.put(&key, bytes, false).await;
        let mut uploaded = self.uploaded_segments();
        let lane = uploaded.entry(lane_key.to_owned()).or_default();
        match &result {
            Ok(()) => {
                lane.insert(seq, true);
            }
            // A 4xx means the object was not stored; an earlier attempt may have been.
            Err(error) if first_attempt && is_definite_rejection(error) => {
                if lane.get(&seq) == Some(&false) {
                    lane.remove(&seq);
                }
            }
            // Re-recorded in case a concurrent rejected attempt forgot it.
            Err(_) => {
                lane.entry(seq).or_insert(false);
            }
        }
        result.map_err(PutSegmentError::Store)
    }

    /// Whether `put_segment` would send a request right now. Held until a
    /// heartbeat confirms, since only then is every later one `If-Match`, and
    /// held once retired so an unuploaded segment is not reported as ceded.
    pub fn upload_fence(&self) -> SegmentFence {
        if self.is_retired() {
            return SegmentFence::Hold;
        }
        match self.fence(Instant::now()) {
            SegmentFence::Live if !self.heartbeat_confirmed.load(Ordering::Acquire) => {
                SegmentFence::Hold
            }
            fence => fence,
        }
    }

    /// Drop a segment whose frames have exported. Missing is success — the
    /// upload may simply never have happened. Once claimed or retired the
    /// object belongs to a successor to recover and delete, so it is left alone.
    pub async fn delete_segment(&self, lane_key: &str, seq: u64) -> Result<(), S3Error> {
        if self.is_claimed() || self.is_retired() {
            return Ok(());
        }
        if let Some(lane) = self.uploaded_segments().get_mut(lane_key) {
            lane.remove(&seq);
        }
        let key = self.segment_key(&self.owner, lane_key, seq);
        self.s3.delete(&key).await
    }

    fn uploaded_segments(&self) -> std::sync::MutexGuard<'_, HashMap<String, HashMap<u64, bool>>> {
        self.uploaded
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Whether `seq` on `lane_key` has a confirmed upload in the bucket.
    pub fn is_confirmed_uploaded(&self, lane_key: &str, seq: u64) -> bool {
        self.uploaded_segments()
            .get(lane_key)
            .and_then(|lane| lane.get(&seq).copied())
            == Some(true)
    }

    /// This owner's own upload of `seq`, `None` when it made none or the bucket has none.
    pub async fn fetch_own_segment(
        &self,
        lane_key: &str,
        seq: u64,
    ) -> Result<Option<Vec<u8>>, S3Error> {
        let attempted = self
            .uploaded_segments()
            .get(lane_key)
            .is_some_and(|lane| lane.contains_key(&seq));
        if !attempted {
            return Ok(None);
        }
        match self.s3.get(&self.segment_key(&self.owner, lane_key, seq)).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.status() == Some(404) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Another task claimed this owner; it never heartbeats or ships again.
    pub fn is_claimed(&self) -> bool {
        self.claimed.load(Ordering::Acquire)
    }

    /// Shutdown retired this owner; it never heartbeats, ships, or deletes again.
    pub fn is_retired(&self) -> bool {
        self.retired.load(Ordering::Acquire)
    }

    /// Whether the frames of `seq` on `lane_key` may be exported by this owner now.
    pub fn segment_fence(&self, lane_key: &str, seq: u64) -> SegmentFence {
        let fence = if self.is_retired() {
            SegmentFence::Claimed
        } else {
            self.fence(Instant::now())
        };
        if fence == SegmentFence::Live {
            return fence;
        }
        let confirmed = self
            .uploaded_segments()
            .get(lane_key)
            .and_then(|lane| lane.get(&seq).copied());
        match (fence, confirmed) {
            (_, None) => SegmentFence::Live,
            // A failed PUT may not have landed, so the claimer may never see it:
            // exporting it here risks a duplicate, ceding it risks a loss.
            (SegmentFence::Claimed, Some(false)) => SegmentFence::Live,
            (fence, Some(_)) => fence,
        }
    }

    fn fence(&self, now: Instant) -> SegmentFence {
        let live_since = *self
            .live_since
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        fence_state(self.is_claimed(), live_since, now, self.fence_after)
    }

    /// Resolves once this owner can no longer prove it is alive. An export of
    /// uploaded frames races this, so none is still sending when a peer may claim.
    pub async fn until_fenced(&self) {
        loop {
            let now = Instant::now();
            if self.fence(now) != SegmentFence::Live {
                return;
            }
            let live_since = *self
                .live_since
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // Before the first heartbeat no owner key exists, so nobody can claim us.
            let due = live_since.map_or(now + self.fence_after, |since| since + self.fence_after);
            tokio::time::sleep_until(due.max(now + Duration::from_millis(1))).await;
        }
    }

    /// Refresh this owner's heartbeat. Liveness is the object's `LastModified`.
    /// Returns `false`, writing nothing, once retired or claimed.
    ///
    /// Each write is `If-Match` on our previous one (the first `If-None-Match`),
    /// so a claimer that rewrote the key makes it fail and we learn of the claim.
    pub async fn heartbeat(&self) -> Result<bool, S3Error> {
        let mut etag = self.heartbeat_lock.lock().await;
        // A second pass only after adopting an ETag our own unanswered write left.
        for _ in 0..2 {
            if self.is_retired() || self.is_claimed() {
                return Ok(false);
            }
            let started = Instant::now();
            self.note_heartbeat_attempt(started);
            let key = self.owner_key(&self.owner);
            let condition = etag
                .as_deref()
                .map_or(PutCondition::Absent, PutCondition::Matches);
            let body = format!("{HEARTBEAT_BODY} {} {}", self.owner, uuid::Uuid::new_v4());
            match self.s3.put_with(&key, body.into_bytes(), condition).await {
                Ok(Some(written)) => {
                    *etag = Some(written);
                    self.confirm_heartbeat(started);
                    return Ok(true);
                }
                // Landed, but the next write cannot be fenced on it; it gets a
                // 412 and the key's body shows the write was ours.
                Ok(None) => {
                    return Err(S3Error::Transport(
                        "heartbeat PUT returned no ETag".to_owned(),
                    ))
                }
                Err(error) if matches!(error.status(), Some(404 | 412)) => {
                    if !self.adopt_own_heartbeat(&key, &mut etag).await? {
                        self.mark_claimed();
                        return Ok(false);
                    }
                }
                Err(error) => return Err(error),
            }
        }
        Err(S3Error::Transport(
            "heartbeat ETag kept moving; retrying on the next tick".to_owned(),
        ))
    }

    /// After a refused heartbeat: `true` (taking its ETag) if the key still
    /// holds a write of ours whose answer was lost, `false` if a claimer took it.
    async fn adopt_own_heartbeat(
        &self,
        key: &str,
        etag: &mut Option<String>,
    ) -> Result<bool, S3Error> {
        // Listed before the body is read, so the listed version is never newer
        // than the body: at worst an older ETag of ours, which fails once more.
        let Some(listed) = self
            .s3
            .list(key, 1)
            .await?
            .into_iter()
            .find(|object| object.key == key)
        else {
            // Only a claimer's release deletes the key of an owner still beating.
            return Ok(false);
        };
        let body = match self.s3.get(key).await {
            Ok(body) => body,
            Err(error) if error.status() == Some(404) => return Ok(false),
            Err(error) => return Err(error),
        };
        let ours = format!("{HEARTBEAT_BODY} {} ", self.owner);
        if !body.starts_with(ours.as_bytes()) {
            return Ok(false);
        }
        // Never back to `None`: that would make the next write `If-None-Match`,
        // which recreates the key after a claimer released it.
        let Some(listed_etag) = listed.etag else {
            return Err(S3Error::Transport(
                "owner key listed without an ETag".to_owned(),
            ));
        };
        *etag = Some(listed_etag);
        Ok(true)
    }

    fn note_heartbeat_attempt(&self, started: Instant) {
        self.live_since
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get_or_insert(started);
    }

    fn confirm_heartbeat(&self, started: Instant) {
        let mut live_since = self
            .live_since
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *live_since = Some(live_since.map_or(started, |since| since.max(started)));
        self.heartbeat_confirmed.store(true, Ordering::Release);
    }

    fn mark_claimed(&self) {
        if !self.claimed.swap(true, Ordering::AcqRel) {
            warn!(
                owner = self.owner,
                "Another task claimed this WAL owner; leaving the segments it uploaded to it"
            );
        }
    }

    /// Mark this owner as gone for good, so a successor claims whatever we
    /// shipped at shutdown right away. Heartbeats stop first, and the marker lands
    /// before the heartbeat is dropped, so the owner is never invisible to `stale_owners`.
    pub async fn retire(&self) -> Result<(), S3Error> {
        self.retire_within(RETIRE_HEARTBEAT_WAIT).await
    }

    pub(crate) async fn retire_within(&self, heartbeat_wait: Duration) -> Result<(), S3Error> {
        // No heartbeat PUT starts after this.
        self.retired.store(true, Ordering::Release);
        // The marker does not wait on an in-flight heartbeat: it is what makes the
        // owner claimable at once, so it must not lose the shutdown budget to one.
        self.s3
            .put(&self.retired_key(&self.owner), Vec::new(), false)
            .await?;
        // The delete does wait, so a heartbeat in flight cannot land after it and
        // recreate the key. A stuck one leaves the key; a successor deletes it on release.
        let Ok(_etag) = tokio::time::timeout(heartbeat_wait, self.heartbeat_lock.lock()).await
        else {
            warn!("A WAL heartbeat is still in flight; leaving the owner key to the successor");
            return Ok(());
        };
        self.s3.delete(&self.owner_key(&self.owner)).await
    }

    /// Owners whose segments are claimable now: retired ones at any age, and
    /// ones whose heartbeat went stale.
    pub async fn stale_owners(&self, now: DateTime<Utc>) -> Result<Vec<String>, S3Error> {
        let heartbeats = self
            .s3
            .list(&self.listing("owners"), MAX_LIST_PAGES)
            .await?;
        let retired = self
            .s3
            .list(&self.listing("retired"), MAX_LIST_PAGES)
            .await?;
        Ok(claimable_owners(
            &self.owner,
            &heartbeats,
            &retired,
            now,
            self.orphan_after,
        ))
    }

    /// Take ownership of a dead task's segments, or report (`None`) that
    /// someone else already has.
    ///
    /// The claim is a conditional PUT: S3 answers 412 when the key exists, which
    /// makes exactly one booting task the winner without a lock service. A claim
    /// older than `CLAIM_LEASE` is taken over, because the task that wrote it
    /// evidently died before finishing; the takeover is `If-Match` on the expired
    /// claim's ETag, so of two tasks taking over the same claim only one wins.
    pub async fn claim(
        &self,
        owner: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<OwnerClaim>, S3Error> {
        let Some(claim) = self.claim_marker(owner, now).await? else {
            return Ok(None);
        };
        match self.fence_owner(owner, now).await {
            Ok(true) => Ok(Some(claim)),
            fenced => {
                // The owner is alive after all (or we cannot tell): give the claim back,
                // only the version we wrote; a taker of an expired one keeps its own.
                drop(
                    self.s3
                        .delete_if_match(&self.claim_key(owner), &claim.etag())
                        .await,
                );
                fenced.map(|_| None)
            }
        }
    }

    /// Rewrite a claimed owner's heartbeat key, `If-Match` on the stale version,
    /// so a live owner whose heartbeats only failed to land learns of the claim
    /// on its next one. `false` when the owner turned out to be alive.
    async fn fence_owner(&self, owner: &str, now: DateTime<Utc>) -> Result<bool, S3Error> {
        let key = self.owner_key(owner);
        let Some(current) = self
            .s3
            .list(&key, 1)
            .await?
            .into_iter()
            .find(|object| object.key == key)
        else {
            // Retired and deleted, or already released: nothing writes it again.
            return Ok(true);
        };
        let retired = self.retired_key(owner);
        if self
            .s3
            .list(&retired, 1)
            .await?
            .iter()
            .any(|object| object.key == retired)
        {
            return Ok(true);
        }
        if !is_older_than(&current, now, self.orphan_after) {
            // Fresh only because an earlier claimer fenced it (a takeover), or alive.
            return match self.s3.get(&key).await {
                Ok(body) => Ok(body.starts_with(CLAIM_FENCE_BODY.as_bytes())),
                Err(error) if error.status() == Some(404) => Ok(true),
                Err(error) => Err(error),
            };
        }
        let Some(etag) = current.etag else {
            return Ok(false);
        };
        let body = format!("{CLAIM_FENCE_BODY} {} {}", self.owner, uuid::Uuid::new_v4());
        match self
            .s3
            .put_with(&key, body.into_bytes(), PutCondition::Matches(&etag))
            .await
        {
            Ok(_) => Ok(true),
            // A heartbeat landed since the listing: the owner is alive.
            Err(error) if error.status() == Some(412) => Ok(false),
            Err(error) if error.status() == Some(404) => Ok(true),
            Err(error) => Err(error),
        }
    }

    async fn claim_marker(
        &self,
        owner: &str,
        now: DateTime<Utc>,
    ) -> Result<Option<OwnerClaim>, S3Error> {
        let key = self.claim_key(owner);
        match self
            .s3
            .put_with(&key, self.claim_body(), PutCondition::Absent)
            .await
        {
            Ok(etag) => self.held(owner, etag).await.map(Some),
            Err(error) if error.status() == Some(412) => {
                let existing = self.s3.list(&key, 1).await?;
                let Some(current) = existing.into_iter().find(|object| object.key == key) else {
                    // Released since our PUT; a later boot claims it if it is still stale.
                    return Ok(None);
                };
                if !is_older_than(&current, now, CLAIM_LEASE) {
                    return Ok(None);
                }
                // Without an ETag a takeover cannot be exclusive; leave the owner be.
                let Some(etag) = current.etag else {
                    return Ok(None);
                };
                match self
                    .s3
                    .put_with(&key, self.claim_body(), PutCondition::Matches(&etag))
                    .await
                {
                    Ok(etag) => self.held(owner, etag).await.map(Some),
                    // Renewed, released or taken over by someone else meanwhile.
                    Err(error) if matches!(error.status(), Some(404 | 412)) => Ok(None),
                    Err(error) => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }

    /// Unique per write, so each write's ETag names exactly that write.
    fn claim_body(&self) -> Vec<u8> {
        format!("{} {}", self.owner, uuid::Uuid::new_v4()).into_bytes()
    }

    async fn held(&self, owner: &str, etag: Option<String>) -> Result<OwnerClaim, S3Error> {
        let Some(etag) = etag else {
            // Unfenceable, so not ours to recover; drop the claim rather than
            // block the owner for a whole lease. Best-effort.
            drop(self.s3.delete(&self.claim_key(owner)).await);
            return Err(S3Error::Transport(
                "claim PUT returned no ETag to fence renewals with".to_owned(),
            ));
        };
        Ok(OwnerClaim {
            owner: owner.to_owned(),
            etag: std::sync::Mutex::new(etag),
            lost: AtomicBool::new(false),
        })
    }

    /// Re-stamp a held claim, `If-Match` on our last write. `Ok(false)` means
    /// another task holds it now; the claim is marked lost and never renewed again.
    ///
    /// A transport error can hide a PUT that did land, after which the next
    /// renewal sees a foreign ETag and gives the claim up. That only stops this
    /// recovery early; the owner stays claimable once the lease runs out.
    async fn renew(&self, claim: &OwnerClaim) -> Result<bool, S3Error> {
        if claim.is_lost() {
            return Ok(false);
        }
        let current = claim.etag();
        match self
            .s3
            .put_with(
                &self.claim_key(&claim.owner),
                self.claim_body(),
                PutCondition::Matches(&current),
            )
            .await
        {
            Ok(Some(etag)) => {
                claim.set_etag(etag);
                Ok(true)
            }
            Ok(None) => {
                // Landed, but nothing to fence the next write with.
                claim.mark_lost();
                Err(S3Error::Transport(
                    "claim renewal returned no ETag".to_owned(),
                ))
            }
            Err(error) if matches!(error.status(), Some(404 | 412)) => {
                claim.mark_lost();
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    /// Run `work` (one owner's recovery) while keeping this task's claim on the
    /// owner fresh, so a recovery longer than `CLAIM_LEASE` is not taken over
    /// and replayed a second time. If a renewal finds the claim taken over
    /// anyway, it is marked lost; `work` is expected to check and stop.
    pub async fn while_claimed<T>(&self, claim: &OwnerClaim, work: impl Future<Output = T>) -> T {
        self.while_claimed_every(claim, CLAIM_RENEW_EVERY, work)
            .await
    }

    pub(crate) async fn while_claimed_every<T>(
        &self,
        claim: &OwnerClaim,
        every: Duration,
        work: impl Future<Output = T>,
    ) -> T {
        let mut work = std::pin::pin!(work);
        let mut renew = tokio::time::interval_at(Instant::now() + every, every);
        renew.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                out = &mut work => return out,
                _ = renew.tick(), if !claim.is_lost() => match self.renew(claim).await {
                    Ok(true) => {}
                    Ok(false) => warn!(
                        owner = claim.owner,
                        "A WAL owner claim was taken over; stopping this recovery"
                    ),
                    Err(error) => {
                        warn!(owner = claim.owner, error = %error, "Failed to renew a WAL owner claim");
                    }
                },
            }
        }
    }

    /// Every segment a claimed owner left behind, oldest first, without its
    /// bytes: a dead owner's backlog can be far larger than this task's memory.
    ///
    /// Keys sort by `(lane, sequence)` and sequences are zero-padded, so the
    /// listing order is the order the frames were written.
    pub async fn list_segments(&self, owner: &str) -> Result<Vec<OrphanedSegment>, S3Error> {
        let prefix = self.prefixed(&format!("segments/{owner}/"));
        let mut objects = self.s3.list(&prefix, MAX_LIST_PAGES).await?;
        objects.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(objects
            .into_iter()
            .filter_map(|object| {
                let lane_key = lane_key_of(&object.key)?;
                Some(OrphanedSegment {
                    key: object.key,
                    lane_key,
                    size: object.size,
                })
            })
            .collect())
    }

    pub async fn fetch_segment(&self, segment: &OrphanedSegment) -> Result<Vec<u8>, S3Error> {
        self.s3.get(&segment.key).await
    }

    /// Finish a claim: drop the recovered object and, once every segment is
    /// gone, the owner's heartbeat, retired marker and claim marker.
    pub async fn release_key(&self, key: &str) -> Result<(), S3Error> {
        self.s3.delete(key).await
    }

    /// Delete a fully recovered owner's heartbeat, retired marker and claim,
    /// only while this task still holds the claim.
    ///
    /// S3 has no conditional multi-key delete, so the fence is a renewal: it
    /// fails if the claim was taken over, and otherwise starts a fresh
    /// `CLAIM_LEASE` during which no other task can take it. The deletes run
    /// inside that lease. A segment shipped after recovery listed the owner keeps
    /// the markers, so it is never left undiscoverable.
    pub async fn release_owner(&self, claim: &OwnerClaim) -> Result<ClaimRelease, S3Error> {
        if !self.renew(claim).await? {
            return Ok(ClaimRelease::Lost);
        }
        if !self.list_segments(&claim.owner).await?.is_empty() {
            return Ok(ClaimRelease::SegmentsRemain);
        }
        self.s3.delete(&self.owner_key(&claim.owner)).await?;
        self.s3.delete(&self.retired_key(&claim.owner)).await?;
        // The claim goes last: until it does, no other task re-claims the owner.
        match self
            .s3
            .delete_if_match(&self.claim_key(&claim.owner), &claim.etag())
            .await
        {
            Ok(()) => Ok(ClaimRelease::Released),
            Err(error) if error.status() == Some(412) => Ok(ClaimRelease::Lost),
            Err(error) => Err(error),
        }
    }
}

/// The store answered and did not store the object. A 5xx or a lost answer may still have.
fn is_definite_rejection(error: &S3Error) -> bool {
    matches!(error.status(), Some(400..=499))
}

/// Half of `orphan_after`: the margin covers a peer's clock running ahead of
/// the store's, and an export or segment PUT already on the wire at the deadline.
fn fence_after(orphan_after: Duration) -> Duration {
    orphan_after / 2
}

fn fence_state(
    claimed: bool,
    live_since: Option<Instant>,
    now: Instant,
    fence_after: Duration,
) -> SegmentFence {
    if claimed {
        return SegmentFence::Claimed;
    }
    match live_since {
        Some(since) if now.saturating_duration_since(since) >= fence_after => SegmentFence::Hold,
        // No heartbeat attempted yet means no owner key, so nobody can claim us.
        _ => SegmentFence::Live,
    }
}

fn is_older_than(object: &S3Object, now: DateTime<Utc>, age: Duration) -> bool {
    let Some(modified) = object.last_modified else {
        // No timestamp is not evidence of life; treat it as stale so a listing
        // this parser did not understand cannot strand segments forever.
        return true;
    };
    (now - modified)
        .to_std()
        .is_ok_and(|elapsed| elapsed >= age)
}

/// Which owners other than `own` may be claimed, in key order.
fn claimable_owners(
    own: &str,
    heartbeats: &[S3Object],
    retired: &[S3Object],
    now: DateTime<Utc>,
    orphan_after: Duration,
) -> Vec<String> {
    let stale = heartbeats
        .iter()
        .filter(|object| is_older_than(object, now, orphan_after))
        .filter_map(|object| last_component(&object.key));
    // A retired owner shut down on purpose and will never write again, so its
    // age does not matter.
    let retired = retired
        .iter()
        .filter_map(|object| last_component(&object.key));
    let claimable: std::collections::BTreeSet<&str> =
        stale.chain(retired).filter(|owner| *owner != own).collect();
    claimable.into_iter().map(str::to_owned).collect()
}

fn last_component(key: &str) -> Option<&str> {
    key.rsplit('/').next().filter(|part| !part.is_empty())
}

/// `…/segments/<owner>/<lane_key>/<seq>.seg` → `<lane_key>`.
fn lane_key_of(key: &str) -> Option<String> {
    let mut parts = key.rsplit('/');
    parts.next()?; // the segment file
    parts.next().map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn object(key: &str, minutes_ago: i64) -> S3Object {
        S3Object {
            key: key.to_owned(),
            last_modified: Some(Utc::now() - chrono::Duration::minutes(minutes_ago)),
            size: 0,
            etag: None,
        }
    }

    #[test]
    fn lane_key_is_the_directory_above_the_segment() {
        assert_eq!(
            lane_key_of("wal/v1/segments/owner-a/shard-003-clickhouse/000000000012.seg").as_deref(),
            Some("shard-003-clickhouse")
        );
        assert_eq!(lane_key_of("nodirectory.seg").as_deref(), None);
    }

    #[test]
    fn staleness_is_measured_against_the_heartbeat() {
        let now = Utc::now();
        assert!(is_older_than(
            &object("owners/a", 30),
            now,
            DEFAULT_ORPHAN_AFTER
        ));
        assert!(!is_older_than(
            &object("owners/b", 1),
            now,
            DEFAULT_ORPHAN_AFTER
        ));
    }

    #[test]
    fn retired_owners_are_claimable_at_any_age() {
        let heartbeats = [
            object("wal/v1/owners/live", 1),
            object("wal/v1/owners/dead", 30),
            object("wal/v1/owners/me", 30),
        ];
        // Retired a moment ago: no staleness window to wait out.
        let retired = [object("wal/v1/retired/just-retired", 0)];
        assert_eq!(
            claimable_owners(
                "me",
                &heartbeats,
                &retired,
                Utc::now(),
                DEFAULT_ORPHAN_AFTER
            ),
            vec!["dead", "just-retired"]
        );
    }

    #[test]
    fn an_owner_fences_itself_well_before_a_peer_may_claim_it() {
        let fence_after = fence_after(DEFAULT_ORPHAN_AFTER);
        assert!(fence_after < DEFAULT_ORPHAN_AFTER);
        let since = Instant::now();
        let at = |elapsed| fence_state(false, Some(since), since + elapsed, fence_after);
        assert_eq!(at(Duration::from_secs(60)), SegmentFence::Live);
        assert_eq!(at(fence_after), SegmentFence::Hold);
        assert_eq!(
            fence_state(false, None, since + DEFAULT_ORPHAN_AFTER, fence_after),
            SegmentFence::Live,
            "before any heartbeat there is no owner key to claim"
        );
        assert_eq!(
            fence_state(true, Some(since), since, fence_after),
            SegmentFence::Claimed
        );
    }

    #[test]
    fn a_segment_put_must_end_before_the_owner_fences() {
        let cfg = |timeout, orphan_after| WalStoreConfig {
            endpoint: "http://127.0.0.1:1".to_owned(),
            bucket: "b".to_owned(),
            region: "us-east-1".to_owned(),
            prefix: "wal".to_owned(),
            timeout,
            orphan_after,
            heartbeat_interval: DEFAULT_HEARTBEAT_INTERVAL,
            ship_grace: DEFAULT_SHIP_GRACE,
        };
        assert!(cfg(Duration::from_secs(10), DEFAULT_ORPHAN_AFTER)
            .validate()
            .is_ok());
        assert!(cfg(Duration::from_secs(300), DEFAULT_ORPHAN_AFTER)
            .validate()
            .is_err());
        assert!(cfg(Duration::from_secs(10), Duration::from_secs(20))
            .validate()
            .is_err());
    }

    #[test]
    fn one_missed_heartbeat_and_its_retry_fit_before_the_fence() {
        let cfg = |heartbeat_interval| WalStoreConfig {
            endpoint: "http://127.0.0.1:1".to_owned(),
            bucket: "b".to_owned(),
            region: "us-east-1".to_owned(),
            prefix: "wal".to_owned(),
            timeout: Duration::from_secs(10),
            orphan_after: DEFAULT_ORPHAN_AFTER,
            heartbeat_interval,
            ship_grace: DEFAULT_SHIP_GRACE,
        };
        assert!(cfg(DEFAULT_HEARTBEAT_INTERVAL).validate().is_ok());
        assert!(cfg(Duration::from_secs(130)).validate().is_ok());
        // Fence at 300s: 2 * 135 + 3 * 10 = 300 leaves no room for the retry.
        assert!(cfg(Duration::from_secs(135)).validate().is_err());
        let error = cfg(Duration::from_secs(400)).validate().unwrap_err();
        assert!(error.contains("INGEST_WAL_S3_HEARTBEAT_SECS"));
    }

    #[test]
    fn a_listing_without_a_timestamp_reads_as_stale() {
        // Otherwise an unparsed LastModified would strand the segments under it
        // for good: nobody would ever claim them.
        let unparsed = S3Object {
            key: "owners/c".to_owned(),
            last_modified: None,
            size: 0,
            etag: None,
        };
        assert!(is_older_than(&unparsed, Utc::now(), DEFAULT_ORPHAN_AFTER));
    }

    fn test_store(endpoint: &str, prefix: &str) -> WalSegmentStore {
        WalSegmentStore::new(
            reqwest::Client::new(),
            &WalStoreConfig {
                endpoint: endpoint.to_owned(),
                bucket: "bucket".to_owned(),
                region: "us-east-1".to_owned(),
                prefix: prefix.to_owned(),
                timeout: Duration::from_secs(5),
                orphan_after: DEFAULT_ORPHAN_AFTER,
                heartbeat_interval: DEFAULT_HEARTBEAT_INTERVAL,
                ship_grace: DEFAULT_SHIP_GRACE,
            },
            Arc::new(CredentialsProvider::from_static(
                "AKID".to_owned(),
                "SECRET".to_owned(),
            )),
        )
    }

    async fn spawn_mock_s3(
        fail_segment_puts: Arc<AtomicBool>,
    ) -> (String, Arc<std::sync::Mutex<Vec<String>>>) {
        use axum::extract::{Path as AxumPath, State};
        use axum::http::{HeaderMap, Method, StatusCode};
        use axum::routing::get;
        use axum::Router;

        #[derive(Clone)]
        struct MockState {
            requests: Arc<std::sync::Mutex<Vec<String>>>,
            fail_segment_puts: Arc<AtomicBool>,
        }

        async fn handle(
            AxumPath(key): AxumPath<String>,
            State(state): State<MockState>,
            method: Method,
        ) -> (StatusCode, HeaderMap, Vec<u8>) {
            state
                .requests
                .lock()
                .unwrap()
                .push(format!("{method} {key}"));
            let mut headers = HeaderMap::new();
            if method == Method::PUT {
                if state.fail_segment_puts.load(Ordering::SeqCst) && key.contains("/segments/") {
                    return (StatusCode::INTERNAL_SERVER_ERROR, headers, Vec::new());
                }
                headers.insert("etag", "\"etag-1\"".parse().unwrap());
                return (StatusCode::OK, headers, Vec::new());
            }
            if method == Method::DELETE {
                return (StatusCode::NO_CONTENT, headers, Vec::new());
            }
            (StatusCode::OK, headers, Vec::new())
        }

        let requests = Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/bucket/{*key}", get(handle).put(handle).delete(handle))
            .with_state(MockState {
                requests: Arc::clone(&requests),
                fail_segment_puts,
            });
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("http://{addr}"), requests)
    }

    #[test]
    fn prefix_trims_trailing_slashes_without_changing_leading_slash_namespace() {
        let store = test_store("http://127.0.0.1:1", "wal/");
        assert_eq!(store.owner_key("owner-1"), "wal/v1/owners/owner-1");
        assert_eq!(
            store.segment_key("owner-1", "shard-000-tinybird", 7),
            "wal/v1/segments/owner-1/shard-000-tinybird/000000000007.seg"
        );
        assert_eq!(store.listing("owners"), "wal/v1/owners/");

        // Preserve any existing leading slash so upgrades still discover prior backups.
        let leading = test_store("http://127.0.0.1:1", "/wal/");
        assert_eq!(leading.owner_key("owner-1"), "/wal/v1/owners/owner-1");

        // Preserve legacy `/v1/...` namespace for `INGEST_WAL_S3_PREFIX=/` while
        // keeping an empty prefix free of leading slashes.
        let root_store = test_store("http://127.0.0.1:1", "/");
        assert_eq!(root_store.owner_key("owner-1"), "/v1/owners/owner-1");
        assert_eq!(root_store.listing("owners"), "/v1/owners/");

        let empty_store = test_store("http://127.0.0.1:1", "");
        assert_eq!(empty_store.owner_key("owner-1"), "v1/owners/owner-1");
        assert_eq!(empty_store.listing("owners"), "v1/owners/");
    }

    #[tokio::test]
    async fn is_confirmed_uploaded_tracks_successful_failed_and_deleted_segments() {
        let fail_puts = Arc::new(AtomicBool::new(false));
        let (endpoint, _requests) = spawn_mock_s3(Arc::clone(&fail_puts)).await;
        let store = test_store(&endpoint, "wal");
        assert!(store.heartbeat().await.unwrap());

        let lane = "shard-000-tinybird";
        assert!(!store.is_confirmed_uploaded(lane, 1));

        store.put_segment(lane, 1, b"ok".to_vec()).await.unwrap();
        assert!(store.is_confirmed_uploaded(lane, 1));

        fail_puts.store(true, Ordering::SeqCst);
        assert!(store.put_segment(lane, 2, b"fail".to_vec()).await.is_err());
        assert!(!store.is_confirmed_uploaded(lane, 2));

        store.delete_segment(lane, 1).await.unwrap();
        assert!(!store.is_confirmed_uploaded(lane, 1));
    }

    #[tokio::test]
    async fn retire_fences_puts_deletes_and_segment_fences() {
        let fail_puts = Arc::new(AtomicBool::new(false));
        let (endpoint, requests) = spawn_mock_s3(fail_puts).await;
        let store = test_store(&endpoint, "wal");
        assert!(store.heartbeat().await.unwrap());

        let lane = "shard-000-tinybird";
        store.put_segment(lane, 1, b"data".to_vec()).await.unwrap();
        assert_eq!(store.upload_fence(), SegmentFence::Live);
        assert_eq!(store.segment_fence(lane, 1), SegmentFence::Live);

        store.retire().await.unwrap();
        assert!(store.is_retired());
        assert_eq!(store.upload_fence(), SegmentFence::Hold);
        assert_eq!(store.segment_fence(lane, 1), SegmentFence::Claimed);
        assert_eq!(
            store.segment_fence(lane, 2),
            SegmentFence::Live,
            "an unuploaded segment is not ceded"
        );

        let before = requests.lock().unwrap().len();
        assert!(
            matches!(
                store.put_segment(lane, 2, b"late".to_vec()).await,
                Err(PutSegmentError::Fenced)
            ),
            "retired store must report Fenced (not Claimed) for an unuploaded segment"
        );
        assert!(
            matches!(
                store.put_segment(lane, 1, b"late".to_vec()).await,
                Err(PutSegmentError::Claimed)
            ),
            "retired store reports Claimed for a segment already tracked in the bucket"
        );
        store.delete_segment(lane, 1).await.unwrap();
        let after = requests.lock().unwrap().len();
        assert_eq!(
            before, after,
            "neither put_segment nor delete_segment may issue S3 requests after retire"
        );
    }

    #[tokio::test]
    async fn put_dead_letter_writes_under_v1_dlq_prefix_without_heartbeat() {
        let fail_puts = Arc::new(AtomicBool::new(false));
        let (endpoint, requests) = spawn_mock_s3(fail_puts).await;
        let store = test_store(&endpoint, "wal/");

        // Unlike `put_segment`, dead-letter writes must succeed even before a
        // heartbeat confirms or after retirement because DLQ keys are UUID-named
        // and never claimed by peers.
        store
            .put_dead_letter(
                "shard-000-tinybird",
                "audit_trail",
                "audit_trail_events",
                "org_audit",
                b"{\"event\":\"login\"}\n".to_vec(),
            )
            .await
            .unwrap();

        let recorded = requests.lock().unwrap().clone();
        assert_eq!(recorded.len(), 1);
        let req = &recorded[0];
        assert!(
            req.starts_with("PUT wal/v1/dlq/audit_trail/shard-000-tinybird/"),
            "unexpected DLQ key: {req}"
        );
        assert!(
            req.ends_with(".ndjson"),
            "DLQ objects must end in .ndjson: {req}"
        );
    }
}
