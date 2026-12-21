// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { lstat, rm, statfs } from "node:fs/promises"
import { dirname, join, parse, relative, resolve, sep } from "node:path"
import { Number as Num, Clock, DateTime, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import type { Chdb } from "../chdb"
import { describeError } from "../store-errors"
import { CHDB_VERSION, MAPLE_VERSION } from "../version"
import { readRawTelemetryRetentionDays } from "../chdb"
import { LOCAL_SCHEMA_MANIFEST, SCHEMA_FINGERPRINT } from "../schema-identity"
import { ttlDaysFromDefinition } from "../schema-manifest"

export { ttlDaysFromDefinition }
import {
	acquireCheckpointPin,
	parseCheckpointSelector,
	checkpointPinsRoot,
	releaseCheckpointPin,
	resolveCheckpoint,
	withMaintenanceLock,
	withRestoredCheckpoint,
	type CheckpointManifest,
} from "../checkpoints"
import {
	type DurableFileError,
	durableJson,
	durableRename,
	durableWrite,
	syncDirectory,
	syncTree,
} from "../durable-files"
import { type ArchiveTuning, tuningRecord } from "./config"
import { retireLegacyCalibration } from "./legacy-calibration"
import {
	type ArchiveShardRecord,
	type ArchiveGenerationManifest,
	parseArchiveActivePointer,
	readArchiveGenerationManifest,
	verifyGenerationShards,
} from "./manifest"
import { sha256FileSync } from "../checkpoint-digest"
import { ArchiveCreateRefusedError, ArchiveError, refuse } from "./errors"
import { NonNegativeSafeInt } from "./schemas"
import {
	activePointerPath,
	archiveRoot,
	assertArchiveRootSeparate,
	assertNoSymlink,
	assertNoSymlinkSync,
	assertRealDirectory,
	assertRealFile,
	assertRealFileSync,
	buildingGenerationRoot,
	buildingRoot,
	classifyArchivePathSync,
	ensurePrivateDirectory,
	generationManifestPath,
	generationRoot,
	newArchiveGenerationId,
	nextMidnightUtc,
	rangeRoot,
	validateSealedRangeDate,
} from "./paths"
import { type ArchiveSignal, archiveSignal } from "./signals"
import { COMPLEX_DIGEST_ALGORITHM, exportSignalShards, type WrittenShard } from "./export"
import {
	advancePhase,
	archiveCompletedOperation,
	assertPointerConsistent,
	inspectActiveOperation,
	migrateActiveIntentIfLegacy,
	migrateV2CreateIntent,
	ownedPathsFor,
	parseArchiveOperationIntent,
	phaseAtLeast,
	resolveBaseActiveGenerationId,
	writeInitialIntent,
	type ArchiveOperationIntent,
	type ArchiveOperationPhase,
	type CreateOperationIntent,
} from "./journal"
import { assertCatalogExact, rebuildCatalog } from "./listing"
import {
	decideReconciliation,
	digestOfIntent,
	type ReconciliationDecision,
	type ReconciliationInspection,
	type ReconciliationSnapshot,
} from "./reconcile"
import { encodeJson, decodeJsonSync } from "../json"

/** Every expected failure of an archive create or reconcile. */
export type ArchiveGenerationError = ArchiveError | ArchiveCreateRefusedError

/** Keep archive failures as they are; anything else surfaces with its own message. */
const toGenerationError = (cause: unknown): ArchiveGenerationError =>
	Schema.is(ArchiveCreateRefusedError)(cause) || Schema.is(ArchiveError)(cause)
		? cause
		: new ArchiveError({ message: describeError(cause) })

const toArchiveError = (cause: unknown): ArchiveError =>
	Schema.is(ArchiveError)(cause) ? cause : new ArchiveError({ message: describeError(cause) })

/** chDB calls, reads, hashes and path builders fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: toArchiveError })

/** A Promise API owned by checkpoints; its rejection keeps its own message. */
const awaitPromise = <A>(run: () => Promise<A>): Effect.Effect<A, ArchiveError> =>
	Effect.tryPromise({ try: run, catch: toArchiveError })

/** A durable write failure keeps the syscall's message. */
const durable = <A>(write: Effect.Effect<A, DurableFileError>): Effect.Effect<A, ArchiveError> =>
	write.pipe(Effect.mapError((error) => new ArchiveError({ message: error.message })))

/** Run a test fault seam; whatever it throws surfaces with its own message. */
const fault = (hook: (() => void | Promise<void>) | undefined): Effect.Effect<void, ArchiveError> =>
	hook === undefined ? Effect.void : awaitPromise(() => Promise.resolve(hook()))

const decodeJsonRecord = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

// Archive generation write, validation, promotion, and reconciliation.
//
// One archive operation seals a fixed UTC day for one signal by exporting it
// from a restored checkpoint into bounded Parquet shards, validating every
// shard, publishing an authoritative manifest, and atomically selecting the new
// generation through the active pointer. Late arrivals create a new generation
// that supersedes the old; the old generation is retained, never deleted and
// never scanned for TraceId deduplication.
//
// The whole operation holds the checkpoint maintenance lock so it cannot overlap
// checkpoint creation, restore, reset, or another archive operation. It pins
// the source checkpoint inside the lock so retention cannot delete it between
// resolution and export. Uncertain or incomplete state is preserved and
// reported; only provably owned `building/<gen>/` temporary output is removed.

export interface ArchiveGenerationFaults {
	/** Pause after all pre-lock checks but before maintenance-lock acquisition. */
	readonly beforeMaintenanceLock?: () => void | Promise<void>
	readonly afterPinAcquired?: () => void | Promise<void>
	readonly afterScratchRestored?: () => void | Promise<void>
	readonly afterBuildingCreated?: () => void | Promise<void>
	readonly afterShardsWritten?: () => void | Promise<void>
	readonly afterFirstDurableShard?: () => void
	readonly afterValidationComplete?: () => void | Promise<void>
	readonly afterManifestWritten?: () => void | Promise<void>
	readonly afterGenerationRenamed?: () => void | Promise<void>
	readonly afterGenerationPromoted?: () => void | Promise<void>
	readonly afterCatalogAppended?: () => void | Promise<void>
	readonly afterPinRemovedBeforeJournal?: () => void | Promise<void>
	readonly afterPinReleased?: () => void | Promise<void>
	// Pre-boundary seams for crash-safety validation (Gate 3). The after-* hooks
	// above fire AFTER a durable boundary completes; they cannot inject a crash
	// DURING the boundary (e.g. between a durable write and the journal advance
	// that records it). These pre-boundary seams let the crash harness SIGKILL at
	// the exact intra-boundary points where unwinding or the finally would mask a
	// real crash. They are a committed test seam, not a production switch.
	readonly beforeIntentDurable?: () => void | Promise<void>
	readonly beforePinAcquired?: () => void | Promise<void>
	readonly beforeScratchAllocated?: () => void | Promise<void>
	readonly beforeBuildingCreated?: () => void | Promise<void>
	readonly beforeManifestDurable?: () => void | Promise<void>
	readonly beforeGenerationPromoted?: () => void | Promise<void>
	readonly beforeActivePointerUpdated?: () => void | Promise<void>
	readonly beforeCatalogAppended?: () => void | Promise<void>
	readonly beforePinReleased?: () => void | Promise<void>
	readonly beforeScratchRemoved?: () => void | Promise<void>
	readonly beforeOperationArchived?: () => void | Promise<void>
}

export interface ArchiveGenerationOptions {
	/** Let a generation with fewer rows supersede the active one. Without it a
	 * re-export of a day the live store has partly expired would replace the only
	 * full archive with a smaller one that `archive gc` then made permanent. */
	readonly allowShrink?: boolean
}

const DAY_MS = 86_400_000

/**
 * Refuse a UTC day that TTL may already have thinned. Raw tables drop a whole
 * day at UTC midnight `retentionDays` after it, so a day whose expiry is at or
 * before `asOfMs` can be partial in the source and must not be sealed.
 */
export const assertRangeWithinRetention = (
	signal: string,
	rangeDate: string,
	retentionDays: number | null,
	asOfMs: number,
): Effect.Effect<void, ArchiveCreateRefusedError> => {
	if (retentionDays === null) return Effect.void
	const expiresAtMs = Num.sum(
		DateTime.makeUnsafe(`${rangeDate}T00:00:00.000Z`).epochMilliseconds,
		Num.multiply(retentionDays, DAY_MS),
	)
	if (expiresAtMs <= asOfMs) {
		return Effect.fail(
			new ArchiveCreateRefusedError({
				reason: "retention",
				message:
					`refusing archive create: ${signal} ${rangeDate} is past its ${retentionDays}-day retention ` +
					`(expired ${DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs))}), so the live store may hold only part of it`,
			}),
		)
	}
	return Effect.void
}

/** Refuse to let a smaller export replace the active generation. */
export const assertNoArchiveShrink = (
	signal: string,
	rangeDate: string,
	activeRowCount: number | null,
	sourceRowCount: number,
	allowShrink: boolean,
): Effect.Effect<void, ArchiveCreateRefusedError> => {
	if (activeRowCount === null || sourceRowCount >= activeRowCount || allowShrink) return Effect.void
	return Effect.fail(
		new ArchiveCreateRefusedError({
			reason: "shrink",
			message:
				`refusing archive create: ${signal} ${rangeDate} would replace the active generation's ` +
				`${activeRowCount} rows with ${sourceRowCount}; pass --allow-shrink if the smaller set is intended`,
		}),
	)
}

/** The bundled TTL raised to any configured floor: the longest a day can live. */
const maximumRetentionDays = (
	dataDir: string,
	signal: string,
): Effect.Effect<number | null, ArchiveError> => {
	const bundled = Option.getOrUndefined(
		Arr.findFirst(LOCAL_SCHEMA_MANIFEST.objects, (object) => object.name === signal),
	)?.ttl
	const days = bundled === undefined ? null : ttlDaysFromDefinition(`TTL ${bundled}`)
	if (days === null) return Effect.succeed(null)
	return io(() => Num.ReducerMax.combine(days, readRawTelemetryRetentionDays(dataDir) ?? 0))
}

const ArchivedRowCount = Schema.Struct({ archivedRowCount: NonNegativeSafeInt })
const decodeArchivedRowCount = Schema.decodeUnknownOption(Schema.fromJsonString(ArchivedRowCount))

/** Only the row count, so an active generation in a manifest format this build
 * no longer reads can still be re-exported (and still guards against shrink). */
const activeGenerationRowCount = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
): Effect.Effect<number | "unreadable", ArchiveError> =>
	Effect.gen(function* () {
		const path = yield* io(() => generationManifestPath(archiveDir, signal, rangeDate, generationId))
		yield* assertNoSymlinkSync(archiveDir, path, "archive manifest")
		// A missing manifest is as unreadable as a malformed one: --allow-shrink replaces it.
		if (!existsSync(path)) return "unreadable"
		yield* assertRealFileSync(path, "archive manifest")
		const text = yield* io(() => readFileSync(path, "utf8"))
		const decoded = decodeArchivedRowCount(text)
		return Option.isSome(decoded) ? decoded.value.archivedRowCount : "unreadable"
	})

const EngineFullRow = Schema.Struct({ engine_full: Schema.String })
const decodeEngineFullRow = Schema.decodeUnknownOption(Schema.fromJsonString(EngineFullRow))

/** The TTL the restored checkpoint actually carries for one raw table. */
const restoredRetentionDays = (
	db: { query: (sql: string, format?: string) => string },
	signal: ArchiveSignal,
): Effect.Effect<number | null, ArchiveError> =>
	io(() =>
		db.query(
			`SELECT engine_full FROM system.tables WHERE database = 'default' AND name = '${signal.name}'`,
			"JSONEachRow",
		),
	).pipe(
		Effect.map((text) => {
			const row = decodeEngineFullRow(
				Option.getOrElse(
					Arr.findFirst(Str.split("\n")(text), (line) => Str.trim(line).length > 0),
					() => "",
				),
			)
			return Option.isSome(row) ? ttlDaysFromDefinition(row.value.engine_full) : null
		}),
	)

export interface ArchiveGenerationResult {
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
	readonly shardCount: number
	readonly archivedRowCount: number
	readonly superseded: string | null
}

const checkpointFingerprint = (manifest: CheckpointManifest): string =>
	`${manifest.checkpointId}:${manifest.createdAt}:${manifest.backupBytes}`

const toShardRecord = (shard: WrittenShard): ArchiveShardRecord => ({
	name: shard.name,
	rowCount: shard.rowCount,
	minEventTimeUnixNano: shard.minEventTimeUnixNano,
	maxEventTimeUnixNano: shard.maxEventTimeUnixNano,
	sha256: shard.sha256,
	bytes: shard.bytes,
	columns: shard.columns,
	complexDigest: shard.complexDigest,
	complexDigestAlgorithm: COMPLEX_DIGEST_ALGORITHM,
})

export interface FreeSpaceSnapshot {
	readonly identity: string
	readonly path: string
	readonly freeBytes: number
}

const addRequiredBytes = (
	label: string,
	...parts: readonly number[]
): Effect.Effect<number, ArchiveError> => {
	if (Arr.some(parts, (part) => !Number.isSafeInteger(part) || part < 0)) {
		return refuse(`${label} free-space requirement contains an invalid byte count`)
	}
	const total = Arr.reduce(parts, 0, (sum, part) => Num.sum(sum, part))
	if (!Number.isSafeInteger(total))
		return refuse(`${label} free-space requirement exceeds the safe integer range`)
	return Effect.succeed(total)
}

/** Apply the archive-output and checkpoint-restore requirements independently,
 * or as one combined requirement when both paths live on the same device. */
export const assertArchiveScratchFreeSpace = (
	archive: FreeSpaceSnapshot,
	scratch: FreeSpaceSnapshot,
	minFreeSpaceReserve: number,
	estimatedArchiveBytes: number,
	checkpointBackupBytes: number,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const archiveRequired = yield* addRequiredBytes("archive", minFreeSpaceReserve, estimatedArchiveBytes)
		if (archive.identity === scratch.identity) {
			const combinedRequired = yield* addRequiredBytes(
				"archive/scratch",
				minFreeSpaceReserve,
				estimatedArchiveBytes,
				checkpointBackupBytes,
			)
			const free = Num.ReducerMin.combine(archive.freeBytes, scratch.freeBytes)
			if (free < combinedRequired) {
				return yield* refuse(
					`archive/scratch volume has ${free} bytes free, below the required ${combinedRequired} bytes ` +
						`(archive reserve ${minFreeSpaceReserve} + archive working ${estimatedArchiveBytes} + ` +
						`checkpoint restore ${checkpointBackupBytes}); free space`,
				)
			}
			return
		}
		if (archive.freeBytes < archiveRequired) {
			return yield* refuse(
				`archive volume has ${archive.freeBytes} bytes free, below the required ${archiveRequired} bytes ` +
					`(reserve ${minFreeSpaceReserve} + working ${estimatedArchiveBytes}); free space`,
			)
		}
		if (scratch.freeBytes < checkpointBackupBytes) {
			return yield* refuse(
				`scratch volume has ${scratch.freeBytes} bytes free, below the required ${checkpointBackupBytes} bytes ` +
					`for checkpoint restore; free space or choose a larger scratch volume`,
			)
		}
	})

/** The nearest existing ancestor of `path`, climbing at most 64 levels. */
const existingAncestor = (path: string): string =>
	Arr.reduce(Arr.range(1, 64), resolve(path), (current) =>
		existsSync(current) ? current : resolve(current, ".."),
	)

/** Inspect the containing volume even when the configured leaf does not yet
 * exist. Device id plus filesystem type distinguishes separate filesystems. */
const freeSpaceSnapshot = (path: string, label: string): Effect.Effect<FreeSpaceSnapshot, ArchiveError> =>
	Effect.gen(function* () {
		const statPath = existingAncestor(path)
		if (!existsSync(statPath)) {
			return yield* refuse(`cannot determine volume for ${label} ${path} (no existing ancestor)`)
		}
		const info = yield* awaitPromise(() => statfs(statPath))
		const dev = yield* io(() => statSync(statPath).dev)
		return {
			identity: `dev:${dev.toString(16)}/type:${info.type}`,
			path: statPath,
			freeBytes: Num.multiply(info.bavail, info.bsize),
		}
	})

/** Preflight archive output and restored-checkpoint scratch before publishing
 * an operation intent or acquiring a checkpoint pin. */
const preflightArchiveScratchFreeSpace = (
	archiveDir: string,
	tuningArchiveDir: string,
	scratchRoot: string,
	minFreeSpaceReserve: number,
	estimatedArchiveBytes: number,
	checkpointBackupBytes: number,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		if (resolve(archiveDir) !== resolve(tuningArchiveDir)) {
			return yield* refuse(
				`archive directory mismatch: output target ${archiveDir} != tuning.archiveDir ${tuningArchiveDir}`,
			)
		}
		const [archive, scratch] = yield* Effect.all(
			[freeSpaceSnapshot(archiveDir, "archive dir"), freeSpaceSnapshot(scratchRoot, "scratch root")],
			{ concurrency: 2 },
		)
		yield* assertArchiveScratchFreeSpace(
			archive,
			scratch,
			minFreeSpaceReserve,
			estimatedArchiveBytes,
			checkpointBackupBytes,
		)
	})

/**
 * Seal one UTC day of one signal into a new archive generation.
 *
 * Crash-safe via a durable operation journal (Gate 3). Each boundary below is
 * recorded as a phase BEFORE the next destructive step, so a SIGKILL at any
 * point leaves a reconcilable record. The journal is written BEFORE pin
 * acquisition (closing the orphan-pin window) and uses deterministic identities
 * (pinId, scratchSubdir, generationId) so reconciliation knows exactly what an
 * interrupted operation owned.
 *
 * The lifecycle, inside the maintenance lock:
 *   1. reconcile any existing active operation (see {@link reconcileArchiveGeneration});
 *   2. resolve checkpoint; read the current active pointer as the CAS base;
 *   3. write the initial intent (phase "intent");
 *   4. acquire the deterministic pin (phase "pin-acquired");
 *   5. allocate deterministic scratch + restore (phase "scratch-allocated"→"restored");
 *   6. create owned building (phase "building-created");
 *   7. export + validate shards (phase "shards-written");
 *   8. write manifest inside building/ (phase "manifest-written");
 *   9. rename building → final generation (phase "promoted");
 *  10. CAS pointer update (phase "pointer-complete");
 *  11. rebuild catalog idempotently (phase "catalog-complete");
 *  12. release owned pin (phase "pin-released");
 *  13. remove owned scratch (phase "scratch-removed");
 *  14. archive the operation journal to operations/completed/ (phase "complete").
 *
 * Thrown errors and SIGKILL deliberately leave the same journal-described
 * topology. Reconciliation — not exception unwinding — owns pin release,
 * building quarantine, and scratch removal.
 */
export const createArchiveGeneration = (
	dataDir: string,
	archiveDir: string,
	signalName: string,
	rangeDate: string,
	tuning: ArchiveTuning,
	/** `current`, `previous` or a checkpoint id, validated by `parseCheckpointSelector`. */
	checkpointSelector: string = "current",
	faults: ArchiveGenerationFaults = {},
	options: ArchiveGenerationOptions = {},
): Effect.Effect<ArchiveGenerationResult, ArchiveGenerationError> =>
	Effect.gen(function* () {
		yield* validateSealedRangeDate(rangeDate)
		// This invariant belongs at the mutation boundary, not only in the CLI:
		// callers must never supersede durable retirement evidence with a new
		// empty/partial archive generation.
		const retention = yield* Effect.promise(() => import("./retention"))
		const isRetired = retention
			.readRetiredDayLedger(dataDir)
			.pipe(Effect.map((ledger) => Arr.some(ledger.retiredDays, (day) => day.rangeDate === rangeDate)))
		if (yield* isRetired) {
			return yield* refuse(`refusing archive create: UTC day ${rangeDate} is permanently retired`)
		}
		yield* assertArchiveRootSeparate(archiveDir, dataDir)
		if (resolve(archiveDir) !== resolve(tuning.archiveDir)) {
			return yield* refuse(
				`archive directory mismatch: invocation ${resolve(archiveDir)} != configured ${resolve(tuning.archiveDir)}`,
			)
		}
		yield* assertReconciliationRoots(dataDir, archiveDir, tuning.scratchRoot)
		const signal = yield* io(() => archiveSignal(signalName))
		const generationId = newArchiveGenerationId()
		const operationId = randomUUID()
		const ids: OperationIdentities = {
			operationId,
			generationId,
			// Deterministic identities recorded in the journal BEFORE allocation.
			pinId: randomUUID(),
			pinPurpose: `archive:${generationId}`,
			scratchSubdir: `archive-${operationId}`,
		}
		yield* fault(faults.beforeMaintenanceLock)
		const services = yield* Effect.context()
		const locked = Effect.gen(function* () {
			// Step 1: reconcile any prior interrupted operation before allocating a
			// new one. This is the crash-recovery entry point.
			yield* reconcileArchiveGeneration(dataDir, archiveDir, tuning.scratchRoot, faults)
			// The pre-lock check is only a fast refusal. Retirement uses this same
			// maintenance lock, so this re-read is the authoritative check that closes
			// the create-versus-retire TOCTOU window.
			if (yield* isRetired) {
				return yield* refuse(`refusing archive create: UTC day ${rangeDate} is permanently retired`)
			}
			return yield* createLocked(
				dataDir,
				archiveDir,
				signal,
				rangeDate,
				tuning,
				checkpointSelector,
				faults,
				options,
				ids,
			)
		})
		// The maintenance lock is still a Promise API; the locked body runs once inside it.
		return yield* Effect.tryPromise({
			try: () =>
				withMaintenanceLock(dataDir, operationId, () => Effect.runPromiseWith(services)(locked)),
			catch: toGenerationError,
		})
	})

interface OperationIdentities {
	readonly operationId: string
	readonly generationId: string
	readonly pinId: string
	readonly pinPurpose: string
	readonly scratchSubdir: string
}

/** Everything a create does once it holds the maintenance lock and has reconciled. */
const createLocked = (
	dataDir: string,
	archiveDir: string,
	signal: ArchiveSignal,
	rangeDate: string,
	tuning: ArchiveTuning,
	checkpointSelector: string,
	faults: ArchiveGenerationFaults,
	options: ArchiveGenerationOptions,
	ids: OperationIdentities,
): Effect.Effect<ArchiveGenerationResult, ArchiveGenerationError> =>
	Effect.gen(function* () {
		const { operationId, generationId, pinId, pinPurpose, scratchSubdir } = ids
		const services = yield* Effect.context()
		// Step 2: resolve and validate the checkpoint so its immutable backup size
		// can be included in scratch-volume capacity planning. This is read-only.
		const selector = yield* io(() => parseCheckpointSelector(checkpointSelector))
		const resolved = yield* awaitPromise(() => resolveCheckpoint(dataDir, selector))
		// Reject impossible archive and scratch capacity before pointer/base reads
		// or creation of a durable intent/pin. A failed preflight leaves no new
		// operation for reconciliation to clean up.
		yield* preflightArchiveScratchFreeSpace(
			archiveDir,
			tuning.archiveDir,
			tuning.scratchRoot,
			tuning.minFreeSpaceReserve,
			tuning.targetChunkBytes,
			resolved.manifest.backupBytes,
		)
		// Cheap refusal before any intent or restore; the restored checkpoint's
		// own TTL is checked again once it is open.
		const maximumDays = yield* maximumRetentionDays(dataDir, signal.name)
		const asOfMs = yield* Clock.currentTimeMillis
		yield* assertRangeWithinRetention(signal.name, rangeDate, maximumDays, asOfMs)
		// Read the CAS base (current active pointer).
		const baseActiveGenerationId = yield* resolveBaseActiveGenerationId(
			archiveDir,
			signal.name,
			rangeDate,
		)
		const activeCount =
			baseActiveGenerationId === null
				? null
				: yield* activeGenerationRowCount(archiveDir, signal.name, rangeDate, baseActiveGenerationId)
		if (activeCount === "unreadable" && options.allowShrink !== true) {
			return yield* new ArchiveCreateRefusedError({
				reason: "shrink",
				message: `refusing archive create: the active ${signal.name} ${rangeDate} generation's row count is unreadable; pass --allow-shrink to replace it anyway`,
			})
		}
		const activeRowCount = activeCount === "unreadable" ? null : activeCount
		// Step 3: write the initial intent BEFORE the pin or any allocation. A
		// crash here leaves only the journal; reconciliation quarantines it.
		yield* fault(faults.beforeIntentDurable)
		yield* writeInitialIntent({
			archiveDir,
			operationId,
			generationId,
			signal: signal.name,
			rangeStart: rangeDate,
			checkpointId: resolved.checkpointId,
			dataDir,
			scratchRoot: tuning.scratchRoot,
			pinId,
			pinPurpose,
			scratchSubdir,
			baseActiveGenerationId,
		})
		// Step 4: acquire the deterministic pin. The journal already names pinId,
		// so a crash between pin-write and the phase advance is reconcilable.
		yield* fault(faults.beforePinAcquired)
		const pinPath = yield* awaitPromise(() =>
			acquireCheckpointPin(dataDir, resolved.checkpointId, pinPurpose, pinId),
		)
		yield* advancePhase(archiveDir, operationId, "pin-acquired")
		yield* fault(faults.afterPinAcquired)

		// Steps 5–7: scratch restore + export. The beforeRestore seam records
		// "scratch-allocated" after the owned scratch dir is created but before
		// restore; "restored" after the db is usable. withRestoredCheckpoint is a
		// Promise API, so each callback runs its Effect once.
		const created = Effect.tryPromise({
			try: () =>
				withRestoredCheckpoint(
					resolved,
					{
						scratchRoot: tuning.scratchRoot,
						scratchSubdir,
						cleanup: "never",
						beforeRestore: () =>
							Effect.runPromiseWith(services)(
								fault(faults.beforeScratchAllocated).pipe(
									Effect.andThen(
										advancePhase(archiveDir, operationId, "scratch-allocated"),
									),
									Effect.asVoid,
								),
							),
					},
					({ db, manifest: checkpointManifest }) =>
						Effect.runPromiseWith(services)(
							exportRestored(
								{ dataDir, archiveDir, signal, rangeDate, tuning, faults, options, ids },
								{
									db,
									checkpointManifest,
									resolved,
									pinPath,
									activeRowCount,
									baseActiveGenerationId,
								},
							),
						),
				),
			catch: toGenerationError,
		})
		// A refusal is a verdict, not a crash: reconcile the aborted operation
		// now so it does not linger for the next create to clean up. Any other
		// failure deliberately leaves the journal-described topology for
		// reconciliation, which is the sole authority for cleanup.
		return yield* created.pipe(
			Effect.tapError((error) =>
				Schema.is(ArchiveCreateRefusedError)(error)
					? reconcileArchiveGeneration(dataDir, archiveDir, tuning.scratchRoot)
					: Effect.void,
			),
		)
	})

interface CreateContext {
	readonly dataDir: string
	readonly archiveDir: string
	readonly signal: ArchiveSignal
	readonly rangeDate: string
	readonly tuning: ArchiveTuning
	readonly faults: ArchiveGenerationFaults
	readonly options: ArchiveGenerationOptions
	readonly ids: OperationIdentities
}

interface RestoredContext {
	readonly db: Chdb
	readonly checkpointManifest: CheckpointManifest
	readonly resolved: { readonly checkpointId: string }
	readonly pinPath: string
	readonly activeRowCount: number | null
	readonly baseActiveGenerationId: string | null
}

/** Steps 6–14, run against the restored checkpoint's chDB. */
const exportRestored = (
	context: CreateContext,
	restored: RestoredContext,
): Effect.Effect<ArchiveGenerationResult, ArchiveGenerationError> =>
	Effect.gen(function* () {
		const { dataDir, archiveDir, signal, rangeDate, tuning, faults, options } = context
		const { operationId, generationId, pinPurpose, scratchSubdir } = context.ids
		const { db, checkpointManifest, resolved, pinPath, activeRowCount, baseActiveGenerationId } = restored
		const services = yield* Effect.context()
		yield* advancePhase(archiveDir, operationId, "restored")
		yield* fault(faults.afterScratchRestored)
		const dayEndExclusiveIso = nextMidnightUtc(rangeDate)
		const restoredDays = yield* restoredRetentionDays(db, signal)
		const nowMs = yield* Clock.currentTimeMillis
		yield* assertRangeWithinRetention(
			signal.name,
			rangeDate,
			restoredDays,
			Num.ReducerMax.combine(
				DateTime.makeUnsafe(checkpointManifest.createdAt).epochMilliseconds,
				nowMs,
			),
		)
		const sourceRowCount = yield* countSignalRowsForDay(db, signal, rangeDate)
		yield* assertNoArchiveShrink(
			signal.name,
			rangeDate,
			activeRowCount,
			sourceRowCount,
			options.allowShrink === true,
		)

		// Step 6: create owned building.
		const building = yield* io(() => buildingGenerationRoot(archiveDir, generationId))
		yield* fault(faults.beforeBuildingCreated)
		yield* ensureOwnedBuilding(archiveDir, building)
		yield* advancePhase(archiveDir, operationId, "building-created")
		yield* fault(faults.afterBuildingCreated)

		// Step 7: export + validate shards.
		const shardsDir = join(building, "shards")
		yield* ensurePrivateDirectory(shardsDir, archiveRoot(archiveDir))
		let firstShardSeen = false
		const writtenShards = yield* exportSignalShards(db, signal, rangeDate, shardsDir, {
			writerThreads: tuning.writerThreads,
			rowGroupRows: tuning.rowGroupRows,
			maxShardRows: tuning.maxShardRows,
			maxShardBytes: tuning.maxShardBytes,
			afterShardValidated: () => {
				if (!firstShardSeen) {
					firstShardSeen = true
					faults.afterFirstDurableShard?.()
				}
			},
		})
		yield* durable(syncTree(shardsDir))
		const archivedRowCount = Arr.reduce(writtenShards, 0, (sum, s) => Num.sum(sum, s.rowCount))
		if (archivedRowCount !== sourceRowCount) {
			return yield* refuse(
				`archive row-count mismatch for ${signal.name} ${rangeDate}: source ${sourceRowCount}, ` +
					`archived ${archivedRowCount}`,
			)
		}
		yield* advancePhase(archiveDir, operationId, "shards-written")
		yield* fault(faults.afterShardsWritten)
		yield* fault(faults.afterValidationComplete)

		// Step 8: manifest (written inside building/ by promote).
		const createdAtUtc = yield* DateTime.now
		const createdAt = DateTime.formatIso(createdAtUtc)
		const manifest: ArchiveGenerationManifest = {
			formatVersion: 3,
			generationId,
			signal: signal.name,
			rangeStart: rangeDate,
			rangeEndExclusive: dayEndExclusiveIso,
			checkpointId: resolved.checkpointId,
			checkpointManifestFingerprint: checkpointFingerprint(checkpointManifest),
			createdAt,
			mapleVersion: MAPLE_VERSION,
			chdbVersion: CHDB_VERSION,
			schemaFingerprint: SCHEMA_FINGERPRINT,
			sourceRowCount,
			archivedRowCount,
			tuning: tuningRecord(tuning),
			tuningConfig: null,
			shards: Arr.map(writtenShards, toShardRecord),
		}
		// Step 9: promote building → final generation + manifest.
		yield* promoteGeneration(archiveDir, signal.name, rangeDate, generationId, manifest, building, {
			...faults,
			afterManifestWritten: () =>
				Effect.runPromiseWith(services)(
					io(() => sha256FileSync(join(building, "manifest.json"))).pipe(
						Effect.flatMap((manifestSha256) =>
							advancePhase(archiveDir, operationId, "manifest-written", manifestSha256),
						),
						Effect.andThen(fault(faults.afterManifestWritten)),
					),
				),
		})
		yield* advancePhase(archiveDir, operationId, "promoted")
		// Step 10: CAS pointer update.
		const superseded = yield* selectActiveGeneration(
			archiveDir,
			signal.name,
			rangeDate,
			generationId,
			baseActiveGenerationId,
			faults,
		)
		yield* advancePhase(archiveDir, operationId, "pointer-complete")
		// Step 11: rebuild catalog idempotently from manifests (never a
		// blind append — a duplicate after recovery would corrupt the index).
		yield* fault(faults.beforeCatalogAppended)
		yield* rebuildCatalog(archiveDir, signal.name)
		yield* advancePhase(archiveDir, operationId, "catalog-complete")
		yield* fault(faults.afterCatalogAppended)
		// Steps 12–14: release the owned pin, remove owned scratch, then
		// archive the completed journal. Each is a recorded durable boundary
		// so a SIGKILL at any of them is reconcilable. These run on the happy
		// path INSIDE the journal.
		yield* awaitPromise(() => releaseCheckpointPin(dataDir, resolved.checkpointId, pinPath, pinPurpose))
		yield* fault(faults.afterPinRemovedBeforeJournal)
		yield* advancePhase(archiveDir, operationId, "pin-released")
		yield* fault(faults.afterPinReleased)
		yield* fault(faults.beforeScratchRemoved)
		yield* removeOwnedScratch(tuning.scratchRoot, scratchSubdir)
		yield* advancePhase(archiveDir, operationId, "scratch-removed")
		// Advance to "complete" BEFORE archiving the journal: archiving MOVES
		// the op dir out of active/, so a phase advance after it would read a
		// path that no longer exists. The "complete" phase is the last record
		// written while the op is still in active/; archiving then retires it.
		yield* advancePhase(archiveDir, operationId, "complete")
		yield* fault(faults.beforeOperationArchived)
		yield* archiveCompletedOperation(archiveDir, operationId)
		return {
			generationId,
			signal: signal.name,
			rangeStart: rangeDate,
			shardCount: writtenShards.length,
			archivedRowCount,
			superseded,
		}
	})

const countSignalRowsForDay = (
	db: { query: (sql: string, format?: string) => string },
	signal: ArchiveSignal,
	rangeDate: string,
): Effect.Effect<number, ArchiveError> =>
	// Use toDate() equality, not a toDateTime64: chDB's bundled ClickHouse
	// miscounts aggregate count() over a toDateTime64-vs-DateTime predicate.
	io(() =>
		db.query(
			`SELECT count() FROM ${signal.name} WHERE toDate(${signal.eventTimeColumn}, 'UTC') = '${rangeDate}'`,
			"JSONEachRow",
		),
	).pipe(Effect.flatMap(parseCount))

/**
 * Strictly read the previous active pointer and return its generation id, binding
 * the pointer's recorded signal/range to its on-disk location so a pointer
 * copied or moved to the wrong range cannot be silently superseded (H-7).
 * Fails on a malformed, mismatched, or unreadable pointer.
 */
const readPreviousPointerGenerationId = (
	pointerPath: string,
	expectedSignal: string,
	expectedRange: string,
): Effect.Effect<string, ArchiveError> =>
	Effect.gen(function* () {
		const parsed = yield* io(() => decodeJsonSync(readFileSync(pointerPath, "utf8")))
		const pointer = yield* parseArchiveActivePointer(parsed)
		if (pointer.signal !== expectedSignal) {
			return yield* refuse(
				`archive active pointer signal mismatch at ${pointerPath}: ` +
					`expected ${expectedSignal}, recorded ${pointer.signal}`,
			)
		}
		if (pointer.rangeStart !== expectedRange) {
			return yield* refuse(
				`archive active pointer range mismatch at ${pointerPath}: ` +
					`expected ${expectedRange}, recorded ${pointer.rangeStart}`,
			)
		}
		return pointer.generationId
	})

/** Parse a JSONEachRow count result (newline-delimited objects, not a JSON array). */
const parseCount = (text: string): Effect.Effect<number, ArchiveError> =>
	Effect.gen(function* () {
		const rows = yield* io(() =>
			Arr.map(
				Arr.filter(
					Arr.map(Str.split("\n")(text), (line) => Str.trim(line)),
					(line) => line.length > 0,
				),
				(line) => decodeJsonRecord(line),
			),
		)
		const row = rows[0]
		if (row === undefined) return 0
		const value = row["count()"] ?? row.count
		const count = typeof value === "number" ? value : Number(value ?? 0)
		if (!Number.isSafeInteger(count) || count < 0)
			return yield* refuse(`invalid count result: ${String(value)}`)
		return count
	})

const ensureOwnedBuilding = (archiveDir: string, building: string): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const root = buildingRoot(archiveDir)
		// Refuse a symlinked building root or any symlinked ancestor beneath the
		// archive root before creating anything (C-1): mkdir -p would otherwise
		// silently create the tree under a symlink target outside the archive root.
		if (existsSync(root)) {
			yield* assertNoSymlink(archiveDir, root, "archive building root")
			yield* assertRealDirectory(root, "archive building root")
		}
		yield* ensurePrivateDirectory(root, archiveRoot(archiveDir))
		if (existsSync(building)) {
			return yield* refuse(
				`archive building generation already exists; refusing to overwrite: ${building}`,
			)
		}
		yield* ensurePrivateDirectory(building, archiveRoot(archiveDir))
		yield* assertNoSymlink(archiveDir, building, "archive building generation")
	})

/**
 * Move the validated building generation into its final location and write its
 * manifest there. This is the "promote" boundary: after it returns, the
 * generation exists at its final path with its manifest, but the active pointer
 * does NOT yet select it. A separate {@link selectActiveGeneration} call flips
 * the pointer — the two are split so the journal can record each as a distinct
 * durable boundary (promoted → pointer-complete), making promotion crash-safe.
 *
 * The old generation directory is retained (never deleted).
 *
 * Exported for filesystem-level testing of promotion without a restored chDB.
 */
export const promoteGeneration = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
	manifestValue: ArchiveGenerationManifest,
	building: string,
	faults: ArchiveGenerationFaults = {},
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const finalGeneration = yield* io(() => generationRoot(archiveDir, signal, rangeDate, generationId))
		if (existsSync(finalGeneration)) {
			yield* assertNoSymlink(archiveDir, finalGeneration, "archive generation")
			return yield* refuse(
				`archive generation already exists; refusing to overwrite: ${finalGeneration}`,
			)
		}
		const range = yield* io(() => rangeRoot(archiveDir, signal, rangeDate))
		const generationsRootAbs = join(range, "generations")
		// Refuse symlinked ancestors on every path we are about to create or write
		// (C-1): the signal/range/generations chain is operator-controlled on disk.
		yield* ensurePrivateDirectory(range, archiveRoot(archiveDir))
		yield* assertNoSymlink(archiveDir, range, "archive range")
		yield* ensurePrivateDirectory(generationsRootAbs, archiveRoot(archiveDir))
		yield* assertNoSymlink(archiveDir, generationsRootAbs, "archive generations root")
		// The complete manifest becomes durable INSIDE building before publication.
		// The subsequent directory rename therefore publishes shards + manifest as
		// one atomic unit; no final generation can exist without its manifest.
		const manifestPath = join(building, "manifest.json")
		yield* assertNoSymlink(archiveDir, manifestPath, "archive building manifest")
		yield* fault(faults.beforeManifestDurable)
		yield* durable(durableJson(manifestPath, manifestValue))
		yield* durable(syncDirectory(dirname(manifestPath)))
		yield* fault(faults.afterManifestWritten)
		yield* fault(faults.beforeGenerationPromoted)
		yield* durable(durableRename(building, finalGeneration))
		yield* durable(syncDirectory(dirname(finalGeneration)))
		yield* fault(faults.afterGenerationRenamed)
	})

/**
 * Atomically select `generationId` through the active pointer for (signal,
 * rangeDate). CAS-guarded: the pointer must currently equal `baseGenerationId`
 * (the recorded base) OR already select `generationId` (idempotent replay).
 * Anything else means concurrent activity moved the pointer and a blind
 * overwrite would clobber it — fail closed. Returns the superseded generation
 * id (the prior pointer value), or null.
 *
 * Exported for filesystem-level testing of pointer atomicity.
 */
export const selectActiveGeneration = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
	baseGenerationId: string | null,
	faults: ArchiveGenerationFaults = {},
): Effect.Effect<string | null, ArchiveError> =>
	Effect.gen(function* () {
		const pointerPath = yield* io(() => activePointerPath(archiveDir, signal, rangeDate))
		yield* assertNoSymlink(archiveDir, pointerPath, "archive active pointer")
		const superseded = existsSync(pointerPath)
			? yield* assertRealFile(pointerPath, "archive active pointer").pipe(
					Effect.andThen(readPreviousPointerGenerationId(pointerPath, signal, rangeDate)),
				)
			: null
		const current = superseded
		// CAS: the pointer must still match the recorded base, or already select the
		// intended generation (idempotent). Concurrent supersession fails closed.
		if (current !== baseGenerationId && current !== generationId) {
			return yield* refuse(
				`archive active pointer no longer matches base for ${signal}/${rangeDate}: ` +
					`expected base ${baseGenerationId}, now ${current} (refusing to clobber)`,
			)
		}
		// Idempotent: if the pointer already selects this generation, nothing to do.
		if (current === generationId) return superseded
		yield* fault(faults.beforeActivePointerUpdated)
		const selectedAtUtc = yield* DateTime.now
		const selectedAt = DateTime.formatIso(selectedAtUtc)
		const pointerText = yield* io(
			() =>
				`${encodeJson({ formatVersion: 1, generationId, signal, rangeStart: rangeDate, selectedAt })}\n`,
		)
		yield* durable(durableWrite(pointerPath, pointerText))
		yield* durable(syncDirectory(dirname(pointerPath)))
		yield* fault(faults.afterGenerationPromoted)
		return superseded
	})

/**
 * Remove the owned deterministic scratch subdirectory the operation allocated.
 * Only the exact journal-named subdir beneath scratchRoot is removed; anything
 * else (other operations' scratch, the scratch root itself) is over-retained.
 */
const removeOwnedScratch = (scratchRoot: string, scratchSubdir: string): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		if (!existsSync(scratchRoot)) return
		yield* assertExistingPathComponentsNoSymlinks(scratchRoot, "scratch root")
		const scratchInfo = yield* awaitPromise(() => lstat(resolve(scratchRoot)))
		if (scratchInfo.isSymbolicLink() || !scratchInfo.isDirectory()) {
			return yield* refuse(`refusing unsafe scratch root: ${scratchRoot}`)
		}
		const owned = join(resolve(scratchRoot), scratchSubdir)
		if (!existsSync(owned)) return
		// Containment: the subdir must be a direct child of the scratch root.
		const rel = relative(resolve(scratchRoot), resolve(owned))
		if (rel === "" || rel === ".." || Str.startsWith(`..${sep}`)(rel) || Str.includes(sep)(rel)) {
			return yield* refuse(`refusing to remove scratch path outside its root: ${owned}`)
		}
		yield* assertFilesystemPathNoSymlinks(owned, "owned scratch directory")
		const ownedInfo = yield* awaitPromise(() => lstat(owned))
		if (ownedInfo.isSymbolicLink() || !ownedInfo.isDirectory()) {
			return yield* refuse(`refusing unsafe owned scratch directory: ${owned}`)
		}
		// Restored ClickHouse stores legitimately contain internal table symlinks.
		// fs.rm removes those links as directory entries; it does not traverse their
		// targets. The security boundary is therefore the real configured root and
		// exact real operation subdirectory checked above.
		yield* awaitPromise(() => rm(owned, { recursive: true, force: true }))
		yield* durable(syncDirectory(resolve(scratchRoot)))
	})

const pathExistsIncludingSymlinks = (
	root: string,
	path: string,
	label: string,
): Effect.Effect<boolean, ArchiveError> =>
	classifyArchivePathSync(root, path, label).pipe(Effect.map((topology) => topology !== "absent"))

const assertFilesystemPathNoSymlinks = (path: string, label: string): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const absolute = resolve(path)
		if (!existsSync(absolute)) return
		const info = yield* awaitPromise(() => lstat(absolute))
		if (info.isSymbolicLink()) return yield* refuse(`refusing symlink in ${label}: ${absolute}`)
	})

const assertExistingPathComponentsNoSymlinks = (
	path: string,
	label: string,
): Effect.Effect<void, ArchiveError> => {
	const absolute = resolve(path)
	const root = parse(absolute).root
	const components = Arr.scan(
		Arr.filter(Str.split(sep)(relative(root, absolute)), Boolean),
		root,
		(current, component) => join(current, component),
	).slice(1)
	// Stop at the first missing component; every existing one must not be a symlink.
	const walk = (index: number): Effect.Effect<void, ArchiveError> => {
		const current = components[index]
		if (current === undefined || !existsSync(current)) return Effect.void
		return awaitPromise(() => lstat(current)).pipe(
			Effect.flatMap((info) =>
				info.isSymbolicLink()
					? refuse(`refusing symlink in ${label}: ${current}`)
					: walk(Num.increment(index)),
			),
		)
	}
	return walk(0)
}

/**
 * Reconcile any active (interrupted) archive operation, driving it to its exact
 * intended state or failing closed (preserving everything; D-004). Called at the
 * top of {@link createArchiveGeneration} inside the maintenance lock, BEFORE
 * allocating a new operation.
 *
 * Policy:
 * - At most one active operation is permitted; more is ambiguous (fail closed).
 * - A pre-publication op (phase before "promoted") owns no published generation.
 *   Its incomplete building output is QUARANTINED (retained, not deleted), its
 *   owned scratch removed, its owned pin released, and the op marked "aborted".
 * - A post-promotion op (phase "promoted" onward) has a published generation.
 *   Reconciliation verifies it, finishes the pointer/catalog if needed, releases
 *   the owned pin, removes owned scratch, and archives the op to "complete".
 * - Pin absence is success only at a phase where release was already authorized
 *   ("pin-released" onward). Otherwise it is an identity/topology error.
 *
 * Reconciliation is idempotent: running it twice converges to the same state.
 */
export const reconcileArchiveGeneration = (
	dataDir: string,
	archiveDir: string,
	scratchRoot: string,
	_faults: ArchiveGenerationFaults = {},
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		// Calibration was removed; retire whatever an interrupted run left. Never fails.
		yield* retireLegacyCalibration(dataDir, archiveDir, scratchRoot)
		// The SINGLE decision-driven executor. inspect → decide → switch on the
		// decision and execute ONLY that branch's helpers. The decision IS the
		// operative state machine — no independent re-branching.
		const inspection = yield* inspectReconciliationState(dataDir, archiveDir, scratchRoot)
		const decision = decideReconciliation(inspection)
		if (decision.kind === "NoOp") return
		if (decision.kind === "FailClosed") {
			return yield* refuse(`refusing to reconcile unsafe archive state: ${decision.reason}`)
		}
		// v2 migration is the first action (if required). The inspector already
		// validated the lifted record; write it now.
		if ("migrationRequired" in decision && decision.migrationRequired) {
			yield* migrateActiveIntentIfLegacy(archiveDir, dataDir, scratchRoot)
		}
		// Switch on the computed decision — each branch executes ONLY its specific
		// helpers, no re-branching.
		switch (decision.kind) {
			case "CreateVerifyComplete": {
				const { finalGeneration, building } = yield* io(() => ownedPathsFor(decision.intent))
				yield* verifyCompletedOperationInvariants(
					dataDir,
					archiveDir,
					decision.intent,
					finalGeneration,
					building,
				)
				return yield* archiveCompletedOperation(archiveDir, decision.operationId)
			}
			case "CreateAbortPrepublication": {
				const { building } = yield* io(() => ownedPathsFor(decision.intent))
				return yield* reconcilePrePublication(
					dataDir,
					archiveDir,
					decision.intent,
					building,
					"aborted",
				)
			}
			case "CreateFinishPublication": {
				yield* verifyPublishedGeneration(archiveDir, decision.intent)
				return yield* reconcilePostPromotion(
					dataDir,
					archiveDir,
					decision.intent,
					decision.operationId,
				)
			}
			case "GcVerifyComplete": {
				const gc = yield* Effect.promise(() => import("./gc"))
				return yield* gc.verifyCompleteAndArchiveGc(archiveDir, decision.intent)
			}
			case "GcResume": {
				const gc = yield* Effect.promise(() => import("./gc"))
				return yield* gc.resumeFrozenTargetsAndCompleteGc(archiveDir, decision.intent)
			}
		}
	})

const validateReconciliationTopology = (
	dataDir: string,
	archiveDir: string,
	intent: CreateOperationIntent,
	finalGeneration: string,
	building: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		yield* Effect.forEach(
			[
				[building, "archive building generation"],
				[finalGeneration, "archive final generation"],
			] as const,
			([path, label]) =>
				existsSync(path)
					? assertNoSymlink(archiveDir, path, label).pipe(
							Effect.andThen(assertRealDirectory(path, label)),
						)
					: Effect.void,
			{ discard: true },
		)
		if (existsSync(building) && existsSync(finalGeneration)) {
			return yield* refuse("archive operation has both building and final generation state")
		}
		const ownedScratch = join(resolve(intent.scratchRoot), intent.scratchSubdir)
		if (existsSync(intent.scratchRoot)) {
			yield* assertExistingPathComponentsNoSymlinks(intent.scratchRoot, "scratch root")
		}
		if (existsSync(ownedScratch)) {
			yield* assertFilesystemPathNoSymlinks(ownedScratch, "owned scratch directory")
			const info = yield* awaitPromise(() => lstat(ownedScratch))
			if (!info.isDirectory())
				return yield* refuse(`owned scratch path is not a directory: ${ownedScratch}`)
		}
		yield* validateOwnedPinState(dataDir, intent)
	})

const ownedPinPath = (dataDir: string, intent: CreateOperationIntent): string =>
	join(checkpointPinsRoot(dataDir), intent.checkpointId, `${intent.pinId}.json`)

const validateOwnedPinState = (
	dataDir: string,
	intent: CreateOperationIntent,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const expectedPinPath = ownedPinPath(dataDir, intent)
		if (!existsSync(expectedPinPath)) {
			const absenceAuthorized =
				intent.phase === "intent" || phaseAtLeast(intent.phase, "catalog-complete")
			if (!absenceAuthorized) {
				return yield* refuse(
					`archive operation pin is missing before release was authorized: ${expectedPinPath} (phase ${intent.phase})`,
				)
			}
			return
		}
		yield* assertFilesystemPathNoSymlinks(expectedPinPath, "archive operation pin")
		yield* assertRealFile(expectedPinPath, "archive operation pin")
		const raw = yield* io(() => decodeJsonRecord(readFileSync(expectedPinPath, "utf8")))
		if (
			raw.formatVersion !== 1 ||
			raw.pinId !== intent.pinId ||
			raw.checkpointId !== intent.checkpointId ||
			raw.purpose !== intent.pinPurpose
		) {
			return yield* refuse(`archive operation pin identity or purpose mismatch: ${expectedPinPath}`)
		}
	})

const assertReconciliationRoots = (
	dataDir: string,
	archiveDir: string,
	scratchRoot: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.forEach(
		[
			["archive", resolve(archiveDir)],
			["data", resolve(dataDir)],
			["scratch", resolve(scratchRoot)],
		] as const,
		([label, path]) =>
			Effect.gen(function* () {
				// The configured scratch leaf may not exist yet. Its existing ancestors
				// are still security-critical because a later mkdir/restore would follow
				// an ancestor symlink out of the configured topology.
				if (label === "scratch") yield* assertExistingPathComponentsNoSymlinks(path, `${label} root`)
				if (!existsSync(path)) return
				if (label !== "scratch") yield* assertFilesystemPathNoSymlinks(path, `${label} root`)
				const info = yield* awaitPromise(() => lstat(path))
				if (info.isSymbolicLink() || !info.isDirectory()) {
					return yield* refuse(`refusing unsafe ${label} root: ${path}`)
				}
			}),
		{ discard: true },
	)

const verifyPublishedGeneration = (
	archiveDir: string,
	intent: CreateOperationIntent,
): Effect.Effect<ArchiveGenerationManifest, ArchiveError> =>
	Effect.gen(function* () {
		const finalGeneration = yield* io(() =>
			generationRoot(archiveDir, intent.signal, intent.rangeStart, intent.generationId),
		)
		yield* assertNoSymlink(archiveDir, finalGeneration, "archive final generation")
		yield* assertRealDirectory(finalGeneration, "archive final generation")
		const manifestPath = yield* io(() =>
			generationManifestPath(archiveDir, intent.signal, intent.rangeStart, intent.generationId),
		)
		yield* assertNoSymlink(archiveDir, manifestPath, "archive final manifest")
		yield* assertRealFile(manifestPath, "archive final manifest")
		const actualManifestSha256 = yield* io(() => sha256FileSync(manifestPath))
		if (actualManifestSha256 !== intent.manifestSha256) {
			return yield* refuse(
				`archive final manifest SHA-256 mismatch: journal ${intent.manifestSha256}, actual ${actualManifestSha256}`,
			)
		}
		const manifest = yield* readArchiveGenerationManifest(
			archiveDir,
			intent.signal,
			intent.rangeStart,
			intent.generationId,
		)
		if (manifest.checkpointId !== intent.checkpointId) {
			return yield* refuse(
				`archive final manifest checkpoint mismatch: journal ${intent.checkpointId}, manifest ${manifest.checkpointId}`,
			)
		}
		yield* verifyGenerationShards(archiveDir, finalGeneration, manifest.shards, "archive shard")
		return manifest
	})

/**
 * Reconcile a pre-publication operation: the generation was never durably
 * published. Quarantine any incomplete building output (retain it for
 * inspection — D-004), remove only the owned scratch, release only the owned
 * pin (if not already released), and mark the operation with the given end
 * phase. Idempotent.
 */
const reconcilePrePublication = (
	dataDir: string,
	archiveDir: string,
	intent: CreateOperationIntent,
	building: string,
	endPhase: ArchiveOperationPhase,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		// Durably record the terminal phase BEFORE any cleanup. The pin release
		// below is phase-gated on recovery: releasing it first and crashing before
		// this write would leave a mid-flight phase whose required pin is absent,
		// which validateOwnedPinState rightly fails closed on — stranding every
		// later archive operation. From "aborted", each cleanup step is idempotent
		// and decideCreate resumes this same path.
		yield* advancePhase(archiveDir, intent.operationId, endPhase)
		const quarantineBuilding = join(
			archiveRoot(archiveDir),
			"quarantine",
			`building-${intent.operationId}`,
		)
		// Quarantine incomplete building output if present (retain, don't delete).
		if (existsSync(building)) {
			yield* ensurePrivateDirectory(
				join(archiveRoot(archiveDir), "quarantine"),
				archiveRoot(archiveDir),
			)
			if (existsSync(quarantineBuilding)) {
				return yield* refuse(
					`archive operation has both building and quarantine state; refusing to retire authority: ${quarantineBuilding}`,
				)
			}
			yield* durable(durableRename(building, quarantineBuilding))
			yield* durable(syncDirectory(buildingRoot(archiveDir)))
		} else if (existsSync(quarantineBuilding)) {
			yield* assertNoSymlink(archiveDir, quarantineBuilding, "archive building quarantine")
			yield* assertRealDirectory(quarantineBuilding, "archive building quarantine")
		}
		yield* removeOwnedScratch(intent.scratchRoot, intent.scratchSubdir)
		// Release the owned pin if it still exists. A pin absence before
		// "pin-released" would be an error, but a pre-publication abort releasing its
		// own pin is the intended recovery — so tolerate already-absent here.
		yield* releaseOwnedPin(dataDir, intent)
		// Archive the aborted operation journal to completed/ (retained for audit).
		yield* archiveCompletedOperation(archiveDir, intent.operationId)
	})

/**
 * Reconcile a post-promotion operation: the generation + manifest are
 * durably published. Finish pointer/catalog if not done, release the owned pin,
 * remove owned scratch, and archive the operation to "complete". Idempotent.
 */
const reconcilePostPromotion = (
	dataDir: string,
	archiveDir: string,
	intent: CreateOperationIntent,
	operationId: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		// Never trust pointer/catalog phase labels. Observe the pointer, require its
		// CAS topology to be either the recorded base or intended generation, then
		// idempotently select the intended generation.
		yield* assertPointerConsistent(archiveDir, intent)
		yield* selectActiveGeneration(
			archiveDir,
			intent.signal,
			intent.rangeStart,
			intent.generationId,
			intent.baseActiveGenerationId,
		)
		if (!phaseAtLeast(intent.phase, "pointer-complete")) {
			yield* advancePhase(archiveDir, operationId, "pointer-complete")
		}
		// Rebuild even when the label says complete: this safely repairs missing,
		// truncated, duplicated, or stale catalog state from authoritative manifests.
		const signal = yield* io(() => archiveSignal(intent.signal).name)
		yield* rebuildCatalog(archiveDir, signal)
		yield* assertCatalogExact(archiveDir, signal)
		if (!phaseAtLeast(intent.phase, "catalog-complete")) {
			yield* advancePhase(archiveDir, operationId, "catalog-complete")
		}
		if (!phaseAtLeast(intent.phase, "pin-released")) {
			yield* releaseOwnedPin(dataDir, intent)
			yield* advancePhase(archiveDir, operationId, "pin-released")
		} else {
			yield* assertOwnedPinAbsent(dataDir, intent)
		}
		if (!phaseAtLeast(intent.phase, "scratch-removed")) {
			yield* removeOwnedScratch(intent.scratchRoot, intent.scratchSubdir)
			yield* advancePhase(archiveDir, operationId, "scratch-removed")
		} else {
			yield* assertOwnedScratchAbsent(intent)
		}
		yield* advancePhase(archiveDir, operationId, "complete")
		yield* archiveCompletedOperation(archiveDir, operationId)
	})

const assertOwnedPinAbsent = (
	dataDir: string,
	intent: CreateOperationIntent,
): Effect.Effect<void, ArchiveError> => {
	const expectedPinPath = ownedPinPath(dataDir, intent)
	return existsSync(expectedPinPath)
		? refuse(`archive operation phase requires its exact owned pin to be absent: ${expectedPinPath}`)
		: Effect.void
}

const assertOwnedScratchAbsent = (intent: CreateOperationIntent): Effect.Effect<void, ArchiveError> => {
	const ownedScratch = join(resolve(intent.scratchRoot), intent.scratchSubdir)
	return existsSync(ownedScratch)
		? refuse(`archive operation phase requires its exact owned scratch to be absent: ${ownedScratch}`)
		: Effect.void
}

const verifyCompletedOperationInvariants = (
	dataDir: string,
	archiveDir: string,
	intent: CreateOperationIntent,
	finalGeneration: string,
	building: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		if (!existsSync(finalGeneration)) {
			return yield* refuse(
				`complete archive operation is missing its final generation: ${finalGeneration}`,
			)
		}
		if (existsSync(building)) {
			return yield* refuse(`complete archive operation retains building state: ${building}`)
		}
		yield* verifyPublishedGeneration(archiveDir, intent)
		const current = yield* resolveBaseActiveGenerationId(archiveDir, intent.signal, intent.rangeStart)
		if (current !== intent.generationId) {
			return yield* refuse(
				`complete archive operation pointer mismatch: expected ${intent.generationId}, actual ${current}`,
			)
		}
		const signal = yield* io(() => archiveSignal(intent.signal).name)
		yield* assertCatalogExact(archiveDir, signal)
		yield* assertOwnedPinAbsent(dataDir, intent)
		yield* assertOwnedScratchAbsent(intent)
	})

/**
 * Release the journal-owned pin, tolerating its absence ONLY if the recorded
 * phase is already at-or-past "pin-released", or when recovering a
 * pre-publication abort (the operation never published and owns nothing).
 * Otherwise a missing pin is an identity/topology error (fail closed). This
 * implements the plan rule: pin absence is success only where release was
 * already authorized.
 */
const releaseOwnedPin = (
	dataDir: string,
	intent: CreateOperationIntent,
): Effect.Effect<void, ArchiveError> => {
	const expectedPinPath = ownedPinPath(dataDir, intent)
	if (!existsSync(expectedPinPath)) {
		const absenceAuthorized =
			intent.phase === "intent" ||
			phaseAtLeast(intent.phase, "catalog-complete") ||
			phaseAtLeast(intent.phase, "pin-released")
		if (absenceAuthorized) return Effect.void
		return refuse(
			`archive operation pin is missing before release was authorized: ${expectedPinPath} (phase ${intent.phase})`,
		)
	}
	return awaitPromise(() =>
		releaseCheckpointPin(dataDir, intent.checkpointId, expectedPinPath, intent.pinPurpose),
	).pipe(Effect.asVoid)
}

// Reconciliation as ONE protocol: one inspector → one pure decision → one
// mutating executor (Gate 3b r5). The pure decideReconciliation is the sole
// branch logic. All entry points route through reconcileArchiveGenerationUnderLock.

/** A read-only check whose failure becomes a FailClosed inspection. */
const failClosedOn = <A>(
	check: Effect.Effect<A, ArchiveError>,
): Effect.Effect<Option.Option<FailClosedReconciliation>> =>
	check.pipe(
		Effect.as(Option.none<FailClosedReconciliation>()),
		Effect.catch((error) => Effect.succeedSome({ kind: "FailClosed" as const, reason: error.message })),
	)

interface FailClosedReconciliation {
	readonly kind: "FailClosed"
	readonly reason: string
}

/** Refuse a completed-operation destination that already exists (including as a broken symlink). */
const assertCompletedDestinationFree = (
	archiveDir: string,
	operationId: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const completedDest = join(
			join(archiveRoot(archiveDir), "operations", "completed"),
			`archive-${operationId}`,
		)
		if (
			yield* pathExistsIncludingSymlinks(
				archiveDir,
				completedDest,
				"completed archive operation destination",
			)
		) {
			return yield* refuse(
				`completed archive operation already exists; refusing to overwrite: ${completedDest}`,
			)
		}
	})

/**
 * Inspect the active operation and produce a complete validated snapshot (or
 * null / FailClosed). Runs ALL read-only validation; any failure → FailClosed.
 * For v2, lifts in-memory (preserving exact phase) and sets migrationRequired.
 */
export const inspectReconciliationState = (
	dataDir: string,
	archiveDir: string,
	scratchRoot: string,
): Effect.Effect<ReconciliationInspection, ArchiveError> =>
	Effect.gen(function* () {
		const inspection = yield* inspectActiveOperation(archiveDir, dataDir, scratchRoot)
		if (inspection === null) return null
		if (inspection.kind === "fail-closed") return { kind: "FailClosed", reason: inspection.reason }
		const migrationRequired = inspection.kind === "v2"
		const intent: ArchiveOperationIntent =
			inspection.kind === "v2"
				? yield* migrateV2CreateIntent(archiveDir, inspection.raw, dataDir, scratchRoot).pipe(
						Effect.flatMap((lifted) =>
							parseArchiveOperationIntent(archiveDir, lifted, dataDir, scratchRoot),
						),
					)
				: inspection.intent
		if (intent.kind === "create") {
			const topology = yield* failClosedOn(
				assertReconciliationRoots(dataDir, archiveDir, scratchRoot).pipe(
					Effect.andThen(io(() => ownedPathsFor(intent))),
					Effect.flatMap(({ finalGeneration, building }) =>
						validateReconciliationTopology(
							dataDir,
							archiveDir,
							intent,
							finalGeneration,
							building,
						),
					),
				),
			)
			if (Option.isSome(topology)) return topology.value
			const { finalGeneration, building } = yield* io(() => ownedPathsFor(intent))
			const promoted = existsSync(finalGeneration)
			const manifestPath = yield* io(() =>
				generationManifestPath(archiveDir, intent.signal, intent.rangeStart, intent.generationId),
			)
			const manifestAtFinal = existsSync(manifestPath)
			// Branch-significant read-only preconditions: run the same checks the
			// executor's branch will run, so dry-run returns FailClosed for the same
			// state apply would reject. BUT only for VALID topology (not impossible
			// states — the decision function gates those from the snapshot fields).
			const preconditions = yield* failClosedOn(
				Effect.gen(function* () {
					if (promoted && manifestAtFinal && intent.phase !== "aborted") {
						// Post-promotion with a manifest: verify it (manifest SHA + shards).
						yield* verifyPublishedGeneration(archiveDir, intent)
						// Pointer CAS: the pointer must still match the recorded base or
						// already select the intended generation. A conflicting pointer is
						// branch-significant — apply's reconcilePostPromotion would fail here.
						yield* assertPointerConsistent(archiveDir, intent)
					}
					if (phaseAtLeast(intent.phase, "complete") && promoted) {
						// Terminal: verify all complete invariants (no repair).
						yield* verifyCompletedOperationInvariants(
							dataDir,
							archiveDir,
							intent,
							finalGeneration,
							building,
						)
					}
					// Preflight destination collisions: if the completed-op destination or
					// quarantine destination already exists (including as a broken symlink),
					// apply would mutate before failing. Use lstat (catches dangling
					// symlinks that existsSync misses) before the decision authorizes actions.
					yield* assertCompletedDestinationFree(archiveDir, inspection.operationId)
					if (!promoted && existsSync(building)) {
						const quarantineDest = join(
							archiveRoot(archiveDir),
							"quarantine",
							`building-${inspection.operationId}`,
						)
						if (
							yield* pathExistsIncludingSymlinks(
								archiveDir,
								quarantineDest,
								"archive building quarantine destination",
							)
						) {
							return yield* refuse(
								`archive operation has both building and quarantine state; refusing to retire authority: ${quarantineDest}`,
							)
						}
					}
				}),
			)
			if (Option.isSome(preconditions)) return preconditions.value
			const snapshot: ReconciliationSnapshot = {
				operationId: inspection.operationId,
				journalDigest: digestOfIntent(intent),
				migrationRequired,
				intent,
				promoted,
				manifestAtFinal,
				buildingPresent: existsSync(building),
				buildingAndFinalBothPresent: existsSync(building) && existsSync(finalGeneration),
				remainingTargets: 0,
				affectedSignals: [],
			}
			return { kind: "ValidSnapshot", snapshot }
		}
		// GC: run root safety + the same terminal/resume preconditions the executor checks.
		const roots = yield* failClosedOn(assertReconciliationRoots(dataDir, archiveDir, scratchRoot))
		if (Option.isSome(roots)) return roots.value
		const gc = intent
		const gcModule = yield* Effect.promise(() => import("./gc"))
		const gcPreconditions = yield* failClosedOn(
			// Preflight destination collision (same as create, symlink-aware).
			assertCompletedDestinationFree(archiveDir, inspection.operationId).pipe(
				Effect.andThen(
					gc.phase === "complete"
						? // Terminal GC: verify all invariants (no repair).
							gcModule.verifyCompletedGcInvariants(archiveDir, gc)
						: // GC resume: preflight EVERY remaining target before the decision
							// authorizes any mutation. Source/tombstone topology, evidence, pointer
							// CAS, and both-present detection — all checked read-only here, so
							// dry-run returns FailClosed for the same state apply would reject
							// AFTER partially deleting earlier targets.
							gcModule.preflightGcTargets(archiveDir, gc),
				),
			),
		)
		if (Option.isSome(gcPreconditions)) return gcPreconditions.value
		const snapshot: ReconciliationSnapshot = {
			operationId: inspection.operationId,
			journalDigest: digestOfIntent(intent),
			migrationRequired,
			intent,
			promoted: false,
			manifestAtFinal: false,
			buildingPresent: false,
			buildingAndFinalBothPresent: false,
			remainingTargets: Num.subtract(gc.targets.length, gc.completedTargets),
			affectedSignals: [...new Set(Arr.map(gc.targets, (t) => t.signal))],
		}
		return { kind: "ValidSnapshot", snapshot }
	})

/**
 * The ONE under-lock reconciliation function, shared by CLI, automatic create,
 * and automatic GC. Dry-run: inspect → decide → return the decision (no
 * mutation). Apply: call reconcileArchiveGeneration (which itself inspects →
 * decides → executes the branch — the decision IS operative). Then capture the
 * postcondition under the same lock.
 */
export const reconcileArchiveGenerationUnderLock = (
	dataDir: string,
	archiveDir: string,
	scratchRoot: string,
	options: { readonly dryRun: boolean } = { dryRun: false },
): Effect.Effect<ReconciliationDecision, ArchiveError> =>
	Effect.gen(function* () {
		if (options.dryRun) {
			const inspection = yield* inspectReconciliationState(dataDir, archiveDir, scratchRoot)
			return decideReconciliation(inspection)
		}
		// Apply: reconcileArchiveGeneration is the decision-driven executor (it
		// inspects, decides, and switches on the decision). All entry points call
		// this same function.
		yield* reconcileArchiveGeneration(dataDir, archiveDir, scratchRoot)
		// Capture the terminal postcondition under the lock.
		const postcondition = yield* inspectReconciliationState(dataDir, archiveDir, scratchRoot)
		return decideReconciliation(postcondition)
	})

/**
 * The CLI entry point. Acquires the lock, then calls the under-lock function.
 * A FailClosed decision in apply mode surfaces as a failure (nonzero, preserve).
 */
export const runArchiveReconciliation = (
	dataDir: string,
	archiveDir: string,
	scratchRoot: string,
	options: { readonly dryRun: boolean } = { dryRun: false },
): Effect.Effect<ReconciliationDecision, ArchiveError> => {
	const locked = reconcileArchiveGenerationUnderLock(dataDir, archiveDir, scratchRoot, options).pipe(
		Effect.tap((decision) =>
			!options.dryRun && decision.kind === "FailClosed"
				? refuse(`refusing to reconcile unsafe archive state: ${decision.reason}`)
				: Effect.void,
		),
	)
	// The maintenance lock is still a Promise API; the reconciliation runs once inside it.
	return Effect.tryPromise({
		try: () => withMaintenanceLock(dataDir, randomUUID(), () => Effect.runPromise(locked)),
		catch: toArchiveError,
	})
}
