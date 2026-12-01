import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
	durableJsonPromise as durableJson,
	durableRenamePromise as durableRename,
	syncDirectoryPromise as syncDirectory,
} from "../durable-files"
import {
	activePointerPath,
	archiveRoot,
	assertNoSymlinkPromise as assertNoSymlink,
	assertNoSymlinkSyncOrThrow as assertNoSymlinkSync,
	assertRealFileSyncOrThrow as assertRealFileSync,
	ensurePrivateDirectoryPromise as ensurePrivateDirectory,
	rangeRoot,
	validateArchiveIdOrThrow as validateArchiveId,
	validateRangeDateOrThrow as validateRangeDate,
} from "./paths"
import { Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { NonEmptyString, NonNegativeSafeInt, Sha256Lower } from "./schemas"
import { parseArchiveActivePointerOrThrow as parseArchiveActivePointer } from "./manifest"
import { archiveSignal } from "./signals"
import { decodeJsonSync } from "../json"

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
	join(activeOperationsRoot(archiveDir), `archive-${validateArchiveId(operationId, "operation")}`)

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

const decodeCountValue = Schema.decodeUnknownSync(NonNegativeSafeInt)

/** Same rule as the GC targets' byte counts, with the field named in the error. */
const decodeCount = (value: unknown, field: string): number => {
	try {
		return decodeCountValue(value)
	} catch {
		throw new Error(`archive operation gc intent has invalid ${field}: ${String(value)}`)
	}
}

const decodeSha256 = Schema.decodeUnknownSync(Sha256Lower)

const requiredString = (value: unknown, field: string): string => {
	if (typeof value !== "string" || value.length === 0)
		throw new Error(`journal field ${field} missing or not a string`)
	return value
}

/**
 * Strict parse of an operation intent. Validates format version, the `kind`
 * discriminator, every identity, phase, and path containment, then dispatches
 * create-vs-gc field parsing. Throws on any defect (fail-closed); the caller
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
): ArchiveOperationIntent => {
	if (!isRecord(raw)) throw new Error("archive operation intent is not a record")
	if (raw.formatVersion !== ARCHIVE_OPERATION_FORMAT_VERSION) {
		throw new Error(`unsupported archive operation format version: ${String(raw.formatVersion)}`)
	}
	const kind = requiredString(raw.kind, "kind") as ArchiveOperationKind
	if (!ARCHIVE_OPERATION_KINDS.includes(kind)) {
		throw new Error(`invalid archive operation kind: ${kind}`)
	}
	const operationId = validateArchiveId(requiredString(raw.operationId, "operationId"), "operation")
	const phase = requiredString(raw.phase, "phase") as ArchiveOperationPhase
	if (!ARCHIVE_OPERATION_PHASES.includes(phase)) {
		throw new Error(`invalid archive operation phase: ${phase}`)
	}
	// Kind-phase strictness: a phase label must be valid for the operation kind.
	// A GC intent may only be intent / gc-collecting / complete; a create intent
	// may only use create-eligible phases. This prevents a GC op from carrying a
	// create-only phase (which would let a phase label substitute for reality).
	const validPhases = kind === "create" ? CREATE_PHASES : GC_PHASES
	if (!validPhases.has(phase)) {
		throw new Error(`archive operation phase ${phase} is not valid for kind ${kind}`)
	}
	const recordedArchiveDir = resolve(requiredString(raw.archiveDir, "archiveDir"))
	const recordedDataDir = resolve(requiredString(raw.dataDir, "dataDir"))
	const recordedScratchRoot = resolve(requiredString(raw.scratchRoot, "scratchRoot"))
	if (recordedArchiveDir !== resolve(archiveDir)) {
		throw new Error(
			`archive operation root mismatch: journal ${recordedArchiveDir}, invocation ${resolve(archiveDir)}`,
		)
	}
	if (expectedDataDir !== undefined && recordedDataDir !== resolve(expectedDataDir)) {
		throw new Error(
			`archive operation data root mismatch: journal ${recordedDataDir}, invocation ${resolve(expectedDataDir)}`,
		)
	}
	if (expectedScratchRoot !== undefined && recordedScratchRoot !== resolve(expectedScratchRoot)) {
		throw new Error(
			`archive operation scratch root mismatch: journal ${recordedScratchRoot}, invocation ${resolve(expectedScratchRoot)}`,
		)
	}
	const createdAt = requiredString(raw.createdAt, "createdAt")
	const updatedAt = requiredString(raw.updatedAt, "updatedAt")
	// Roots are recorded for inspection/recovery; they are not authority to act
	// outside the archive root. The archive root itself is re-derived.
	if (kind === "create")
		return parseCreateIntent(
			raw,
			operationId,
			phase,
			recordedArchiveDir,
			recordedDataDir,
			recordedScratchRoot,
			createdAt,
			updatedAt,
		)
	return parseGcIntent(
		raw,
		operationId,
		phase,
		recordedArchiveDir,
		recordedDataDir,
		recordedScratchRoot,
		createdAt,
		updatedAt,
	)
}

const parseCreateIntent = (
	raw: Record<string, unknown>,
	operationId: string,
	phase: ArchiveOperationPhase,
	recordedArchiveDir: string,
	recordedDataDir: string,
	recordedScratchRoot: string,
	createdAt: string,
	updatedAt: string,
): CreateOperationIntent => {
	const generationId = validateArchiveId(requiredString(raw.generationId, "generationId"), "generation")
	const signal = archiveSignal(requiredString(raw.signal, "signal")).name
	const rangeStart = validateRangeDate(requiredString(raw.rangeStart, "rangeStart"))
	const checkpointId = validateArchiveId(requiredString(raw.checkpointId, "checkpointId"), "checkpoint")
	const pinId = validateArchiveId(requiredString(raw.pinId, "pinId"), "pin")
	const scratchSubdir = requiredString(raw.scratchSubdir, "scratchSubdir")
	if (scratchSubdir !== `archive-${operationId}`) {
		throw new Error(`invalid scratch subdir in journal: ${scratchSubdir}`)
	}
	const pinPurpose = requiredString(raw.pinPurpose, "pinPurpose")
	if (pinPurpose !== `archive:${generationId}`) {
		throw new Error(`archive operation pin purpose does not match generation: ${pinPurpose}`)
	}
	const manifestSha256Raw = raw.manifestSha256
	let manifestSha256: string | null
	try {
		manifestSha256 = manifestSha256Raw === null ? null : decodeSha256(manifestSha256Raw)
	} catch {
		throw new Error("invalid archive operation manifestSha256")
	}
	if (phaseRequiresManifest(phase) !== (manifestSha256 !== null)) {
		throw new Error(`archive operation manifest hash is inconsistent with phase ${phase}`)
	}
	const baseActiveGenerationIdRaw = raw.baseActiveGenerationId
	const baseActiveGenerationId =
		baseActiveGenerationIdRaw === null
			? null
			: validateArchiveId(
					requiredString(baseActiveGenerationIdRaw, "baseActiveGenerationId"),
					"base generation",
				)
	return {
		formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
		kind: "create",
		operationId,
		generationId,
		signal,
		rangeStart,
		checkpointId,
		archiveDir: recordedArchiveDir,
		dataDir: recordedDataDir,
		scratchRoot: recordedScratchRoot,
		pinId,
		pinPurpose,
		scratchSubdir,
		manifestSha256,
		baseActiveGenerationId,
		phase,
		createdAt,
		updatedAt,
	}
}

const parseGcIntent = (
	raw: Record<string, unknown>,
	operationId: string,
	phase: ArchiveOperationPhase,
	recordedArchiveDir: string,
	recordedDataDir: string,
	recordedScratchRoot: string,
	createdAt: string,
	updatedAt: string,
): GcOperationIntent => {
	const keepRaw = decodeCount(raw.keep, "keep")
	const completedTargetsRaw = decodeCount(raw.completedTargets, "completedTargets")
	const targetsRaw = raw.targets
	if (!Arr.isArray(targetsRaw)) {
		throw new Error("archive operation gc intent targets is not an array")
	}
	const targets: GcTarget[] = Arr.map(targetsRaw, (t, i) => parseGcTarget(t, i))
	if (completedTargetsRaw > targets.length) {
		throw new Error(
			`archive operation gc intent completedTargets ${completedTargetsRaw} exceeds targets ${targets.length}`,
		)
	}
	// Duplicate-target detection: each (signal, range, generationId) must be unique.
	// A duplicate would let collection double-count or confuse the resume cursor.
	const seenKeys = new Set<string>()
	for (const t of targets) {
		const key = `${t.signal}/${t.rangeStart}/${t.generationId}`
		if (seenKeys.has(key)) {
			throw new Error(`archive operation gc intent has a duplicate target: ${key}`)
		}
		seenKeys.add(key)
	}
	// Phase/cursor consistency (the core fix for the premature-complete defect):
	// - intent requires completedTargets === 0
	// - gc-collecting allows 0 <= completedTargets <= targets.length
	// - complete REQUIRES completedTargets === targets.length (the terminal state
	//   is only reachable after every target is collected + catalogs repaired)
	if (phase === "intent" && completedTargetsRaw !== 0) {
		throw new Error(
			`archive operation gc intent phase intent requires completedTargets 0, got ${completedTargetsRaw}`,
		)
	}
	if (phase === "complete" && completedTargetsRaw !== targets.length) {
		throw new Error(
			`archive operation gc intent phase complete requires completedTargets === targets.length (${targets.length}), got ${completedTargetsRaw}`,
		)
	}
	return {
		formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
		kind: "gc",
		operationId,
		keep: keepRaw,
		targets,
		completedTargets: completedTargetsRaw,
		archiveDir: recordedArchiveDir,
		dataDir: recordedDataDir,
		scratchRoot: recordedScratchRoot,
		phase,
		createdAt,
		updatedAt,
	}
}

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

const parseGcTarget = (raw: unknown, index: number): GcTarget => {
	let recorded: typeof RecordedGcTarget.Type
	try {
		recorded = decodeRecordedGcTarget(raw)
	} catch (error) {
		throw new Error(
			`archive gc target ${index} is malformed: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
	return {
		signal: archiveSignal(recorded.signal).name,
		rangeStart: validateRangeDate(recorded.rangeStart),
		generationId: validateArchiveId(recorded.generationId, "generation"),
		createdAt: recorded.createdAt,
		manifestSha256: recorded.manifestSha256,
		bytes: recorded.bytes,
		shards: recorded.shards,
		recordedActiveGenerationId: validateArchiveId(
			recorded.recordedActiveGenerationId,
			"active generation",
		),
	}
}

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
): Record<string, unknown> => {
	if (!isRecord(raw)) throw new Error("archive operation intent is not a record (v2 migration)")
	if (raw.formatVersion !== 2) {
		throw new Error(`v2 migration requires formatVersion 2, got ${String(raw.formatVersion)}`)
	}
	// Re-validate every v2 field strictly before lifting. Reuse the create parser
	// by synthesizing a v3 record: parse it, then emit it. This guarantees the
	// migrated record passes the v3 parser byte-for-byte.
	const lifted: Record<string, unknown> = {
		...raw,
		formatVersion: ARCHIVE_OPERATION_FORMAT_VERSION,
		kind: "create",
	} satisfies Record<string, unknown>
	parseArchiveOperationIntent(archiveDir, lifted, expectedDataDir, expectedScratchRoot)
	return lifted
}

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
export const migrateActiveIntentIfLegacy = async (
	archiveDir: string,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): Promise<boolean> => {
	// Consume the ONE authoritative inspector. All pre-write checks — no-symlink,
	// real-file, directory/record identity binding, clean v2 lift — run INSIDE the
	// inspector BEFORE this function rewrites anything. A symlinked intent, a
	// mismatched ID, or a corrupt v2 record is detected (and surfaced fail-closed)
	// before any durableJson write. Never reread through a weaker path.
	const inspection = inspectActiveOperation(archiveDir, expectedDataDir, expectedScratchRoot)
	if (inspection === null) return false
	if (inspection.kind === "fail-closed") {
		// Unsafe state: surface as an error (reconciliation must fail closed, not
		// silently skip migration). The caller is inside the maintenance lock and
		// will propagate this as a nonzero failure.
		throw new Error(`refusing to migrate unsafe active operation: ${inspection.reason}`)
	}
	if (inspection.kind !== "v2") return false // v3 (or gc): nothing to migrate.
	const path = intentPath(archiveDir, inspection.operationId)
	// Re-derive the lifted record (the inspector validated it already; recompute
	// rather than stash, to keep the inspector read-only).
	const lifted = migrateV2CreateIntent(archiveDir, inspection.raw, expectedDataDir, expectedScratchRoot)
	await durableJson(path, lifted)
	await syncDirectory(operationDir(archiveDir, inspection.operationId))
	return true
}

/** Read and strictly parse the intent for an operation dir. */
const readIntent = (
	archiveDir: string,
	operationId: string,
	expectedDataDir?: string,
	expectedScratchRoot?: string,
): ArchiveOperationIntent => {
	const path = intentPath(archiveDir, operationId)
	assertNoSymlinkSync(archiveDir, path, "archive operation intent")
	assertRealFileSync(path, "archive operation intent")
	const parsed = decodeJsonSync(readFileSync(path, "utf8"))
	return parseArchiveOperationIntent(archiveDir, parsed, expectedDataDir, expectedScratchRoot)
}

/**
 * Persist the initial intent BEFORE pin acquisition or any allocation. The
 * recorded identities (pinId, scratchSubdir, generationId) are the exact ones
 * the operation will allocate, so a crash between journal-write and allocation
 * leaves a reconcilable record of intended ownership.
 */
export const writeInitialIntent = async (intent: {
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
}): Promise<void> => {
	const dir = operationDir(intent.archiveDir, intent.operationId)
	await ensurePrivateDirectory(dir, archiveRoot(intent.archiveDir))
	await assertNoSymlink(intent.archiveDir, dir, "archive operation")
	const now = new Date().toISOString()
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
	await durableJson(intentPath(intent.archiveDir, intent.operationId), record)
	await syncDirectory(dir)
}

/**
 * Advance the recorded phase to the next completed durable boundary. Called
 * only AFTER the named boundary is fsync-durable. Reads the current intent,
 * validates the transition is a forward step, and rewrites it durably.
 * `manifestSha256` applies only to create intents (ignored for gc).
 */
export const advancePhase = async (
	archiveDir: string,
	operationId: string,
	next: ArchiveOperationPhase,
	manifestSha256?: string,
): Promise<ArchiveOperationIntent> => {
	const current = readIntent(archiveDir, operationId)
	// Allow re-advancing to the same phase (idempotent reconciliation replay)
	// but refuse a backward or invalid transition.
	if (PHASE_ORDER[next] < PHASE_ORDER[current.phase]) {
		throw new Error(`archive operation phase regression: ${current.phase} -> ${next}`)
	}
	let updated: ArchiveOperationIntent
	if (current.kind === "create") {
		const nextManifestSha256 = next === "aborted" ? null : (manifestSha256 ?? current.manifestSha256)
		if (
			phaseRequiresManifest(next) &&
			(nextManifestSha256 === null || !/^[0-9a-f]{64}$/.test(nextManifestSha256))
		) {
			throw new Error(`archive operation phase ${next} requires a manifest SHA-256`)
		}
		updated = {
			...current,
			phase: next,
			manifestSha256: nextManifestSha256,
			updatedAt: new Date().toISOString(),
		}
	} else {
		updated = { ...current, phase: next, updatedAt: new Date().toISOString() }
	}
	await durableJson(intentPath(archiveDir, operationId), updated)
	await syncDirectory(operationDir(archiveDir, operationId))
	return updated
}

/**
 * Persist the initial GC intent BEFORE any collection. Records the FROZEN
 * deletion set computed under the maintenance lock, so a crashed/resumed GC
 * deletes exactly what the original decided — never re-expanded.
 */
export const writeGcIntent = async (intent: {
	readonly archiveDir: string
	readonly operationId: string
	readonly dataDir: string
	readonly scratchRoot: string
	readonly keep: number
	readonly targets: ReadonlyArray<GcTarget>
}): Promise<void> => {
	const dir = operationDir(intent.archiveDir, intent.operationId)
	await ensurePrivateDirectory(dir, archiveRoot(intent.archiveDir))
	await assertNoSymlink(intent.archiveDir, dir, "archive operation")
	const now = new Date().toISOString()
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
	await durableJson(intentPath(intent.archiveDir, intent.operationId), record)
	await syncDirectory(dir)
}

/**
 * Rewrite a GC intent's progress cursor (completedTargets) + phase. Used by the
 * crash-safe collector after each target completes so a resume resumes at the
 * right point. The frozen target list is never mutated.
 */
export const persistGcProgress = async (
	archiveDir: string,
	operationId: string,
	completedTargets: number,
	phase: ArchiveOperationPhase,
): Promise<GcOperationIntent> => {
	const current = readIntent(archiveDir, operationId)
	if (current.kind !== "gc") {
		throw new Error(`archive operation is not a gc operation: ${operationId}`)
	}
	if (PHASE_ORDER[phase] < PHASE_ORDER[current.phase]) {
		throw new Error(`archive operation phase regression: ${current.phase} -> ${phase}`)
	}
	const updated: GcOperationIntent = {
		...current,
		completedTargets,
		phase,
		updatedAt: new Date().toISOString(),
	}
	await durableJson(intentPath(archiveDir, operationId), updated)
	await syncDirectory(operationDir(archiveDir, operationId))
	return updated
}

/**
 * Enumerate active operation dirs under `operations/active/`. Returns the
 * validated operation IDs. Fails closed on any non-conforming entry, symlink,
 * or unexpected content — these signal ambiguous or corrupt state that
 * reconciliation must surface, not silently act on.
 *
 * Returns at most the IDs present; the caller enforces "at most one".
 */
export const listActiveOperationIds = (archiveDir: string): string[] => {
	const root = activeOperationsRoot(archiveDir)
	if (!existsSync(root)) return []
	assertNoSymlinkSync(archiveDir, root, "archive active operations root")
	const rootInfo = lstatSync(root)
	if (!rootInfo.isDirectory()) {
		throw new Error(`archive active operations root is not a real directory: ${root}`)
	}
	const entries = readdirSync(root, { withFileTypes: true })
	const ids: string[] = []
	for (const entry of entries) {
		// Any non-directory entry (file, symlink, socket) is unrecognized debris.
		if (!entry.isDirectory() || entry.isSymbolicLink()) {
			throw new Error(`unrecognized active operation debris: ${join(root, entry.name)}`)
		}
		const prefix = "archive-"
		if (!Str.startsWith(prefix)(entry.name)) {
			throw new Error(`unrecognized active operation entry: ${join(root, entry.name)}`)
		}
		ids.push(validateArchiveId(Str.slice(prefix.length)(entry.name), "operation"))
	}
	return ids
}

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
): ActiveOperation | null => {
	const inspected = inspectActiveOperation(archiveDir, expectedDataDir, expectedScratchRoot)
	if (inspected === null) return null
	if (inspected.kind === "fail-closed") {
		throw new Error(inspected.reason)
	}
	// inspectActiveOperation returns a v3 snapshot only (it fail-closes on v2,
	// since v2 must be migrated before it can be a v3 ActiveOperation).
	if (inspected.formatVersion !== 3) {
		throw new Error(`unexpected inspection format version: ${inspected.formatVersion}`)
	}
	return { operationId: inspected.operationId, dir: inspected.dir, intent: inspected.intent }
}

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
): ActiveOperationInspection => {
	let ids: string[]
	try {
		ids = listActiveOperationIds(archiveDir)
	} catch (error) {
		// The authoritative enumerator throws on debris / unreadable root (rather
		// than filtering to absence). Surface as fail-closed.
		const reason = error instanceof Error ? error.message : String(error)
		return { kind: "fail-closed", reason: `active operations directory is unsafe: ${reason}` }
	}
	const [operationId] = ids
	if (operationId === undefined) return null
	if (ids.length > 1) {
		return {
			kind: "fail-closed",
			reason: `${ids.length} active operations are ambiguous; manual inspection required`,
		}
	}
	const dir = operationDir(archiveDir, operationId)
	const path = intentPath(archiveDir, operationId)
	if (!existsSync(path)) {
		return { kind: "fail-closed", reason: `active operation is missing its intent.json: ${dir}` }
	}
	// Read through the SAME guarded path as readIntent — no bare readFileSync.
	// These assertions throw on a symlinked intent or a non-regular file.
	let raw: unknown
	try {
		assertNoSymlinkSync(archiveDir, path, "archive operation intent")
		assertRealFileSync(path, "archive operation intent")
		raw = decodeJsonSync(readFileSync(path, "utf8"))
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error)
		return { kind: "fail-closed", reason: `active operation intent is unreadable/unsafe: ${reason}` }
	}
	if (!isRecord(raw)) {
		return { kind: "fail-closed", reason: `active operation intent is not a record: ${dir}` }
	}
	if (raw.formatVersion === 2) {
		// V2: validate it lifts cleanly AND bind its operationId to the directory.
		// migrateV2CreateIntent parses the lifted record (internal-field validation);
		// it does NOT know the directory name, so bind it here.
		let lifted: Record<string, unknown>
		try {
			lifted = migrateV2CreateIntent(archiveDir, raw, expectedDataDir, expectedScratchRoot)
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error)
			return {
				kind: "fail-closed",
				reason: `active v2 intent is corrupt and will not migrate: ${reason}`,
			}
		}
		// Bind the directory ID to the record's operationId. A v2 record for
		// operation B inside directory A fails closed and is never rewritten.
		const recordedOperationId = lifted.operationId
		if (typeof recordedOperationId !== "string" || recordedOperationId !== operationId) {
			return {
				kind: "fail-closed",
				reason: `archive operation identity mismatch (directory: ${operationId}; intent: ${String(recordedOperationId)})`,
			}
		}
		return { kind: "v2", operationId, dir, formatVersion: 2, raw }
	}
	if (raw.formatVersion === ARCHIVE_OPERATION_FORMAT_VERSION) {
		// V3: strict parse + directory/record identity binding.
		let intent: ArchiveOperationIntent
		try {
			intent = parseArchiveOperationIntent(archiveDir, raw, expectedDataDir, expectedScratchRoot)
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error)
			return { kind: "fail-closed", reason: `active operation intent is strict-invalid: ${reason}` }
		}
		if (intent.operationId !== operationId) {
			return {
				kind: "fail-closed",
				reason: `archive operation identity mismatch (directory: ${operationId}; intent: ${intent.operationId})`,
			}
		}
		return {
			kind: intent.kind === "create" ? "create-v3" : "gc",
			operationId,
			dir,
			formatVersion: 3,
			intent,
		}
	}
	return {
		kind: "fail-closed",
		reason: `active operation intent has unsupported format version: ${String(raw.formatVersion)}`,
	}
}

/**
 * Move a completed operation's journal from `operations/active/` to the retained
 * `operations/completed/` location so it no longer blocks later work. The
 * completed record is retained for inspection (D-004: never silently deleted).
 */
export const archiveCompletedOperation = async (archiveDir: string, operationId: string): Promise<void> => {
	const activeDir = operationDir(archiveDir, operationId)
	const completedDir = completedOperationsRoot(archiveDir)
	await ensurePrivateDirectory(completedDir, archiveRoot(archiveDir))
	const dest = join(completedDir, `archive-${validateArchiveId(operationId, "operation")}`)
	if (existsSync(dest)) {
		// A completed record already exists for this id — ambiguous; fail closed
		// rather than overwriting retained history.
		throw new Error(`completed archive operation already exists; refusing to overwrite: ${dest}`)
	}
	await durableRename(activeDir, dest)
	await syncDirectory(activeOperationsRoot(archiveDir))
}

/**
 * Read the active generation id currently selected by the pointer for a
 * (signal, range), or null if no pointer exists. Throws on a malformed or
 * location-mismatched pointer (binding the pointer to its on-disk location).
 */
export const readActiveGenerationId = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
): string | null => {
	const pointerPath = activePointerPath(archiveDir, signal, rangeDate)
	if (!existsSync(pointerPath)) return null
	assertNoSymlinkSync(archiveDir, pointerPath, "archive active pointer")
	assertRealFileSync(pointerPath, "archive active pointer")
	const parsed = decodeJsonSync(readFileSync(pointerPath, "utf8"))
	const pointer = parseArchiveActivePointer(parsed, signal, rangeDate)
	return pointer.generationId
}

/**
 * Resolve the base active generation id strictly, returning null only when there
 * is genuinely no pointer. Used to record the CAS base before promotion.
 */
export const resolveBaseActiveGenerationId = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
): string | null => readActiveGenerationId(archiveDir, signal, rangeDate)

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
export const assertPointerConsistent = (archiveDir: string, intent: CreateOperationIntent): void => {
	const current = readActiveGenerationId(archiveDir, intent.signal, intent.rangeStart)
	// The pointer must either still select the recorded base, or already select
	// the intended generation (an earlier promotion completed). Anything else
	// means concurrent activity moved the pointer and a blind flip would clobber
	// it — fail closed.
	if (current !== intent.baseActiveGenerationId && current !== intent.generationId) {
		throw new Error(
			`archive active pointer no longer matches the recorded base for ${intent.signal}/${intent.rangeStart}: ` +
				`recorded base ${intent.baseActiveGenerationId}, now ${current} (concurrent activity; refusing to clobber)`,
		)
	}
}
