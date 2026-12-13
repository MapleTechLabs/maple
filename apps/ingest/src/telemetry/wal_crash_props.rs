//! Crash-recovery properties of one WAL lane (docs/ingest-wal-durability.md).
//!
//! A generated history appends, fails syncs, tears writes, exports and crashes a
//! real `WalLane` in a temp dir. A crash drops the lane and damages only bytes no
//! sync covered (a frame in flight), since synced bytes survive by contract. After
//! each reopen, `replay_lane` must return every acknowledged, unexported record
//! exactly once and in order, nothing that was never written, and no corrupt
//! record. The oracle is a plain `Vec` of acknowledged ids, not the WAL code.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use proptest::prelude::*;
use proptest::sample::Index;
use proptest::test_runner::{Config, RngAlgorithm, TestCaseError, TestError, TestRng, TestRunner};

use super::wal::{
    encode_wal_frame, file_len, list_segments, read_wal_frame, replay_lane, segment_path,
    wal_frame_head, Delivery, SegmentCursor, WalLane, WalReadError, WalSync,
};
use super::{EncodedFrame, ExportDestination, TelemetrySignal};

const ORG: &str = "org_wal_crash";
const DATASOURCE: &str = "traces";
const CASES: u32 = 96;

/// One step of a history.
#[derive(Clone, Debug)]
enum Op {
    /// Append a record with a payload of `len` filler bytes; it must be acknowledged.
    Append { len: usize },
    /// Append while the sync fails, and optionally while cutting the tail off fails too.
    FailedSync { len: usize, truncate_fails: bool },
    /// The disk takes `after` bytes of the frame and then fails the write.
    TornWrite {
        len: usize,
        after: u64,
        truncate_fails: bool,
    },
    /// The exporter finishes the next `take` records the lane holds.
    Export { take: usize },
    /// The process dies, an in-flight write leaves `Damage`, and the lane boots again.
    Crash(Damage),
}

/// What an unsynced write leaves at the end of the newest segment when the process dies.
#[derive(Clone, Debug)]
enum Damage {
    Clean,
    /// A prefix of a new frame, possibly all of it (written, never synced or acknowledged).
    Prefix {
        len: usize,
        keep: Index,
    },
    /// A whole new frame with one byte flipped.
    Flip {
        len: usize,
        at: Index,
        xor: u8,
    },
    Garbage(Vec<u8>),
}

#[derive(Clone, Debug)]
struct History {
    segment_max_bytes: u64,
    ops: Vec<Op>,
}

fn damage() -> impl Strategy<Value = Damage> {
    prop_oneof![
        2 => Just(Damage::Clean),
        3 => (0usize..120, any::<Index>()).prop_map(|(len, keep)| Damage::Prefix { len, keep }),
        2 => (0usize..120, any::<Index>(), 1u8..=255)
            .prop_map(|(len, at, xor)| Damage::Flip { len, at, xor }),
        1 => proptest::collection::vec(any::<u8>(), 1..64).prop_map(Damage::Garbage),
    ]
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        8 => (0usize..160).prop_map(|len| Op::Append { len }),
        1 => (0usize..160, any::<bool>())
            .prop_map(|(len, truncate_fails)| Op::FailedSync { len, truncate_fails }),
        1 => (0usize..160, 1u64..260, any::<bool>()).prop_map(|(len, after, truncate_fails)| {
            Op::TornWrite { len, after, truncate_fails }
        }),
        3 => (0usize..6).prop_map(|take| Op::Export { take }),
        2 => damage().prop_map(Op::Crash),
    ]
}

fn history() -> impl Strategy<Value = History> {
    // 1 seals after every frame, u64::MAX never seals; the others rotate every few frames.
    let segment_max_bytes = prop_oneof![Just(1u64), Just(260), Just(700), Just(u64::MAX)];
    (segment_max_bytes, proptest::collection::vec(op(), 1..48)).prop_map(
        |(segment_max_bytes, ops)| History {
            segment_max_bytes,
            ops,
        },
    )
}

/// The payload of record `id`: the id, then filler that depends on it.
fn payload(id: u32, len: usize) -> Vec<u8> {
    let mut out = id.to_le_bytes().to_vec();
    out.extend((0..len).map(|i| (id as usize).wrapping_mul(31).wrapping_add(i) as u8));
    out
}

fn record_id(payload: &[u8]) -> Option<u32> {
    let bytes: [u8; 4] = payload.get(..4)?.try_into().ok()?;
    Some(u32::from_le_bytes(bytes))
}

fn frame(payload: &[u8]) -> EncodedFrame {
    EncodedFrame {
        routing_key: 0,
        org_id: ORG.to_owned(),
        signal: TelemetrySignal::Traces,
        destination: ExportDestination::Tinybird,
        datasource: DATASOURCE.to_owned(),
        retention_days: None,
        row_count: 1,
        payload: payload.to_vec().into(),
    }
}

/// One record a recovery handed back, with where it sits in the lane.
#[derive(Clone, Debug)]
struct Replayed {
    seq: u64,
    start: u64,
    end: u64,
    org_id: String,
    datasource: String,
    payload: Vec<u8>,
}

/// A record the lane holds past its cursor, in lane order; drives exports.
#[derive(Clone, Copy, Debug)]
struct Held {
    id: u32,
    seq: u64,
    start: u64,
    end: u64,
}

#[derive(Default)]
struct Model {
    next_id: u32,
    /// The true payload of every record a write ever started, acknowledged or not.
    written: BTreeMap<u32, Vec<u8>>,
    /// Acknowledged records and where delivery said each landed: (segment, start, end).
    acked: BTreeMap<u32, (u64, u64, u64)>,
    /// The oracle: acknowledged and not yet exported, in acknowledgement order.
    owed: Vec<u32>,
    exported: BTreeSet<u32>,
    held: Vec<Held>,
    cursor: Option<SegmentCursor>,
}

impl Model {
    fn new_record(&mut self, len: usize) -> (u32, Vec<u8>) {
        let id = self.next_id;
        self.next_id += 1;
        let bytes = payload(id, len);
        self.written.insert(id, bytes.clone());
        (id, bytes)
    }
}

/// How many bytes the frame holding `payload` takes in a segment.
fn frame_len(payload: &[u8]) -> u64 {
    encode_wal_frame(&frame(payload)).map_or(0, |bytes| bytes.len() as u64)
}

/// The recovery law. Acknowledged records come back exactly once, in order, and only
/// while unexported; any other record was written in full (an unacknowledged write
/// may survive a crash: at-least-once) and is byte for byte what was written. Each
/// spans exactly one frame, and an acknowledged one sits where delivery reported it.
fn check_recovery(model: &Model, replayed: &[Replayed]) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    let mut acked_order = Vec::new();
    for (index, record) in replayed.iter().enumerate() {
        let id = record_id(&record.payload)
            .ok_or_else(|| format!("record {index} is too short to be a written record"))?;
        let Some(written) = model.written.get(&id) else {
            return Err(format!("record {index} (id {id}) was never written"));
        };
        if *written != record.payload || record.org_id != ORG || record.datasource != DATASOURCE {
            return Err(format!(
                "record {index} (id {id}) differs from what was written"
            ));
        }
        if !seen.insert(id) {
            return Err(format!("record {id} replayed twice"));
        }
        if model.exported.contains(&id) {
            return Err(format!("record {id} replayed after it was exported"));
        }
        if record.end.checked_sub(record.start) != Some(frame_len(&record.payload)) {
            return Err(format!(
                "record {id} replayed at {}..{}, not one frame",
                record.start, record.end
            ));
        }
        if let Some(at) = model.acked.get(&id) {
            let replayed_at = (record.seq, record.start, record.end);
            if replayed_at != *at {
                return Err(format!(
                    "record {id} replayed at {replayed_at:?}, acknowledged at {at:?}"
                ));
            }
            acked_order.push(id);
        }
    }
    if acked_order != model.owed {
        return Err(format!(
            "acknowledged records replayed as {acked_order:?}, owed {:?}",
            model.owed
        ));
    }
    Ok(())
}

/// How the lane is read back after a reopen. The real one is `replay_lane`; the
/// calibrations swap in broken readers to prove the law rejects them.
type Recover = fn(&WalLane, Option<SegmentCursor>) -> Result<Vec<Replayed>, String>;

fn real_recovery(lane: &WalLane, _cursor: Option<SegmentCursor>) -> Result<Vec<Replayed>, String> {
    Ok(replay_lane(0, lane)?
        .into_iter()
        .map(|frame| Replayed {
            seq: frame.segment,
            start: frame.start,
            end: frame.end,
            payload: frame
                .payload
                .as_inline()
                .map(|b| b.to_vec())
                .unwrap_or_default(),
            org_id: frame.org_id,
            datasource: frame.datasource,
        })
        .collect())
}

/// A lane directory this case created, so it starts empty; removed however the case ends.
struct TempLane(PathBuf);

impl TempLane {
    fn new() -> Result<Self, TestCaseError> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        // `create_dir` fails on an existing path, so a leftover from an earlier run is skipped.
        for _ in 0..1000 {
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("maple-ingest-wal-crash-{}-{n}", std::process::id()));
            match std::fs::create_dir(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(TestCaseError::fail(e.to_string())),
            }
        }
        Err(TestCaseError::fail("no free lane directory name"))
    }
}

impl Drop for TempLane {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.0));
    }
}

struct Harness {
    dir: TempLane,
    segment_max_bytes: u64,
    fail_sync: Arc<AtomicBool>,
    recover: Recover,
}

impl Harness {
    fn open(&self) -> Result<WalLane, TestCaseError> {
        let fail_sync = Arc::clone(&self.fail_sync);
        // Page cache survives the simulated crash, so a real fsync adds only time.
        let sync: WalSync = Arc::new(move |_: &File| {
            if fail_sync.load(Ordering::SeqCst) {
                Err(std::io::Error::other("injected fsync failure"))
            } else {
                Ok(())
            }
        });
        WalLane::open(
            0,
            ExportDestination::Tinybird,
            &self.dir.0,
            self.segment_max_bytes,
            u64::MAX,
            sync,
        )
        .map_err(TestCaseError::fail)
    }

    /// Append one new record. `Some` with its position if it was acknowledged.
    fn append(
        lane: &WalLane,
        model: &mut Model,
        len: usize,
    ) -> Result<Option<(u32, (u64, u64, u64))>, TestCaseError> {
        let (id, bytes) = model.new_record(len);
        let head = wal_frame_head(&frame(&bytes)).map_err(TestCaseError::fail)?;
        let landed = Arc::new(Mutex::new(None));
        let deliver: Delivery = {
            let landed = Arc::clone(&landed);
            Box::new(move |seq, start, end| {
                *landed.lock().expect("delivery slot") = Some((seq, start, end));
            })
        };
        let result = lane.append_blocking(&head, &bytes, true, deliver);
        let landed = *landed.lock().expect("delivery slot");
        match (result, landed) {
            (Ok(_), Some(at)) => Ok(Some((id, at))),
            (Ok(_), None) => Err(TestCaseError::fail("acknowledged without delivery")),
            (Err(_), None) => Ok(None),
            (Err(_), Some(_)) => Err(TestCaseError::fail("delivered a refused frame")),
        }
    }

    fn crash(
        &self,
        lane: WalLane,
        model: &mut Model,
        damage: &Damage,
    ) -> Result<WalLane, TestCaseError> {
        let dir = lane.dir.clone();
        drop(lane);
        let newest = list_segments(&dir)
            .map_err(TestCaseError::fail)?
            .last()
            .copied()
            .ok_or_else(|| TestCaseError::fail("a lane always has an active segment"))?;
        let tail = match damage {
            Damage::Clean => Vec::new(),
            Damage::Prefix { len, keep } => {
                let (_, bytes) = model.new_record(*len);
                let full = encode_wal_frame(&frame(&bytes)).map_err(TestCaseError::fail)?;
                full[..1 + keep.index(full.len())].to_vec()
            }
            Damage::Flip { len, at, xor } => {
                let (_, bytes) = model.new_record(*len);
                let mut full = encode_wal_frame(&frame(&bytes)).map_err(TestCaseError::fail)?;
                let at = at.index(full.len());
                full[at] ^= xor;
                full
            }
            Damage::Garbage(bytes) => bytes.clone(),
        };
        if !tail.is_empty() {
            let mut file = OpenOptions::new()
                .append(true)
                .open(segment_path(&dir, newest))
                .map_err(|e| TestCaseError::fail(e.to_string()))?;
            file.write_all(&tail)
                .map_err(|e| TestCaseError::fail(e.to_string()))?;
        }
        let lane = self.open()?;
        let replayed = (self.recover)(&lane, model.cursor).map_err(TestCaseError::fail)?;
        check_recovery(model, &replayed).map_err(TestCaseError::fail)?;
        model.held = replayed
            .iter()
            .filter_map(|r| {
                Some(Held {
                    id: record_id(&r.payload)?,
                    seq: r.seq,
                    start: r.start,
                    end: r.end,
                })
            })
            .collect();
        Ok(lane)
    }

    fn export(lane: &WalLane, model: &mut Model, take: usize) -> Result<(), TestCaseError> {
        let take = take.min(model.held.len());
        let Some(last) = take.checked_sub(1).map(|i| model.held[i]) else {
            return Ok(());
        };
        let done: Vec<Held> = model.held.drain(..take).collect();
        let bytes = done.iter().map(|h| h.end - h.start).sum();
        let cursor = SegmentCursor {
            seq: last.seq,
            offset: last.end,
        };
        lane.mark_exported_blocking(cursor, bytes)
            .map_err(TestCaseError::fail)?;
        model.cursor = Some(cursor);
        for held in done {
            model.exported.insert(held.id);
            model.owed.retain(|id| *id != held.id);
        }
        Ok(())
    }

    fn run(history: &History, recover: Recover) -> Result<(), TestCaseError> {
        let harness = Self {
            dir: TempLane::new()?,
            segment_max_bytes: history.segment_max_bytes,
            fail_sync: Arc::new(AtomicBool::new(false)),
            recover,
        };
        let mut model = Model::default();
        let mut lane = harness.open()?;
        for op in &history.ops {
            match op {
                Op::Append { len } => {
                    let (id, (seq, start, end)) = Self::append(&lane, &mut model, *len)?
                        .ok_or_else(|| TestCaseError::fail("a healthy append was refused"))?;
                    model.acked.insert(id, (seq, start, end));
                    model.owed.push(id);
                    model.held.push(Held {
                        id,
                        seq,
                        start,
                        end,
                    });
                }
                Op::FailedSync {
                    len,
                    truncate_fails,
                } => {
                    harness.fail_sync.store(true, Ordering::SeqCst);
                    lane.fail_truncate.store(*truncate_fails, Ordering::SeqCst);
                    let outcome = Self::append(&lane, &mut model, *len);
                    harness.fail_sync.store(false, Ordering::SeqCst);
                    lane.fail_truncate.store(false, Ordering::SeqCst);
                    if outcome?.is_some() {
                        return Err(TestCaseError::fail(
                            "acknowledged a frame whose sync failed",
                        ));
                    }
                }
                Op::TornWrite {
                    len,
                    after,
                    truncate_fails,
                } => {
                    lane.torn_write_after.store(*after, Ordering::SeqCst);
                    lane.fail_truncate.store(*truncate_fails, Ordering::SeqCst);
                    let outcome = Self::append(&lane, &mut model, *len);
                    lane.fail_truncate.store(false, Ordering::SeqCst);
                    if outcome?.is_some() {
                        return Err(TestCaseError::fail("acknowledged a torn frame"));
                    }
                }
                Op::Export { take } => Self::export(&lane, &mut model, *take)?,
                Op::Crash(damage) => lane = harness.crash(lane, &mut model, damage)?,
            }
        }
        drop(harness.crash(lane, &mut model, &Damage::Clean)?);
        Ok(())
    }
}

fn runner(cases: u32) -> TestRunner {
    let config = Config {
        cases,
        failure_persistence: None,
        ..Config::default()
    };
    TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha))
}

proptest! {
    #![proptest_config(Config { cases: CASES, failure_persistence: None, ..Config::default() })]

    #[test]
    fn wal_recovery_replays_each_acknowledged_record_once_in_order(history in history()) {
        Harness::run(&history, real_recovery)?;
    }
}

#[test]
fn wal_recovery_property_holds_on_a_fixed_seed() {
    runner(CASES)
        .run(&history(), |h| Harness::run(&h, real_recovery))
        .expect("WAL recovery law");
}

// Calibrations: broken readers the law must reject within the fixed-seed budget.

/// Every frame of `seq` from `offset`; `keep_torn` returns a corrupt tail as a record.
fn read_segment(
    lane: &WalLane,
    seq: u64,
    offset: u64,
    keep_torn: bool,
) -> Result<Vec<Replayed>, String> {
    let path = segment_path(&lane.dir, seq);
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let mut file = File::open(&path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut start = offset;
    let mut out = Vec::new();
    loop {
        match read_wal_frame(&mut file, start) {
            Ok(Some(frame)) => {
                out.push(Replayed {
                    seq,
                    start,
                    end: frame.end,
                    org_id: frame.org_id,
                    datasource: frame.datasource,
                    payload: frame.payload,
                });
                start = frame.end;
            }
            Ok(None) => return Ok(out),
            Err(WalReadError::Corrupt(_)) if keep_torn => {
                let tail = bytes.get(start as usize..).unwrap_or_default().to_vec();
                out.push(Replayed {
                    seq,
                    start,
                    end: bytes.len() as u64,
                    org_id: ORG.to_owned(),
                    datasource: DATASOURCE.to_owned(),
                    payload: tail,
                });
                return Ok(out);
            }
            Err(WalReadError::Corrupt(_)) => return Ok(out),
            Err(WalReadError::Io(error)) => return Err(error),
        }
    }
}

fn sealed_segments(lane: &WalLane) -> Result<Vec<u64>, String> {
    let active = lane.active_seq.load(Ordering::Acquire);
    Ok(list_segments(&lane.dir)?
        .into_iter()
        .filter(|seq| *seq < active)
        .collect())
}

/// Ignores the cursor, so exported records come back.
fn replay_ignoring_cursor(
    lane: &WalLane,
    _: Option<SegmentCursor>,
) -> Result<Vec<Replayed>, String> {
    let mut out = Vec::new();
    for seq in sealed_segments(lane)? {
        out.extend(read_segment(lane, seq, 0, false)?);
    }
    Ok(out)
}

/// Honours the cursor but returns a torn tail as if it were a record.
fn replay_keeping_torn_tail(
    lane: &WalLane,
    cursor: Option<SegmentCursor>,
) -> Result<Vec<Replayed>, String> {
    let cursor = cursor.unwrap_or_default();
    let mut out = Vec::new();
    for seq in sealed_segments(lane)?
        .into_iter()
        .filter(|seq| *seq >= cursor.seq)
    {
        let offset = if seq == cursor.seq { cursor.offset } else { 0 };
        out.extend(read_segment(lane, seq, offset, true)?);
    }
    Ok(out)
}

/// Honours the cursor but gives up on the lane at the first torn segment.
fn replay_stopping_at_torn_segment(
    lane: &WalLane,
    cursor: Option<SegmentCursor>,
) -> Result<Vec<Replayed>, String> {
    let cursor = cursor.unwrap_or_default();
    let mut out = Vec::new();
    for seq in sealed_segments(lane)?
        .into_iter()
        .filter(|seq| *seq >= cursor.seq)
    {
        let offset = if seq == cursor.seq { cursor.offset } else { 0 };
        let frames = read_segment(lane, seq, offset, false)?;
        let read_to = frames.last().map_or(offset, |f| f.end);
        out.extend(frames);
        if read_to < file_len(&segment_path(&lane.dir, seq)) {
            break;
        }
    }
    Ok(out)
}

/// The law must reject `recover`, and for one of the `reasons` the broken reader causes.
fn assert_rejected(recover: Recover, reasons: &[&str]) {
    match runner(CASES).run(&history(), |h| Harness::run(&h, recover)) {
        Err(TestError::Fail(reason, _)) => {
            let reason = reason.to_string();
            assert!(
                reasons.iter().any(|r| reason.contains(r)),
                "rejected for another reason: {reason}"
            );
        }
        outcome => panic!("the law did not reject the broken recovery: {outcome:?}"),
    }
}

#[test]
fn calibration_rejects_a_recovery_that_replays_exported_records() {
    assert_rejected(replay_ignoring_cursor, &["after it was exported"]);
}

#[test]
fn calibration_rejects_a_recovery_that_returns_a_torn_tail() {
    assert_rejected(
        replay_keeping_torn_tail,
        &[
            "too short",
            "never written",
            "differs from what was written",
        ],
    );
}

#[test]
fn calibration_rejects_a_recovery_that_stops_at_a_torn_segment() {
    assert_rejected(
        replay_stopping_at_torn_segment,
        &["acknowledged records replayed as"],
    );
}

/// Acknowledged records at their acknowledged place; others alone in segment 1.
fn replayed(model: &Model, ids: &[u32]) -> Vec<Replayed> {
    ids.iter()
        .map(|id| {
            let payload = model
                .written
                .get(id)
                .cloned()
                .unwrap_or_else(|| payload(*id, 3));
            let acked_at = model.acked.get(id).copied();
            let (seq, start, end) = acked_at.unwrap_or((1, 0, frame_len(&payload)));
            Replayed {
                seq,
                start,
                end,
                org_id: ORG.to_owned(),
                datasource: DATASOURCE.to_owned(),
                payload,
            }
        })
        .collect()
}

#[test]
fn calibration_check_rejects_each_wrong_replay() {
    let mut model = Model::default();
    let mut offset = 0;
    for len in [0, 5, 9, 2] {
        let (id, bytes) = model.new_record(len);
        let end = offset + frame_len(&bytes);
        model.acked.insert(id, (0, offset, end));
        model.owed.push(id);
        offset = end;
    }
    // Record 4 was written but never acknowledged; record 0 was exported.
    model.new_record(7);
    model.owed.remove(0);
    model.exported.insert(0);
    assert_eq!(
        check_recovery(&model, &replayed(&model, &[1, 2, 3])),
        Ok(())
    );
    assert_eq!(
        check_recovery(&model, &replayed(&model, &[1, 4, 2, 3])),
        Ok(())
    );

    let wrong: [(&str, Vec<Replayed>); 5] = [
        ("dropped", replayed(&model, &[1, 3])),
        ("reordered", replayed(&model, &[2, 1, 3])),
        ("duplicated", replayed(&model, &[1, 2, 2, 3])),
        ("exported", replayed(&model, &[0, 1, 2, 3])),
        ("never written", replayed(&model, &[1, 2, 3, 99])),
    ];
    for (name, records) in wrong {
        assert!(
            check_recovery(&model, &records).is_err(),
            "accepted a {name} replay"
        );
    }
    let mut corrupt = replayed(&model, &[1, 2, 3]);
    corrupt[1].payload.pop();
    assert!(
        check_recovery(&model, &corrupt).is_err(),
        "accepted a corrupt record"
    );
    // A second record that claims to start at 0 would debit its predecessor's bytes again.
    let mut misplaced = replayed(&model, &[1, 2, 3]);
    misplaced[1].start = 0;
    let mut shifted = replayed(&model, &[1, 2, 3]);
    shifted[1].start += 1;
    shifted[1].end += 1;
    for (name, records) in [("misplaced", misplaced), ("shifted", shifted)] {
        assert!(
            check_recovery(&model, &records).is_err(),
            "accepted a {name} record"
        );
    }
}
