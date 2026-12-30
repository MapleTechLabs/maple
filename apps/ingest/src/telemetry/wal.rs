use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::metrics;
use crate::wal_store::{
    ClaimRelease, OrphanedSegment, OwnerClaim, PutSegmentError, SegmentFence, WalSegmentStore,
};
use bytes::Bytes;
use chrono::Utc;
use crc32fast::Hasher as Crc32;
use futures_util::StreamExt as _;
use opentelemetry::trace::SpanContext;
use tokio::sync::{mpsc, watch};
use tokio::time::sleep;
use tracing::{error, info, warn};

use super::encode::replayed_stamp;
use super::export::OrgBytesReservation;
use super::{
    lane_index, EncodedFrame, ExportDestination, ExportQueuePayloadBudget, FramePayload,
    PipelineError, QueuedFrame, TelemetrySignal, TinybirdConfig, LANES_PER_SHARD,
};

/// Size at which the active segment is sealed and a new one opened.
///
/// Small enough that a sealed segment is a cheap object to ship and to delete,
/// and that a corrupt one costs little; large enough that sealing (an `open` and
/// a directory fsync) stays far off the per-append path. A production lane is a
/// gibibyte, so this is ~128 segments per full lane.
pub const WAL_SEGMENT_MAX_BYTES: u64 = 8 * 1024 * 1024;

const WAL_MAGIC: &[u8; 4] = b"MTW1";
const WAL_V1_HEADER_LEN: usize = 20;
const WAL_V2_HEADER_LEN: usize = 22;
pub(super) const WAL_V3_HEADER_LEN: usize = 23;
/// Most a frame read reserves before any payload byte arrives. The declared
/// length is unverified until the checksum, so a corrupt one must not size it.
const WAL_PAYLOAD_PREALLOC_MAX: usize = 1024 * 1024;

pub(super) struct ShardedWal {
    /// One segment directory per lane (`shard × destination`), indexed by
    /// `lane_index`.
    pub(super) lanes: Vec<Arc<WalLane>>,
    /// The durability tier, when one is configured. Set once during startup,
    /// before any traffic is accepted.
    pub(super) store: OnceLock<Arc<WalSegmentStore>>,
    /// Shutdown signal observed by export and shipper workers before S3
    /// flush/retire.
    pub(super) shutdown: watch::Sender<bool>,
    /// Spawned segment shipper tasks, joined on shutdown before S3 retirement.
    pub(super) shipper_handles: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

/// Shipper tasks. Lanes are assigned `lane % SEGMENT_SHIPPER_WORKERS`, so one
/// lane's events stay ordered — a segment can never be deleted from the bucket
/// by an event that overtakes its own upload — while different lanes still ship
/// concurrently.
const SEGMENT_SHIPPER_WORKERS: usize = 4;

/// Events one shipper task will hold before it starts dropping them. Generous:
/// the alternative to a drop is stalling an append on S3.
const SEGMENT_SHIPPER_QUEUE: usize = 1024;

/// One lane's log: a directory of sealed segments plus the single segment
/// appends currently land in.
///
/// Appends and exports touch disjoint segments, so they take different locks
/// and an export can never stall a commit. That is the point of the layout: the
/// file-per-lane WAL it replaces reclaimed space by rewriting the lane's tail
/// *while holding the append mutex*, which is what made `wal_commit` p95 swing
/// between 145ms and 998ms against a flat 3ms p50.
pub(super) struct WalLane {
    shard: usize,
    destination: ExportDestination,
    /// This lane's index, and the `shard-NNN-<destination>` name its segments
    /// are stored under — the object key has to survive the task that wrote it,
    /// so it cannot be a process-local index.
    index: usize,
    pub(super) lane_key: String,
    pub(super) dir: PathBuf,
    cursor_path: PathBuf,
    pub(super) max_bytes: u64,
    /// Size at which the active segment is sealed.
    segment_max_bytes: u64,
    /// Segment the appender is writing to. Stored with `Release` under
    /// `append`, so a thread that reads a newer sequence with `Acquire` also
    /// sees the sealed segment at its final length.
    pub(super) active_seq: AtomicU64,
    /// Bytes held by every segment on disk, the exported prefix included. Drives
    /// the lane cap and the `wal_shard_bytes` gauge.
    pub(super) live_bytes: AtomicU64,
    /// Bytes requests have reserved for frames not yet appended (`PlanGrant`); the
    /// cap counts them so a planned request is never refused part way through.
    reserved_bytes: AtomicU64,
    /// Cumulative bytes handed to export and marked exported since this lane
    /// was opened. Their difference is the backlog, and it stays exact across
    /// rotation and deletion, which nothing derived from file sizes does.
    committed_bytes: AtomicU64,
    exported_bytes: AtomicU64,
    append: Mutex<LaneAppend>,
    /// Signalled whenever a sync finishes, so waiters re-check their batch.
    synced: Condvar,
    pub(super) export: Mutex<LaneExport>,
    /// Set once, if a durability tier is configured, before any traffic is
    /// accepted. Segments are announced to it as they seal and as they are
    /// unlinked.
    shipper: OnceLock<mpsc::Sender<SegmentEvent>>,
    /// Makes written bytes durable. `File::sync_data` outside the WAL benchmark,
    /// which injects a device with a fixed fsync latency.
    sync: WalSync,
    /// Segments holding a partial write that could not be cut off, by sequence: where
    /// their frames end. A cursor there has consumed the segment, stray bytes and all.
    torn_ends: Mutex<BTreeMap<u64, u64>>,
    /// Length of every sealed segment not yet reclaimed. A file lost from disk has none to
    /// read, and a zero there would pass frames still owed.
    sealed_lens: Mutex<BTreeMap<u64, u64>>,
    /// Non-zero: the next frame write stops after this many bytes and fails, as
    /// a full or failing disk would.
    #[cfg(test)]
    pub(super) torn_write_after: AtomicU64,
    /// Set: discarding a partial write fails too.
    #[cfg(test)]
    pub(super) fail_truncate: AtomicBool,
}

/// How a lane makes its written bytes durable.
#[doc(hidden)]
pub type WalSync = Arc<dyn Fn(&File) -> std::io::Result<()> + Send + Sync>;

pub(super) fn sync_data_wal() -> WalSync {
    Arc::new(File::sync_data)
}

/// Cleared when the append's caller is dropped, so an append that has not
/// written to disk yet can abort before touching the segment file.
pub(super) struct WaitingCaller(Arc<AtomicBool>);

impl WaitingCaller {
    pub(super) fn new() -> (Self, Arc<AtomicBool>) {
        let waiting = Arc::new(AtomicBool::new(true));
        (Self(Arc::clone(&waiting)), waiting)
    }
}

impl Drop for WaitingCaller {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// What `reserve_frames` reserves: `frames` frames on `routing_key`'s lane holding
/// `row_bytes` of rows, each headed by a datasource name of at most
/// `longest_datasource` bytes.
#[derive(Clone, Copy)]
pub(super) struct PlanReserve {
    pub(super) routing_key: u64,
    pub(super) frames: usize,
    pub(super) row_bytes: u64,
    pub(super) longest_datasource: usize,
}

/// What a request reserved for its whole plan before its first piece: the org's
/// queue bytes, room under its WAL lane's cap and a channel slot per frame. Its
/// pieces draw on it, and dropping it returns what they did not use.
pub(super) struct PlanGrant {
    pub(super) lane: usize,
    pub(super) org: OrgBytesReservation,
    pub(super) wal_lane: Arc<WalLane>,
    pub(super) wal_bytes: u64,
    pub(super) permits: Vec<mpsc::OwnedPermit<QueuedFrame>>,
    /// Frames of the plan already durable, shared with its `PieceProgress`.
    pub(super) frames_written: Arc<AtomicUsize>,
}

impl PlanGrant {
    /// Moves one frame's lane room (when the plan still holds it) into a hold that
    /// lives as long as the frame's append, wherever that ends.
    pub(super) fn hold_frame(&mut self, bytes: u64) -> FrameHold {
        let wal_bytes = if self.wal_bytes >= bytes { bytes } else { 0 };
        self.wal_bytes -= wal_bytes;
        FrameHold {
            frames_written: Arc::clone(&self.frames_written),
            wal_lane: Arc::clone(&self.wal_lane),
            wal_bytes,
        }
    }
}

/// A planned frame's share of its grant, carried by the frame's delivery: it counts
/// the frame when delivered and returns its lane room once the append is done.
pub(super) struct FrameHold {
    frames_written: Arc<AtomicUsize>,
    wal_lane: Arc<WalLane>,
    pub(super) wal_bytes: u64,
}

impl Drop for FrameHold {
    fn drop(&mut self) {
        self.wal_lane.release_reserved(self.wal_bytes);
    }
}

impl Drop for PlanGrant {
    fn drop(&mut self) {
        self.wal_lane.release_reserved(self.wal_bytes);
    }
}

/// A planned request that failed, and how much of it was already durable and will
/// be exported. Any frame written means a resend stores that part again.
#[derive(Debug)]
pub struct PlannedFailure {
    pub error: PipelineError,
    pub pieces_written: usize,
    /// Frames written, counting those of a piece that failed part way.
    pub frames_written: usize,
}

impl PlannedFailure {
    pub const fn stored_any(&self) -> bool {
        self.frames_written > 0
    }
}

impl std::fmt::Display for PlannedFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} ({} pieces, {} frames written)",
            self.error, self.pieces_written, self.frames_written
        )
    }
}

impl std::error::Error for PlannedFailure {}

/// Counts a request that stops after any of its frames were written, including
/// one dropped mid-way (a request timeout or a closed connection).
pub(super) struct PieceProgress {
    signal: &'static str,
    pieces: usize,
    pub(super) written: usize,
    frames: Arc<AtomicUsize>,
    done: bool,
}

impl PieceProgress {
    pub(super) const fn new(signal: &'static str, pieces: usize, frames: Arc<AtomicUsize>) -> Self {
        Self {
            signal,
            pieces,
            written: 0,
            frames,
            done: false,
        }
    }

    fn frames_written(&self) -> usize {
        self.frames.load(Ordering::Relaxed)
    }

    pub(super) fn failed(&mut self, error: PipelineError) -> PlannedFailure {
        self.done = true;
        let frames_written = self.frames_written();
        if frames_written > 0 {
            self.record(error.kind());
        }
        PlannedFailure {
            error,
            pieces_written: self.written,
            frames_written,
        }
    }

    pub(super) fn finished(&mut self) {
        self.done = true;
    }

    fn record(&self, reason: &str) {
        warn!(
            signal = self.signal,
            pieces = self.pieces,
            pieces_written = self.written,
            frames_written = self.frames_written(),
            reason,
            "Request stopped after part of it was written"
        );
        tracing::Span::current().record("maple.ingest.row_pieces_written", self.written);
        metrics::partial_write(self.signal, reason);
    }
}

impl Drop for PieceProgress {
    fn drop(&mut self) {
        if !self.done && self.frames_written() > 0 {
            self.record("cancelled");
        }
    }
}

/// Hands a durable frame to its lane's export channel, committing its org
/// reservation. Dropped unrun, the reservation releases instead.
pub(super) fn queued_delivery(
    frame: EncodedFrame,
    shard: usize,
    permit: mpsc::OwnedPermit<QueuedFrame>,
    reservation: OrgBytesReservation,
    source_span: Option<SpanContext>,
    hold: Option<FrameHold>,
    payload_budget: Arc<ExportQueuePayloadBudget>,
) -> Delivery {
    Box::new(move |segment, start, end| {
        if let Some(hold) = &hold {
            hold.frames_written.fetch_add(1, Ordering::Relaxed);
        }
        let queued_bytes = reservation.bytes;
        reservation.commit();
        let payload = FramePayload::from_bytes(frame.payload, Some(&payload_budget));
        permit.send(QueuedFrame {
            shard,
            segment,
            start,
            end,
            org_id: frame.org_id,
            queued_bytes,
            signal: frame.signal,
            destination: frame.destination,
            datasource: frame.datasource,
            retention_days: frame.retention_days,
            row_count: frame.row_count,
            payload,
            source_span,
            enqueued_at: Instant::now(),
        });
    })
}

/// A segment's lifecycle as the object-store shipper sees it. Events for one
/// lane are processed in order, so a segment is never deleted from the bucket
/// before the upload that put it there.
#[derive(Clone, Copy, Debug)]
pub(super) enum SegmentEvent {
    /// Sealed and final. Shipped unless the exporter gets there first.
    Sealed { lane: usize, seq: u64 },
    /// Exported and unlinked locally; the object is now dead weight.
    Exported { lane: usize, seq: u64 },
}

struct LaneAppend {
    seq: u64,
    /// Shared so a batch leader can fsync it with the lane lock released.
    file: Arc<File>,
    /// Bytes written to `file`. The handle is append-only and nothing else
    /// writes it, so this is the offset every frame in it is addressed by.
    len: u64,
    /// Furthest byte offset in `file` known to be durable via fsync.
    synced_len: u64,
    /// Set when a failed truncation left stray bytes on disk so the segment
    /// rotates on the next opportunity without inflating physical `len`.
    force_seal: bool,
    /// A sync is in flight. Appends that land meanwhile join `open`.
    syncing: bool,
    /// Frames written since the in-flight sync started, waiting for the next.
    open: Option<SyncBatch>,
}

/// Runs once its frame is durable, with the position it landed at.
pub(super) type Delivery = Box<dyn FnOnce(u64, u64, u64) + Send>;

/// Frames that share one sync. Every appender in it holds `outcome` and waits
/// until the leader that synced them sets it to the batch's frame count.
#[derive(Default)]
struct SyncBatch {
    outcome: Arc<OnceLock<Result<u64, String>>>,
    /// In write order. Run under the lane lock after the sync, so frames reach
    /// the export channel in the order they sit in the segment.
    deliveries: Vec<Box<dyn FnOnce() + Send>>,
    frames: u64,
    bytes: u64,
    /// End byte offset of the last frame in this batch.
    end_offset: u64,
}

/// What a durable append waited on. Where it landed goes to its `Delivery`.
pub(super) struct Appended {
    /// Frames made durable by the same sync as this one.
    pub(super) batch_frames: u64,
    pub(super) lock_wait: Duration,
    pub(super) sync_wait: Duration,
}

type AppendGuard<'a> = std::sync::MutexGuard<'a, LaneAppend>;

pub(super) struct LaneExport {
    /// Oldest segment still on disk. Sequences are contiguous, so this and the
    /// cursor are the whole delete list.
    next_delete: u64,
    cursor: SegmentCursor,
}

/// How far the exporter has drained a lane: a byte offset inside one segment.
/// Ordered by `(seq, offset)`, which is the order frames leave the lane in.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub(super) struct SegmentCursor {
    pub(super) seq: u64,
    pub(super) offset: u64,
}

pub(super) fn segment_path(dir: &Path, seq: u64) -> PathBuf {
    dir.join(format!("{seq:012}.seg"))
}

/// Sequence numbers of the segments in `dir`, ascending. Anything that is not a
/// segment file is ignored — the lane's cursor lives in the same directory.
pub(super) fn list_segments(dir: &Path) -> Result<Vec<u64>, String> {
    let entries = std::fs::read_dir(dir)
        .map_err(|error| format!("read WAL lane {}: {error}", dir.display()))?;
    let mut seqs = Vec::new();
    for entry in entries {
        let path = entry
            .map_err(|error| format!("read WAL lane entry: {error}"))?
            .path();
        let seq = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".seg"))
            .and_then(|seq| seq.parse::<u64>().ok());
        if let Some(seq) = seq {
            seqs.push(seq);
        }
    }
    seqs.sort_unstable();
    Ok(seqs)
}

pub(super) fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map_or(0, |meta| meta.len())
}

fn open_segment(dir: &Path, seq: u64) -> Result<File, String> {
    let path = segment_path(dir, seq);
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(&path)
        .map_err(|error| format!("open WAL segment {}: {error}", path.display()))?;
    // Without this the directory entry can be lost across a power failure while
    // the frames inside it are durable, which reads back as a truncated lane.
    if let Err(error) = File::open(dir).and_then(|handle| handle.sync_all()) {
        warn!(dir = %dir.display(), %error, "Failed to fsync WAL lane directory after opening a segment");
    }
    Ok(file)
}

impl WalLane {
    pub(super) fn open(
        shard: usize,
        destination: ExportDestination,
        queue_dir: &Path,
        segment_max_bytes: u64,
        max_bytes: u64,
        sync: WalSync,
    ) -> Result<Self, String> {
        let lane_key = format!("shard-{shard:03}-{}", destination.as_str());
        let dir = queue_dir.join(&lane_key);
        std::fs::create_dir_all(&dir)
            .map_err(|error| format!("create ingest WAL lane {}: {error}", dir.display()))?;
        let cursor_path = dir.join("lane.cursor");
        let mut cursor = read_cursor(&cursor_path);

        // Lengths are read once and fallibly: one taken for zero would delete frames still owed.
        let mut sealed_lens = BTreeMap::new();
        for seq in list_segments(&dir)? {
            let path = segment_path(&dir, seq);
            let len = std::fs::metadata(&path)
                .map_err(|error| format!("stat WAL segment {}: {error}", path.display()))?
                .len();
            // Segments below the cursor are fully exported, and an empty one is
            // the segment a previous boot opened and never wrote to. Both are
            // removed here rather than left to accumulate: a crash between the
            // cursor write and the delete is expected, not exceptional.
            if seq < cursor.seq || len == 0 {
                drop(std::fs::remove_file(&path));
                continue;
            }
            sealed_lens.insert(seq, len);
        }
        let oldest = sealed_lens.keys().next().copied();
        let newest = sealed_lens.keys().next_back().copied();
        // A cursor that names a segment which is no longer on disk (its file was
        // lost, or the cursor file was) resumes at the oldest segment that
        // survived: replaying an exported frame is at-least-once, which the
        // export path already tolerates, while skipping one is silent loss.
        if oldest != Some(cursor.seq) {
            cursor = SegmentCursor {
                seq: oldest.unwrap_or(cursor.seq),
                offset: 0,
            };
        }

        // Always start a fresh segment rather than re-opening the newest one:
        // it keeps "sealed" meaning "will never grow again", which is what lets
        // a sealed segment be shipped or deleted without coordinating with the
        // appender.
        let next_seq = newest.map_or(cursor.seq, |last| last + 1);
        let file = open_segment(&dir, next_seq)?;
        let on_disk: u64 = sealed_lens.values().sum();

        Ok(Self {
            shard,
            destination,
            index: lane_index(shard, destination),
            lane_key,
            dir,
            cursor_path,
            max_bytes,
            segment_max_bytes,
            active_seq: AtomicU64::new(next_seq),
            live_bytes: AtomicU64::new(on_disk),
            reserved_bytes: AtomicU64::new(0),
            // Whatever survived the last boot is backlog this lane still owes.
            committed_bytes: AtomicU64::new(on_disk.saturating_sub(cursor.offset)),
            exported_bytes: AtomicU64::new(0),
            append: Mutex::new(LaneAppend {
                seq: next_seq,
                file: Arc::new(file),
                len: 0,
                synced_len: 0,
                force_seal: false,
                syncing: false,
                open: None,
            }),
            synced: Condvar::new(),
            export: Mutex::new(LaneExport {
                next_delete: cursor.seq,
                cursor,
            }),
            shipper: OnceLock::new(),
            sync,
            torn_ends: Mutex::new(BTreeMap::new()),
            sealed_lens: Mutex::new(sealed_lens),
            #[cfg(test)]
            torn_write_after: AtomicU64::new(0),
            #[cfg(test)]
            fail_truncate: AtomicBool::new(false),
        })
    }

    /// How far into segment `seq` a cursor must be to have consumed it.
    fn consumed_len(&self, seq: u64) -> u64 {
        self.torn_ends
            .lock()
            .ok()
            .and_then(|ends| ends.get(&seq).copied())
            .unwrap_or_else(|| self.segment_len(seq))
    }

    /// The bytes segment `seq` was sealed with, whether or not its file is still there.
    fn segment_len(&self, seq: u64) -> u64 {
        self.sealed_lens
            .lock()
            .ok()
            .and_then(|lens| lens.get(&seq).copied())
            .unwrap_or_else(|| file_len(&segment_path(&self.dir, seq)))
    }

    /// Cut the active segment back to `len`, dropping a partial write's bytes.
    fn discard_partial_write(&self, file: &File, len: u64) -> std::io::Result<()> {
        #[cfg(test)]
        if self.fail_truncate.load(Ordering::SeqCst) {
            return Err(std::io::Error::other("injected truncate failure"));
        }
        file.set_len(len)
    }

    /// Write one frame at the end of the active segment.
    fn write_frame(&self, file: &File, head: &[u8], payload: &[u8]) -> std::io::Result<()> {
        #[cfg(test)]
        {
            let after = self.torn_write_after.swap(0, Ordering::SeqCst);
            if after > 0 {
                let frame = [head, payload].concat();
                let cut = frame
                    .len()
                    .min(usize::try_from(after).unwrap_or(usize::MAX));
                (&*file).write_all(&frame[..cut])?;
                return Err(std::io::Error::other("injected torn write"));
            }
        }
        (&*file)
            .write_all(head)
            .and_then(|()| (&*file).write_all(payload))
    }

    /// Append one encoded frame and return once a sync covers it. `enforce_cap`
    /// is false only for frames being relocated from an older WAL layout, which
    /// were already accepted and must not be rejected now.
    ///
    /// Group commit: frames written while a sync is in flight share the next
    /// one, so a slow fsync costs each append about two syncs, not one per
    /// append queued ahead of it. `deliver` runs once the frame is durable.
    ///
    /// The frame is `head` then `payload`, written in turn so its rows are
    /// never copied into one buffer first.
    pub(super) fn append_blocking(
        &self,
        head: &[u8],
        payload: &[u8],
        enforce_cap: bool,
        deliver: Delivery,
    ) -> Result<Appended, String> {
        self.append_blocking_if_waiting(head, payload, enforce_cap, None, deliver)
    }

    pub(super) fn append_blocking_if_waiting(
        &self,
        head: &[u8],
        payload: &[u8],
        enforce_cap: bool,
        caller_still_waiting: Option<&AtomicBool>,
        deliver: Delivery,
    ) -> Result<Appended, String> {
        if caller_still_waiting.is_some_and(|waiting| !waiting.load(Ordering::Acquire)) {
            return Err("WAL append cancelled before write".to_owned());
        }
        let added = (head.len() + payload.len()) as u64;
        let append_started = Instant::now();
        let state = self.lock_append()?;
        // Everything before this point was queueing behind other appenders on
        // this lane; everything after is this append's own work.
        let lock_wait = append_started.elapsed();
        let mut state = self.wait_for_room(state)?;
        if caller_still_waiting.is_some_and(|waiting| !waiting.load(Ordering::Acquire)) {
            return Err("WAL append cancelled before write".to_owned());
        }
        if enforce_cap
            && self
                .live_bytes
                .load(Ordering::Relaxed)
                .saturating_add(self.reserved_bytes.load(Ordering::Relaxed))
                .saturating_add(added)
                > self.max_bytes
        {
            metrics::wal_shard_full(self.shard, self.destination.as_str());
            // A torn segment the exporter already finished may be all that fills the
            // lane, and only an export reclaims it. No export comes while appends are
            // refused, so reclaim it here, off the append lock.
            let torn = self.torn_ends.lock().is_ok_and(|ends| !ends.is_empty());
            drop(state);
            if torn {
                if let Err(error) = self.reclaim_consumed() {
                    warn!(shard = self.shard, %error, "Failed to reclaim a torn WAL segment");
                }
            }
            return Err("Telemetry WAL lane is full".to_owned());
        }
        if let Err(error) = self.write_frame(&state.file, head, payload) {
            // A partial write leaves bytes no frame accounts for. Every later frame would
            // be addressed short of where it sits and replay would stop at the stray
            // bytes, losing acknowledged frames, so they are cut off. If that fails too,
            // the segment is retired: nothing more is written after them.
            if let Err(truncate) = self.discard_partial_write(&state.file, state.len) {
                error!(
                    shard = self.shard,
                    destination = self.destination.as_str(),
                    %truncate,
                    "Failed to discard a partial WAL write; sealing the segment"
                );
                // The stray bytes stay on disk, so they count toward the lane's bytes: the
                // segment's whole length is deducted when it is reclaimed. Unknown, they
                // are at most the frame.
                let on_disk = state
                    .file
                    .metadata()
                    .map_or(state.len + added, |meta| meta.len());
                let stray = on_disk.saturating_sub(state.len);
                let live = self.live_bytes.fetch_add(stray, Ordering::Relaxed) + stray;
                metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
                if let Ok(mut ends) = self.torn_ends.lock() {
                    ends.insert(state.seq, state.len);
                }
                state.force_seal = true;
            }
            return Err(format!("write WAL: {error}"));
        }
        let seq = state.seq;
        let start = state.len;
        let end = start + added;
        state.len = end;
        let live = self.live_bytes.fetch_add(added, Ordering::Relaxed) + added;
        let batch = state.open.get_or_insert_with(SyncBatch::default);
        batch.frames += 1;
        batch.bytes += added;
        batch.end_offset = end;
        batch
            .deliveries
            .push(Box::new(move || deliver(seq, start, end)));
        let outcome = Arc::clone(&batch.outcome);
        let written = Instant::now();

        let batch_frames = loop {
            if let Some(result) = outcome.get() {
                break result.clone()?;
            }
            // Not syncing means no batch is in flight, so ours is the open one.
            state = if state.syncing {
                self.wait_synced(state)?
            } else {
                self.sync_open_batch(state)?
            };
        };
        drop(state);

        let sync_wait = written.elapsed();
        metrics::wal_commit_bytes(self.shard, self.destination.as_str(), added);
        metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        // Recorded after the lock is released: holding it to emit metrics
        // would make the very contention this measures worse.
        metrics::wal_append_durations(
            self.shard,
            self.destination.as_str(),
            lock_wait.as_secs_f64(),
            sync_wait.as_secs_f64(),
            append_started.elapsed().as_secs_f64(),
        );
        Ok(Appended {
            batch_frames,
            lock_wait,
            sync_wait,
        })
    }

    fn lock_append(&self) -> Result<AppendGuard<'_>, String> {
        self.append
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())
    }

    fn wait_synced<'a>(&'a self, state: AppendGuard<'a>) -> Result<AppendGuard<'a>, String> {
        self.synced
            .wait(state)
            .map_err(|_| "WAL lane mutex poisoned".to_owned())
    }

    /// A segment at its seal threshold takes no more frames: it is synced and
    /// sealed first, which keeps the overshoot to one frame, as before.
    fn wait_for_room<'a>(&'a self, mut state: AppendGuard<'a>) -> Result<AppendGuard<'a>, String> {
        while state.force_seal || state.len >= self.segment_max_bytes {
            if state.syncing {
                state = self.wait_synced(state)?;
            } else if state.open.is_some() {
                state = self.sync_open_batch(state)?;
            } else {
                self.seal(&mut state)?;
            }
        }
        Ok(state)
    }

    /// Lead one sync: take the open batch, fsync with the lock released, then
    /// deliver its frames in order and wake everyone waiting on it. A failed
    /// sync drops the deliveries, which releases their reservations.
    fn sync_open_batch<'a>(
        &'a self,
        mut state: AppendGuard<'a>,
    ) -> Result<AppendGuard<'a>, String> {
        // Callers lead only when no sync is in flight and frames are waiting,
        // so a missing batch is a bug; failing beats spinning on it.
        let Some(batch) = state.open.take() else {
            return Err("WAL sync batch missing".to_owned());
        };
        state.syncing = true;
        let file = Arc::clone(&state.file);
        drop(state);

        let fsync_started = Instant::now();
        let synced = (self.sync)(&file).map_err(|error| format!("sync WAL: {error}"));
        let fsync = fsync_started.elapsed();

        let mut state = self.lock_append()?;
        state.syncing = false;
        let SyncBatch {
            outcome,
            deliveries,
            frames,
            bytes,
            end_offset,
        } = batch;
        match synced {
            Ok(()) => {
                state.synced_len = end_offset;
                self.committed_bytes.fetch_add(bytes, Ordering::Relaxed);
                for deliver in deliveries {
                    deliver();
                }
                // Sealed now rather than by the next append, so a quiet lane still
                // ships its full segment.
                if state.open.is_none()
                    && (state.force_seal || state.len >= self.segment_max_bytes)
                {
                    if let Err(error) = self.seal(&mut state) {
                        warn!(shard = self.shard, %error, "Failed to seal a full WAL segment");
                    }
                }
                drop(outcome.set(Ok(frames)));
            }
            Err(error) => {
                drop(deliveries);
                // Any batch written after this failed sync sits behind unsynced
                // bytes in the same file, so fail it too before truncating/retiring.
                if let Some(pending) = state.open.take() {
                    drop(pending.deliveries);
                    drop(pending.outcome.set(Err(error.clone())));
                }
                self.cleanup_unsynced_tail(&mut state);
                drop(outcome.set(Err(error)));
            }
        }
        self.synced.notify_all();
        metrics::wal_sync(
            self.shard,
            self.destination.as_str(),
            fsync.as_secs_f64(),
            frames,
        );
        Ok(state)
    }

    /// Remove or isolate unsynced bytes past `state.synced_len` after a failed
    /// `sync_data()`, keeping `live_bytes` exact and preventing unsynced bytes
    /// from ever being shipped to S3.
    fn cleanup_unsynced_tail(&self, state: &mut LaneAppend) {
        let unsynced = state.len.saturating_sub(state.synced_len);
        if unsynced == 0 {
            return;
        }
        if let Err(truncate) = self.discard_partial_write(&state.file, state.synced_len) {
            error!(
                shard = self.shard,
                destination = self.destination.as_str(),
                segment = state.seq,
                %truncate,
                "Failed to truncate unsynced WAL bytes after sync error; retiring segment"
            );
            if let Ok(mut ends) = self.torn_ends.lock() {
                ends.insert(state.seq, state.synced_len);
            }
            state.force_seal = true;
            if let Err(error) = self.seal(state) {
                warn!(
                    shard = self.shard,
                    %error,
                    "Failed to seal WAL segment after sync error"
                );
            }
        } else {
            state.len = state.synced_len;
            state.force_seal = false;
            if let Ok(mut ends) = self.torn_ends.lock() {
                ends.remove(&state.seq);
            }
            let live = self
                .live_bytes
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |live| {
                    Some(live.saturating_sub(unsynced))
                })
                .unwrap_or_default()
                .saturating_sub(unsynced);
            metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        }
    }

    /// Append relocated frames with one fsync per local segment instead of one
    /// per frame. Bypasses `max_bytes` (the caller enforces recovery disk cap).
    pub(super) fn append_relocated_batch_blocking(&self, encoded_frames: &[Vec<u8>]) -> Result<usize, String> {
        if encoded_frames.is_empty() {
            return Ok(0);
        }
        let mut state = self.lock_append()?;
        while state.syncing || state.open.is_some() {
            state = if state.syncing {
                self.wait_synced(state)?
            } else {
                self.sync_open_batch(state)?
            };
        }

        let mut committed_frames = 0usize;
        let mut pending_frames = 0usize;
        let mut pending_bytes = 0u64;

        for frame in encoded_frames {
            if state.force_seal || state.len >= self.segment_max_bytes {
                if pending_bytes > 0 {
                    self.sync_relocated_segment(&mut state, pending_bytes)?;
                    committed_frames += pending_frames;
                    pending_frames = 0;
                    pending_bytes = 0;
                }
                self.seal(&mut state)?;
            }
            let added = frame.len() as u64;
            if let Err(error) = self.write_frame(&state.file, frame, &[]) {
                let valid_end = state.len;
                let mut torn_stray = false;
                if let Err(truncate) = self.discard_partial_write(&state.file, valid_end) {
                    error!(
                        shard = self.shard,
                        destination = self.destination.as_str(),
                        %truncate,
                        "Failed to discard a partial relocated WAL write; sealing the segment"
                    );
                    let on_disk = state
                        .file
                        .metadata()
                        .map_or(valid_end + added, |meta| meta.len());
                    let stray = on_disk.saturating_sub(valid_end);
                    let live = self.live_bytes.fetch_add(stray, Ordering::Relaxed) + stray;
                    metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
                    if let Ok(mut ends) = self.torn_ends.lock() {
                        ends.insert(state.seq, valid_end);
                    }
                    torn_stray = true;
                }
                if pending_bytes > 0 {
                    if let Err(sync_err) = self.sync_relocated_segment(&mut state, pending_bytes) {
                        warn!(
                            shard = self.shard,
                            error = %sync_err,
                            "Failed to sync relocated WAL frames before partial write"
                        );
                    }
                }
                if torn_stray {
                    state.force_seal = true;
                }
                return Err(format!("write WAL: {error}"));
            }
            state.len += added;
            pending_bytes += added;
            pending_frames += 1;
            let live = self.live_bytes.fetch_add(added, Ordering::Relaxed) + added;
            metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        }

        if pending_bytes > 0 {
            self.sync_relocated_segment(&mut state, pending_bytes)?;
            committed_frames += pending_frames;
            if state.force_seal || state.len >= self.segment_max_bytes {
                if let Err(error) = self.seal(&mut state) {
                    warn!(shard = self.shard, %error, "Failed to seal a full WAL segment");
                }
            }
        }
        Ok(committed_frames)
    }

    fn sync_relocated_segment(
        &self,
        state: &mut LaneAppend,
        pending_bytes: u64,
    ) -> Result<(), String> {
        if let Err(error) = (self.sync)(&state.file) {
            self.cleanup_unsynced_tail(state);
            return Err(format!("sync WAL: {error}"));
        }
        state.synced_len = state.len;
        self.committed_bytes
            .fetch_add(pending_bytes, Ordering::Relaxed);
        metrics::wal_commit_bytes(self.shard, self.destination.as_str(), pending_bytes);
        Ok(())
    }

    /// Close the active segment and open the next one. The caller holds
    /// `append` with no sync in flight; every frame in the outgoing segment was
    /// synced, or refused to its appender because its sync failed.
    fn seal(&self, state: &mut LaneAppend) -> Result<(), String> {
        let sealed = state.seq;
        let next = sealed + 1;
        // Read before the next segment exists: a length guessed too short would hide frames.
        let metadata = state.file.metadata();
        let on_disk = metadata.map_err(|error| format!("stat sealed WAL segment {sealed}: {error}"))?;
        let sealed_len = on_disk.len().max(state.len);
        let file = open_segment(&self.dir, next)?;
        if let Ok(mut lens) = self.sealed_lens.lock() {
            lens.insert(sealed, sealed_len);
        }
        // Published before the handle is swapped, so a reader that sees `next`
        // is looking at a segment whose length can no longer change.
        self.active_seq.store(next, Ordering::Release);
        state.seq = next;
        state.file = Arc::new(file);
        state.len = 0;
        state.synced_len = 0;
        state.force_seal = false;
        metrics::wal_segment_sealed(self.shard, self.destination.as_str());
        self.notify(SegmentEvent::Sealed {
            lane: self.index,
            seq: sealed,
        });
        Ok(())
    }

    /// Hand a segment event to the shipper, if one is attached.
    ///
    /// A full channel drops the event rather than block an append on S3. A dropped
    /// `Sealed` ships with the lane's next one; a dropped `Exported` leaves an object
    /// that a later claim replays, which is the at-least-once this tier is built on.
    fn notify(&self, event: SegmentEvent) {
        let Some(shipper) = self.shipper.get() else {
            return;
        };
        if shipper.try_send(event).is_err() {
            metrics::wal_ship_dropped(self.shard, self.destination.as_str());
        }
    }

    /// Whether the exporter has already moved past this segment.
    fn is_exported(&self, seq: u64) -> bool {
        self.export
            .lock()
            .is_ok_and(|state| self.is_behind(state.cursor, seq))
    }

    /// Whether `cursor` has consumed all of sealed segment `seq`. A cursor
    /// parked at the end of a segment that sealed after its last export (the
    /// shutdown seal, typically) counts: it holds nothing left to replay.
    fn is_behind(&self, cursor: SegmentCursor, seq: u64) -> bool {
        seq < cursor.seq
            || (seq == cursor.seq
                && seq < self.active_seq.load(Ordering::Acquire)
                && cursor.offset >= self.consumed_len(seq))
    }

    /// Sealed segments this lane still owes, oldest first.
    fn unexported_segments(&self) -> Vec<u64> {
        let cursor = match self.export.lock() {
            Ok(state) => state.cursor,
            Err(_) => return Vec::new(),
        };
        let active = self.active_seq.load(Ordering::Acquire);
        list_segments(&self.dir)
            .unwrap_or_default()
            .into_iter()
            .filter(|seq| *seq < active && !self.is_behind(cursor, *seq))
            .collect()
    }

    pub(super) fn read_segment(&self, seq: u64) -> Option<Vec<u8>> {
        let mut bytes = std::fs::read(segment_path(&self.dir, seq)).ok()?;
        if let Some(valid_len) = self
            .torn_ends
            .lock()
            .ok()
            .and_then(|ends| ends.get(&seq).copied())
        {
            if valid_len == 0 {
                return None;
            }
            if let Ok(len) = usize::try_from(valid_len) {
                bytes.truncate(len);
            }
        }
        Some(bytes)
    }

    async fn read_segment_async(self: &Arc<Self>, seq: u64) -> Option<Vec<u8>> {
        let lane = Arc::clone(self);
        tokio::task::spawn_blocking(move || lane.read_segment(seq))
            .await
            .ok()
            .flatten()
    }

    /// Read payloads for one or more frames spilled to `FramePayload::OnDisk`,
    /// reusing the open file handle across consecutive frames in the same
    /// segment and verifying each frame's magic, CRC32, and expected end offset.
    fn read_frame_payloads(
        &self,
        coords: &[(u64, u64, u64)],
    ) -> Vec<Result<Vec<u8>, FrameReloadError>> {
        let mut open: Option<(u64, File)> = None;
        coords
            .iter()
            .map(|&(seq, start, end)| {
                let mut file = match open.take() {
                    Some((open_seq, file)) if open_seq == seq => file,
                    _ => self.open_for_reload(seq)?,
                };
                file.seek(SeekFrom::Start(start)).map_err(|error| {
                    FrameReloadError::Io(format!("seek WAL segment {seq} to offset {start}: {error}"))
                })?;
                let payload = reload_frame(&mut file, seq, start, end);
                open = Some((seq, file));
                payload
            })
            .collect()
    }

    /// Gone for good only when the lane's directory is there and the segment is not: a
    /// volume that is away takes both.
    fn open_for_reload(&self, seq: u64) -> Result<File, FrameReloadError> {
        let path = segment_path(&self.dir, seq);
        File::open(&path).map_err(|error| {
            let message = format!(
                "open WAL segment {} for on-disk frame reload: {error}",
                path.display()
            );
            if error.kind() == std::io::ErrorKind::NotFound && self.dir.is_dir() {
                FrameReloadError::Missing(message)
            } else {
                FrameReloadError::Io(message)
            }
        })
    }

    /// Re-apply the export cursor, reclaiming a sealed segment it already finished.
    fn reclaim_consumed(&self) -> Result<(), String> {
        let cursor = self
            .export
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())?
            .cursor;
        self.mark_exported_blocking(cursor, 0)
    }

    /// Advance the export cursor and drop every segment fully behind it.
    /// `bytes` is what the batch actually drained, which is what the backlog is
    /// computed from — a cursor jump across a segment boundary is not a byte
    /// count.
    pub(super) fn mark_exported_blocking(&self, cursor: SegmentCursor, bytes: u64) -> Result<(), String> {
        let state = self
            .export
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())?;
        self.mark_exported_locked(state, cursor, bytes)
    }

    /// Advance past an empty or all-corrupt replayed segment when no earlier
    /// replayed segments are still pending export ahead of `seq`.
    fn reclaim_empty_replayed_blocking(&self, seq: u64, offset: u64) -> Result<(), String> {
        let state = self
            .export
            .lock()
            .map_err(|_| "WAL lane mutex poisoned".to_owned())?;
        if state.cursor.seq < seq {
            return Ok(());
        }
        self.mark_exported_locked(state, SegmentCursor { seq, offset }, 0)
    }

    fn mark_exported_locked(
        &self,
        mut state: std::sync::MutexGuard<'_, LaneExport>,
        cursor: SegmentCursor,
        bytes: u64,
    ) -> Result<(), String> {
        // One worker drains a lane, so batches complete in order; the max is
        // defensive, and cheaper than reasoning about the alternative.
        let mut cursor = cursor.max(state.cursor);
        // Step past every sealed segment the cursor has finished (including
        // consecutive empty or all-corrupt torn segments) so they reclaim now.
        let active = self.active_seq.load(Ordering::Acquire);
        while cursor.seq < active && cursor.offset >= self.consumed_len(cursor.seq) {
            cursor = SegmentCursor {
                seq: cursor.seq + 1,
                offset: 0,
            };
        }
        write_cursor(&self.cursor_path, cursor)?;
        state.cursor = cursor;

        // Cursor first, delete second. A crash in between costs a re-delete on
        // the next boot; the other order strands a cursor pointing at bytes that
        // no longer exist.
        let mut reclaimed = 0u64;
        while state.next_delete < cursor.seq {
            let path = segment_path(&self.dir, state.next_delete);
            reclaimed += self.segment_len(state.next_delete);
            if let Err(error) = std::fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    warn!(
                        shard = self.shard,
                        destination = self.destination.as_str(),
                        segment = state.next_delete,
                        %error,
                        "Failed to delete an exported WAL segment"
                    );
                }
            }
            self.notify(SegmentEvent::Exported {
                lane: self.index,
                seq: state.next_delete,
            });
            if let Ok(mut ends) = self.torn_ends.lock() {
                ends.remove(&state.next_delete);
            }
            if let Ok(mut lens) = self.sealed_lens.lock() {
                lens.remove(&state.next_delete);
            }
            state.next_delete += 1;
        }
        drop(state);

        self.exported_bytes.fetch_add(bytes, Ordering::Relaxed);
        if reclaimed > 0 {
            // Saturating: a wrapped count would refuse every later append as a full lane.
            let live = self
                .live_bytes
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |live| {
                    Some(live.saturating_sub(reclaimed))
                })
                .unwrap_or_default()
                .saturating_sub(reclaimed);
            metrics::wal_segments_reclaimed(self.shard, self.destination.as_str(), reclaimed);
            metrics::wal_shard_bytes(self.shard, self.destination.as_str(), live);
        }
        Ok(())
    }

    /// Seal the active segment if anything has been written to it. Used at the
    /// end of boot recovery and shutdown flush, draining any in-flight sync or
    /// open batch first so sealed segments only hold durable bytes.
    pub(super) fn seal_if_dirty(&self) -> Result<(), String> {
        let mut state = self.lock_append()?;
        loop {
            if state.syncing {
                state = self.wait_synced(state)?;
            } else if state.open.is_some() {
                state = self.sync_open_batch(state)?;
            } else if state.len == 0 {
                return Ok(());
            } else {
                return self.seal(&mut state);
            }
        }
    }

    async fn seal_if_dirty_async(self: &Arc<Self>) -> Result<(), String> {
        let lane = Arc::clone(self);
        tokio::task::spawn_blocking(move || lane.seal_if_dirty())
            .await
            .map_err(|error| format!("join WAL seal: {error}"))?
    }

    /// Bytes committed to this lane that no export has acknowledged.
    pub(super) fn backlog_bytes(&self) -> u64 {
        self.committed_bytes
            .load(Ordering::Relaxed)
            .saturating_sub(self.exported_bytes.load(Ordering::Relaxed))
    }

    /// Take dropped/corrupt bytes back out of the backlog so `drain_wal` does
    /// not wait forever on bytes that will never be exported.
    fn forget_committed(&self, bytes: u64) {
        drop(self.committed_bytes.fetch_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |committed| Some(committed.saturating_sub(bytes)),
        ));
    }

    /// Reserves room for `bytes` of frames under the lane cap, or refuses at once.
    pub(super) fn try_reserve(&self, bytes: u64) -> bool {
        let mut reserved = self.reserved_bytes.load(Ordering::Relaxed);
        loop {
            let live = self.live_bytes.load(Ordering::Relaxed);
            if live.saturating_add(reserved).saturating_add(bytes) > self.max_bytes {
                return false;
            }
            match self.reserved_bytes.compare_exchange(
                reserved,
                reserved + bytes,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => return true,
                Err(observed) => reserved = observed,
            }
        }
    }

    fn release_reserved(&self, bytes: u64) {
        self.reserved_bytes.fetch_sub(bytes, Ordering::AcqRel);
    }
}

/// What WAL orphan recovery did with one segment's source object.
enum SegmentRecovery {
    /// Re-committed, re-shipped under this owner, and deleted.
    Released,
    /// Left in the bucket for a later boot.
    Kept,
    /// Left in the bucket, and recovery of this owner stops here.
    Halted,
}

impl ShardedWal {
    pub(super) fn open(cfg: &TinybirdConfig) -> Result<Self, String> {
        let num_lanes = cfg.wal_shards * LANES_PER_SHARD;
        let mut lanes = Vec::with_capacity(num_lanes);
        let max_bytes_per_lane = (cfg.queue_max_bytes / num_lanes as u64).max(1);
        for shard in 0..cfg.wal_shards {
            for destination in ExportDestination::ALL {
                debug_assert_eq!(lanes.len(), lane_index(shard, destination));
                lanes.push(Arc::new(WalLane::open(
                    shard,
                    destination,
                    &cfg.queue_dir,
                    cfg.wal_segment_max_bytes,
                    max_bytes_per_lane,
                    sync_data_wal(),
                )?));
            }
        }
        let (shutdown, _) = watch::channel(false);
        Ok(Self {
            lanes,
            store: OnceLock::new(),
            shutdown,
            shipper_handles: Mutex::new(Vec::new()),
        })
    }

    pub(super) fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown.subscribe()
    }

    pub(super) fn signal_shutdown(&self) {
        drop(self.shutdown.send(true));
    }

    pub(super) fn take_shipper_handles(&self) -> Vec<tokio::task::JoinHandle<()>> {
        self.shipper_handles
            .lock()
            .map(|mut handles| std::mem::take(&mut *handles))
            .unwrap_or_default()
    }

    /// Total bytes held by WAL segments on disk across every lane.
    fn total_live_bytes(&self) -> u64 {
        self.lanes
            .iter()
            .map(|lane| lane.live_bytes.load(Ordering::Relaxed))
            .fold(0u64, u64::saturating_add)
    }

    /// Attach the durability tier and start shipping sealed segments.
    ///
    /// Called during startup, after recovery and before the first request, so a
    /// lane either has a shipper for its whole life or never has one.
    pub(super) fn attach_object_store(&self, store: &Arc<WalSegmentStore>) {
        drop(self.store.set(Arc::clone(store)));
        let mut senders = Vec::with_capacity(SEGMENT_SHIPPER_WORKERS);
        let mut handles = Vec::with_capacity(SEGMENT_SHIPPER_WORKERS);
        for _ in 0..SEGMENT_SHIPPER_WORKERS {
            let (sender, receiver) = mpsc::channel(SEGMENT_SHIPPER_QUEUE);
            senders.push(sender);
            handles.push(tokio::spawn(run_segment_shipper(
                self.lanes.clone(),
                Arc::clone(store),
                receiver,
                self.subscribe_shutdown(),
            )));
        }
        if let Ok(mut guard) = self.shipper_handles.lock() {
            guard.extend(handles);
        }
        for (index, lane) in self.lanes.iter().enumerate() {
            drop(
                lane.shipper
                    .set(senders[index % SEGMENT_SHIPPER_WORKERS].clone()),
            );
        }
    }

    /// Seal every lane and ship everything it still owes, synchronously.
    ///
    /// The shipper only ever sees *sealed* segments, so the segment appends are
    /// landing in is local-only until this runs. That is the gap a SIGKILL after
    /// an incomplete drain would otherwise fall into, so shutdown calls this
    /// once the drain gives up. Returns the bytes shipped.
    pub(super) async fn flush_to_object_store(&self) -> u64 {
        let Some(store) = self.store.get() else {
            return 0;
        };
        // Before the listing, so a segment it uploads is deleted when it exports.
        store.begin_shutdown_flush();
        if store.lift_fence_for_shutdown().await != SegmentFence::Live {
            warn!("This WAL owner is fenced or claimed; its unexported tail stays local-only");
        }
        self.flush_segments_to(store).await
    }

    /// The flush itself, against an explicit store — recovery runs it before the
    /// store handle is attached, and re-shipping the frames it just recovered is
    /// what lets it delete the objects it took them from.
    pub(super) async fn flush_segments_to(&self, store: &WalSegmentStore) -> u64 {
        self.seal_all_async().await;
        let mut pending: Vec<(&Arc<WalLane>, u64, u64)> = Vec::new();
        for lane in &self.lanes {
            let active = lane.active_seq.load(Ordering::Acquire);
            for seq in lane.unexported_segments() {
                if !store.is_confirmed_uploaded(&lane.lane_key, seq) {
                    let distance_from_tail = active.saturating_sub(1).saturating_sub(seq);
                    pending.push((lane, seq, distance_from_tail));
                }
            }
        }
        // Upload active tail segments first (newest-first) so the freshest
        // unshipped tails land before older backlog if shutdown runs out of time.
        pending.sort_unstable_by(|a, b| a.2.cmp(&b.2).then_with(|| b.1.cmp(&a.1)));

        futures_util::stream::iter(pending)
            .map(|(lane, seq, _)| async move {
                let Some(bytes) = lane.read_segment_async(seq).await else {
                    return 0u64;
                };
                let len = bytes.len() as u64;
                match store.put_segment(&lane.lane_key, seq, bytes).await {
                    Ok(()) => {
                        metrics::wal_segment_shipped(lane.shard, lane.destination.as_str(), len);
                        // Exported while the PUT was in flight: the shipper's delete may
                        // have run before the object landed, so drop it here too.
                        if lane.is_exported(seq) {
                            delete_segment_with_retry(lane, store, seq).await;
                        }
                        len
                    }
                    Err(error) => {
                        warn!(
                            shard = lane.shard,
                            destination = lane.destination.as_str(),
                            segment = seq,
                            error_kind = error.error_kind(),
                            %error,
                            "Failed to ship a WAL segment during shutdown flush"
                        );
                        0
                    }
                }
            })
            .buffer_unordered(4)
            .fold(0u64, |acc, len| async move { acc + len })
            .await
    }

    /// Relocate any pre-segment WAL file into the lane's segment directory.
    ///
    /// Two shapes exist: `shard-NNN.wal` (before per-destination lanes, mixing
    /// both destinations in one file) and `shard-NNN-<dest>.wal` (one file per
    /// lane). Surviving frames are durably re-appended, then the file and its
    /// cursor are removed. Best-effort per file: a failure is logged and the
    /// file left in place for the next boot, so startup never wedges and no
    /// frame is dropped.
    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: the branches are the recovery cases, and each needs the others' \
                  context to be readable"
    )]
    pub(super) async fn migrate_legacy_files(&self, cfg: &TinybirdConfig) {
        let mut legacy: Vec<(usize, PathBuf, PathBuf)> = Vec::new();
        for shard in 0..cfg.wal_shards {
            legacy.push((
                shard,
                cfg.queue_dir.join(format!("shard-{shard:03}.wal")),
                cfg.queue_dir.join(format!("shard-{shard:03}.cursor")),
            ));
            for destination in ExportDestination::ALL {
                let dest = destination.as_str();
                legacy.push((
                    shard,
                    cfg.queue_dir.join(format!("shard-{shard:03}-{dest}.wal")),
                    cfg.queue_dir
                        .join(format!("shard-{shard:03}-{dest}.cursor")),
                ));
            }
        }

        for (shard, path, cursor_path) in legacy {
            if !path.exists() {
                continue;
            }
            let read_path = path.clone();
            let read_cursor_path = cursor_path.clone();
            let frames = match tokio::task::spawn_blocking(move || {
                read_legacy_frames(&read_path, &read_cursor_path)
            })
            .await
            {
                Ok(Ok(frames)) => frames,
                Ok(Err(error)) => {
                    warn!(shard, error = %error, "Skipping unreadable legacy ingest WAL file");
                    continue;
                }
                Err(error) => {
                    warn!(shard, error = %error, "Failed to read legacy ingest WAL file");
                    continue;
                }
            };
            let count = frames.len();
            let mut migrated = true;
            for frame in frames {
                let lane = lane_index(shard, frame.destination);
                let encoded = EncodedFrame {
                    routing_key: 0, // unused by append; the frame stays in `shard`
                    org_id: frame.org_id,
                    signal: frame.signal,
                    destination: frame.destination,
                    datasource: frame.datasource,
                    retention_days: replayed_stamp(frame.signal, &frame.payload),
                    row_count: frame.row_count,
                    payload: Bytes::from(frame.payload),
                };
                // Bypass the per-lane byte cap: these frames were already accepted
                // and are merely being relocated, so we must not reject them.
                if let Err(error) = self.append_relocated(lane, &encoded).await {
                    warn!(shard, error = %error, "Failed to migrate legacy ingest WAL frame; will retry next boot");
                    migrated = false;
                    break;
                }
            }
            if migrated {
                drop(std::fs::remove_file(&path));
                drop(std::fs::remove_file(&cursor_path));
                if count > 0 {
                    info!(
                        shard,
                        frames = count,
                        file = %path.display(),
                        "Migrated legacy ingest WAL file into lane segments"
                    );
                }
            }
        }
    }

    /// Seal every lane's active segment. Boot-time only: replay deliberately
    /// ignores the segment appends are landing in, so anything written during
    /// recovery has to be sealed before it counts as recoverable.
    pub(super) async fn seal_all_async(&self) {
        for lane in &self.lanes {
            if let Err(error) = lane.seal_if_dirty_async().await {
                warn!(
                    shard = lane.shard,
                    destination = lane.destination.as_str(),
                    %error,
                    "Failed to seal a WAL lane segment after recovery"
                );
            }
        }
    }

    #[cfg(test)]
    pub(super) fn seal_all(&self) {
        for lane in &self.lanes {
            if let Err(error) = lane.seal_if_dirty() {
                warn!(
                    shard = lane.shard,
                    destination = lane.destination.as_str(),
                    %error,
                    "Failed to seal a WAL lane segment after recovery"
                );
            }
        }
    }

    /// The local lane a recovered `shard-NNN-<destination>` key belongs to.
    ///
    /// The shard count can differ from the task that wrote the segment (it
    /// follows the CPU count), so the shard is folded into the local range. The
    /// destination is not: a frame must never change where it is exported to.
    fn lane_for_key(lane_key: &str, cfg: &TinybirdConfig) -> Option<usize> {
        let rest = lane_key.strip_prefix("shard-")?;
        let (shard, destination) = rest.split_once('-')?;
        let shard = shard.parse::<usize>().ok()? % cfg.wal_shards;
        let destination = ExportDestination::ALL
            .into_iter()
            .find(|candidate| candidate.as_str() == destination)?;
        Some(lane_index(shard, destination))
    }

    /// Claim and re-commit the segments a dead task left in the object store.
    ///
    /// Runs before the export workers start, so recovered frames are picked up
    /// by the same replay path as anything this task's own disk was holding.
    /// Every step is best-effort: a bucket that is unreachable must not stop the
    /// gateway from booting and accepting traffic.
    ///
    /// One segment at a time: fetched, re-committed, re-shipped under our own
    /// owner id and only then deleted, so memory holds one segment however large
    /// the dead owner's backlog is, and the frames are never only on this disk.
    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: the branches are the recovery cases, and each needs the others' \
                  context to be readable"
    )]
    pub(super) async fn recover_orphans(&self, cfg: &TinybirdConfig, store: &WalSegmentStore) {
        // Uploads wait for a confirmed heartbeat; without one recovery re-ships nothing.
        if let Err(error) = store.heartbeat().await {
            warn!(error = %error, "Failed the first WAL owner heartbeat before recovery");
        }
        let owners = match store.stale_owners(Utc::now()).await {
            Ok(owners) => owners,
            Err(error) => {
                warn!(error = %error, "Failed to list WAL owners; skipping orphan recovery");
                return;
            }
        };
        // Segments this host kept from its last boot sealed before any shipper
        // was attached, so nothing else ever ships them. Best-effort, and done
        // before recovery appends anything.
        self.flush_segments_to(store).await;
        // Per lane, the first segment recovery has not re-shipped, seeded at the
        // active segment: every segment from there on is one recovery wrote.
        let mut reshipped_below: Vec<u64> = self
            .lanes
            .iter()
            .map(|lane| lane.active_seq.load(Ordering::Acquire))
            .collect();
        for owner in owners {
            let local_bytes = self.total_live_bytes();
            if local_bytes >= cfg.queue_max_bytes {
                warn!(
                    local_bytes,
                    max_bytes = cfg.queue_max_bytes,
                    "Local WAL reached capacity; stopping orphan recovery for remaining owners"
                );
                break;
            }
            let claim = match store.claim(&owner, Utc::now()).await {
                Ok(Some(claim)) => claim,
                Ok(None) => {
                    info!(owner, "Another task is already recovering this WAL owner");
                    continue;
                }
                Err(error) => {
                    warn!(owner, error = %error, "Failed to claim orphaned WAL segments");
                    continue;
                }
            };
            let recovery = store.while_claimed(
                &claim,
                self.recover_owner(cfg, store, &claim, &mut reshipped_below),
            );
            let Some((recovered_frames, left_behind)) = recovery.await else {
                continue;
            };
            if claim.is_lost() {
                // The new holder recovers the rest and owns the cleanup.
                warn!(owner, "A WAL owner claim was taken over mid-recovery");
            } else if left_behind > 0 {
                warn!(
                    owner,
                    left_behind,
                    "Keeping a WAL owner so a later boot retries its remaining segments"
                );
            } else {
                match store.release_owner(&claim).await {
                    Ok(ClaimRelease::Released) => {}
                    Ok(ClaimRelease::Lost) => {
                        warn!(owner, "A WAL owner claim was taken over before its cleanup");
                    }
                    Ok(ClaimRelease::SegmentsRemain) => warn!(
                        owner,
                        "Keeping a WAL owner whose segments appeared after recovery listed it"
                    ),
                    Err(error) => {
                        warn!(owner, error = %error, "Failed to retire a recovered WAL owner");
                    }
                }
            }
            if recovered_frames > 0 {
                metrics::wal_frames_recovered(recovered_frames as u64);
                info!(
                    owner,
                    frames = recovered_frames,
                    "Recovered orphaned WAL segments from the object store"
                );
            }
        }
    }

    /// Recover every segment of one claimed owner, stopping early if the claim
    /// is taken over. Returns the frames committed and how many segments stay in
    /// the bucket, or `None` if they could not be listed.
    async fn recover_owner(
        &self,
        cfg: &TinybirdConfig,
        store: &WalSegmentStore,
        claim: &OwnerClaim,
        reshipped_below: &mut [u64],
    ) -> Option<(usize, usize)> {
        let owner = claim.owner();
        let segments = match store.list_segments(owner).await {
            Ok(segments) => segments,
            Err(error) => {
                warn!(owner, error = %error, "Failed to list orphaned WAL segments");
                return None;
            }
        };
        let mut recovered_frames = 0usize;
        // Segments still in the bucket after this pass. Any at all keeps the
        // owner discoverable so a later boot retries them.
        let mut left_behind = 0usize;
        let total = segments.len();
        for (index, segment) in segments.into_iter().enumerate() {
            // Checked between segments, never inside one: a segment is fetched,
            // re-committed and re-shipped as a unit.
            if claim.is_lost() {
                left_behind += total - index;
                break;
            }
            let local_bytes = self.total_live_bytes();
            if local_bytes >= cfg.queue_max_bytes {
                warn!(
                    owner,
                    local_bytes,
                    max_bytes = cfg.queue_max_bytes,
                    "Local WAL reached capacity; leaving remaining orphaned segments for a later boot"
                );
                left_behind += total - index;
                break;
            }
            let (frames, outcome) = self
                .recover_segment(cfg, store, owner, &segment, reshipped_below)
                .await;
            recovered_frames += frames;
            match outcome {
                SegmentRecovery::Released => {}
                SegmentRecovery::Kept => left_behind += 1,
                // Local disk or re-shipping is failing: carrying on would only
                // pile the rest onto this disk for a later boot to replay again.
                SegmentRecovery::Halted => {
                    left_behind += 1;
                    break;
                }
            }
        }
        Some((recovered_frames, left_behind))
    }

    /// Re-commit one orphaned segment to its local lane, re-ship that lane, and
    /// only then delete the source. Returns the frames committed and what became
    /// of the source object.
    #[expect(
        clippy::cognitive_complexity,
        reason = "WAL recovery: each early return is a case where the source must stay"
    )]
    async fn recover_segment(
        &self,
        cfg: &TinybirdConfig,
        store: &WalSegmentStore,
        owner: &str,
        segment: &OrphanedSegment,
        reshipped_below: &mut [u64],
    ) -> (usize, SegmentRecovery) {
        let Some(lane) = Self::lane_for_key(&segment.lane_key, cfg) else {
            warn!(
                owner,
                lane_key = segment.lane_key,
                "Skipping an orphaned WAL segment for an unknown lane"
            );
            return (0, SegmentRecovery::Kept);
        };
        let bytes = match store.fetch_segment(segment).await {
            Ok(bytes) => bytes,
            Err(error) => {
                warn!(
                    owner,
                    key = segment.key,
                    error = %error,
                    "Failed to read an orphaned WAL segment"
                );
                return (0, SegmentRecovery::Kept);
            }
        };
        if segment.size > 0 && bytes.is_empty() {
            warn!(
                owner,
                key = segment.key,
                expected_bytes = segment.size,
                "Orphaned WAL segment returned an empty (0-byte) payload; keeping source"
            );
            return (0, SegmentRecovery::Kept);
        }
        let encoded_frames: Vec<EncodedFrame> = decode_segment_frames(&bytes)
            .into_iter()
            .map(|frame| EncodedFrame {
                routing_key: 0, // the lane is already decided by the key
                org_id: frame.org_id,
                signal: frame.signal,
                destination: frame.destination,
                datasource: frame.datasource,
                retention_days: replayed_stamp(frame.signal, &frame.payload),
                row_count: frame.row_count,
                payload: Bytes::from(frame.payload),
            })
            .collect();
        // Bypass the per-lane cap (global disk cap is enforced between segments):
        // write the whole recovered segment with one fsync instead of one per frame.
        let (recovered, committed) = match self.append_relocated_batch(lane, &encoded_frames).await
        {
            Ok(count) => (count, true),
            Err(error) => {
                warn!(
                    owner,
                    key = segment.key,
                    error = %error,
                    "Failed to re-commit an orphaned WAL segment"
                );
                (0, false)
            }
        };
        // Sealed and re-shipped even after a partial commit, so whatever did
        // land is exported; the source stays for a later boot.
        let reshipped = self
            .reship_lane(store, lane, &mut reshipped_below[lane])
            .await;
        if !(committed && reshipped) {
            return (recovered, SegmentRecovery::Halted);
        }
        if let Err(error) = store.release_key(&segment.key).await {
            warn!(
                owner,
                key = segment.key,
                error = %error,
                "Failed to delete a recovered WAL segment"
            );
            return (recovered, SegmentRecovery::Kept);
        }
        (recovered, SegmentRecovery::Released)
    }

    /// Seal `lane` and ship every segment from `*reshipped_below` up to the new
    /// active one, advancing it past each that lands. False when any did not,
    /// so the caller keeps the source object those frames came from.
    async fn reship_lane(
        &self,
        store: &WalSegmentStore,
        lane: usize,
        reshipped_below: &mut u64,
    ) -> bool {
        let Ok(lane) = self.lane(lane) else {
            return false;
        };
        if let Err(error) = lane.seal_if_dirty_async().await {
            warn!(
                shard = lane.shard,
                destination = lane.destination.as_str(),
                %error,
                "Failed to seal a WAL lane segment after recovery"
            );
            return false;
        }
        // Nothing exports during recovery, so each of these is still on disk.
        let active = lane.active_seq.load(Ordering::Acquire);
        for seq in *reshipped_below..active {
            let Some(bytes) = lane.read_segment_async(seq).await else {
                return false;
            };
            let len = bytes.len() as u64;
            if let Err(error) = store.put_segment(&lane.lane_key, seq, bytes).await {
                warn!(
                    shard = lane.shard,
                    destination = lane.destination.as_str(),
                    segment = seq,
                    error_kind = error.error_kind(),
                    %error,
                    "Failed to re-ship a recovered WAL segment"
                );
                return false;
            }
            metrics::wal_segment_shipped(lane.shard, lane.destination.as_str(), len);
            *reshipped_below = seq + 1;
        }
        true
    }

    pub(super) fn lane(&self, lane: usize) -> Result<Arc<WalLane>, String> {
        self.lanes
            .get(lane)
            .map(Arc::clone)
            .ok_or_else(|| format!("invalid WAL lane {lane}"))
    }

    #[cfg(test)]
    pub(super) async fn append(&self, lane: usize, frame: &EncodedFrame) -> Result<(u64, u64, u64), String> {
        let (sender, landed) = std::sync::mpsc::channel();
        let deliver: Delivery = Box::new(move |seq, start, end| {
            sender.send((seq, start, end)).ok();
        });
        self.append_delivering(lane, encode_wal_frame(frame)?, Bytes::new(), true, deliver)
            .await?;
        landed
            .recv()
            .map_err(|_| "a durable append was never delivered".to_owned())
    }

    /// Frames relocated at boot: no cap, and nothing to deliver, because the
    /// lane replays them from disk.
    async fn append_relocated(&self, lane: usize, frame: &EncodedFrame) -> Result<(), String> {
        self.append_relocated_batch(lane, std::slice::from_ref(frame))
            .await
            .map(|_| ())
    }

    /// Relocate a batch of frames (one recovered segment) with a single fsync
    /// per local segment instead of one fsync per frame.
    async fn append_relocated_batch(
        &self,
        lane: usize,
        frames: &[EncodedFrame],
    ) -> Result<usize, String> {
        if frames.is_empty() {
            return Ok(0);
        }
        let mut encoded = Vec::with_capacity(frames.len());
        for frame in frames {
            encoded.push(encode_wal_frame(frame)?);
        }
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.append_relocated_batch_blocking(&encoded))
            .await
            .map_err(|error| format!("join WAL relocated batch append: {error}"))?
    }

    /// Append an encoded frame and return once it is durable. If the caller is
    /// dropped before the frame is written to disk, the append aborts without
    /// writing; once written and fsynced, `deliver` always runs so disk and the
    /// export channel stay consistent.
    #[hotpath::measure]
    pub(super) async fn append_delivering(
        &self,
        lane: usize,
        head: Vec<u8>,
        payload: Bytes,
        enforce_cap: bool,
        deliver: Delivery,
    ) -> Result<Appended, String> {
        let lane_ref = self.lane(lane)?;
        let (waiting, still_waiting) = WaitingCaller::new();
        let appended = tokio::task::spawn_blocking(move || {
            lane_ref.append_blocking_if_waiting(
                &head,
                &payload,
                enforce_cap,
                Some(&still_waiting),
                deliver,
            )
        })
        .await
        .map_err(|error| format!("join WAL append: {error}"))?;
        drop(waiting);
        appended
    }

    /// Bytes committed but not yet exported across every lane.
    pub(super) fn backlog_bytes(&self) -> u64 {
        self.lanes.iter().map(|lane| lane.backlog_bytes()).sum()
    }

    pub(super) async fn replay_segments(&self, lane: usize) -> Result<(SegmentCursor, Vec<u64>), String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_replay_segments(&lane_ref))
            .await
            .map_err(|error| format!("join WAL replay list: {error}"))?
    }

    pub(super) async fn replay_segment(
        &self,
        lane: usize,
        seq: u64,
        start_offset: u64,
        payload_budget: Option<Arc<ExportQueuePayloadBudget>>,
    ) -> Result<Vec<QueuedFrame>, String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || {
            replay_segment(lane, &lane_ref, seq, start_offset, payload_budget.as_ref())
        })
        .await
        .map_err(|error| format!("join WAL replay segment: {error}"))?
    }

    pub(super) async fn read_frame_payloads(
        &self,
        lane: usize,
        coords: Vec<(u64, u64, u64)>,
    ) -> Result<Vec<Result<Vec<u8>, FrameReloadError>>, String> {
        let lane_ref = self.lane(lane)?;
        let lane_key = lane_ref.lane_key.clone();
        let (coords, mut payloads) = tokio::task::spawn_blocking(move || {
            let payloads = lane_ref.read_frame_payloads(&coords);
            (coords, payloads)
        })
        .await
        .map_err(|error| format!("join WAL frame payload reload: {error}"))?;
        let Some(store) = self.store.get() else {
            return Ok(payloads);
        };
        // A segment gone or damaged on disk may still be whole in the bucket, if this owner shipped it.
        let mut fetched: Option<(u64, Result<Option<Vec<u8>>, String>)> = None;
        for (&(seq, start, end), payload) in coords.iter().zip(&mut payloads) {
            if !matches!(payload, Err(FrameReloadError::Missing(_) | FrameReloadError::Corrupt(_))) {
                continue;
            }
            if fetched.as_ref().is_none_or(|(have, _)| *have != seq) {
                let copy = store.fetch_own_segment(&lane_key, seq).await;
                fetched = Some((seq, copy.map_err(|error| error.to_string())));
            }
            match fetched.as_ref().map(|(_, copy)| copy) {
                Some(Ok(Some(bytes))) => {
                    let from = usize::try_from(start).unwrap_or(usize::MAX);
                    let mut rest = bytes.get(from..).unwrap_or_default();
                    *payload = reload_frame(&mut rest, seq, start, end);
                }
                Some(Err(error)) => {
                    *payload = Err(FrameReloadError::Io(format!(
                        "fetch the uploaded copy of unreadable WAL segment {seq}: {error}"
                    )));
                }
                Some(Ok(None)) | None => {}
            }
        }
        Ok(payloads)
    }

    pub(super) fn forget_committed(&self, lane: usize, bytes: u64) {
        if let Some(lane_ref) = self.lanes.get(lane) {
            lane_ref.forget_committed(bytes);
        }
    }

    #[cfg(test)]
    pub(super) async fn replay(&self, lane: usize) -> Result<Vec<QueuedFrame>, String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || replay_lane(lane, &lane_ref))
            .await
            .map_err(|error| format!("join WAL replay: {error}"))?
    }

    #[hotpath::measure]
    pub(super) async fn mark_exported(
        &self,
        lane: usize,
        cursor: SegmentCursor,
        bytes: u64,
    ) -> Result<(), String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.mark_exported_blocking(cursor, bytes))
            .await
            .map_err(|error| format!("join WAL cursor: {error}"))?
    }

    pub(super) async fn reclaim_empty_replayed(
        &self,
        lane: usize,
        seq: u64,
        offset: u64,
    ) -> Result<(), String> {
        let lane_ref = self.lane(lane)?;
        tokio::task::spawn_blocking(move || lane_ref.reclaim_empty_replayed_blocking(seq, offset))
            .await
            .map_err(|error| format!("join WAL empty replay reclaim: {error}"))?
    }
}

/// One WAL lane driven directly, for `benches/wal_append_bench.rs`: the real
/// append path with an injected fsync, without an export pipeline behind it.
#[doc(hidden)]
pub struct WalLaneBench {
    lane: WalLane,
}

impl std::fmt::Debug for WalLaneBench {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WalLaneBench")
            .field("dir", &self.lane.dir)
            .finish()
    }
}

impl WalLaneBench {
    pub fn open(queue_dir: &Path, segment_max_bytes: u64, sync: WalSync) -> Result<Self, String> {
        let lane = WalLane::open(
            0,
            ExportDestination::Tinybird,
            queue_dir,
            segment_max_bytes,
            u64::MAX,
            sync,
        )?;
        Ok(Self { lane })
    }

    /// Append one frame carrying `payload`; returns once it is durable.
    pub fn append(&self, payload: Vec<u8>) -> Result<(), String> {
        let encoded = encode_wal_frame(&EncodedFrame {
            routing_key: 0,
            org_id: "org_bench".to_owned(),
            signal: TelemetrySignal::Logs,
            destination: ExportDestination::Tinybird,
            datasource: "logs".to_owned(),
            retention_days: None,
            row_count: 1,
            payload: Bytes::from(payload),
        })?;
        self.lane
            .append_blocking(&encoded, &[], true, Box::new(|_, _, _| {}))
            .map(|_| ())
    }
}

/// Keep this task's owner marker fresh, so a booting task can tell a live
/// writer's segments from a dead one's. Ends once the owner is retired.
pub(super) async fn run_owner_heartbeat(store: Arc<WalSegmentStore>, interval: Duration) {
    loop {
        match store.heartbeat().await {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => warn!(error = %error, "Failed to refresh the WAL owner heartbeat"),
        }
        sleep(interval).await;
    }
}

/// How often a held export rechecks whether the owner's heartbeat landed.
pub(super) const UPLOAD_FENCE_RECHECK: Duration = Duration::from_secs(1);

/// Resolves once the owner is fenced and one of `segments` was uploaded. A
/// segment can be uploaded mid-export, so a fence alone is checked again later.
pub(super) async fn until_uploads_fenced(
    store: &WalSegmentStore,
    lane_key: &str,
    segments: impl Fn() -> Vec<u64>,
) {
    loop {
        store.until_fenced().await;
        if segments()
            .iter()
            .any(|seq| store.segment_fence(lane_key, *seq) != SegmentFence::Live)
        {
            return;
        }
        sleep(UPLOAD_FENCE_RECHECK).await;
    }
}

/// Uploads tried for one sealed segment before it is left local-only.
pub(super) const SEGMENT_SHIP_ATTEMPTS: u32 = 3;

/// Base delay for the first retry of a failed segment upload or delete.
pub(super) const SEGMENT_SHIP_RETRY_DELAY: Duration = Duration::from_millis(500);

/// Maximum backoff between retries of a failed segment upload or delete.
pub(super) const SEGMENT_SHIP_RETRY_MAX: Duration = Duration::from_secs(4);

/// Retries after an initial failed segment DELETE (3 total attempts).
const SEGMENT_DELETE_RETRIES: u32 = 2;

/// Short exponential backoff with equal jitter in `[base/2, base]` for
/// retryable S3 shipper errors.
pub(super) fn ship_retry_delay(attempt: u32) -> Duration {
    let shift = attempt.saturating_sub(1).min(4);
    let base_ms = u64::try_from(SEGMENT_SHIP_RETRY_DELAY.as_millis())
        .unwrap_or(500)
        .saturating_mul(1u64 << shift)
        .min(u64::try_from(SEGMENT_SHIP_RETRY_MAX.as_millis()).unwrap_or(4_000));
    let half = base_ms / 2;
    let rand = u64::try_from(uuid::Uuid::new_v4().as_u128() & u128::from(u64::MAX))
        .unwrap_or_default();
    let jitter = if half == 0 { 0 } else { rand % (half + 1) };
    Duration::from_millis(half + jitter)
}

/// Resolves once `shutdown` becomes `true`. Stays pending if the sender is
/// dropped without signalling shutdown.
pub(super) async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if shutdown.wait_for(|stopped| *stopped).await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// A sealed segment the shipper still owes an upload: waiting out the ship
/// grace, or waiting to retry a failed attempt.
struct PendingShip {
    lane: usize,
    seq: u64,
    due: tokio::time::Instant,
    /// Uploads already tried. Past zero the object may exist in the bucket.
    attempts: u32,
}

async fn sleep_until_due(due: Option<tokio::time::Instant>) {
    match due {
        Some(due) => tokio::time::sleep_until(due).await,
        None => std::future::pending().await,
    }
}

/// Ship and retire segments for one shipper's share of the lanes.
///
/// A sealed segment waits `ship_grace` before its upload, and one that exports
/// meanwhile is never uploaded: the bucket holds what the exporter is behind
/// on, not the traffic. Events arrive in the order their lane produced them,
/// so an `Exported` for a segment always follows the `Sealed` that queued it.
pub(super) fn run_segment_shipper(
    lanes: Vec<Arc<WalLane>>,
    store: Arc<WalSegmentStore>,
    mut receiver: mpsc::Receiver<SegmentEvent>,
    mut shutdown: watch::Receiver<bool>,
) -> impl std::future::Future<Output = ()> {
    // Per lane, the next segment expected to seal, read when the shipper is created.
    // A lane seals in sequence, so a `Sealed` past it means dropped events: ship the gap.
    let mut next_sealed: Vec<u64> = lanes
        .iter()
        .map(|lane| lane.active_seq.load(Ordering::Acquire))
        .collect();
    let grace = store.ship_grace();
    async move {
        let mut pending: Vec<PendingShip> = Vec::new();
        let mut fenced_until: Option<tokio::time::Instant> = None;
        loop {
            if *shutdown.borrow() {
                drain_exported_deletes(
                    &mut receiver,
                    &lanes,
                    &mut next_sealed,
                    &mut pending,
                    &store,
                    grace,
                )
                .await;
                return;
            }
            let min_due = pending.iter().map(|ship| ship.due).min();
            let next_due = match (min_due, fenced_until) {
                (Some(due), Some(until)) => Some(due.max(until)),
                (Some(due), None) => Some(due),
                (None, _) => None,
            };
            // Unbiased, so slow deletes cannot starve due uploads, nor uploads the events.
            tokio::select! {
                () = wait_for_shutdown(&mut shutdown) => {
                    drain_exported_deletes(
                        &mut receiver,
                        &lanes,
                        &mut next_sealed,
                        &mut pending,
                        &store,
                        grace,
                    )
                    .await;
                    return;
                }
                event = receiver.recv() => {
                    let Some(event) = event else {
                        return;
                    };
                    if let Some((lane_ref, seq)) = apply_shipper_event(
                        event,
                        &lanes,
                        &mut next_sealed,
                        &mut pending,
                        &store,
                        grace,
                    ) {
                        // Let an already-started delete of an exported segment finish
                        // instead of abandoning it to be replayed by a successor.
                        delete_segment_with_retry(lane_ref, &store, seq).await;
                    }
                }
                () = sleep_until_due(next_due) => {
                    // Check the fence once per wakeup instead of popping and
                    // re-queuing every pending segment while fenced.
                    match store.upload_fence() {
                        SegmentFence::Hold => {
                            fenced_until =
                                Some(tokio::time::Instant::now() + UPLOAD_FENCE_RECHECK);
                            continue;
                        }
                        SegmentFence::Claimed => {
                            pending.clear();
                            fenced_until = None;
                            continue;
                        }
                        SegmentFence::Live => {
                            fenced_until = None;
                        }
                    }
                    let Some(index) = pending
                        .iter()
                        .enumerate()
                        .min_by_key(|(_, ship)| ship.due)
                        .map(|(index, _)| index)
                    else {
                        continue;
                    };
                    let ship = pending.swap_remove(index);
                    let Some(lane_ref) = lanes.get(ship.lane) else {
                        continue;
                    };
                    let ship_fut = ship_sealed_segment(lane_ref, &store, ship.seq);
                    tokio::pin!(ship_fut);
                    let outcome = tokio::select! {
                        biased;
                        () = wait_for_shutdown(&mut shutdown) => {
                            // Give an already-started PUT a bounded chance to settle
                            // before returning so `retire()` cannot race an in-flight upload.
                            drop(
                                tokio::time::timeout(
                                    super::SHIPPER_SHUTDOWN_SETTLE_TIMEOUT,
                                    &mut ship_fut,
                                )
                                .await,
                            );
                            drain_exported_deletes(
                                &mut receiver,
                                &lanes,
                                &mut next_sealed,
                                &mut pending,
                                &store,
                                grace,
                            )
                            .await;
                            return;
                        }
                        outcome = &mut ship_fut => outcome,
                    };
                    match outcome {
                        ShipOutcome::Done => {}
                        // Nothing was sent, so no attempt is spent. Exporting the segment ends the wait.
                        ShipOutcome::Fenced => {
                            pending.push(ship);
                            fenced_until =
                                Some(tokio::time::Instant::now() + UPLOAD_FENCE_RECHECK);
                        }
                        ShipOutcome::Failed => {
                            let attempts = ship.attempts + 1;
                            if attempts < SEGMENT_SHIP_ATTEMPTS {
                                pending.push(PendingShip {
                                    due: tokio::time::Instant::now() + ship_retry_delay(attempts),
                                    attempts,
                                    ..ship
                                });
                            } else {
                                warn!(
                                    shard = lane_ref.shard,
                                    destination = lane_ref.destination.as_str(),
                                    segment = ship.seq,
                                    attempts,
                                    "Leaving a WAL segment local-only after its uploads failed"
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Drain queued `Exported` events on clean shutdown so segments already exported
/// to the warehouse are deleted from S3 before the owner retires.
async fn drain_exported_deletes(
    receiver: &mut tokio::sync::mpsc::Receiver<SegmentEvent>,
    lanes: &[Arc<WalLane>],
    next_sealed: &mut [u64],
    pending: &mut Vec<PendingShip>,
    store: &WalSegmentStore,
    grace: Duration,
) {
    while let Ok(event) = receiver.try_recv() {
        if let Some((lane_ref, seq)) =
            apply_shipper_event(event, lanes, next_sealed, pending, store, grace)
        {
            delete_segment_with_retry(lane_ref, store, seq).await;
        }
    }
}

/// Update `pending` for one shipper event; returns `(lane, seq)` when an
/// exported segment should be deleted from the object store.
fn apply_shipper_event<'a>(
    event: SegmentEvent,
    lanes: &'a [Arc<WalLane>],
    next_sealed: &mut [u64],
    pending: &mut Vec<PendingShip>,
    store: &WalSegmentStore,
    grace: Duration,
) -> Option<(&'a Arc<WalLane>, u64)> {
    let (SegmentEvent::Sealed { lane, seq } | SegmentEvent::Exported { lane, seq }) = event;
    let (Some(lane_ref), Some(next)) = (lanes.get(lane), next_sealed.get_mut(lane)) else {
        return None;
    };
    match event {
        SegmentEvent::Sealed { .. } => {
            let from = (*next).min(seq);
            *next = (*next).max(seq.saturating_add(1));
            let due = tokio::time::Instant::now() + grace;
            for sealed in from..=seq {
                // The store is not keeping up; this one stays local-only.
                if pending.len() >= SEGMENT_SHIPPER_QUEUE {
                    metrics::wal_ship_dropped(lane_ref.shard, lane_ref.destination.as_str());
                    continue;
                }
                pending.push(PendingShip {
                    lane,
                    seq: sealed,
                    due,
                    attempts: 0,
                });
            }
            None
        }
        SegmentEvent::Exported { .. } => {
            let waiting = pending
                .iter()
                .position(|ship| ship.lane == lane && ship.seq == seq)
                .map(|index| pending.swap_remove(index));
            // Never uploaded, so the bucket holds nothing to delete, unless
            // the shutdown flush uploaded it outside the shipper.
            if waiting.is_some_and(|ship| ship.attempts == 0) && !store.shutdown_flush_started() {
                metrics::wal_ship_skipped(lane_ref.shard, lane_ref.destination.as_str());
                None
            } else {
                Some((lane_ref, seq))
            }
        }
    }
}

/// Delete a segment from S3 with bounded retries on retryable errors.
async fn delete_segment_with_retry(lane: &WalLane, store: &WalSegmentStore, seq: u64) {
    for attempt in 0..=SEGMENT_DELETE_RETRIES {
        match store.delete_segment(&lane.lane_key, seq).await {
            Ok(()) => return,
            Err(error) => {
                if attempt < SEGMENT_DELETE_RETRIES
                    && error.is_retryable()
                    && !store.is_claimed()
                    && !store.is_retired()
                {
                    sleep(ship_retry_delay(attempt + 1)).await;
                    continue;
                }
                report_ship_failure(lane, seq, &error);
                return;
            }
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(super) enum ShipOutcome {
    /// Uploaded, or no longer owed (exported, gone, permanent rejection, or ceded).
    Done,
    /// Refused before any request while this owner cannot prove it is alive.
    Fenced,
    /// The PUT failed with a retryable error and is worth another attempt.
    Failed,
}

/// Upload one sealed segment, unless it exported first.
pub(super) async fn ship_sealed_segment(lane: &Arc<WalLane>, store: &WalSegmentStore, seq: u64) -> ShipOutcome {
    // Only reached when the segment's `Exported` event was dropped or is still queued.
    if lane.is_exported(seq) {
        metrics::wal_ship_skipped(lane.shard, lane.destination.as_str());
        return ShipOutcome::Done;
    }
    // Checked before reading the segment, so a long fence does not re-read it every second.
    match store.upload_fence() {
        SegmentFence::Live => {}
        SegmentFence::Hold => return ShipOutcome::Fenced,
        SegmentFence::Claimed => return ShipOutcome::Done,
    }
    let Some(bytes) = lane.read_segment_async(seq).await else {
        return ShipOutcome::Done;
    };
    let len = bytes.len() as u64;
    match store.put_segment(&lane.lane_key, seq, bytes).await {
        Ok(()) => {
            metrics::wal_segment_shipped(lane.shard, lane.destination.as_str(), len);
            if lane.is_exported(seq) {
                delete_segment_with_retry(lane, store, seq).await;
            }
            ShipOutcome::Done
        }
        Err(PutSegmentError::Fenced) => ShipOutcome::Fenced,
        Err(PutSegmentError::Claimed) => ShipOutcome::Done,
        Err(PutSegmentError::Store(error)) => {
            report_ship_failure(lane, seq, &error);
            if error.is_retryable() {
                ShipOutcome::Failed
            } else {
                ShipOutcome::Done
            }
        }
    }
}

fn report_ship_failure(lane: &WalLane, seq: u64, error: &crate::aws::S3Error) {
    metrics::wal_ship_failed(lane.shard, lane.destination.as_str(), error.error_kind());
    warn!(
        shard = lane.shard,
        destination = lane.destination.as_str(),
        segment = seq,
        error_kind = error.error_kind(),
        %error,
        "WAL segment shipping failed"
    );
}

pub(super) fn write_cursor(path: &Path, cursor: SegmentCursor) -> Result<(), String> {
    let tmp = path.with_extension("cursor.tmp");
    let mut cursor_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|error| format!("open WAL cursor temp: {error}"))?;
    cursor_file
        .write_all(format!("{} {}", cursor.seq, cursor.offset).as_bytes())
        .map_err(|error| format!("write WAL cursor temp: {error}"))?;
    cursor_file
        .sync_all()
        .map_err(|error| format!("sync WAL cursor temp: {error}"))?;
    drop(cursor_file);
    std::fs::rename(&tmp, path).map_err(|error| format!("rename WAL cursor: {error}"))?;
    if let Some(parent) = path.parent() {
        if let Err(error) = File::open(parent).and_then(|dir| dir.sync_all()) {
            warn!(
                dir = %parent.display(),
                %error,
                "Failed to fsync WAL lane directory after updating cursor"
            );
        }
    }
    Ok(())
}

/// Read a lane cursor. A missing, empty or unparseable cursor reads as the
/// origin, which replays the lane from its oldest surviving segment.
pub(super) fn read_cursor(path: &Path) -> SegmentCursor {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return SegmentCursor::default();
    };
    let mut parts = raw.split_whitespace();
    let (Some(seq), Some(offset)) = (parts.next(), parts.next()) else {
        return SegmentCursor::default();
    };
    let (Ok(seq), Ok(offset)) = (seq.parse::<u64>(), offset.parse::<u64>()) else {
        return SegmentCursor::default();
    };
    SegmentCursor { seq, offset }
}

/// The cursor and ordered sealed segments this lane still owes.
fn lane_replay_segments(lane_ref: &WalLane) -> Result<(SegmentCursor, Vec<u64>), String> {
    let cursor = lane_ref
        .export
        .lock()
        .map_err(|_| "WAL lane mutex poisoned".to_owned())?
        .cursor;
    // The active segment was opened empty by `WalLane::open` and is the one
    // appends are landing in; nothing in it predates this process.
    let active = lane_ref.active_seq.load(Ordering::Acquire);
    let segments = list_segments(&lane_ref.dir)?
        .into_iter()
        .filter(|seq| *seq >= cursor.seq && *seq < active)
        .collect();
    Ok((cursor, segments))
}

/// Every frame in one segment from `start_offset` onward.
///
/// A segment that fails to decode gives up its tail so corruption in one 8 MiB
/// file does not cost the rest of the lane.
fn replay_segment(
    lane: usize,
    lane_ref: &WalLane,
    seq: u64,
    start_offset: u64,
    payload_budget: Option<&Arc<ExportQueuePayloadBudget>>,
) -> Result<Vec<QueuedFrame>, String> {
    let shard = lane / LANES_PER_SHARD;
    let path = segment_path(&lane_ref.dir, seq);
    let mut file = OpenOptions::new()
        .read(true)
        .open(&path)
        .map_err(|error| format!("open WAL replay {}: {error}", path.display()))?;
    let file_len = file
        .metadata()
        .map_err(|error| format!("stat WAL replay {}: {error}", path.display()))?
        .len();
    let recorded_end = lane_ref
        .torn_ends
        .lock()
        .ok()
        .and_then(|ends| ends.get(&seq).copied())
        .map(|end| end.min(file_len));
    let read_limit = recorded_end.unwrap_or(file_len);
    let mut offset = start_offset;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek WAL replay: {error}"))?;
    let mut frames = Vec::new();
    while offset < read_limit {
        let start = offset;
        let mut bounded = (&mut file).take(read_limit - start);
        let frame = match read_wal_frame(&mut bounded, start) {
            Ok(Some(frame)) => frame,
            Ok(None) => break,
            Err(WalReadError::Io(error)) => {
                return Err(format!("read WAL replay {}: {error}", path.display()));
            }
            Err(WalReadError::Corrupt(error)) => {
                warn!(
                    shard,
                    destination = lane_ref.destination.as_str(),
                    segment = seq,
                    offset = start,
                    %error,
                    "Dropping the tail of a corrupt ingest WAL segment"
                );
                break;
            }
        };
        offset = frame.end;
        let queued_bytes = frame.payload.len() as u64;
        let retention_days = replayed_stamp(frame.signal, &frame.payload);
        let payload = FramePayload::from_bytes(Bytes::from(frame.payload), payload_budget);
        frames.push(QueuedFrame {
            shard,
            segment: seq,
            start,
            end: frame.end,
            org_id: frame.org_id,
            queued_bytes,
            signal: frame.signal,
            destination: frame.destination,
            datasource: frame.datasource,
            retention_days,
            row_count: frame.row_count,
            payload,
            // Replayed from disk after a restart: the originating trace is gone.
            source_span: None,
            // Stamped now, not at the original commit, which did not survive
            // the restart: a recovered backlog gets a full `queue_max_age`
            // window to export in instead of being shed on sight.
            enqueued_at: Instant::now(),
        });
    }
    if offset < read_limit {
        if let Ok(mut ends) = lane_ref.torn_ends.lock() {
            ends.insert(seq, offset);
        }
        lane_ref.forget_committed(read_limit - offset);
    }
    Ok(frames)
}

/// Every frame this lane still owes, oldest segment first.
#[cfg(test)]
pub(super) fn replay_lane(lane: usize, lane_ref: &WalLane) -> Result<Vec<QueuedFrame>, String> {
    let (cursor, segments) = lane_replay_segments(lane_ref)?;
    let mut frames = Vec::new();
    for seq in segments {
        let start_offset = if seq == cursor.seq { cursor.offset } else { 0 };
        frames.extend(replay_segment(lane, lane_ref, seq, start_offset, None)?);
    }
    Ok(frames)
}

/// Every frame in a segment downloaded from the object store.
///
/// A segment is a plain frame stream, so this is the replay reader over bytes
/// instead of a file. A truncated or corrupt tail ends the segment rather than
/// failing it: the frames before it are still good.
pub(super) fn decode_segment_frames(bytes: &[u8]) -> Vec<DecodedWalFrame> {
    let mut reader = std::io::Cursor::new(bytes);
    let mut offset = 0u64;
    let mut frames = Vec::new();
    loop {
        match read_wal_frame(&mut reader, offset) {
            Ok(Some(frame)) => {
                offset = frame.end;
                frames.push(frame);
            }
            Ok(None) => return frames,
            Err(error) => {
                warn!(offset, %error, "Dropping the tail of a corrupt recovered WAL segment");
                return frames;
            }
        }
    }
}

/// Read every surviving frame from a pre-segment WAL file, starting at its
/// persisted cursor. Returns an empty vec if the file is absent. Used by
/// `migrate_legacy_files` to relocate frames into lane segments.
fn read_legacy_frames(path: &Path, cursor_path: &Path) -> Result<Vec<DecodedWalFrame>, String> {
    let mut file = match OpenOptions::new().read(true).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("open legacy WAL: {error}")),
    };
    // Pre-segment cursors were a bare byte offset.
    let mut offset = std::fs::read_to_string(cursor_path)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .unwrap_or(0);
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek legacy WAL: {error}"))?;
    let mut frames = Vec::new();
    loop {
        let start = offset;
        let Some(frame) =
            read_wal_frame(&mut file, start).map_err(|error| error.to_string())?
        else {
            break;
        };
        offset = frame.end;
        frames.push(frame);
    }
    Ok(frames)
}

/// A whole WAL frame in one buffer, for frames moved between logs at boot.
pub(super) fn encode_wal_frame(frame: &EncodedFrame) -> Result<Vec<u8>, String> {
    let mut out = wal_frame_head(frame)?;
    out.extend_from_slice(&frame.payload);
    Ok(out)
}

/// Everything of a WAL frame but its payload, which follows it in the segment.
pub(super) fn wal_frame_head(frame: &EncodedFrame) -> Result<Vec<u8>, String> {
    let datasource = frame.datasource.as_bytes();
    let org_id = frame.org_id.as_bytes();
    // Every length below is written into a fixed-width header field, so the
    // conversion is the bounds check.
    let datasource_len =
        u16::try_from(datasource.len()).map_err(|_| "datasource name too long".to_owned())?;
    let org_id_len = u16::try_from(org_id.len()).map_err(|_| "org id too long".to_owned())?;
    let payload_len =
        u32::try_from(frame.payload.len()).map_err(|_| "WAL payload too large".to_owned())?;
    let row_count =
        u32::try_from(frame.row_count).map_err(|_| "WAL row count too large".to_owned())?;
    let mut crc = Crc32::new();
    crc.update(&[signal_tag(frame.signal)]);
    crc.update(&[destination_tag(frame.destination)]);
    crc.update(org_id);
    crc.update(datasource);
    crc.update(&frame.payload);
    let checksum = crc.finalize();

    let mut out = Vec::with_capacity(WAL_V3_HEADER_LEN + org_id.len() + datasource.len());
    out.extend_from_slice(WAL_MAGIC);
    out.push(3);
    out.push(signal_tag(frame.signal));
    out.push(destination_tag(frame.destination));
    out.extend_from_slice(&datasource_len.to_le_bytes());
    out.extend_from_slice(&org_id_len.to_le_bytes());
    out.extend_from_slice(&payload_len.to_le_bytes());
    out.extend_from_slice(&row_count.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(org_id);
    out.extend_from_slice(datasource);
    Ok(out)
}

pub(super) struct DecodedWalFrame {
    pub(super) end: u64,
    pub(super) org_id: String,
    pub(super) signal: TelemetrySignal,
    pub(super) destination: ExportDestination,
    pub(super) datasource: String,
    pub(super) row_count: usize,
    pub(super) payload: Vec<u8>,
}

#[derive(Debug)]
pub(super) enum WalReadError {
    /// On-disk frame was truncated, had invalid magic/tags, or failed checksum/UTF-8 validation.
    Corrupt(String),
    /// Transient or OS-level disk I/O error; unread bytes must not be discarded as corrupt.
    Io(String),
}

impl std::fmt::Display for WalReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Corrupt(message) | Self::Io(message) => f.write_str(message),
        }
    }
}

/// Why a spilled frame's payload could not be read back.
#[derive(Debug)]
pub(super) enum FrameReloadError {
    /// May succeed later, so the frame is still owed.
    Io(String),
    /// The bytes no longer decode and never will.
    Corrupt(String),
    /// The segment is gone from disk, and no uploaded copy holds it.
    Missing(String),
}

/// The payload of the frame at `start` of segment `seq`, from a reader already there.
fn reload_frame(
    reader: &mut impl Read,
    seq: u64,
    start: u64,
    end: u64,
) -> Result<Vec<u8>, FrameReloadError> {
    match read_wal_frame(reader, start) {
        Ok(Some(decoded)) if decoded.end == end => Ok(decoded.payload),
        Ok(Some(decoded)) => Err(FrameReloadError::Corrupt(format!(
            "on-disk WAL frame at ({seq}, {start}) ended at {}, expected {end}",
            decoded.end
        ))),
        Ok(None) => Err(FrameReloadError::Corrupt(format!(
            "missing on-disk WAL frame at segment {seq} offset {start}"
        ))),
        Err(WalReadError::Corrupt(error)) => Err(FrameReloadError::Corrupt(format!(
            "corrupt on-disk WAL frame at ({seq}, {start}): {error}"
        ))),
        Err(WalReadError::Io(error)) => Err(FrameReloadError::Io(format!(
            "read on-disk WAL frame at ({seq}, {start}): {error}"
        ))),
    }
}

fn map_wal_read_error(context: &str, error: &std::io::Error) -> WalReadError {
    if error.kind() == std::io::ErrorKind::UnexpectedEof {
        WalReadError::Corrupt(format!("{context}: {error}"))
    } else {
        WalReadError::Io(format!("{context}: {error}"))
    }
}

#[expect(
    clippy::too_many_lines,
    reason = "a binary header parsed field by field, each with its own bounds check"
)]
pub(super) fn read_wal_frame(
    file: &mut impl Read,
    start: u64,
) -> Result<Option<DecodedWalFrame>, WalReadError> {
    let mut prefix = [0u8; 6];
    let mut read = 0usize;
    while read < prefix.len() {
        match file.read(&mut prefix[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(map_wal_read_error("read WAL header", &error)),
        }
    }
    if read == 0 {
        return Ok(None);
    }
    if read < prefix.len() {
        warn!(offset = start, "Ignoring partial WAL header");
        return Ok(None);
    }
    if &prefix[0..4] != WAL_MAGIC {
        return Err(WalReadError::Corrupt(format!(
            "invalid WAL magic at offset {start}"
        )));
    }
    let version = prefix[4];
    let signal = signal_from_tag(prefix[5]).ok_or_else(|| {
        WalReadError::Corrupt(format!("invalid WAL signal tag {} at offset {start}", prefix[5]))
    })?;

    let (destination, org_id_len, datasource_len, payload_len, row_count, checksum, header_len) =
        match version {
            1 => {
                let mut rest = [0u8; WAL_V1_HEADER_LEN - 6];
                file.read_exact(&mut rest)
                    .map_err(|error| map_wal_read_error("read WAL v1 header", &error))?;
                (
                    ExportDestination::Tinybird,
                    0usize,
                    u16::from_le_bytes([rest[0], rest[1]]) as usize,
                    u32::from_le_bytes([rest[2], rest[3], rest[4], rest[5]]) as usize,
                    u32::from_le_bytes([rest[6], rest[7], rest[8], rest[9]]) as usize,
                    u32::from_le_bytes([rest[10], rest[11], rest[12], rest[13]]),
                    WAL_V1_HEADER_LEN,
                )
            }
            2 => {
                let mut rest = [0u8; WAL_V2_HEADER_LEN - 6];
                file.read_exact(&mut rest)
                    .map_err(|error| map_wal_read_error("read WAL v2 header", &error))?;
                (
                    ExportDestination::Tinybird,
                    u16::from_le_bytes([rest[2], rest[3]]) as usize,
                    u16::from_le_bytes([rest[0], rest[1]]) as usize,
                    u32::from_le_bytes([rest[4], rest[5], rest[6], rest[7]]) as usize,
                    u32::from_le_bytes([rest[8], rest[9], rest[10], rest[11]]) as usize,
                    u32::from_le_bytes([rest[12], rest[13], rest[14], rest[15]]),
                    WAL_V2_HEADER_LEN,
                )
            }
            3 => {
                let mut rest = [0u8; WAL_V3_HEADER_LEN - 6];
                file.read_exact(&mut rest)
                    .map_err(|error| map_wal_read_error("read WAL v3 header", &error))?;
                let destination = destination_from_tag(rest[0]).ok_or_else(|| {
                    WalReadError::Corrupt(format!(
                        "invalid WAL destination tag {} at offset {start}",
                        rest[0]
                    ))
                })?;
                (
                    destination,
                    u16::from_le_bytes([rest[3], rest[4]]) as usize,
                    u16::from_le_bytes([rest[1], rest[2]]) as usize,
                    u32::from_le_bytes([rest[5], rest[6], rest[7], rest[8]]) as usize,
                    u32::from_le_bytes([rest[9], rest[10], rest[11], rest[12]]) as usize,
                    u32::from_le_bytes([rest[13], rest[14], rest[15], rest[16]]),
                    WAL_V3_HEADER_LEN,
                )
            }
            _ => {
                return Err(WalReadError::Corrupt(format!(
                    "unsupported WAL version {version} at offset {start}"
                )))
            }
        };

    let mut org_id = vec![0u8; org_id_len];
    if org_id_len > 0 {
        file.read_exact(&mut org_id)
            .map_err(|error| map_wal_read_error("read WAL org id", &error))?;
    }

    let mut datasource = vec![0u8; datasource_len];
    file.read_exact(&mut datasource)
        .map_err(|error| map_wal_read_error("read WAL datasource", &error))?;
    // The length is an unverified header field (up to 4 GiB), so the buffer
    // grows with the bytes actually read instead of being allocated up front.
    let mut payload = Vec::with_capacity(payload_len.min(WAL_PAYLOAD_PREALLOC_MAX));
    let payload_read = file
        .by_ref()
        .take(payload_len as u64)
        .read_to_end(&mut payload)
        .map_err(|error| map_wal_read_error("read WAL payload", &error))?;
    if payload_read != payload_len {
        return Err(WalReadError::Corrupt(format!(
            "truncated WAL payload at offset {start}"
        )));
    }

    let mut crc = Crc32::new();
    crc.update(&[signal_tag(signal)]);
    if version >= 3 {
        crc.update(&[destination_tag(destination)]);
    }
    if version >= 2 {
        crc.update(&org_id);
    }
    crc.update(&datasource);
    crc.update(&payload);
    if crc.finalize() != checksum {
        return Err(WalReadError::Corrupt(format!(
            "WAL checksum mismatch at offset {start}"
        )));
    }

    let org_id = String::from_utf8(org_id)
        .map_err(|error| WalReadError::Corrupt(format!("WAL org id utf8 error: {error}")))?;
    let datasource = String::from_utf8(datasource)
        .map_err(|error| WalReadError::Corrupt(format!("WAL datasource utf8 error: {error}")))?;
    let end =
        start + header_len as u64 + org_id_len as u64 + datasource_len as u64 + payload_len as u64;
    Ok(Some(DecodedWalFrame {
        end,
        org_id,
        signal,
        destination,
        datasource,
        row_count: row_count.max(1),
        payload,
    }))
}

pub(super) fn signal_tag(signal: TelemetrySignal) -> u8 {
    match signal {
        TelemetrySignal::Traces => 1,
        TelemetrySignal::Logs => 2,
        TelemetrySignal::Metrics => 3,
        TelemetrySignal::SessionReplays => 4,
        TelemetrySignal::SessionEvents => 5,
        TelemetrySignal::ProductEvents => 6,
        TelemetrySignal::AuditTrail => 7,
        TelemetrySignal::Profiles => 8,
    }
}

pub(super) fn signal_from_tag(tag: u8) -> Option<TelemetrySignal> {
    match tag {
        1 => Some(TelemetrySignal::Traces),
        2 => Some(TelemetrySignal::Logs),
        3 => Some(TelemetrySignal::Metrics),
        4 => Some(TelemetrySignal::SessionReplays),
        5 => Some(TelemetrySignal::SessionEvents),
        6 => Some(TelemetrySignal::ProductEvents),
        7 => Some(TelemetrySignal::AuditTrail),
        8 => Some(TelemetrySignal::Profiles),
        _ => None,
    }
}

/// Wire tags are permanent: a WAL file written by one binary is replayed by the
/// next one, so a tag may be added but never reassigned. Tag 3 is burned — it
/// was the Tinybird mirror, and frames carrying it may still sit in
/// `shard-NNN-tinybird_mirror` lane files that this binary no longer opens.
/// Never hand it to a new destination.
pub(super) fn destination_tag(destination: ExportDestination) -> u8 {
    match destination {
        ExportDestination::Tinybird => 1,
        ExportDestination::ClickHouse => 2,
    }
}

pub(super) fn destination_from_tag(tag: u8) -> Option<ExportDestination> {
    match tag {
        1 => Some(ExportDestination::Tinybird),
        2 => Some(ExportDestination::ClickHouse),
        _ => None,
    }
}
