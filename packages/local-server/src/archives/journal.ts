import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { type DurableFileError, durableJson, durableRename, syncDirectory } from "../durable-files"
import {
	activePointerPath,
	archiveRoot,
	assertNoSymlink,
	assertNoSymlinkSync,
	assertRealFileSync,
	ensurePrivateDirectory,
	rangeRoot,
	validateArchiveId,
	validateArchiveIdOrThrow,
	validateRangeDate,
} from "./paths"
import { DateTime, Effect, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { NonEmptyString, NonNegativeSafeInt, Sha256Lower } from "./schemas"
import { parseArchiveActivePointer } from "./manifest"
import { archiveSignal } from "./signals"
import { decodeJsonSync } from "../json"
import { describeError } from "../store-errors"
import { ArchiveError } from "./errors"

// Crash-recovery journal for archive generation. Each entry records the last
// fsync-complete boundary before the next destructive step, so it may trail the
// filesystem but never lead it. Reconciliation validates recorded identities
// against observed topology and fails closed on ambiguity. The maintenance lock
// permits one active entry.

/** The parser accepts v3 only; v2 create intents require an explicit locked migration. */
export const ARCHIVE_OPERATION_FORMAT_VERSION = 3 as const

/** Operation kind discriminator recorded in every v3 intent. */
export const ARCHIVE_OPERATION_KINDS = ["create", "gc"] as const
export type ArchiveOperationKind = (typeof ARCHIVE_OPERATION_KINDS)[number]

/**
 * Phases record the last COMPLETED durable boundary. Advancement happens only
 * AFTER the named boundary is fsync-durable, so the journal is never ahead of
 * the filesystem. Reconciliation reads the phase to know what is owned and what
 * remains.
 *
 * Ordering: each phase implies every earlier boundary is also durable.
 */
export const ARCHIVE_OPERATION_PHASES = [
	"intent", // journal durably written; pin not yet acquired
	"pin-acquired", // the journal-named pin exists
	"scratch-allocated", // owned scratch subdir created
	"restored", // checkpoint restored into scratch; db open was possible
	"building-created", // owned building/<gen>/ created
	"shards-written", // all shards durably written under building/<gen>/shards/
	"manifest-written", // generation manifest written inside building/<gen>/
	"promoted", // building/ renamed to final generations/<gen>/ location
	"pointer-complete", // active pointer durably selects this generation
	"catalog-complete", // catalog rebuilt/upserted
	"pin-released", // the journal-named pin removed
	"scratch-removed", // owned scratch subdir removed
	"gc-collecting", // (GC only) ≥1 target collected; catalog not yet rebuilt. Cursor in completedTargets.
	"complete", // operation journal moved to operations/completed/
	"aborted", // pre-publication op reconciled away cleanly (nothing published)
] as const
export type ArchiveOperationPhase = (typeof ARCHIVE_OPERATION_PHASES)[number]

export const PHASE_ORDER: Readonly<Record<ArchiveOperationPhase, number>> = Rec.fromEntries(
	Arr.map(ARCHIVE_OPERATION_PHASES, (phase, index) => [phase, index]),
) as Readonly<Record<ArchiveOperationPhase, number>>

export const phaseAtLeast = (a: ArchiveOperationPhase, b: ArchiveOperationPhase): boolean =>
	PHASE_ORDER[a] >= PHASE_ORDER[b]

/**
 * Phases valid for each operation kind. The parser rejects kind-incompatible
 * phases so a GC intent can never carry a create-only phase (e.g. pin-acquired)
 * and a create intent can never carry gc-collecting. This closes the
 * "phase label substitutes for reality" defect: a GC op's progress is recorded
 * ONLY as gc-collecting (with a cursor) or complete, never as a create phase.
 */
export const CREATE_PHASES: ReadonlySet<ArchiveOperationPhase> = new Set([
	"intent",
	"pin-acquired",
	"scratch-allocated",
	"restored",
	"building-created",
	"shards-written",
	"manifest-written",
	"promoted",
	"pointer-complete",
	"catalog-complete",
	"pin-released",
	"scratch-removed",
	"complete",
	"aborted",
])
export const GC_PHASES: ReadonlySet<ArchiveOperationPhase> = new Set(["intent", "gc-collecting", "complete"])

const phaseRequiresManifest = (phase: ArchiveOperationPhase): boolean =>
	phase !== "aborted" && phaseAtLeast(phase, "manifest-written")

/** Fields common to every operation kind. */
export interface ArchiveOperationBase {
	readonly formatVersion: typeof ARCHIVE_OPERATION_FORMAT_VERSION
	readonly kind: ArchiveOperationKind
	readonly operationId: string
	/** Configured roots recorded so reconciliation can locate owned state. */
	readonly archiveDir: string
	readonly dataDir: string
	readonly scratchRoot: string
	readonly phase: ArchiveOperationPhase
	readonly createdAt: string
	readonly updatedAt: string
}

/**
 * A create-generation operation intent (Gate 3a). Carries the deterministic
 * pin/scratch/generation identities and the manifest SHA-256 once published.
 */
export interface CreateOperationIntent extends ArchiveOperationBase {
	readonly kind: "create"
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
	readonly checkpointId: string
	/** Deterministic identities recorded BEFORE allocation. */
	readonly pinId: string
	readonly pinPurpose: string
	readonly scratchSubdir: string
	/** SHA-256 of the exact durable manifest bytes once phase >= manifest-written. */
	readonly manifestSha256: string | null
	/** The generation this operation supersedes, or null if none (CAS base). */
	readonly baseActiveGenerationId: string | null
}

/**
 * A single target of garbage collection: one superseded generation to delete,
 * with the evidence (manifest SHA + per-shard bytes/SHA) reconciliation uses to
 * revalidate the source before each tombstone rename, and the recorded active
 * generation for its range so collection can refuse a pointer that came back.
 */
export interface GcTarget {
	readonly signal: string
	readonly rangeStart: string
	readonly generationId: string
	readonly createdAt: string
	readonly manifestSha256: string
	readonly bytes: number
	readonly shards: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly sha256: string }>
	/** The exact active generation recorded for this target's range at plan time. */
	readonly recordedActiveGenerationId: string
}

/**
 * A garbage-collection operation intent (Gate 3b). Records the FROZEN deletion
 * set computed under the maintenance lock. Reconciliation drives the frozen set
 * to completion idempotently and NEVER expands it — a resumed GC deletes exactly
 * what the original decided.
 */
export interface GcOperationIntent extends ArchiveOperationBase {
	readonly kind: "gc"
	readonly keep: number
	readonly targets: ReadonlyArray<GcTarget>
	/** Number of targets whose deletion has completed (progress cursor). */
	readonly completedTargets: number
}

export type ArchiveOperationIntent = CreateOperationIntent | GcOperationIntent

/** Directory holding a single active operation's journal. */
export const operationDir = (archiveDir: string, operationId: string): string =>
	join(activeOperationsRoot(archiveDir), `archive-${validateArchiveIdOrThrow(operationId, "operation")}`)

/** `<archiveDir>/operations/active/` — holds the single permitted active op. */
export const activeOperationsRoot = (archiveDir: string): string => join(operationsRoot(archiveDir), "active")

/** `<archiveDir>/operations/completed/` — retained records of completed ops. */
export const completedOperationsRoot = (archiveDir: string): string =>
	join(operationsRoot(archiveDir), "completed")

const operationsRoot = (archiveDir: string): string => join(archiveRoot(archiveDir), "operations")

const intentPath = (archiveDir: string, operationId: string): string =>
	join(operationDir(archiveDir, operationId), "intent.json")

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null

const nowIso: Effect.Effect<string> = Effect.map(DateTime.now, DateTime.formatIso)

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

/** Reads, decoders and path builders fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: (cause) => new ArchiveError({ message: describeError(cause) }) })

/** A durable write failure keeps the syscall's message. */
const durable = <A>(write: Effect.Effect<A, DurableFileError>): Effect.Effect<A, ArchiveError> =>
	write.pipe(Effect.mapError((error) => new ArchiveError({ message: error.message })))

const decodeCountValue = Schema.decodeUnknownSync(NonNegativeSafeInt)

/** Same rule as the GC targets' byte counts, with the field named in the error. */
const decodeCount = (value: unknown, field: string): Effect.Effect<number, ArchiveError> =>
	io(() => decodeCountValue(value)).pipe(
		Effect.mapError(
			() =>
				new ArchiveError({
					message: `archive operation gc intent has invalid ${field}: ${String(value)}`,
				}),
		),
	)

const decodeSha256 = Schema.decodeUnknownSync(Sha256Lower)

const requiredString = (value: unknown, field: string): Effect.Effect<string, ArchiveError> =>
	typeof value !== "string" || value.length === 0
		? refuse(`journal field ${field} missing or not a string`)
		: Effect.succeed(value)

const isOperationKind = (value: string): value is ArchiveOperationKind =>
	Arr.some(ARCHIVE_OPERATION_KINDS, (kind) => kind === value)

const isOperationPhase = (value: string): value is ArchiveOperationPhase =>
	Arr.some(ARCHIVE_OPERATION_PHASES, (phase) => phase === value)

const signalName = (value: unknown, field: string): Effect.Effect<string, ArchiveError> =>
	requiredString(value, field).pipe(Effect.flatMap((name) => io(() => archiveSignal(name).name)))

const archiveId = (value: unknown, field: string, kind: string): Effect.Effect<string, ArchiveError> =>
	requiredString(value, field).pipe(Effect.flatMap((id) => validateArchiveId(id, kind)))

/**
 * Strict parse of an operation intent. Validates format version, the `kind`
 * discriminator, every identity, phase, and path containment, then dispatches
 * create-vs-gc field parsing. Fails on any defect (fail-closed); the caller
 * preserves the offending files. Parsed identities are validated to be real
 * archive IDs / range dates so a corrupted or hand-edited journal cannot direct
 * reconciliation at arbitrary paths. A v2 (pre-kind) record is rejected here;
 * use {@link migrateV2CreateIntent} to lift a v2 create intent to v3 under the
 * maintenance lock before parsing.
 */
export const parseArchiveOperationIntent = (
	archiveDir: string,
	raw: unknown,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Effect.Effect<ArchiveOperationIntent, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(raw)) return yield* refuse("archive operation intent is not a record")
		if (raw.formatVersion !== ARCHIVE_OPERATION_FORMAT_VERSION) {
			return yield* refuse(`unsupported archive operation format version: ${String(raw.formatVersion)}`)
		}
		const kind = yield* requiredString(raw.kind, "kind")
		if (!isOperationKind(kind)) {
			return yield* refuse(`invalid archive operation kind: ${kind}`)
		}
		const operationId = yield* archiveId(raw.operationId, "operationId", "operation")
		const phase = yield* requiredString(raw.phase, "phase")
		if (!isOperationPhase(phase)) {
			return yield* refuse(`invalid archive operation phase: ${phase}`)
		}
		// Kind-phase strictness: a phase label must be valid for the operation kind.
		// A GC intent may only be intent / gc-collecting / complete; a create intent
		// may only use create-eligible phases. This prevents a GC op from carrying a
		// create-only phase (which would let a phase label substitute for reality).
		const validPhases = kind === "create" ? CREATE_PHASES : GC_PHASES
		if (!validPhases.has(phase)) {
			return yield* refuse(`archive operation phase ${phase} is not valid for kind ${kind}`)
		}
		const archiveDirField = yield* requiredString(raw.archiveDir, "archiveDir")
		const dataDirField = yield* requiredString(raw.dataDir, "dataDir")
		const scratchRootField = yield* requiredString(raw.scratchRoot, "scratchRoot")
		const recordedArchiveDir = resolve(archiveDirField)
		const recordedDataDir = resolve(dataDirField)
		const recordedScratchRoot = resolve(scratchRootField)
		if (recordedArchiveDir !== resolve(archiveDir)) {
			return yield* refuse(
				`archive operation root mismatch: journal ${recordedArchiveDir}, invocation ${resolve(archiveDir)}`,
			)
		}
		if (expectedDataDir !== undefined && recordedDataDir !== resolve(expectedDataDir)) {
			return yield* refuse(
				`archive operation data root mismatch: journal ${recordedDataDir}, invocation ${resolve(expectedDataDir)}`,
			)
		}
		if (expectedScratchRoot !== undefined && recordedScratchRoot !== resolve(expectedScratchRoot)) {
			return yield* refuse(
				`archive operation scratch root mismatch: journal ${recordedScratchRoot}, invocation ${resolve(expectedScratchRoot)}`,
			)
		}
		const createdAt = yield* requiredString(raw.createdAt, "createdAt")
		const updatedAt = yield* requiredString(raw.updatedAt, "updatedAt")
		// Roots are recorded for inspection/recovery; they are not authority to act
		// outside the archive root. The archive root itself is re-derived.
		const common = {
			operationId,
			phase,
			recordedArchiveDir,
			recordedDataDir,
			recordedScratchRoot,
			createdAt,
			updatedAt,
		}
		return kind === "create" ? yield* parseCreateIntent(raw, common) : yield* parseGcIntent(raw, common)
	})

interface IntentCommon {
	readonly operationId: string
	readonly phase: ArchiveOperationPhase
	readonly recordedArchiveDir: string
	readonly recordedDataDir: string
	readonly recordedScratchRoot: string
	readonly createdAt: string
	readonly updatedAt: string
}

const parseCreateIntent = (
	raw: Record<string, unknown>,
	common: IntentCommon,
): Effect.Effect<CreateOperationIntent, ArchiveError> =>
	Effect.gen(function* () {
		const { operationId, phase } = common
		const generationId = yield* archiveId(raw.generationId, "generationId", "generation")
		const signal = yield* signalName(raw.signal, "signal")
		const rangeStart = yield* requiredString(raw.rangeStart, "rangeStart").pipe(
			Effect.flatMap(validateRangeDate),
		)
		const checkpointId = yield* archiveId(raw.checkpointId, "checkpointId", "checkpoint")
		const pinId = yield* archiveId(raw.pinId, "pinId", "pin")
		const scratchSubdir = yield* requiredString(raw.scratchSubdir, "scratchSubdir")
		if (scratchSubdir !== `archive-${operationId}`) {
			return yield* refuse(`invalid scratch subdir in journal: ${scratchSubdir}`)
		}
		const pinPurpose = yield* requiredString(raw.pinPurpose, "pinPurpose")
		if (pinPurpose !== `archive:${generationId}`) {
			return yield* refuse(`archive operation pin purpose does not match generation: ${pinPurpose}`)
		}
		const manifestSha256Raw = raw.manifestSha256
		const manifestSha256 =
			manifestSha256Raw === null
				? null
				: yield* io(() => decodeSha256(manifestSha256Raw)).pipe(
						Effect.mapError(
							() => new ArchiveError({ message: "invalid archive operation manifestSha256" }),
						),
					)
		if (phaseRequiresManifest(phase) !== (manifestSha256 !== null)) {
			return yield* refuse(`archive operation manifest hash is inconsistent with phase ${phase}`)
		}
		const baseActiveGenerationIdRaw = raw.baseActiveGenerationId
		const baseActiveGenerationId =
			baseActiveGenerationIdRaw === null
				? null
				: yield* archiveId(baseActiveGenerationIdRaw, "baseActiveGenerationId", "base generation")
		return {
			formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
			kind: "create" as const,
			operationId,
			generationId,
			signal,
			rangeStart,
			checkpointId,
			archiveDir: common.recordedArchiveDir,
			dataDir: common.recordedDataDir,
			scratchRoot: common.recordedScratchRoot,
			pinId,
			pinPurpose,
			scratchSubdir,
			manifestSha256,
			baseActiveGenerationId,
			phase,
			createdAt: common.createdAt,
			updatedAt: common.updatedAt,
		}
	})

const parseGcIntent = (
	raw: Record<string, unknown>,
	common: IntentCommon,
): Effect.Effect<GcOperationIntent, ArchiveError> =>
	Effect.gen(function* () {
		const { phase } = common
		const keepRaw = yield* decodeCount(raw.keep, "keep")
		const completedTargetsRaw = yield* decodeCount(raw.completedTargets, "completedTargets")
		const targetsRaw = raw.targets
		if (!Arr.isArray(targetsRaw)) {
			return yield* refuse("archive operation gc intent targets is not an array")
		}
		const targets = yield* Effect.forEach(targetsRaw, (t: unknown, i) => parseGcTarget(t, i))
		if (completedTargetsRaw > targets.length) {
			return yield* refuse(
				`archive operation gc intent completedTargets ${completedTargetsRaw} exceeds targets ${targets.length}`,
			)
		}
		// Duplicate-target detection: each (signal, range, generationId) must be unique.
		// A duplicate would let collection double-count or confuse the resume cursor.
		const keys = Arr.map(targets, (t) => `${t.signal}/${t.rangeStart}/${t.generationId}`)
		const duplicate = Arr.findFirst(keys, (key, index) => Arr.take(keys, index).includes(key))
		if (duplicate._tag === "Some") {
			return yield* refuse(`archive operation gc intent has a duplicate target: ${duplicate.value}`)
		}
		// Phase/cursor consistency (the core fix for the premature-complete defect):
		// - intent requires completedTargets === 0
		// - gc-collecting allows 0 <= completedTargets <= targets.length
		// - complete REQUIRES completedTargets === targets.length (the terminal state
		//   is only reachable after every target is collected + catalogs repaired)
		if (phase === "intent" && completedTargetsRaw !== 0) {
			return yield* refuse(
				`archive operation gc intent phase intent requires completedTargets 0, got ${completedTargetsRaw}`,
			)
		}
		if (phase === "complete" && completedTargetsRaw !== targets.length) {
			return yield* refuse(
				`archive operation gc intent phase complete requires completedTargets === targets.length (${targets.length}), got ${completedTargetsRaw}`,
			)
		}
		return {
			formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
			kind: "gc" as const,
			operationId: common.operationId,
			keep: keepRaw,
			targets,
			completedTargets: completedTargetsRaw,
			archiveDir: common.recordedArchiveDir,
			dataDir: common.recordedDataDir,
			scratchRoot: common.recordedScratchRoot,
			phase,
			createdAt: common.createdAt,
			updatedAt: common.updatedAt,
		}
	})

/**
 * One GC target exactly as the journal recorded it.
 *
 * Only the recorded fields are decoded here. The identities are re-validated
 * through the same
 * canonicalizing validators the writer used, because a hand-edited journal must
 * not be able to point collection at an arbitrary path.
 */
const RecordedGcTarget = Schema.Struct({
	signal: NonEmptyString,
	rangeStart: NonEmptyString,
	generationId: NonEmptyString,
	createdAt: NonEmptyString,
	manifestSha256: Sha256Lower,
	bytes: NonNegativeSafeInt,
	recordedActiveGenerationId: NonEmptyString,
	shards: Schema.Array(
		Schema.Struct({
			name: NonEmptyString,
			bytes: NonNegativeSafeInt,
			sha256: Sha256Lower,
		}),
	),
})

const decodeRecordedGcTarget = Schema.decodeUnknownSync(RecordedGcTarget)

const parseGcTarget = (raw: unknown, index: number): Effect.Effect<GcTarget, ArchiveError> =>
	Effect.gen(function* () {
		const recorded = yield* io(() => decodeRecordedGcTarget(raw)).pipe(
			Effect.mapError(
				(error) =>
					new ArchiveError({
						message: `archive gc target ${index} is malformed: ${error.message}`,
					}),
			),
		)
		const signal = yield* io(() => archiveSignal(recorded.signal).name)
		const rangeStart = yield* validateRangeDate(recorded.rangeStart)
		const generationId = yield* validateArchiveId(recorded.generationId, "generation")
		const recordedActiveGenerationId = yield* validateArchiveId(
			recorded.recordedActiveGenerationId,
			"active generation",
		)
		return {
			signal,
			rangeStart,
			generationId,
			createdAt: recorded.createdAt,
			manifestSha256: recorded.manifestSha256,
			bytes: recorded.bytes,
			shards: recorded.shards,
			recordedActiveGenerationId,
		}
	})

/**
 * Migrate a v2 (pre-kind) create intent record to v3 under the maintenance lock.
 * This is a mechanical, validated field addition: `kind: "create"` is the only
 * new field, and no existing semantics change. The input is re-validated strictly
 * so a corrupt v2 record fails migration (and reconciliation) rather than being
 * silently lifted. Returns the v3 record (unparsed, for durably rewriting the
 * intent.json) — callers should re-parse via {@link parseArchiveOperationIntent}.
 *
 * Never used for a v1 record or any record that is not a clean v2 create intent.
 */
export const migrateV2CreateIntent = (
	archiveDir: string,
	raw: unknown,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Effect.Effect<Record<string, unknown>, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(raw)) return yield* refuse("archive operation intent is not a record (v2 migration)")
		if (raw.formatVersion !== 2) {
			return yield* refuse(`v2 migration requires formatVersion 2, got ${String(raw.formatVersion)}`)
		}
		// Re-validate every v2 field strictly before lifting. Reuse the create parser
		// by synthesizing a v3 record: parse it, then emit it. This guarantees the
		// migrated record passes the v3 parser byte-for-byte.
		const lifted: Record<string, unknown> = {
			...raw,
			formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
			kind: "create",
		} satisfies Record<string, unknown>
		yield* parseArchiveOperationIntent(archiveDir, lifted, expectedDataDir, expectedScratchRoot)
		return lifted
	})

/**
 * If the single active operation's intent is a legacy v2 record, durably migrate
 * it to v3 under the maintenance lock BEFORE reading/parsing it. Returns true if
 * a migration occurred. A v2 record left by a pre-v3 binary (Gate 3a) would
 * otherwise strand — the v3 parser rejects it and reconciliation fails closed,
 * blocking all future archive work. This lifts it so reconcile can proceed.
 *
 * No-op when there is no active op, more than one (ambiguous), or the record is
 * already v3. A malformed v2 record fails migration and reconcile fails closed.
 */
export const migrateActiveIntentIfLegacy = (
	archiveDir: string,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Effect.Effect<boolean, ArchiveError> =>
	Effect.gen(function* () {
		// Consume the ONE authoritative inspector. All pre-write checks — no-symlink,
		// real-file, directory/record identity binding, clean v2 lift — run INSIDE the
		// inspector BEFORE this function rewrites anything. A symlinked intent, a
		// mismatched ID, or a corrupt v2 record is detected (and surfaced fail-closed)
		// before any durableJson write. Never reread through a weaker path.
		const inspection = yield* inspectActiveOperation(archiveDir, expectedDataDir, expectedScratchRoot)
		if (inspection === null) return false
		if (inspection.kind === "fail-closed") {
			// Unsafe state: surface as an error (reconciliation must fail closed, not
			// silently skip migration). The caller is inside the maintenance lock and
			// will propagate this as a nonzero failure.
			return yield* refuse(`refusing to migrate unsafe active operation: ${inspection.reason}`)
		}
		if (inspection.kind !== "v2") return false // v3 (or gc): nothing to migrate.
		const path = intentPath(archiveDir, inspection.operationId)
		// Re-derive the lifted record (the inspector validated it already; recompute
		// rather than stash, to keep the inspector read-only).
		const lifted = yield* migrateV2CreateIntent(
			archiveDir,
			inspection.raw,
			expectedDataDir,
			expectedScratchRoot,
		)
		yield* durable(durableJson(path, lifted))
		yield* durable(syncDirectory(operationDir(archiveDir, inspection.operationId)))
		return true
	})

/** Read and strictly parse the intent for an operation dir. */
const readIntent = (
	archiveDir: string,
	operationId: string,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Effect.Effect<ArchiveOperationIntent, ArchiveError> =>
	Effect.gen(function* () {
		const path = yield* io(() => intentPath(archiveDir, operationId))
		yield* assertNoSymlinkSync(archiveDir, path, "archive operation intent")
		yield* assertRealFileSync(path, "archive operation intent")
		const parsed = yield* io(() => decodeJsonSync(readFileSync(path, "utf8")))
		return yield* parseArchiveOperationIntent(archiveDir, parsed, expectedDataDir, expectedScratchRoot)
	})

/**
 * Persist the initial intent BEFORE pin acquisition or any allocation. The
 * recorded identities (pinId, scratchSubdir, generationId) are the exact ones
 * the operation will allocate, so a crash between journal-write and allocation
 * leaves a reconcilable record of intended ownership.
 */
export const writeInitialIntent = (intent: {
	readonly archiveDir: string
	readonly operationId: string
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
	readonly checkpointId: string
	readonly dataDir: string
	readonly scratchRoot: string
	readonly pinId: string
	readonly pinPurpose: string
	readonly scratchSubdir: string
	readonly baseActiveGenerationId: string | null
}): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const dir = yield* io(() => operationDir(intent.archiveDir, intent.operationId))
		yield* ensurePrivateDirectory(dir, archiveRoot(intent.archiveDir))
		yield* assertNoSymlink(intent.archiveDir, dir, "archive operation")
		const now = yield* nowIso
		const record: CreateOperationIntent = {
			formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
			kind: "create",
			operationId: intent.operationId,
			generationId: intent.generationId,
			signal: intent.signal,
			rangeStart: intent.rangeStart,
			checkpointId: intent.checkpointId,
			archiveDir: resolve(intent.archiveDir),
			dataDir: resolve(intent.dataDir),
			scratchRoot: resolve(intent.scratchRoot),
			pinId: intent.pinId,
			pinPurpose: intent.pinPurpose,
			scratchSubdir: intent.scratchSubdir,
			manifestSha256: null,
			baseActiveGenerationId: intent.baseActiveGenerationId,
			phase: "intent",
			createdAt: now,
			updatedAt: now,
		}
		yield* durable(durableJson(intentPath(intent.archiveDir, intent.operationId), record))
		yield* durable(syncDirectory(dir))
	})

/**
 * Advance the recorded phase to the next completed durable boundary. Called
 * only AFTER the named boundary is fsync-durable. Reads the current intent,
 * validates the transition is a forward step, and rewrites it durably.
 * `manifestSha256` applies only to create intents (ignored for gc).
 */
export const advancePhase = (
	archiveDir: string,
	operationId: string,
	next: ArchiveOperationPhase,
	manifestSha256?: string,
): Effect.Effect<ArchiveOperationIntent, ArchiveError> =>
	Effect.gen(function* () {
		const current = yield* readIntent(archiveDir, operationId)
		// Allow re-advancing to the same phase (idempotent reconciliation replay)
		// but refuse a backward or invalid transition.
		if (PHASE_ORDER[next] < PHASE_ORDER[current.phase]) {
			return yield* refuse(`archive operation phase regression: ${current.phase} -> ${next}`)
		}
		const updatedAt = yield* nowIso
		const nextManifestSha256 =
			current.kind !== "create" || next === "aborted"
				? null
				: (manifestSha256 ?? current.manifestSha256)
		if (
			current.kind === "create" &&
			phaseRequiresManifest(next) &&
			(nextManifestSha256 === null || !/^[0-9a-f]{64}$/.test(nextManifestSha256))
		) {
			return yield* refuse(`archive operation phase ${next} requires a manifest SHA-256`)
		}
		const updated: ArchiveOperationIntent =
			current.kind === "create"
				? { ...current, phase: next, manifestSha256: nextManifestSha256, updatedAt }
				: { ...current, phase: next, updatedAt }
		yield* durable(durableJson(intentPath(archiveDir, operationId), updated))
		yield* durable(syncDirectory(operationDir(archiveDir, operationId)))
		return updated
	})

/**
 * Persist the initial GC intent BEFORE any collection. Records the FROZEN
 * deletion set computed under the maintenance lock, so a crashed/resumed GC
 * deletes exactly what the original decided — never re-expanded.
 */
export const writeGcIntent = (intent: {
	readonly archiveDir: string
	readonly operationId: string
	readonly dataDir: string
	readonly scratchRoot: string
	readonly keep: number
	readonly targets: ReadonlyArray<GcTarget>
}): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const dir = yield* io(() => operationDir(intent.archiveDir, intent.operationId))
		yield* ensurePrivateDirectory(dir, archiveRoot(intent.archiveDir))
		yield* assertNoSymlink(intent.archiveDir, dir, "archive operation")
		const now = yield* nowIso
		const record: GcOperationIntent = {
			formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
			kind: "gc",
			operationId: intent.operationId,
			keep: intent.keep,
			targets: intent.targets,
			completedTargets: 0,
			archiveDir: resolve(intent.archiveDir),
			dataDir: resolve(intent.dataDir),
			scratchRoot: resolve(intent.scratchRoot),
			phase: "intent",
			createdAt: now,
			updatedAt: now,
		}
		yield* durable(durableJson(intentPath(intent.archiveDir, intent.operationId), record))
		yield* durable(syncDirectory(dir))
	})

/**
 * Rewrite a GC intent's progress cursor (completedTargets) + phase. Used by the
 * crash-safe collector after each target completes so a resume resumes at the
 * right point. The frozen target list is never mutated.
 */
export const persistGcProgress = (
	archiveDir: string,
	operationId: string,
	completedTargets: number,
	phase: ArchiveOperationPhase,
): Effect.Effect<GcOperationIntent, ArchiveError> =>
	Effect.gen(function* () {
		const current = yield* readIntent(archiveDir, operationId)
		if (current.kind !== "gc") {
			return yield* refuse(`archive operation is not a gc operation: ${operationId}`)
		}
		if (PHASE_ORDER[phase] < PHASE_ORDER[current.phase]) {
			return yield* refuse(`archive operation phase regression: ${current.phase} -> ${phase}`)
		}
		const updated: GcOperationIntent = {
			...current,
			completedTargets,
			phase,
			updatedAt: yield* nowIso,
		}
		yield* durable(durableJson(intentPath(archiveDir, operationId), updated))
		yield* durable(syncDirectory(operationDir(archiveDir, operationId)))
		return updated
	})

/**
 * Enumerate active operation dirs under `operations/active/`. Returns the
 * validated operation IDs. Fails closed on any non-conforming entry, symlink,
 * or unexpected content — these signal ambiguous or corrupt state that
 * reconciliation must surface, not silently act on.
 *
 * Returns at most the IDs present; the caller enforces "at most one".
 */
export const listActiveOperationIds = (archiveDir: string): Effect.Effect<string[], ArchiveError> =>
	Effect.gen(function* () {
		const root = activeOperationsRoot(archiveDir)
		if (!existsSync(root)) return []
		yield* assertNoSymlinkSync(archiveDir, root, "archive active operations root")
		const rootInfo = yield* io(() => lstatSync(root))
		if (!rootInfo.isDirectory()) {
			return yield* refuse(`archive active operations root is not a real directory: ${root}`)
		}
		const entries = yield* io(() => readdirSync(root, { withFileTypes: true }))
		return yield* Effect.forEach(entries, (entry) => {
			// Any non-directory entry (file, symlink, socket) is unrecognized debris.
			if (!entry.isDirectory() || entry.isSymbolicLink()) {
				return refuse(`unrecognized active operation debris: ${join(root, entry.name)}`)
			}
			const prefix = "archive-"
			if (!Str.startsWith(prefix)(entry.name)) {
				return refuse(`unrecognized active operation entry: ${join(root, entry.name)}`)
			}
			return validateArchiveId(Str.slice(prefix.length)(entry.name), "operation")
		})
	})

export interface ActiveOperation {
	readonly operationId: string
	readonly dir: string
	readonly intent: ArchiveOperationIntent
}

/**
 * Read the single permitted active operation, or null if none. Fails closed if
 * there is more than one active operation dir (ambiguous state; the maintenance
 * lock should prevent this, so its presence signals corruption or a bug).
 */
export const readActiveOperation = (
	archiveDir: string,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Effect.Effect<ActiveOperation | null, ArchiveError> =>
	Effect.gen(function* () {
		const inspected = yield* inspectActiveOperation(archiveDir, expectedDataDir, expectedScratchRoot)
		if (inspected === null) return null
		if (inspected.kind === "fail-closed") {
			return yield* refuse(inspected.reason)
		}
		// inspectActiveOperation returns a v3 snapshot only (it fail-closes on v2,
		// since v2 must be migrated before it can be a v3 ActiveOperation).
		if (inspected.formatVersion !== 3) {
			return yield* refuse(`unexpected inspection format version: ${inspected.formatVersion}`)
		}
		return { operationId: inspected.operationId, dir: inspected.dir, intent: inspected.intent }
	})

/**
 * A V2 active-operation snapshot: the record has been read through the guarded
 * (no-symlink, real-file) path and its `operationId` bound to its directory, and
 * it has been validated to lift cleanly to v3 — but it has NOT been rewritten.
 * Migration consumes this and performs the single durable rewrite.
 */
export interface V2ActiveOperationSnapshot {
	readonly kind: "v2"
	readonly operationId: string
	readonly dir: string
	readonly formatVersion: 2
	/** The raw v2 record (already validated to lift cleanly). */
	readonly raw: Record<string, unknown>
}

/**
 * A V3 active-operation snapshot: the strict v3 reader has accepted it and bound
 * its `operationId` to its directory.
 */
export interface V3ActiveOperationSnapshot {
	readonly kind: "create-v3" | "gc"
	readonly operationId: string
	readonly dir: string
	readonly formatVersion: 3
	readonly intent: ArchiveOperationIntent
}

/**
 * A fail-closed inspection: the active state is unsafe (multiple ops, a
 * missing/unreadable/strict-invalid intent, unknown debris, an unreadable root,
 * or a directory/record identity mismatch). Reconciliation must surface this and
 * preserve state — never act.
 */
export interface FailClosedInspection {
	readonly kind: "fail-closed"
	readonly reason: string
}

export type ActiveOperationInspection =
	| null
	| V2ActiveOperationSnapshot
	| V3ActiveOperationSnapshot
	| FailClosedInspection

/**
 * The ONE authoritative, symlink-safe V2/V3 inspector. Both dry-run and apply
 * consume this; migration consumes it; nothing rereads through a weaker path.
 *
 * Reuses `listActiveOperationIds` (active-root containment + no-symlink + per-
 * entry debris/prefix/`validateArchiveId`) and reads `intent.json` through the
 * SAME guarded path as `readIntent` (`assertNoSymlinkSync` + `assertRealFileSync`
 * before `readFileSync`). Binds the directory ID to the record's `operationId`.
 *
 * Returns:
 * - `null` — no active operation;
 * - `{ kind: "fail-closed", reason }` — unsafe active state (multiple ops, a
 *   missing/unreadable/strict-invalid intent, unknown debris, an unreadable root,
 *   or a directory/record identity mismatch);
 * - `{ kind: "v2", ... }` — a valid v2 record (read safely + bound), validated
 *   to lift cleanly, NOT rewritten (migration does the rewrite);
 * - `{ kind: "create-v3" | "gc", ... }` — a valid v3 record, strictly parsed + bound.
 */
export const inspectActiveOperation = (
	archiveDir: string,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Effect.Effect<ActiveOperationInspection> =>
	Effect.gen(function* () {
		const failClosed = (reason: string): FailClosedInspection => ({ kind: "fail-closed", reason })
		// The authoritative enumerator fails on debris / unreadable root (rather
		// than filtering to absence). Surface as fail-closed.
		const listed = yield* Effect.result(listActiveOperationIds(archiveDir))
		if (listed._tag === "Failure") {
			return failClosed(`active operations directory is unsafe: ${listed.failure.message}`)
		}
		const ids = listed.success
		const [operationId] = ids
		if (operationId === undefined) return null
		if (ids.length > 1) {
			return failClosed(`${ids.length} active operations are ambiguous; manual inspection required`)
		}
		const dir = operationDir(archiveDir, operationId)
		const path = intentPath(archiveDir, operationId)
		if (!existsSync(path)) {
			return failClosed(`active operation is missing its intent.json: ${dir}`)
		}
		// Read through the SAME guarded path as readIntent — no bare readFileSync.
		// These assertions fail on a symlinked intent or a non-regular file.
		const read = yield* Effect.result(
			Effect.gen(function* () {
				yield* assertNoSymlinkSync(archiveDir, path, "archive operation intent")
				yield* assertRealFileSync(path, "archive operation intent")
				return yield* io(() => decodeJsonSync(readFileSync(path, "utf8")))
			}),
		)
		if (read._tag === "Failure") {
			return failClosed(`active operation intent is unreadable/unsafe: ${read.failure.message}`)
		}
		const raw = read.success
		if (!isRecord(raw)) {
			return failClosed(`active operation intent is not a record: ${dir}`)
		}
		if (raw.formatVersion === 2) {
			// V2: validate it lifts cleanly AND bind its operationId to the directory.
			// migrateV2CreateIntent parses the lifted record (internal-field validation);
			// it does NOT know the directory name, so bind it here.
			const lifted = yield* Effect.result(
				migrateV2CreateIntent(archiveDir, raw, expectedDataDir, expectedScratchRoot),
			)
			if (lifted._tag === "Failure") {
				return failClosed(
					`active v2 intent is corrupt and will not migrate: ${lifted.failure.message}`,
				)
			}
			// Bind the directory ID to the record's operationId. A v2 record for
			// operation B inside directory A fails closed and is never rewritten.
			const recordedOperationId = lifted.success.operationId
			if (typeof recordedOperationId !== "string" || recordedOperationId !== operationId) {
				return failClosed(
					`archive operation identity mismatch (directory: ${operationId}; intent: ${String(recordedOperationId)})`,
				)
			}
			return { kind: "v2", operationId, dir, formatVersion: 2, raw } satisfies V2ActiveOperationSnapshot
		}
		if (raw.formatVersion === ARCHIVE_OPERATION_FORMAT_VERSION) {
			// V3: strict parse + directory/record identity binding.
			const parsed = yield* Effect.result(
				parseArchiveOperationIntent(archiveDir, raw, expectedDataDir, expectedScratchRoot),
			)
			if (parsed._tag === "Failure") {
				return failClosed(`active operation intent is strict-invalid: ${parsed.failure.message}`)
			}
			const intent = parsed.success
			if (intent.operationId !== operationId) {
				return failClosed(
					`archive operation identity mismatch (directory: ${operationId}; intent: ${intent.operationId})`,
				)
			}
			return {
				kind: intent.kind === "create" ? "create-v3" : "gc",
				operationId,
				dir,
				formatVersion: 3,
				intent,
			} satisfies V3ActiveOperationSnapshot
		}
		return failClosed(
			`active operation intent has unsupported format version: ${String(raw.formatVersion)}`,
		)
	})

/**
 * Move a completed operation's journal from `operations/active/` to the retained
 * `operations/completed/` location so it no longer blocks later work. The
 * completed record is retained for inspection (D-004: never silently deleted).
 */
export const archiveCompletedOperation = (
	archiveDir: string,
	operationId: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const activeDir = yield* io(() => operationDir(archiveDir, operationId))
		const completedDir = completedOperationsRoot(archiveDir)
		yield* ensurePrivateDirectory(completedDir, archiveRoot(archiveDir))
		const id = yield* validateArchiveId(operationId, "operation")
		const dest = join(completedDir, `archive-${id}`)
		if (existsSync(dest)) {
			// A completed record already exists for this id — ambiguous; fail closed
			// rather than overwriting retained history.
			return yield* refuse(`completed archive operation already exists; refusing to overwrite: ${dest}`)
		}
		yield* durable(durableRename(activeDir, dest))
		yield* durable(syncDirectory(activeOperationsRoot(archiveDir)))
	})

/**
 * Read the active generation id currently selected by the pointer for a
 * (signal, range), or null if no pointer exists. Fails on a malformed or
 * location-mismatched pointer (binding the pointer to its on-disk location).
 */
export const readActiveGenerationId = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
): Effect.Effect<string | null, ArchiveError> =>
	Effect.gen(function* () {
		const pointerPath = yield* io(() => activePointerPath(archiveDir, signal, rangeDate))
		if (!existsSync(pointerPath)) return null
		yield* assertNoSymlinkSync(archiveDir, pointerPath, "archive active pointer")
		yield* assertRealFileSync(pointerPath, "archive active pointer")
		const parsed = yield* io(() => decodeJsonSync(readFileSync(pointerPath, "utf8")))
		const pointer = yield* parseArchiveActivePointer(parsed, signal, rangeDate)
		return pointer.generationId
	})

/**
 * Resolve the base active generation id strictly, returning null only when there
 * is genuinely no pointer. Used to record the CAS base before promotion.
 */
export const resolveBaseActiveGenerationId = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
): Effect.Effect<string | null, ArchiveError> => readActiveGenerationId(archiveDir, signal, rangeDate)

/**
 * Pre-allocate the owned building and final-generation paths from the archive
 * root and identities, for inspection and for the operation to record. These are
 * pure path computations; they do not create anything.
 */
export const ownedPathsFor = (intent: {
	readonly archiveDir: string
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
}): { readonly finalGeneration: string; readonly building: string } => {
	const finalGeneration = join(
		rangeRoot(intent.archiveDir, intent.signal, intent.rangeStart),
		"generations",
		intent.generationId,
	)
	const building = join(archiveRoot(intent.archiveDir), "building", intent.generationId)
	return { finalGeneration, building }
}

/**
 * Assert the journal's recorded (signal, range) topology exists consistently
 * with the on-disk pointer for that location. Used by reconcile to validate that
 * the recorded CAS base still matches reality before flipping the pointer.
 */
export const assertPointerConsistent = (
	archiveDir: string,
	intent: CreateOperationIntent,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const current = yield* readActiveGenerationId(archiveDir, intent.signal, intent.rangeStart)
		// The pointer must either still select the recorded base, or already select
		// the intended generation (an earlier promotion completed). Anything else
		// means concurrent activity moved the pointer and a blind flip would clobber
		// it — fail closed.
		if (current !== intent.baseActiveGenerationId && current !== intent.generationId) {
			return yield* refuse(
				`archive active pointer no longer matches the recorded base for ${intent.signal}/${intent.rangeStart}: ` +
					`recorded base ${intent.baseActiveGenerationId}, now ${current} (concurrent activity; refusing to clobber)`,
			)
		}
	})

// Edge for generation, not yet on Effect; removed when it moves over.
export const parseArchiveOperationIntentOrThrow = (
	...args: Parameters<typeof parseArchiveOperationIntent>
): ArchiveOperationIntent => Effect.runSync(parseArchiveOperationIntent(...args))
export const migrateV2CreateIntentOrThrow = (
	...args: Parameters<typeof migrateV2CreateIntent>
): Record<string, unknown> => Effect.runSync(migrateV2CreateIntent(...args))
export const inspectActiveOperationOrThrow = (
	...args: Parameters<typeof inspectActiveOperation>
): ActiveOperationInspection => Effect.runSync(inspectActiveOperation(...args))
export const resolveBaseActiveGenerationIdOrThrow = (
	...args: Parameters<typeof resolveBaseActiveGenerationId>
): string | null => Effect.runSync(resolveBaseActiveGenerationId(...args))
export const assertPointerConsistentOrThrow = (...args: Parameters<typeof assertPointerConsistent>): void =>
	Effect.runSync(assertPointerConsistent(...args))
export const migrateActiveIntentIfLegacyPromise = (
	...args: Parameters<typeof migrateActiveIntentIfLegacy>
): Promise<boolean> => Effect.runPromise(migrateActiveIntentIfLegacy(...args))
export const writeInitialIntentPromise = (...args: Parameters<typeof writeInitialIntent>): Promise<void> =>
	Effect.runPromise(writeInitialIntent(...args))
export const advancePhasePromise = (
	...args: Parameters<typeof advancePhase>
): Promise<ArchiveOperationIntent> => Effect.runPromise(advancePhase(...args))
export const archiveCompletedOperationPromise = (
	...args: Parameters<typeof archiveCompletedOperation>
): Promise<void> => Effect.runPromise(archiveCompletedOperation(...args))
