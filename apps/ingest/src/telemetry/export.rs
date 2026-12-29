use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::clickhouse_insert_mappings::{self, InsertMapping};
use crate::metrics;
use crate::otel::{export_client_span, record_stage_error};
use crate::outbound;
use crate::wal_store::{SegmentFence, WalSegmentStore};
use bytes::Bytes;
use dashmap::DashMap;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt as _;
use opentelemetry::trace::SpanContext;
use tokio::sync::{mpsc, watch};
use tokio::time::sleep;
use tracing::{error, warn, Instrument};
use tracing_opentelemetry::OpenTelemetrySpanExt;

use super::breaker::{
    validate_and_build_clickhouse_url, Admission, ClickHouseBreakerRegistry,
    ClickHouseExportOutcome, ClickHouseTarget, ClickHouseTargetProvider,
};
use super::encode::{row_day, DayField, RowDay};
use super::wal::{
    FrameReloadError, until_uploads_fenced, wait_for_shutdown, SegmentCursor, ShardedWal, UPLOAD_FENCE_RECHECK,
};
use super::{
    ExportDestination, FramePayload, HttpClient, QueuedFrame, TelemetrySignal, TinybirdConfig,
};

/// How much of an export error body is kept for logs and spans; the rest is never read.
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

/// The OTel SDK's default `max_links_per_span`. A single batch can carry
/// thousands of frames, so links are capped here rather than silently dropped
/// by the SDK; `maple.ingest.source_trace_count` reports what was truncated.
pub(super) const MAX_EXPORT_BATCH_LINKS: usize = 128;

/// Distinct source trace contexts in a batch, deduped by trace id and capped.
/// Returns the links to attach plus the total distinct count before truncation.
pub(super) fn collect_source_links(frames: &[QueuedFrame]) -> (Vec<SpanContext>, usize) {
    let mut seen = std::collections::HashSet::new();
    let mut links = Vec::new();
    for frame in frames {
        let Some(ctx) = frame.source_span.as_ref() else {
            continue;
        };
        if !seen.insert(ctx.trace_id()) {
            continue;
        }
        if links.len() < MAX_EXPORT_BATCH_LINKS {
            links.push(ctx.clone());
        }
    }
    (links, seen.len())
}

/// Host portion of a URL for the `server.address` span attribute, so the service
/// map attributes a self-hosted or local endpoint to the right host instead of a
/// hardcoded vendor domain. Falls back to `"unknown"` on an unparseable URL —
/// this only feeds telemetry and must never fail the export.
fn host_of(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "unknown".to_owned())
}

/// One `clickhouse.export` attempt span. Built in several places in the retry
/// loop because a ClickHouse batch can terminate before any HTTP call is made
/// (circuit shed, unresolvable target, rejected endpoint) and those drops still
/// need to be visible.
fn clickhouse_export_span(
    org_id: &str,
    datasource: &str,
    attempt: u32,
    rows: usize,
    compressed: &Bytes,
) -> tracing::Span {
    let span = export_client_span(
        "clickhouse.export",
        "clickhouse",
        datasource,
        attempt,
        rows,
        compressed.len(),
    );
    span.record("maple.org_id", org_id);
    span.record("db.system.name", "clickhouse");
    span.record("db.operation.name", "INSERT");
    // The datasource IS the destination table; the span-detail database panel
    // and the query-shape label both read `db.collection.name` for it.
    span.record("db.collection.name", datasource);
    span
}

/// Bounded concurrency for exporting distinct target groups within one batch.
const EXPORT_GROUP_CONCURRENCY: usize = 4;

/// What one export pass did with its batch.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum ExportPass {
    Done,
    /// Stopped before advancing the cursor; the batch is sent again.
    Fenced,
    /// A group could not be read or built, so nothing was committed; retried after a backoff.
    Retry(String),
}

pub(super) fn add_org_queue_bytes(counters: &Arc<DashMap<String, Arc<AtomicU64>>>, org_id: &str, bytes: u64) {
    if org_id.is_empty() || bytes == 0 {
        return;
    }
    let counter = counters
        .entry(org_id.to_owned())
        .or_insert_with(|| Arc::new(AtomicU64::new(0)))
        .clone();
    let current = counter.fetch_add(bytes, Ordering::AcqRel) + bytes;
    metrics::org_queue_bytes(org_id, current);
}

/// Holds an org's reserved queue bytes until the frame reaches its lane.
///
/// The reservation deliberately outlives the request — `commit_frames` reserves
/// before the WAL append and the export worker releases after the export — but
/// only once the frame is actually in the channel. Between the two sits the
/// `wal.append` await, and an await is a cancellation point: axum drops the
/// handler future when the client disconnects, and now also when the request
/// timeout fires. Dropped there, nobody released the bytes and nobody ever
/// would, so the org's counter drifted up permanently until it was throttled by
/// a queue that did not exist.
pub(super) struct OrgBytesReservation {
    pub(super) counters: Arc<DashMap<String, Arc<AtomicU64>>>,
    pub(super) org_id: String,
    pub(super) bytes: u64,
    pub(super) committed: bool,
}

impl OrgBytesReservation {
    /// Moves up to `bytes` of this reservation to the caller, who now owns their
    /// release; returns how many moved.
    pub(super) fn split(&mut self, bytes: u64) -> u64 {
        let moved = bytes.min(self.bytes);
        self.bytes -= moved;
        moved
    }

    /// The frame is on its way to the lane; the export worker owns the release
    /// from here.
    pub(super) fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for OrgBytesReservation {
    fn drop(&mut self) {
        if !self.committed {
            release_org_queue_bytes(&self.counters, &self.org_id, self.bytes);
        }
    }
}

pub(super) fn release_org_queue_bytes(
    counters: &Arc<DashMap<String, Arc<AtomicU64>>>,
    org_id: &str,
    bytes: u64,
) {
    if org_id.is_empty() || bytes == 0 {
        return;
    }
    let next_value = if let Some(counter) = counters.get(org_id).map(|entry| Arc::clone(entry.value())) {
        let mut current = counter.load(Ordering::Relaxed);
        loop {
            let next = current.saturating_sub(bytes);
            match counter.compare_exchange(current, next, Ordering::AcqRel, Ordering::Relaxed) {
                Ok(_) => {
                    metrics::org_queue_bytes(org_id, next);
                    break Some(next);
                }
                Err(observed) => current = observed,
            }
        }
    } else {
        None
    };
    if next_value == Some(0) {
        // Prune zero-count entries only when no other thread holds a cloned Arc
        // to the same counter, under DashMap's shard write lock, preventing both
        // unbounded map growth and split-counter races.
        counters.remove_if(org_id, |_, entry| {
            Arc::strong_count(entry) == 1 && entry.load(Ordering::Acquire) == 0
        });
    }
}

/// Releases `org_queue_bytes` for every frame in a popped export batch on EVERY
/// exit path (normal completion, cursor write failure, or shutdown cancellation).
/// Disarmed only when returning `ExportPass::Fenced` or `ExportPass::Retry`,
/// because the caller retries the same `frames` slice.
struct BatchOrgBytesGuard<'a> {
    counters: &'a Arc<DashMap<String, Arc<AtomicU64>>>,
    frames: &'a [QueuedFrame],
    armed: bool,
}

impl BatchOrgBytesGuard<'_> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for BatchOrgBytesGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            for frame in self.frames {
                release_org_queue_bytes(self.counters, &frame.org_id, frame.queued_bytes);
            }
        }
    }
}

#[derive(Clone, Copy)]
struct TinybirdGroupMeta<'a> {
    datasource: &'a str,
    retention_days: Option<u16>,
    signal: TelemetrySignal,
    is_audit_trail: bool,
    org_id: &'a str,
}

#[derive(Clone, Copy)]
struct ClickHouseGroupMeta<'a> {
    org_id: &'a str,
    datasource: &'a str,
    signal: TelemetrySignal,
}

/// One batch's state across fenced and retried passes: frames already acknowledged
/// or shed, and the shed totals its span reports.
pub(super) struct BatchProgress {
    pub(super) acked: Vec<bool>,
    /// Inserts already sent of a frame split by day, by its index in the batch.
    pub(super) sent_parts: Mutex<BTreeMap<usize, usize>>,
    pub(super) shed_frames: usize,
    pub(super) shed_rows: usize,
}

impl From<Vec<bool>> for BatchProgress {
    fn from(acked: Vec<bool>) -> Self {
        Self {
            acked,
            sent_parts: Mutex::default(),
            shed_frames: 0,
            shed_rows: 0,
        }
    }
}

pub(super) struct ExportWorker {
    /// This worker's lane (`lane_index(shard, destination)`). Drives one channel,
    /// one WAL file, and exactly one destination.
    pub(super) lane: usize,
    pub(super) shard: usize,
    pub(super) destination: ExportDestination,
    pub(super) cfg: Arc<TinybirdConfig>,
    pub(super) wal: Arc<ShardedWal>,
    pub(super) org_queue_bytes: Arc<DashMap<String, Arc<AtomicU64>>>,
    pub(super) clickhouse_breakers: Arc<ClickHouseBreakerRegistry>,
    pub(super) clickhouse_targets: Option<Arc<dyn ClickHouseTargetProvider>>,
    pub(super) http: HttpClient,
    /// Redirect-refusing client, used only for org-configured ClickHouse
    /// endpoints. See `new_with_object_store` for why it is separate.
    pub(super) clickhouse_http: HttpClient,
    pub(super) receiver: mpsc::Receiver<QueuedFrame>,
    pub(super) shutdown: watch::Receiver<bool>,
    #[cfg(test)]
    pub(super) fail_gzip: bool,
}

impl ExportWorker {
    pub(super) async fn run(mut self) {
        let mut shutdown = self.shutdown.clone();
        let mut buffer = Vec::new();
        loop {
            let frame = tokio::select! {
                biased;
                () = wait_for_shutdown(&mut shutdown) => return,
                maybe = self.receiver.recv() => match maybe {
                    Some(frame) => frame,
                    None => return,
                },
            };
            let batch_started = Instant::now();
            let mut batch_rows = frame.row_count;
            let mut batch_bytes = frame.payload_len();
            buffer.push(frame);
            if !is_batch_full(&self.cfg, batch_rows, batch_bytes) {
                let deadline = sleep(self.cfg.batch_max_wait);
                tokio::pin!(deadline);
                loop {
                    tokio::select! {
                        biased;
                        () = wait_for_shutdown(&mut shutdown) => return,
                        maybe = self.receiver.recv() => {
                            match maybe {
                                Some(frame) => {
                                    batch_rows = batch_rows.saturating_add(frame.row_count);
                                    batch_bytes = batch_bytes.saturating_add(frame.payload_len());
                                    buffer.push(frame);
                                    if is_batch_full(&self.cfg, batch_rows, batch_bytes) {
                                        break;
                                    }
                                }
                                None => break,
                            }
                        }
                        () = &mut deadline => break,
                    }
                }
            }

            let frames = std::mem::take(&mut buffer);
            let batch_size = frames.len();
            let batch_wait = batch_started.elapsed();
            // A batch aggregates frames from many requests, so it stays a root
            // span and links back to its sources rather than parenting under an
            // arbitrarily-chosen one.
            let (links, source_trace_count) = collect_source_links(&frames);
            let span = tracing::info_span!(
                "ingest.export_batch",
                otel.kind = "internal",
                otel.status_code = tracing::field::Empty,
                otel.status_description = tracing::field::Empty,
                "error.type" = tracing::field::Empty,
                "maple.ingest.shard" = self.shard,
                "maple.ingest.lane" = self.lane,
                "maple.ingest.destination" = self.destination.as_str(),
                "maple.ingest.frame_count" = batch_size,
                "maple.ingest.row_count" = batch_rows,
                "maple.ingest.payload_bytes" = batch_bytes,
                // How long the batch sat in the lane before the worker picked it
                // up — the difference between "export is slow" and "the queue is
                // backed up", which the duration alone cannot tell you.
                "maple.ingest.batch_wait_ms" =
                    u64::try_from(batch_wait.as_millis()).unwrap_or(u64::MAX),
                "maple.ingest.linked_traces" = links.len(),
                "maple.ingest.source_trace_count" = source_trace_count,
                "maple.ingest.shed_frames" = tracing::field::Empty,
                "maple.ingest.shed_rows" = tracing::field::Empty,
            );
            for link in links {
                span.add_link(link);
            }
            let span_handle = span.clone();
            let exported = async {
                // Frames a post already acknowledged; a later pass resumes without them.
                let mut progress = BatchProgress::from(vec![false; frames.len()]);
                let mut attempt = 0u32;
                loop {
                    match self.export_and_mark(&frames, &mut progress).await? {
                        ExportPass::Done => return Ok::<(), String>(()),
                        // Fenced mid-export: wait out the fence and send the rest again.
                        ExportPass::Fenced => {}
                        // A later batch's commit would delete these frames, so the lane waits.
                        ExportPass::Retry(error) => {
                            attempt = attempt.saturating_add(1);
                            metrics::export_batch_held(self.shard, self.destination.as_str());
                            error!(
                                shard = self.shard,
                                lane = self.lane,
                                attempt,
                                error = %error,
                                "Failed to build an export batch; holding its lane and retrying"
                            );
                            backoff(attempt).await;
                        }
                    }
                }
            };
            tokio::select! {
                biased;
                () = wait_for_shutdown(&mut shutdown) => return,
                result = exported.instrument(span) => {
                    if let Err(error) = result {
                        // Only the cursor write fails here, after every frame was exported
                        // or shed: a restart before the next commit sends them again.
                        record_stage_error(&span_handle, "export_batch", &error, true);
                        error!(shard = self.shard, error = %error, "Telemetry export worker failed batch");
                    }
                }
            }
        }
    }

    #[hotpath::measure]
    #[expect(
        clippy::too_many_lines,
        clippy::cognitive_complexity,
        reason = "one linear batch pass: age-shed, group by target, export, then advance the \
                  cursor — splitting it would thread the frame slice and the shed counters \
                  through helpers that have no meaning apart from it"
    )]
    pub(super) async fn export_and_mark(
        &self,
        frames: &[QueuedFrame],
        progress: &mut BatchProgress,
    ) -> Result<ExportPass, String> {
        let BatchProgress {
            acked,
            sent_parts,
            shed_frames: batch_shed_frames,
            shed_rows: batch_shed_rows,
        } = progress;
        let sent_parts = &*sent_parts;
        if frames.is_empty() {
            return Ok(ExportPass::Done);
        }
        // Ensures org_queue_bytes is released on EVERY exit path (normal return,
        // cursor failure, or shutdown cancellation). Disarmed only on
        // `Fenced` and `Retry`, when the same slice will be retried.
        let mut org_bytes_guard = BatchOrgBytesGuard {
            counters: &self.org_queue_bytes,
            frames,
            armed: true,
        };
        let exported_bytes: u64 = frames
            .iter()
            .map(|frame| frame.end.saturating_sub(frame.start))
            .sum();
        // A lane only ever carries one destination, so the cursor (a single
        // offset per lane) tracks a single export stream. This invariant is what
        // lets Tinybird and ClickHouse drain independently.
        debug_assert!(
            frames
                .iter()
                .all(|frame| frame.destination == self.destination),
            "lane {} received a frame for the wrong destination",
            self.lane
        );
        let (fence_watch, ceded) = self.wait_for_upload_fence(frames, acked).await;
        // Oldest frame first: one sample per batch rather than per frame, and the
        // oldest is the number that says how far behind this lane is.
        let now = Instant::now();
        if let Some(oldest) = frames.iter().map(|frame| frame.enqueued_at).min() {
            metrics::queue_age(
                self.destination.as_str(),
                frames[0].signal.as_str(),
                now.duration_since(oldest).as_secs_f64(),
            );
        }
        let max_age = self.cfg.queue_max_age;
        // Shed, not drop-and-forget: a shed frame still advances the cursor and
        // releases its org bytes below, because leaving it in the WAL would keep
        // the very backlog this is cutting.
        let is_stale = |frame: &QueuedFrame| self.is_stale(frame, now);
        let mut shed_frames = 0usize;
        let mut shed_rows = 0usize;

        let mut by_tinybird: BTreeMap<(String, Option<u16>), Vec<(usize, &QueuedFrame)>> =
            BTreeMap::new();
        let mut by_clickhouse: BTreeMap<(String, String), Vec<(usize, &QueuedFrame)>> =
            BTreeMap::new();
        let mut ceded_frames = 0usize;
        for (index, frame) in frames.iter().enumerate() {
            if acked.get(index).copied().unwrap_or(false) {
                continue;
            }
            // The claimer recovers these from the bucket; exporting them too is a duplicate.
            if ceded.get(index).copied().unwrap_or(false) {
                ceded_frames += 1;
                continue;
            }
            if is_stale(frame) {
                shed_frames += 1;
                shed_rows += frame.row_count;
                // Counted once: a fenced pass that resumes must not shed or meter it again.
                if let Some(done) = acked.get_mut(index) {
                    *done = true;
                }
                metrics::queue_age_shed(
                    &frame.org_id,
                    frame.destination.as_str(),
                    &frame.datasource,
                    frame.row_count as u64,
                );
                continue;
            }
            match frame.destination {
                // Tinybird groups by datasource and stamp; the workspace is the lane's
                // property, not the frame's. One stamp per batch keeps an insert to one
                // partition per day: the Events API refuses a batch touching over 30.
                ExportDestination::Tinybird => {
                    by_tinybird
                        .entry((frame.datasource.clone(), frame.retention_days))
                        .or_default()
                        .push((index, frame));
                }
                ExportDestination::ClickHouse => {
                    by_clickhouse
                        .entry((frame.org_id.clone(), frame.datasource.clone()))
                        .or_default()
                        .push((index, frame));
                }
            }
        }

        if shed_frames > 0 {
            // The batch span carries the batch's total across fenced passes.
            *batch_shed_frames += shed_frames;
            *batch_shed_rows += shed_rows;
            let span = tracing::Span::current();
            span.record("maple.ingest.shed_frames", *batch_shed_frames);
            span.record("maple.ingest.shed_rows", *batch_shed_rows);
            warn!(
                shard = self.shard,
                lane = self.lane,
                destination = self.destination.as_str(),
                frames = shed_frames,
                rows = shed_rows,
                max_age_secs = max_age.as_secs(),
                "Shedding ingest frames that exceeded the lane's max queue age"
            );
        }

        if ceded_frames > 0 {
            warn!(
                shard = self.shard,
                lane = self.lane,
                destination = self.destination.as_str(),
                frames = ceded_frames,
                "Leaving WAL frames to the task that claimed this owner"
            );
        }

        let start = Instant::now();
        let first_signal = frames[0].signal;
        // Frames left to send this pass; the fence only watches their segments.
        let pending: Vec<(usize, u64)> = frames
            .iter()
            .enumerate()
            .filter(|(index, frame)| {
                !acked.get(*index).copied().unwrap_or(false)
                    && !ceded.get(*index).copied().unwrap_or(false)
                    && !is_stale(frame)
            })
            .map(|(index, frame)| (index, frame.segment))
            .collect();
        // Shared with the fence watch, so a group acknowledged mid-pass stops counting.
        let acked = Mutex::new(acked);
        let ack = |indices: &[usize]| {
            let mut acked = acked
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for index in indices {
                if let Some(done) = acked.get_mut(*index) {
                    *done = true;
                }
            }
        };
        let unacked_segments = || {
            let acked = acked
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            pending
                .iter()
                .filter(|(index, _)| !acked.get(*index).copied().unwrap_or(false))
                .map(|(_, segment)| *segment)
                .collect::<Vec<u64>>()
        };
        let posts = async {
            let mut first_error: Option<String> = None;

            let tinybird_futs: Vec<_> = by_tinybird
                .into_iter()
                .map(|((datasource, retention_days), group)| {
                    self.export_tinybird_group(datasource, retention_days, group, &ack, sent_parts)
                })
                .collect();
            let mut tinybird_stream = futures_util::stream::iter(tinybird_futs)
                .buffer_unordered(EXPORT_GROUP_CONCURRENCY);
            while let Some(result) = tinybird_stream.next().await {
                if let Err(error) = result {
                    first_error.get_or_insert(error);
                }
            }

            let clickhouse_futs: Vec<_> = by_clickhouse
                .into_iter()
                .map(|((org_id, datasource), group)| {
                    self.export_clickhouse_group(org_id, datasource, group, &ack)
                })
                .collect();
            let mut clickhouse_stream = futures_util::stream::iter(clickhouse_futs)
                .buffer_unordered(EXPORT_GROUP_CONCURRENCY);
            while let Some(result) = clickhouse_stream.next().await {
                if let Err(error) = result {
                    first_error.get_or_insert(error);
                }
            }

            if let Some(error) = first_error {
                return Err(error);
            }
            Ok::<(), String>(())
        };
        let post_result = match fence_watch {
            // No export of uploaded frames may still be running once a peer can claim them.
            Some((store, lane_key)) => {
                tokio::select! {
                    posted = posts => posted,
                    () = until_uploads_fenced(&store, &lane_key, unacked_segments) => {
                        warn!(
                            shard = self.shard,
                            lane = self.lane,
                            "Stopping a WAL export: this owner can no longer prove it is alive"
                        );
                        org_bytes_guard.disarm();
                        return Ok(ExportPass::Fenced);
                    }
                }
            }
            None => posts.await,
        };
        if let Err(error) = post_result {
            // Still owed: the batch keeps its place, its backlog and its org bytes.
            org_bytes_guard.disarm();
            return Ok(ExportPass::Retry(error));
        }

        // The batch drained a contiguous run of this lane, so the furthest
        // `(segment, end)` is where the cursor belongs; the bytes are summed per
        // frame because a jump across a segment boundary is not a byte count.
        let cursor = frames
            .iter()
            .map(|frame| SegmentCursor {
                seq: frame.segment,
                offset: frame.end,
            })
            .max()
            .unwrap_or_default();
        let marked = self
            .wal
            .mark_exported(self.lane, cursor, exported_bytes)
            .await;
        // Released even when the cursor write failed: the frames leave memory
        // here either way, and holding their bytes would throttle the org on a
        // queue that no longer exists.
        drop(org_bytes_guard);
        if let Err(error) = marked {
            self.wal.forget_committed(self.lane, exported_bytes);
            return Err(error);
        }
        metrics::export_batch_completed(
            frames[0].shard,
            self.destination.as_str(),
            &format!("{first_signal:?}"),
            start.elapsed().as_secs_f64(),
            exported_bytes,
        );
        Ok(ExportPass::Done)
    }

    /// Past the lane's max queue age a frame is shed, held or not.
    /// An audit event is a record, not a reading that ages out: a late one is still
    /// evidence, and its volume is bounded per org at the accept path.
    fn is_stale(&self, frame: &QueuedFrame, now: Instant) -> bool {
        let max_age = self.cfg.queue_max_age;
        !max_age.is_zero()
            && frame.signal != TelemetrySignal::AuditTrail
            && now.duration_since(frame.enqueued_at) > max_age
    }

    /// Hold the batch while any frame is in a segment this owner uploaded and
    /// cannot prove it is alive. A stale frame does not hold it (it is shed), nor
    /// does an acknowledged one. Returns the store and lane key to watch during
    /// the export, and per frame whether a claimer took it over.
    async fn wait_for_upload_fence(
        &self,
        frames: &[QueuedFrame],
        acked: &[bool],
    ) -> (Option<(Arc<WalSegmentStore>, String)>, Vec<bool>) {
        let (Some(store), Some(lane_key)) = (
            self.wal.store.get().map(Arc::clone),
            self.wal
                .lanes
                .get(self.lane)
                .map(|lane| lane.lane_key.clone()),
        ) else {
            return (None, Vec::new());
        };
        let mut held = false;
        loop {
            let fences: Vec<SegmentFence> = frames
                .iter()
                .map(|frame| store.segment_fence(&lane_key, frame.segment))
                .collect();
            let now = Instant::now();
            let holding = fences
                .iter()
                .zip(frames)
                .enumerate()
                .any(|(index, (fence, frame))| {
                    *fence == SegmentFence::Hold
                        && !acked.get(index).copied().unwrap_or(false)
                        && !self.is_stale(frame, now)
                });
            if !holding {
                let ceded = fences
                    .iter()
                    .map(|fence| *fence == SegmentFence::Claimed)
                    .collect();
                return (Some((store, lane_key)), ceded);
            }
            if !held {
                held = true;
                warn!(
                    shard = self.shard,
                    lane = self.lane,
                    "Holding WAL frames this owner uploaded until a heartbeat lands"
                );
            }
            sleep(UPLOAD_FENCE_RECHECK).await;
        }
    }

    /// Exports one datasource and period in inserts of at most `MAX_INSERT_DAYS` days,
    /// acknowledging each as it lands so a later pass never sends it again.
    async fn export_tinybird_group(
        &self,
        datasource: String,
        retention_days: Option<u16>,
        group: Vec<(usize, &QueuedFrame)>,
        ack: &(dyn Fn(&[usize]) + Sync),
        sent_parts: &Mutex<BTreeMap<usize, usize>>,
    ) -> Result<(), String> {
        let Some((_, first)) = group.first() else {
            return Ok(());
        };
        let has_audit_trail = group
            .iter()
            .any(|(_, frame)| frame.signal == TelemetrySignal::AuditTrail);
        let meta = TinybirdGroupMeta {
            datasource: &datasource,
            retention_days,
            signal: if has_audit_trail {
                TelemetrySignal::AuditTrail
            } else {
                first.signal
            },
            is_audit_trail: has_audit_trail,
            org_id: first.org_id.as_str(),
        };
        let day_field = self.day_field(first.signal, &datasource);
        let (combined, unread) = self.combine_frames(&group, ack).await?;
        let inserts = tokio::task::spawn_blocking(move || split_by_day(combined, day_field))
            .await
            .map_err(|error| format!("join export day split: {error}"))?;
        for insert in inserts {
            let sent = |index: usize| {
                sent_parts
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .get(&index)
                    .copied()
                    .unwrap_or(0)
            };
            if let Some((index, part)) = insert.part {
                if part < sent(index) {
                    ack(&insert.completes);
                    continue;
                }
            }
            self.post_tinybird(meta, insert.body, insert.rows).await?;
            if let Some((index, part)) = insert.part {
                sent_parts
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(index, part + 1);
            }
            ack(&insert.completes);
        }
        unread.map_or(Ok(()), Err)
    }

    /// The column whose day partitions `datasource`'s table.
    fn day_field(&self, signal: TelemetrySignal, datasource: &str) -> DayField {
        match signal {
            TelemetrySignal::Traces => DayField::StartTime,
            TelemetrySignal::SessionReplays if datasource == self.cfg.datasource_session_replays => {
                DayField::StartTime
            }
            TelemetrySignal::AuditTrail => DayField::OccurredAt,
            _ => DayField::Timestamp,
        }
    }

    async fn export_clickhouse_group(
        &self,
        org_id: String,
        datasource: String,
        group: Vec<(usize, &QueuedFrame)>,
        ack: &(dyn Fn(&[usize]) + Sync),
    ) -> Result<(), String> {
        let Some((_, first)) = group.first() else {
            return Ok(());
        };
        let (combined, unread) = self.combine_frames(&group, ack).await?;
        if combined.frames.is_empty() {
            return unread.map_or(Ok(()), Err);
        }
        let rows = combined.frames.iter().map(|frame| frame.rows).sum();
        let outcome = self
            .post_clickhouse(
                ClickHouseGroupMeta {
                    org_id: &org_id,
                    datasource: &datasource,
                    signal: first.signal,
                },
                combined.body,
                rows,
            )
            .await?;
        if outcome == ClickHouseExportOutcome::Dropped {
            // Direct ClickHouse ingest is fail-closed to the chosen destination:
            // after the retry budget, a ClickHouse-routed batch is metered and
            // intentionally dropped rather than replayed forever or sent to Tinybird.
            warn!(
                org_id,
                datasource,
                rows,
                "Advancing WAL cursor after terminal ClickHouse export drop"
            );
        }
        let sent: Vec<usize> = combined.frames.iter().map(|frame| frame.index).collect();
        ack(&sent);
        unread.map_or(Ok(()), Err)
    }

    /// One body from `group`'s payloads, spilled ones read back from the WAL, and the error
    /// of a read to retry, whose frames stay owed. A corrupt or missing frame never reads, so
    /// it is counted lost, acknowledged and left out.
    async fn combine_frames(
        &self,
        group: &[(usize, &QueuedFrame)],
        ack: &(dyn Fn(&[usize]) + Sync),
    ) -> Result<(CombinedFrames, Option<String>), String> {
        let on_disk_coords: Vec<(u64, u64, u64)> = group
            .iter()
            .filter(|(_, frame)| matches!(frame.payload, FramePayload::OnDisk))
            .map(|(_, frame)| (frame.segment, frame.start, frame.end))
            .collect();
        let mut reloaded = if on_disk_coords.is_empty() {
            Vec::new().into_iter()
        } else {
            self.wal
                .read_frame_payloads(self.lane, on_disk_coords)
                .await?
                .into_iter()
        };
        // One newline may be added per frame.
        let total_bytes: usize = group.iter().map(|(_, frame)| frame.payload_len() + 1).sum();
        let mut combined = CombinedFrames {
            body: Vec::with_capacity(total_bytes),
            frames: Vec::with_capacity(group.len()),
        };
        let mut unread = None;
        for (index, frame) in group {
            match &frame.payload {
                FramePayload::Inline(inline) => combined.body.extend_from_slice(&inline.bytes),
                FramePayload::OnDisk => {
                    let payload = reloaded.next().ok_or_else(|| {
                        format!(
                            "missing reloaded payload for WAL frame ({}, {})",
                            frame.segment, frame.start
                        )
                    })?;
                    let lost = match payload {
                        Ok(bytes) => {
                            combined.body.extend_from_slice(&bytes);
                            None
                        }
                        Err(FrameReloadError::Io(error)) => {
                            unread.get_or_insert(error);
                            continue;
                        }
                        Err(FrameReloadError::Corrupt(error)) => Some(("wal_corrupt", error)),
                        Err(FrameReloadError::Missing(error)) => Some(("wal_missing", error)),
                    };
                    if let Some((reason, error)) = lost {
                        metrics::org_data_loss_count(
                            &frame.org_id,
                            frame.signal.as_str(),
                            reason,
                            frame.row_count as u64,
                        );
                        error!(
                            shard = self.shard,
                            lane = self.lane,
                            org_id = %frame.org_id,
                            datasource = %frame.datasource,
                            rows = frame.row_count,
                            reason,
                            error = %error,
                            "Dropping a queued ingest WAL frame that can no longer be read"
                        );
                        ack(&[*index]);
                        continue;
                    }
                }
            }
            if !combined.body.ends_with(b"\n") {
                combined.body.push(b'\n');
            }
            combined.frames.push(CombinedFrame {
                index: *index,
                end: combined.body.len(),
                rows: frame.row_count,
            });
        }
        Ok((combined, unread))
    }

    async fn gzip_payload(&self, body: Vec<u8>) -> Result<Bytes, String> {
        #[cfg(not(test))]
        let _ = self;
        #[cfg(test)]
        if self.fail_gzip {
            return Err("injected gzip failure".to_owned());
        }
        gzip_blocking(body).await
    }

    /// Best-effort quarantine of an exhausted or audit-critical batch to the
    /// S3 WAL dead-letter prefix (`{prefix}/v1/dlq/{signal}/{lane_key}/{uuid}.ndjson`)
    /// before advancing the WAL cursor past it.
    async fn quarantine_to_dlq(
        &self,
        signal: TelemetrySignal,
        datasource: &str,
        org_id: &str,
        compressed: &Bytes,
        rows: usize,
        reason: &str,
    ) {
        let destination = self.destination.as_str();
        let signal_label = signal.as_str();
        let (Some(store), Some(lane_key)) = (
            self.wal.store.get().map(Arc::clone),
            self.wal
                .lanes
                .get(self.lane)
                .map(|lane| lane.lane_key.clone()),
        ) else {
            metrics::wal_dlq_outcome(signal_label, destination, "unconfigured", rows as u64);
            warn!(
                shard = self.shard,
                lane = self.lane,
                signal = signal_label,
                destination,
                datasource,
                org_id,
                rows,
                reason,
                "Dropping exhausted export batch permanently: no S3 WAL dead-letter store configured"
            );
            return;
        };
        let payload = match gunzip_blocking(compressed.clone()).await {
            Ok(payload) => payload,
            Err(error) => {
                metrics::wal_dlq_outcome(
                    signal_label,
                    destination,
                    "decompress_failed",
                    rows as u64,
                );
                error!(
                    shard = self.shard,
                    lane = self.lane,
                    signal = signal_label,
                    destination,
                    datasource,
                    org_id,
                    rows,
                    reason,
                    error = %error,
                    "Failed to decompress batch for S3 dead-letter quarantine"
                );
                return;
            }
        };
        match store
            .put_dead_letter(&lane_key, signal_label, datasource, org_id, payload)
            .await
        {
            Ok(()) => {
                metrics::wal_dlq_outcome(signal_label, destination, "quarantined", rows as u64);
            }
            Err(error) => {
                metrics::wal_dlq_outcome(signal_label, destination, "failed", rows as u64);
                error!(
                    shard = self.shard,
                    lane = self.lane,
                    signal = signal_label,
                    destination,
                    datasource,
                    org_id,
                    rows,
                    reason,
                    error = %error,
                    "Failed to quarantine exhausted export batch to S3 dead-letter store"
                );
            }
        }
    }

    #[hotpath::measure]
    #[expect(
        clippy::cognitive_complexity,
        clippy::too_many_lines,
        reason = "one export attempt plus the retry and error classification around it"
    )]
    async fn post_tinybird(
        &self,
        meta: TinybirdGroupMeta<'_>,
        body: Vec<u8>,
        rows: usize,
    ) -> Result<(), String> {
        let TinybirdGroupMeta {
            datasource,
            retention_days,
            signal,
            is_audit_trail,
            org_id,
        } = meta;
        // Credentials come from the lane's destination, so a lane that is not a
        // Tinybird lane has nowhere to post and is dropped rather than sent to
        // the wrong workspace. Unreachable in practice: only the Tinybird lane
        // worker calls this.
        let Some((endpoint, token, max_attempts)) = self.cfg.tinybird_target(self.destination)
        else {
            warn!(
                datasource,
                rows,
                destination = self.destination.as_str(),
                "Dropping Tinybird batch with no configured target"
            );
            return Ok(());
        };
        let destination = self.destination.as_str();
        let url = format!(
            "{}/v0/events?name={}",
            endpoint.trim_end_matches('/'),
            datasource
        );
        // `gzip_payload` consumes `body` on the blocking pool so compression stays off
        // Tokio async workers and the uncompressed buffer is freed before any retry loop.
        let compressed = self.gzip_payload(body).await?;
        let mut attempt = 0u32;
        // The real host, not a hardcoded one — self-hosted and local Tinybird
        // endpoints were previously all reported as `api.tinybird.co`, which
        // makes the span useless for telling environments apart.
        let server_address = host_of(&url);
        loop {
            let started = Instant::now();
            let span = export_client_span(
                "tinybird.export",
                "tinybird",
                datasource,
                attempt,
                rows,
                compressed.len(),
            );
            span.record("server.address", server_address.as_str());
            // Tinybird's events API is a warehouse append, so this span is a
            // database client span and needs the same db.* identity the
            // ClickHouse path emits (clickhouse_export_span above) — without
            // `db.system.name` the read path can't recognise it as a database
            // call, and the highest-volume export in the fleet stayed invisible
            // on the service map. There is no `db.namespace` to give: the
            // workspace is implicit in the bearer token and appears nowhere in
            // TinybirdConfig. Leaving it unset is correct rather than inventing
            // one — the namespace coalesce falls back to `server.address`, so
            // the node resolves to the actual Tinybird host.
            span.record("db.system.name", "tinybird");
            span.record("db.operation.name", "INSERT");
            span.record("db.collection.name", datasource);
            if let Some(retention_days) = retention_days {
                span.record("maple.ingest.retention_days", retention_days);
            }
            let span_handle = span.clone();
            let request = self
                .http
                .post(&url)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/x-ndjson")
                .header(reqwest::header::CONTENT_ENCODING, "gzip")
                .body(compressed.clone());
            let response = request.send().instrument(span).await;

            let last_status: String;
            let throttled: bool;
            match response {
                Ok(response) if response.status().is_success() => {
                    span_handle.record("http.response.status_code", response.status().as_u16());
                    span_handle.record("maple.ingest.outcome", "delivered");
                    metrics::tinybird_export_succeeded(
                        destination,
                        datasource,
                        retention_days,
                        started.elapsed().as_secs_f64(),
                        rows as u64,
                    );
                    return Ok(());
                }
                // 408 and 429 are the upstream asking us to slow down, not bad data:
                // they fall through to the retry arm, as on the ClickHouse path.
                Ok(response)
                    if response.status().is_client_error()
                        && !is_retryable_clickhouse_status(response.status().as_u16()) =>
                {
                    let status = response.status().as_u16();
                    let body = outbound::read_body_capped(response, MAX_ERROR_BODY_BYTES).await;
                    span_handle.record("http.response.status_code", status);
                    span_handle.record("maple.ingest.outcome", "dropped");
                    // Terminal: these rows are gone. Any other 4xx from Tinybird means
                    // we sent bad data, so this one is genuinely ours.
                    record_stage_error(&span_handle, "non_retryable", &body, true);
                    metrics::tinybird_export_dropped(
                        destination,
                        datasource,
                        retention_days,
                        &status.to_string(),
                        rows as u64,
                    );
                    if is_audit_trail {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "non_retryable",
                        )
                        .await;
                    }
                    warn!(datasource, status, body = %body, rows, "Dropping non-retryable Tinybird batch");
                    return Ok(());
                }
                Ok(response) => {
                    let status = response.status().as_u16();
                    last_status = status.to_string();
                    throttled = status == 408 || status == 429;
                    span_handle.record("http.response.status_code", status);
                    span_handle.record("maple.ingest.outcome", "retry");
                    span_handle.record(
                        "error.type",
                        if throttled {
                            "upstream_throttled"
                        } else {
                            "upstream_5xx"
                        },
                    );
                    metrics::tinybird_export_retry(destination, datasource, &last_status);
                    warn!(
                        datasource,
                        destination, status, attempt, "Retrying Tinybird batch"
                    );
                }
                Err(error) => {
                    last_status = "transport".to_owned();
                    throttled = false;
                    span_handle.record("maple.ingest.outcome", "retry");
                    span_handle.record("error.type", "transport");
                    span_handle.record("otel.status_description", error.to_string().as_str());
                    metrics::tinybird_export_retry(destination, datasource, &last_status);
                    warn!(datasource, destination, attempt, error = %error, "Retrying Tinybird batch after transport error");
                }
            }

            attempt = attempt.saturating_add(1);
            if attempt >= tinybird_attempt_budget_for_signal(max_attempts, throttled, is_audit_trail)
            {
                self.quarantine_to_dlq(
                    signal,
                    datasource,
                    org_id,
                    &compressed,
                    rows,
                    "retries_exhausted",
                )
                .await;
                span_handle.record("maple.ingest.outcome", "dropped");
                record_stage_error(
                    &span_handle,
                    "retries_exhausted",
                    &format!("{attempt} attempts, last status {last_status}"),
                    true,
                );
                metrics::tinybird_export_dropped(
                    destination,
                    datasource,
                    retention_days,
                    "retries_exhausted",
                    rows as u64,
                );
                error!(
                    datasource,
                    destination,
                    rows,
                    attempts = attempt,
                    last_status = %last_status,
                    "Dropping Tinybird batch after exhausting retry budget"
                );
                return Ok(());
            }
            backoff(attempt).await;
        }
    }

    #[hotpath::measure]
    #[expect(
        clippy::cognitive_complexity,
        clippy::too_many_lines,
        reason = "one export attempt plus the retry and error classification around it"
    )]
    async fn post_clickhouse(
        &self,
        meta: ClickHouseGroupMeta<'_>,
        body: Vec<u8>,
        rows: usize,
    ) -> Result<ClickHouseExportOutcome, String> {
        let ClickHouseGroupMeta {
            org_id,
            datasource,
            signal,
        } = meta;
        let Some(mapping) = clickhouse_insert_mappings::mapping_for(datasource) else {
            metrics::clickhouse_export_dropped(datasource, "mapping_missing", rows as u64);
            error!(
                datasource,
                rows, "Dropping ClickHouse batch because no insert mapping exists"
            );
            return Ok(ClickHouseExportOutcome::Dropped);
        };

        // `gzip_payload` consumes `body` on the blocking pool so compression stays off
        // Tokio async workers and the uncompressed buffer is freed before any retry loop.
        let compressed = self.gzip_payload(body).await?;
        let max_attempts = self.cfg.export_max_attempts;
        let mut attempt = 0u32;
        // Set on every retryable failure; only read when the retry budget is
        // exhausted (which can only happen after at least one failure).
        let mut last_status: String;

        let deferral_window = self
            .clickhouse_breakers
            .deferral_window(self.cfg.queue_max_age);
        let mut deferred_since: Option<Instant> = None;
        let mut waited_on_breaker = false;
        loop {
            // An open breaker first defers the batch (cursor held) for one short window,
            // so a blip is delivered without loss; past it the batch sheds, which bounds
            // how long co-sharded orgs on this lane wait behind a broken target.
            let now = Instant::now();
            let window_spent =
                deferred_since.is_some_and(|since| now.duration_since(since) >= deferral_window);
            // Every exit below that drops the permit unsettled releases a half-open probe.
            let permit = match self
                .clickhouse_breakers
                .admit(org_id, datasource, now, window_spent)
            {
                Admission::Attempt(permit) => permit,
                Admission::Shed => {
                    // A shed makes no HTTP call, but it discards customer data, so it
                    // still gets a span or the drop is invisible in traces.
                    let span =
                        clickhouse_export_span(org_id, datasource, attempt, rows, &compressed);
                    span.record("maple.ingest.outcome", "shed_circuit_open");
                    record_stage_error(&span, "circuit_open", "target circuit breaker open", true);
                    metrics::clickhouse_export_dropped(datasource, "circuit_open", rows as u64);
                    warn!(
                        org_id,
                        datasource,
                        rows,
                        attempt,
                        "Shedding ClickHouse batch: target circuit breaker open"
                    );
                    return Ok(ClickHouseExportOutcome::Dropped);
                }
                Admission::Defer => {
                    let since = *deferred_since.get_or_insert_with(|| {
                        // One span per deferred batch, left Unset: waiting is not a failure.
                        let span =
                            clickhouse_export_span(org_id, datasource, attempt, rows, &compressed);
                        span.record("maple.ingest.outcome", "deferred_circuit_open");
                        metrics::clickhouse_export_retry(datasource, "circuit_open");
                        warn!(
                            org_id,
                            datasource,
                            rows,
                            attempt,
                            "Deferring ClickHouse batch: target circuit breaker open"
                        );
                        now
                    });
                    waited_on_breaker = true;
                    let remaining = deferral_window.saturating_sub(now.duration_since(since));
                    sleep(self.clickhouse_breakers.poll_interval().min(remaining)).await;
                    continue;
                }
            };
            // Backoff is taken here (before the attempt) so that when the breaker
            // trips mid-batch the shed-check above can wait without first sleeping
            // out the previous failure's backoff; a breaker wait replaces it.
            // A probe already waited out a cooldown; backing off too could outlast
            // its claim and let another worker supersede it.
            let waited = std::mem::take(&mut waited_on_breaker) || permit.probe.is_some();
            if attempt > 0 && !waited {
                backoff(attempt).await;
            }

            // Created before target resolution so `postgres.query` from the
            // resolver nests under it and a resolution stall is attributable.
            let span = clickhouse_export_span(org_id, datasource, attempt, rows, &compressed);

            let started = Instant::now();
            let target = match self
                .resolve_clickhouse_target(org_id)
                .instrument(span.clone())
                .await
            {
                Ok(Some(target)) => target,
                Ok(None) => {
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "target_unavailable");
                    metrics::clickhouse_export_retry(datasource, "target_unavailable");
                    warn!(
                        org_id,
                        datasource,
                        attempt,
                        "Retrying ClickHouse batch because no ready target resolved"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    attempt = attempt.saturating_add(1);
                    if attempt >= max_attempts {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "target_unavailable_exhausted",
                        )
                        .await;
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(
                            &span,
                            "target_unavailable_exhausted",
                            "no ready ClickHouse target resolved",
                            true,
                        );
                        metrics::clickhouse_export_dropped(
                            datasource,
                            "target_unavailable_exhausted",
                            rows as u64,
                        );
                        error!(
                            org_id,
                            datasource,
                            rows,
                            attempts = attempt,
                            "Dropping ClickHouse batch after target resolution stayed unavailable"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    continue;
                }
                Err(error) => {
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "target_error");
                    span.record("otel.status_description", error.as_str());
                    metrics::clickhouse_export_retry(datasource, "target_error");
                    warn!(
                        org_id,
                        datasource,
                        attempt,
                        error = %error,
                        "Retrying ClickHouse batch after target resolution error"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    attempt = attempt.saturating_add(1);
                    if attempt >= max_attempts {
                        self.quarantine_to_dlq(
                            signal,
                            datasource,
                            org_id,
                            &compressed,
                            rows,
                            "target_error_exhausted",
                        )
                        .await;
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(&span, "target_error_exhausted", &error, true);
                        metrics::clickhouse_export_dropped(
                            datasource,
                            "target_error_exhausted",
                            rows as u64,
                        );
                        error!(
                            org_id,
                            datasource,
                            rows,
                            attempts = attempt,
                            error = %error,
                            "Dropping ClickHouse batch after target resolution errors"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    continue;
                }
            };
            let target_host = host_of(&target.endpoint);
            span.record("server.address", target_host.as_str());
            span.record("db.namespace", target.database.as_str());

            let sql = build_clickhouse_insert_sql(mapping, org_id);
            let request_url = match validate_and_build_clickhouse_url(
                &target,
                &sql,
                self.cfg.clickhouse_allow_private_endpoints,
            ) {
                Ok(url) => url,
                Err(error) => {
                    let reason = error.reason();
                    let detail = error.message();
                    permit.fail_config(Instant::now());
                    span.record("maple.ingest.outcome", "dropped");
                    record_stage_error(&span, reason, detail, true);
                    metrics::clickhouse_export_dropped(datasource, reason, rows as u64);
                    error!(
                        org_id,
                        datasource,
                        host = %target_host,
                        reason,
                        detail,
                        rows,
                        "Dropping ClickHouse batch due to invalid or disallowed endpoint URL"
                    );
                    return Ok(ClickHouseExportOutcome::Dropped);
                }
            };
            let mut request = self
                .clickhouse_http
                .post(request_url)
                .timeout(self.cfg.clickhouse_export_timeout)
                .header("X-ClickHouse-User", target.user.as_str())
                .header("X-ClickHouse-Database", target.database.as_str())
                .header(reqwest::header::CONTENT_TYPE, "application/x-ndjson")
                .header(reqwest::header::CONTENT_ENCODING, "gzip")
                .body(compressed.clone());
            if !target.password.is_empty() {
                request = request.header("X-ClickHouse-Key", target.password.as_str());
            }

            let response = request.send().instrument(span.clone()).await;
            match response {
                Ok(response) if response.status().is_success() => {
                    span.record("http.response.status_code", response.status().as_u16());
                    span.record("maple.ingest.outcome", "delivered");
                    let bucket = status_bucket(response.status().as_u16());
                    metrics::clickhouse_export_succeeded(
                        datasource,
                        bucket,
                        started.elapsed().as_secs_f64(),
                        rows as u64,
                    );
                    permit.succeed();
                    return Ok(ClickHouseExportOutcome::Delivered);
                }
                Ok(response) => {
                    let status = response.status();
                    let status_code = status.as_u16();
                    let bucket = status_bucket(status_code);
                    let response_location = response
                        .headers()
                        .get(reqwest::header::LOCATION)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or("")
                        .to_owned();
                    let body = outbound::read_body_capped(response, MAX_ERROR_BODY_BYTES).await;
                    span.record("http.response.status_code", status_code);
                    if status.is_redirection() {
                        // The client refuses to follow these, so a redirect is a
                        // drop either way — named separately because it is the
                        // signature of a target trying to bounce the export
                        // somewhere it could not have configured directly, and
                        // "non_retryable 4xx" would bury that.
                        permit.fail_config(Instant::now());
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(&span, "redirect_refused", &body, true);
                        metrics::clickhouse_export_dropped(
                            datasource,
                            "redirect_refused",
                            rows as u64,
                        );
                        warn!(
                            org_id,
                            datasource,
                            status = status_code,
                            location = %response_location,
                            rows,
                            "Dropping ClickHouse batch: target answered with a redirect"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    if !is_retryable_clickhouse_status(status_code) {
                        // Track persistent 4xx config faults so a misconfigured
                        // tenant enters fast-shed cooldown instead of stalling
                        // co-sharded tenants forever.
                        permit.fail_config(Instant::now());
                        span.record("maple.ingest.outcome", "dropped");
                        record_stage_error(&span, "non_retryable", &body, true);
                        metrics::clickhouse_export_dropped(datasource, bucket, rows as u64);
                        warn!(
                            org_id,
                            datasource,
                            status = status_code,
                            body = %body,
                            rows,
                            "Dropping non-retryable ClickHouse batch"
                        );
                        return Ok(ClickHouseExportOutcome::Dropped);
                    }
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "upstream_5xx");
                    span.record("otel.status_description", body.as_str());
                    metrics::clickhouse_export_retry(datasource, bucket);
                    warn!(
                        org_id,
                        datasource,
                        status = status_code,
                        attempt,
                        body = %body,
                        "Retrying ClickHouse batch"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    last_status = bucket.to_owned();
                }
                Err(error) if outbound::is_blocked_address(&error) => {
                    // A name that resolves inward is a config fault no retry clears.
                    permit.fail_config(Instant::now());
                    span.record("maple.ingest.outcome", "dropped");
                    record_stage_error(&span, "blocked_address", &error.to_string(), true);
                    metrics::clickhouse_export_dropped(datasource, "blocked_address", rows as u64);
                    error!(
                        org_id,
                        datasource,
                        rows,
                        error = %error,
                        "Dropping ClickHouse batch because the endpoint resolves to a non-public address"
                    );
                    return Ok(ClickHouseExportOutcome::Dropped);
                }
                Err(error) => {
                    span.record("maple.ingest.outcome", "retry");
                    span.record("error.type", "transport");
                    span.record("otel.status_description", error.to_string().as_str());
                    metrics::clickhouse_export_retry(datasource, "transport");
                    warn!(
                        org_id,
                        datasource,
                        attempt,
                        error = %error,
                        "Retrying ClickHouse batch after transport error"
                    );
                    permit.fail_with_deferral(Instant::now(), deferred_since.is_some());
                    last_status = "transport".to_owned();
                }
            }

            attempt = attempt.saturating_add(1);
            if attempt >= max_attempts {
                self.quarantine_to_dlq(
                    signal,
                    datasource,
                    org_id,
                    &compressed,
                    rows,
                    "retries_exhausted",
                )
                .await;
                span.record("maple.ingest.outcome", "dropped");
                record_stage_error(
                    &span,
                    "retries_exhausted",
                    &format!("{attempt} attempts, last status {last_status}"),
                    true,
                );
                metrics::clickhouse_export_dropped(datasource, "retries_exhausted", rows as u64);
                error!(
                    org_id,
                    datasource,
                    rows,
                    attempts = attempt,
                    last_status = %last_status,
                    "Dropping ClickHouse batch after exhausting retry budget"
                );
                return Ok(ClickHouseExportOutcome::Dropped);
            }
            // backoff happens at the loop top, gated by the breaker shed-check.
        }
    }

    async fn resolve_clickhouse_target(
        &self,
        org_id: &str,
    ) -> Result<Option<ClickHouseTarget>, String> {
        let Some(provider) = &self.clickhouse_targets else {
            return Ok(None);
        };
        provider.resolve_clickhouse_target(org_id).await
    }
}

/// Days one Tinybird insert may touch: the Events API refuses an insert over 30
/// partitions, and a table has one per day and retention period.
pub(super) const MAX_INSERT_DAYS: usize = 30;

/// One export group's rows as one NDJSON body, and where each of its frames ends in it.
pub(super) struct CombinedFrames {
    pub(super) body: Vec<u8>,
    pub(super) frames: Vec<CombinedFrame>,
}

pub(super) struct CombinedFrame {
    /// Position in the export batch.
    pub(super) index: usize,
    pub(super) end: usize,
    pub(super) rows: usize,
}

pub(super) struct DayInsert {
    pub(super) body: Vec<u8>,
    pub(super) rows: usize,
    /// Batch positions wholly sent once this insert is.
    pub(super) completes: Vec<usize>,
    /// The frame and which of its inserts this is, for a frame with too many days for one.
    /// A frame always splits the same way, so a resumed pass can skip the parts it sent.
    pub(super) part: Option<(usize, usize)>,
}

/// Splits a group into inserts of at most `MAX_INSERT_DAYS` days each, on frame bounds
/// except for a frame that alone holds more.
pub(super) fn split_by_day(combined: CombinedFrames, field: DayField) -> Vec<DayInsert> {
    let CombinedFrames { body, frames } = combined;
    let mut start = 0usize;
    let frame_days: Vec<BTreeSet<RowDay>> = frames
        .iter()
        .map(|frame| {
            let bytes = &body[start..frame.end];
            start = frame.end;
            bytes
                .split_inclusive(|byte| *byte == b'\n')
                .map(|row| row_day(row, field))
                .collect()
        })
        .collect();
    let all_days: BTreeSet<&RowDay> = frame_days.iter().flatten().collect();
    if all_days.len() <= MAX_INSERT_DAYS {
        if frames.is_empty() {
            return Vec::new();
        }
        return vec![DayInsert {
            rows: frames.iter().map(|frame| frame.rows).sum(),
            completes: frames.iter().map(|frame| frame.index).collect(),
            body,
            part: None,
        }];
    }

    let mut inserts: Vec<DayInsert> = Vec::new();
    let mut open_days: BTreeSet<&RowDay> = BTreeSet::new();
    let mut start = 0usize;
    for (frame, days) in frames.iter().zip(&frame_days) {
        let bytes = &body[start..frame.end];
        start = frame.end;
        if days.len() > MAX_INSERT_DAYS {
            let mut parts: Vec<DayInsert> = (0..days.len().div_ceil(MAX_INSERT_DAYS))
                .map(|part| DayInsert {
                    body: Vec::new(),
                    rows: 0,
                    completes: Vec::new(),
                    part: Some((frame.index, part)),
                })
                .collect();
            let ranks: BTreeMap<&RowDay, usize> =
                days.iter().enumerate().map(|(rank, day)| (day, rank)).collect();
            for row in bytes.split_inclusive(|byte| *byte == b'\n') {
                let part = &mut parts[ranks[&row_day(row, field)] / MAX_INSERT_DAYS];
                part.body.extend_from_slice(row);
                part.rows += 1;
            }
            if let Some(last) = parts.last_mut() {
                last.completes.push(frame.index);
            }
            inserts.append(&mut parts);
            open_days.clear();
            continue;
        }
        let fits = open_days.union(&days.iter().collect()).count() <= MAX_INSERT_DAYS;
        match inserts.last_mut().filter(|insert| fits && insert.part.is_none()) {
            Some(insert) => {
                insert.body.extend_from_slice(bytes);
                insert.rows += frame.rows;
                insert.completes.push(frame.index);
            }
            None => {
                open_days.clear();
                inserts.push(DayInsert {
                    body: bytes.to_vec(),
                    rows: frame.rows,
                    completes: vec![frame.index],
                    part: None,
                });
            }
        }
        open_days.extend(days);
    }
    inserts
}

const fn is_batch_full(cfg: &TinybirdConfig, rows: usize, bytes: usize) -> bool {
    rows >= cfg.batch_max_rows || bytes >= cfg.batch_max_bytes
}

async fn gzip_blocking(body: Vec<u8>) -> Result<Bytes, String> {
    tokio::task::spawn_blocking(move || gzip(&body).map(Bytes::from))
        .await
        .map_err(|error| format!("join gzip batch: {error}"))?
}

fn gunzip(compressed: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = flate2::read::GzDecoder::new(compressed);
    let mut out = Vec::new();
    decoder
        .read_to_end(&mut out)
        .map_err(|error| format!("gunzip batch for dead-letter store: {error}"))?;
    Ok(out)
}

async fn gunzip_blocking(compressed: Bytes) -> Result<Vec<u8>, String> {
    tokio::task::spawn_blocking(move || gunzip(&compressed))
        .await
        .map_err(|error| format!("join gunzip batch: {error}"))?
}

fn status_bucket(status: u16) -> &'static str {
    match status {
        200..=299 => "2xx",
        400..=499 => "4xx",
        500..=599 => "5xx",
        _ => "other",
    }
}

fn is_retryable_clickhouse_status(status: u16) -> bool {
    status == 408 || status == 429 || status >= 500
}

/// Attempts a throttled (408/429) Tinybird batch gets, about 7 seconds of
/// backoff. Tinybird can throttle one datasource, and a lane exports one batch
/// at a time, so a full retry budget here would hold every other datasource on
/// the lane behind it until their frames aged out.
pub(super) const TINYBIRD_THROTTLE_MAX_ATTEMPTS: u32 = 5;

pub(super) fn tinybird_attempt_budget(max_attempts: u32, throttled: bool) -> u32 {
    if throttled {
        max_attempts.min(TINYBIRD_THROTTLE_MAX_ATTEMPTS)
    } else {
        max_attempts
    }
}

/// Retry budget for one Tinybird export group. Regular telemetry caps throttled
/// (408/429) attempts at `TINYBIRD_THROTTLE_MAX_ATTEMPTS`, while `AuditTrail`
/// keeps the full `max_attempts` budget (matching its `is_stale` exemption)
/// before quarantining to the S3 dead-letter store.
pub(super) fn tinybird_attempt_budget_for_signal(
    max_attempts: u32,
    throttled: bool,
    is_audit_trail: bool,
) -> u32 {
    if is_audit_trail {
        max_attempts
    } else {
        tinybird_attempt_budget(max_attempts, throttled)
    }
}

pub(super) fn backoff_duration(attempt: u32) -> Duration {
    let base_ms = 250u64
        .saturating_mul(2u64.saturating_pow(attempt.min(6)))
        .min(30_000);
    // Equal jitter in [base/2, base] spreads retries across lanes and pods
    // without exceeding the deterministic ceiling.
    let half = base_ms / 2;
    let rand = u64::try_from(uuid::Uuid::new_v4().as_u128() & u128::from(u64::MAX))
        .unwrap_or_default();
    let jitter = if half == 0 { 0 } else { rand % (half + 1) };
    Duration::from_millis(half + jitter)
}

async fn backoff(attempt: u32) {
    sleep(backoff_duration(attempt)).await;
}

pub(super) fn build_clickhouse_insert_sql(mapping: &InsertMapping, org_id: &str) -> String {
    let org_literal = format!("'{}'", escape_clickhouse_sql_literal(org_id));
    let selects = mapping
        .selects
        .iter()
        .map(|select| {
            if *select == clickhouse_insert_mappings::ORG_PLACEHOLDER {
                org_literal.clone()
            } else {
                (*select).to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "INSERT INTO {} ({}) SELECT {} FROM input('{}') FORMAT JSONEachRow",
        mapping.table,
        mapping.columns.join(", "),
        selects,
        escape_clickhouse_sql_literal(mapping.input_schema)
    )
}

fn escape_clickhouse_sql_literal(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

#[hotpath::measure]
fn gzip(body: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(body)
        .map_err(|error| format!("gzip Tinybird body: {error}"))?;
    encoder
        .finish()
        .map_err(|error| format!("finish gzip Tinybird body: {error}"))
}
