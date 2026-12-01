// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { lstat, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type DurableFileError, durableRename, syncDirectory } from "../durable-files"
import {
	activePointerPath,
	archiveRoot,
	assertNoSymlink,
	assertNoSymlinkSync,
	assertRealFileSync,
	classifyArchivePathSync,
	ensurePrivateDirectory,
	generationManifestPath,
	generationRoot,
	generationsRoot,
	signalRoot,
} from "./paths"
import {
	parseArchiveActivePointer,
	readArchiveGenerationManifest,
	type ArchiveGenerationManifest,
	type ShardEvidence,
	verifyGenerationShards,
} from "./manifest"
import { sha256FileSync } from "../checkpoint-digest"
import { archiveSignal, ARCHIVE_SIGNALS } from "./signals"
import {
	archiveCompletedOperation,
	operationDir,
	persistGcProgress,
	readActiveOperation,
	writeGcIntent,
	type GcOperationIntent,
	type GcTarget,
} from "./journal"
import { assertCatalogExact, rebuildCatalog } from "./listing"
import { withMaintenanceLock } from "../checkpoints"
import { decodeJsonSync } from "../json"
import { Effect, Option, Order, Schema, Array as Arr } from "effect"
import { describeError } from "../store-errors"
import { ArchiveError } from "./errors"

// Garbage collection of superseded archive generations (Gate 3b).
//
// GC reclaims disk space by deleting generations that a later generation
// superseded. It is the ONLY archive operation that deletes published
// generations, so it is conservative to a fault: it deletes only superseded
// generations it can PROVE are not the active pointer target, with manifest +
// per-shard evidence recorded in a frozen journal before any deletion, and it
// collects via a tombstone rename (never an in-place recursive delete) so a
// SIGKILL mid-collection leaves state the next reconcile can prove it owns.
//
// A GC operation shares the single permitted `operations/active/` slot with
// create operations and is reconciled by the same
// `reconcileArchiveGeneration` entry point (dispatched on `kind: "gc"`). So a
// crashed GC must be reconcilable or it blocks all future archive work.

export interface GcDeleteCandidate {
	readonly signal: string
	readonly rangeStart: string
	readonly generationId: string
	readonly createdAt: string
	readonly manifestSha256: string
	readonly bytes: number
	readonly shards: ReadonlyArray<ShardEvidence>
	readonly recordedActiveGenerationId: string
	readonly sourcePath: string
}

export interface GcRetained {
	readonly signal: string
	readonly rangeStart: string
	readonly generationId: string
	readonly createdAt: string
	readonly reason: "active" | "kept" | "uncertain"
}

export interface GcExcludedRange {
	readonly signal: string
	readonly rangeStart: string
	readonly reason: string
}

export interface GcExcludedSignal {
	readonly signal: string
	readonly reason: string
}

export interface GcPlan {
	readonly archiveDir: string
	readonly keep: number
	readonly deleteSet: ReadonlyArray<GcDeleteCandidate>
	readonly retained: ReadonlyArray<GcRetained>
	readonly excludedRanges: ReadonlyArray<GcExcludedRange>
	readonly excludedSignals: ReadonlyArray<GcExcludedSignal>
	readonly reclaimableBytes: number
}

/**
 * Fault seams for crash-safety validation (Gate 3b). Committed test seam, not a
 * production switch. The crash harness SIGKILLs the worker at these exact
 * intra-boundary points where unwinding would mask a real crash. Each is AWAITED
 * AFTER the named boundary is durable, before the next destructive step.
 */
export interface GcFaults {
	/** After the frozen GC intent is durably written, before any collection. */
	readonly afterIntentDurable?: () => void | Promise<void>
	/** After the source→tombstone rename of the FIRST target, before its removal. */
	readonly afterFirstTargetRenamed?: () => void | Promise<void>
	/**
	 * After a target's gc-collecting progress record is durably written (the target
	 * fully removed + progress persisted). `index` is the 0-based target index;
	 * `total` is targets.length. Fired for EVERY target including the final one.
	 * This is the authoritative seam for the nonfinal-progress boundary (index <
	 * total-1), which exposes the premature-complete defect: a SIGKILL here must
	 * leave the op at gc-collecting (not complete), so reconcile resumes and
	 * collects the remaining targets.
	 */
	readonly afterTargetProgress?: (index: number, total: number) => void | Promise<void>
	/** After every target is removed (cursor full), before catalog rebuild. */
	readonly afterAllRemovals?: () => void | Promise<void>
	/** After the affected catalogs are rebuilt, before the journal is marked complete. */
	readonly afterCatalogRebuilt?: () => void | Promise<void>
}

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

const toArchiveError = (cause: unknown): ArchiveError =>
	Schema.is(ArchiveError)(cause) ? cause : new ArchiveError({ message: describeError(cause) })

/** Reads, hashes and path builders fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: toArchiveError })

/** A durable write failure keeps the syscall's message. */
const durable = <A>(write: Effect.Effect<A, DurableFileError>): Effect.Effect<A, ArchiveError> =>
	write.pipe(Effect.mapError((error) => new ArchiveError({ message: error.message })))

/** Run a test fault seam; whatever it throws surfaces with its own message. */
const fault = (hook: (() => void | Promise<void>) | undefined): Effect.Effect<void, ArchiveError> =>
	hook === undefined ? Effect.void : Effect.tryPromise({ try: async () => hook(), catch: toArchiveError })

/** A failure's message, for the plan's exclusion reasons. */
const reasonOf = <A>(effect: Effect.Effect<A, ArchiveError>) =>
	effect.pipe(
		Effect.mapError((error) => error.message),
		Effect.result,
	)

/** Validate a generation dir + manifest + shards, returning the evidence. Fails on any defect. */
const verifyGenerationEvidence = (
	archiveDir: string,
	signal: string,
	rangeStart: string,
	generationId: string,
): Effect.Effect<
	{
		readonly manifest: ArchiveGenerationManifest
		readonly manifestSha256: string
		readonly bytes: number
		readonly shards: ReadonlyArray<ShardEvidence>
	},
	ArchiveError
> =>
	Effect.gen(function* () {
		const sourcePath = yield* io(() => generationRoot(archiveDir, signal, rangeStart, generationId))
		yield* assertNoSymlinkSync(archiveDir, sourcePath, "archive generation")
		const manifestPath = yield* io(() =>
			generationManifestPath(archiveDir, signal, rangeStart, generationId),
		)
		yield* assertNoSymlinkSync(archiveDir, manifestPath, "archive generation manifest")
		yield* assertRealFileSync(manifestPath, "archive generation manifest")
		const manifestSha256 = yield* io(() => sha256FileSync(manifestPath))
		const manifest = yield* readArchiveGenerationManifest(archiveDir, signal, rangeStart, generationId)
		if (
			manifest.generationId !== generationId ||
			manifest.signal !== signal ||
			manifest.rangeStart !== rangeStart
		) {
			return yield* refuse(`archive generation manifest identity mismatch: ${sourcePath}`)
		}
		const shards = yield* verifyGenerationShards(archiveDir, sourcePath, manifest.shards, "archive shard")
		const bytes = Arr.reduce(shards, 0, (total, shard) => total + shard.bytes)
		return { manifest, manifestSha256, bytes, shards }
	})

interface VerifiedGeneration {
	readonly generationId: string
	readonly createdAt: string
	readonly manifestSha256: string
	readonly bytes: number
	readonly shards: ReadonlyArray<ShardEvidence>
}

/** Newest first by createdAt, then by generation id, descending. */
const newestFirst = Order.make<VerifiedGeneration>((a, b) =>
	a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.generationId < b.generationId ? 1 : -1,
)

/** What one range contributes to the plan. */
type RangePlan =
	| { readonly kind: "skip" }
	| { readonly kind: "excluded"; readonly excluded: GcExcludedRange }
	| {
			readonly kind: "planned"
			readonly retained: ReadonlyArray<GcRetained>
			readonly deleteSet: ReadonlyArray<GcDeleteCandidate>
	  }

const planRange = (
	archiveDir: string,
	signal: string,
	rangeStart: string,
	keep: number,
): Effect.Effect<RangePlan, ArchiveError> =>
	Effect.gen(function* () {
		const excluded = (reason: string): RangePlan => ({
			kind: "excluded",
			excluded: { signal, rangeStart, reason },
		})
		const gensRoot = yield* io(() => generationsRoot(archiveDir, signal, rangeStart))
		if (!existsSync(gensRoot)) return { kind: "skip" }
		const pointer = yield* reasonOf(readActiveGenerationIdStrict(archiveDir, signal, rangeStart))
		if (pointer._tag === "Failure") return excluded(`ambiguous active pointer: ${pointer.failure}`)
		const activeGenerationId = pointer.success
		// A MISSING active pointer is uncertain state: without it, every
		// generation is ambiguous (none is provably active), and recording an
		// empty-string sentinel would produce an invalid journal the parser
		// rejects on recovery (blocker 4). Over-retain the ENTIRE range.
		if (activeGenerationId === null) {
			return excluded("no active pointer; range is uncertain (over-retained)")
		}
		const listed = yield* reasonOf(io(() => Arr.sort(readdirSync(gensRoot), Order.String)))
		if (listed._tag === "Failure") return excluded(`generations root unreadable: ${listed.failure}`)
		// Verify every generation in the range up front; any defect excludes the
		// range (conservative — never partially collect a range).
		const checked = yield* reasonOf(
			Effect.forEach(listed.success, (generationId) =>
				verifyGenerationEvidence(archiveDir, signal, rangeStart, generationId).pipe(
					Effect.map((ev): VerifiedGeneration => ({
						generationId,
						createdAt: ev.manifest.createdAt,
						manifestSha256: ev.manifestSha256,
						bytes: ev.bytes,
						shards: ev.shards,
					})),
				),
			),
		)
		if (checked._tag === "Failure") {
			return excluded(`malformed generation prevents range collection: ${checked.failure}`)
		}
		const verified = checked.success
		// The pointer must select EXACTLY ONE verified generation. A stale but
		// well-formed pointer (its target deleted or never published) would
		// otherwise classify every real generation as superseded — and with
		// keep=0 the whole range would enter the delete set while the pointer
		// references nothing that survives. That is uncertain state: over-retain.
		const pointerTargets = Arr.filter(verified, (g) => g.generationId === activeGenerationId)
		if (pointerTargets.length !== 1) {
			return excluded(
				`active pointer selects ${pointerTargets.length} verified generations ` +
					`(target ${activeGenerationId}); range is uncertain (over-retained)`,
			)
		}
		// Partition: active (never deleted) vs superseded.
		const superseded = Arr.sort(
			Arr.filter(verified, (g) => g.generationId !== activeGenerationId),
			newestFirst,
		)
		const keepers = superseded.slice(0, keep)
		const targets = superseded.slice(keep)
		const retained: ReadonlyArray<GcRetained> = [
			...Arr.map(pointerTargets, (g) => ({
				signal,
				rangeStart,
				generationId: g.generationId,
				createdAt: g.createdAt,
				reason: "active" as const,
			})),
			...Arr.map(keepers, (g) => ({
				signal,
				rangeStart,
				generationId: g.generationId,
				createdAt: g.createdAt,
				reason: "kept" as const,
			})),
		]
		const deleteSet = yield* Effect.forEach(targets, (g) =>
			io(() => generationRoot(archiveDir, signal, rangeStart, g.generationId)).pipe(
				Effect.map((sourcePath): GcDeleteCandidate => ({
					signal,
					rangeStart,
					generationId: g.generationId,
					createdAt: g.createdAt,
					manifestSha256: g.manifestSha256,
					bytes: g.bytes,
					shards: g.shards,
					// activeGenerationId is guaranteed non-null here: a missing
					// pointer excludes the whole range above (blocker 4).
					recordedActiveGenerationId: activeGenerationId,
					sourcePath,
				})),
			),
		)
		return { kind: "planned", retained, deleteSet }
	})

/** What one signal contributes: an exclusion, or its ranges' plans. */
type SignalPlan =
	| { readonly kind: "excluded"; readonly excluded: GcExcludedSignal }
	| { readonly kind: "ranges"; readonly ranges: ReadonlyArray<RangePlan> }

const planSignal = (
	archiveDir: string,
	signal: string,
	keep: number,
): Effect.Effect<SignalPlan, ArchiveError> =>
	Effect.gen(function* () {
		const sRoot = yield* io(() => signalRoot(archiveDir, signal))
		if (!existsSync(sRoot)) return { kind: "ranges", ranges: [] }
		// Signal-level proof: can this signal's catalog be authoritatively
		// reconstructed? If any range/generation is malformed, exclude the WHOLE
		// signal before touching any of its ranges. assertCatalogExact only reads.
		const provable = yield* reasonOf(
			io(() => archiveSignal(signal).name).pipe(
				Effect.flatMap((sigName) => assertCatalogExact(archiveDir, sigName)),
			),
		)
		if (provable._tag === "Failure") {
			return {
				kind: "excluded",
				excluded: {
					signal,
					reason: `signal catalog not provably reconstructable: ${provable.failure}`,
				},
			}
		}
		const listed = yield* reasonOf(
			io(() =>
				Arr.sort(
					Arr.filter(readdirSync(sRoot), (e) => /^\d{4}-\d{2}-\d{2}$/.test(e)),
					Order.String,
				),
			),
		)
		if (listed._tag === "Failure") {
			return {
				kind: "excluded",
				excluded: { signal, reason: `signal root unreadable: ${listed.failure}` },
			}
		}
		const ranges = yield* Effect.forEach(listed.success, (rangeStart) =>
			planRange(archiveDir, signal, rangeStart, keep),
		)
		return { kind: "ranges", ranges }
	})

/**
 * Plan a GC run: enumerate superseded generations and decide the delete/retain
 * sets. Strict and fail-closed; NEVER called before acquiring the maintenance
 * lock. If a signal cannot be authoritatively catalog-reconstructed (any
 * malformed manifest/shard/pointer), the ENTIRE signal is excluded — GC never
 * deletes a range and then discovers reconstruction is impossible.
 *
 * `keep` is the number of newest superseded generations to retain per range.
 */
export const planArchiveGc = (archiveDir: string, keep: number): Effect.Effect<GcPlan, ArchiveError> =>
	Effect.gen(function* () {
		if (!Number.isSafeInteger(keep) || keep < 0) {
			return yield* refuse(`invalid gc keep value: ${keep}`)
		}
		const signals = yield* Effect.forEach(ARCHIVE_SIGNALS, (signalEntry) =>
			planSignal(archiveDir, signalEntry.name, keep),
		)
		const ranges = Arr.flatMap(signals, (s) => (s.kind === "ranges" ? s.ranges : []))
		const planned = Arr.flatMap(ranges, (r) => (r.kind === "planned" ? [r] : []))
		const deleteSet = Arr.flatMap(planned, (r) => r.deleteSet)
		return {
			archiveDir,
			keep,
			deleteSet,
			retained: Arr.flatMap(planned, (r) => r.retained),
			excludedRanges: Arr.flatMap(ranges, (r) => (r.kind === "excluded" ? [r.excluded] : [])),
			excludedSignals: Arr.flatMap(signals, (s) => (s.kind === "excluded" ? [s.excluded] : [])),
			reclaimableBytes: Arr.reduce(deleteSet, 0, (sum, g) => sum + g.bytes),
		}
	})

/** Strictly read the active pointer; fails on a malformed/ambiguous pointer. */
const readActiveGenerationIdStrict = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
): Effect.Effect<string | null, ArchiveError> =>
	Effect.gen(function* () {
		const pointerPath = yield* io(() => activePointerPath(archiveDir, signal, rangeDate))
		if (!existsSync(pointerPath)) return null
		yield* assertNoSymlinkSync(archiveDir, pointerPath, "archive active pointer")
		yield* assertRealFileSync(pointerPath, "archive active pointer")
		// Full pointer validation (id shape, selectedAt, signal/range binding) —
		// the same parser every other pointer read uses, not a looser private one.
		const raw = yield* io(() => decodeJsonSync(readFileSync(pointerPath, "utf8")))
		const pointer = yield* parseArchiveActivePointer(raw, signal, rangeDate)
		return pointer.generationId
	})

/** Deterministic tombstone path for a GC target beneath the operation dir. */
const tombstonePath = (
	archiveDir: string,
	operationId: string,
	target: GcTarget | GcDeleteCandidate,
): Effect.Effect<string, ArchiveError> =>
	io(() => join(operationDir(archiveDir, operationId), "tombstones", target.generationId))

const sourcePathOf = (
	archiveDir: string,
	target: GcTarget | GcDeleteCandidate,
): Effect.Effect<string, ArchiveError> =>
	io(() => generationRoot(archiveDir, target.signal, target.rangeStart, target.generationId))

const revalidateSource = (
	archiveDir: string,
	target: GcTarget | GcDeleteCandidate,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const sourcePath = yield* sourcePathOf(archiveDir, target)
		if (!existsSync(sourcePath)) return // absent handled by topology switch
		yield* assertNoSymlinkSync(archiveDir, sourcePath, "archive generation")
		const manifestPath = yield* io(() =>
			generationManifestPath(archiveDir, target.signal, target.rangeStart, target.generationId),
		)
		yield* assertNoSymlinkSync(archiveDir, manifestPath, "archive generation manifest")
		yield* assertRealFileSync(manifestPath, "archive generation manifest")
		const actualManifestSha = yield* io(() => sha256FileSync(manifestPath))
		if (actualManifestSha !== target.manifestSha256) {
			return yield* refuse(`archive gc target manifest changed after planning: ${sourcePath}`)
		}
		const manifest = yield* readArchiveGenerationManifest(
			archiveDir,
			target.signal,
			target.rangeStart,
			target.generationId,
		)
		if (manifest.generationId !== target.generationId) {
			return yield* refuse(`archive gc target identity changed after planning: ${sourcePath}`)
		}
		yield* verifyGenerationShards(archiveDir, sourcePath, target.shards, "archive gc target shard")
	})

const revalidatePointer = (
	archiveDir: string,
	target: GcTarget | GcDeleteCandidate,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		// The pointer must STILL select the exact recorded active generation — not
		// merely "some generation other than the target." A pointer that came back
		// onto the target (re-selection) stops collection and preserves it.
		const current = yield* readActiveGenerationIdStrict(archiveDir, target.signal, target.rangeStart)
		if (current !== target.recordedActiveGenerationId) {
			return yield* refuse(
				`archive gc pointer changed for ${target.signal}/${target.rangeStart}: ` +
					`recorded active ${target.recordedActiveGenerationId}, now ${current} (refusing to collect)`,
			)
		}
		if (current === target.generationId) {
			// The pointer now selects our target — it was re-selected. Preserve it.
			return yield* refuse(
				`archive gc target is now the active generation (re-selected): ${target.generationId}`,
			)
		}
	})

/** Rebuild every affected signal's catalog and prove it exact. */
const repairCatalogs = (
	archiveDir: string,
	targets: ReadonlyArray<GcTarget>,
): Effect.Effect<void, ArchiveError> =>
	Effect.forEach(
		new Set(Arr.map(targets, (t) => t.signal)),
		(signal) =>
			io(() => archiveSignal(signal).name).pipe(
				Effect.tap((sigName) => rebuildCatalog(archiveDir, sigName)),
				Effect.flatMap((sigName) => assertCatalogExact(archiveDir, sigName)),
			),
		{ discard: true },
	)

/** Re-read the durable record and prove the terminal invariants (a phase label is never proof). */
const verifyRecordedCompletion = (
	archiveDir: string,
	dataDir: string,
	scratchRoot: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const completed = yield* readActiveOperation(archiveDir, dataDir, scratchRoot)
		if (completed === null || completed.intent.kind !== "gc") {
			return yield* refuse("archive gc operation vanished after completion")
		}
		yield* verifyCompletedGcInvariants(archiveDir, completed.intent)
	})

const runGcLocked = (args: {
	readonly dataDir: string
	readonly archiveDir: string
	readonly scratchRoot: string
	readonly keep: number
	readonly dryRun: boolean
	readonly faults?: GcFaults
	readonly operationId: string
}): Effect.Effect<{ readonly plan: GcPlan; readonly deleted: ReadonlyArray<GcTarget> }, ArchiveError> =>
	Effect.gen(function* () {
		const { dataDir, archiveDir, scratchRoot, keep, dryRun, operationId } = args
		if (!dryRun) {
			// Reconcile any prior op first (create or gc) before planning new work.
			// DRY-RUN must NOT do this — it would mutate (blocker 3).
			const generation = yield* Effect.promise(() => import("./generation"))
			yield* Effect.tryPromise({
				try: () => generation.reconcileArchiveGeneration(dataDir, archiveDir, scratchRoot),
				catch: toArchiveError,
			})
		}
		const plan = yield* planArchiveGc(archiveDir, keep)
		// If an active op is present, a dry-run cannot predict a trustworthy
		// deletion set from unstable state; report the blocker instead.
		const activeRoot = join(archiveDir, "operations", "active")
		const activePresent = existsSync(activeRoot) && (yield* io(() => readdirSync(activeRoot))).length > 0
		if (dryRun) {
			if (activePresent) {
				return {
					plan: {
						...plan,
						deleteSet: [],
						excludedSignals: [
							...plan.excludedSignals,
							{
								signal: "(active operation)",
								reason: "an active operation is present; reconcile before planning GC",
							},
						],
					},
					deleted: [],
				}
			}
			return { plan, deleted: [] }
		}
		if (plan.deleteSet.length === 0) return { plan, deleted: [] }
		const targets: GcTarget[] = Arr.map(plan.deleteSet, (c) => ({
			signal: c.signal,
			rangeStart: c.rangeStart,
			generationId: c.generationId,
			createdAt: c.createdAt,
			manifestSha256: c.manifestSha256,
			bytes: c.bytes,
			shards: c.shards,
			recordedActiveGenerationId: c.recordedActiveGenerationId,
		}))
		yield* writeGcIntent({ archiveDir, operationId, dataDir, scratchRoot, keep, targets })
		yield* fault(args.faults?.afterIntentDurable)
		const deleted = yield* collectTargets(archiveDir, operationId, targets, args.faults)
		// Recheck every affected pointer, rebuild affected catalogs, assert exact.
		yield* fault(args.faults?.afterAllRemovals)
		yield* repairCatalogs(archiveDir, targets)
		yield* fault(args.faults?.afterCatalogRebuilt)
		// complete is written ONLY after every affected catalog is asserted exact.
		// Then the terminal invariant is proved before archival by re-reading the
		// durable record (a phase label is never proof — observe the reality).
		yield* persistGcProgress(archiveDir, operationId, targets.length, "complete")
		yield* verifyRecordedCompletion(archiveDir, dataDir, scratchRoot)
		yield* archiveCompletedOperation(archiveDir, operationId)
		return { plan, deleted }
	})

/**
 * Run a GC operation under the maintenance lock. Apply mode: reconcile any prior
 * op, plan, journal the frozen set, collect via tombstone rename, rebuild
 * catalogs, prove terminal invariants, complete. Dry-run mode: take the lock for
 * a consistent view, plan, and return the plan WITHOUT any mutation — including
 * NO implicit reconciliation (a dry-run that reconciles would rename tombstones,
 * repair catalogs, release pins, and archive an op). If an active op prevents a
 * trustworthy GC plan, dry-run reports that blocker rather than predicting a
 * deletion set from unstable state.
 */
export const runArchiveGc = (args: {
	readonly dataDir: string
	readonly archiveDir: string
	readonly scratchRoot: string
	readonly keep: number
	readonly dryRun: boolean
	readonly faults?: GcFaults
}): Effect.Effect<{ readonly plan: GcPlan; readonly deleted: ReadonlyArray<GcTarget> }, ArchiveError> => {
	const operationId = randomUUID()
	// The maintenance lock is still a Promise API; the GC body runs once inside it.
	return Effect.tryPromise({
		try: () =>
			withMaintenanceLock(args.dataDir, operationId, () =>
				Effect.runPromise(runGcLocked({ ...args, operationId })),
			),
		catch: toArchiveError,
	})
}

/**
 * Crash-safe collection via tombstone rename. For each target, revalidate source
 * + pointer, atomically rename source → tombstone, then remove only the
 * tombstone. Progress is persisted per target as the NONTERMINAL gc-collecting
 * phase (NEVER complete) so a crash here leaves the op resumable. `complete` is
 * written only by the caller after catalog rebuild + assert. Returns the
 * targets that completed (including those already done).
 */
const collectTargets = (
	archiveDir: string,
	operationId: string,
	targets: ReadonlyArray<GcTarget>,
	faults?: GcFaults,
): Effect.Effect<GcTarget[], ArchiveError> =>
	Effect.forEach(targets, (target, i) =>
		Effect.gen(function* () {
			yield* collectOneTarget(archiveDir, operationId, target, faults)
			// Persist the NONTERMINAL gc-collecting phase with the advanced cursor.
			// This is true for EVERY target including the final one — the legitimate
			// crash state after the final deletion but before catalog repair is
			// gc-collecting with a full cursor, NOT complete.
			yield* persistGcProgress(archiveDir, operationId, i + 1, "gc-collecting")
			// Awaited crash seam: fires after the durable progress write. For a
			// nonfinal target (index < total-1) a SIGKILL here must leave gc-collecting.
			const afterTargetProgress = faults?.afterTargetProgress
			yield* fault(afterTargetProgress && (() => afterTargetProgress(i, targets.length)))
			return target
		}),
	)

const collectOneTarget = (
	archiveDir: string,
	operationId: string,
	target: GcTarget,
	faults?: GcFaults,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const sourcePath = yield* sourcePathOf(archiveDir, target)
		const tomb = yield* tombstonePath(archiveDir, operationId, target)
		const sourceTopology = yield* classifyArchivePathSync(archiveDir, sourcePath, "archive gc source")
		const tombTopology = yield* classifyArchivePathSync(archiveDir, tomb, "archive gc tombstone")
		if (sourceTopology !== "absent" && tombTopology !== "absent") {
			return yield* refuse(`archive gc target has both source and tombstone: ${target.generationId}`)
		}
		if (sourceTopology === "absent" && tombTopology === "absent") {
			// Already completed (idempotent resume). Still CAS-check the pointer.
			return yield* revalidatePointer(archiveDir, target)
		}
		if (sourceTopology === "absent" && tombTopology !== "absent") {
			// Resume: source already renamed to tombstone; finish removing the tombstone.
			yield* revalidatePointer(archiveDir, target)
			return yield* removeTombstone(tomb)
		}
		// sourceTopology !== "absent" && tombTopology === "absent": revalidate + rename.
		yield* revalidateSource(archiveDir, target)
		yield* revalidatePointer(archiveDir, target)
		yield* ensurePrivateDirectory(dirname(tomb), archiveRoot(archiveDir))
		yield* assertNoSymlink(archiveDir, tomb, "archive gc tombstone")
		yield* durable(durableRename(sourcePath, tomb))
		yield* durable(syncDirectory(dirname(sourcePath)))
		yield* durable(syncDirectory(dirname(tomb)))
		// Crash seam: AFTER the source→tombstone rename of the first target, BEFORE
		// tombstone removal. A SIGKILL here leaves source absent + tombstone present,
		// which reconcile resumes (the "during-removal" boundary).
		yield* fault(faults?.afterFirstTargetRenamed)
		// Now the tombstone is the sole copy; remove only it.
		yield* removeTombstone(tomb)
	})

const removeTombstone = (tomb: string): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		// Containment: the tombstone must be a real directory (not a symlink).
		const info = yield* Effect.tryPromise({ try: () => lstat(tomb), catch: toArchiveError })
		if (info.isSymbolicLink() || !info.isDirectory()) {
			return yield* refuse(`refusing to remove non-directory tombstone: ${tomb}`)
		}
		yield* Effect.tryPromise({
			try: () => rm(tomb, { recursive: true, force: true }),
			catch: toArchiveError,
		})
		yield* durable(syncDirectory(dirname(tomb)))
	})

// Reconciling an interrupted GC drives the FROZEN target set to completion
// idempotently and never re-expands it. A pointer change or source divergence
// at any stage stops collection and preserves remaining state.

/**
 * Verify a complete GC operation's terminal invariants, then archive it.
 * NO repair — a phase label is never proof. Called directly by the
 * GcVerifyComplete decision branch (no phase re-branch).
 */
export const verifyCompleteAndArchiveGc = (
	archiveDir: string,
	intent: GcOperationIntent,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		if (intent.kind !== "gc") return yield* refuse(`verifyCompleteAndArchiveGc called on non-gc intent`)
		yield* verifyCompletedGcInvariants(archiveDir, intent)
		yield* archiveCompletedOperation(archiveDir, intent.operationId)
	})

/**
 * Resume collection of the frozen target set, rebuild affected catalogs,
 * complete, verify, and archive. Called directly by the GcResume decision
 * branch (no phase re-branch). collectOneTarget is idempotent per target.
 */
export const resumeFrozenTargetsAndCompleteGc = (
	archiveDir: string,
	intent: GcOperationIntent,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		if (intent.kind !== "gc")
			return yield* refuse(`resumeFrozenTargetsAndCompleteGc called on non-gc intent`)
		yield* Effect.forEach(
			intent.targets.slice(intent.completedTargets),
			(target, offset) =>
				collectOneTarget(archiveDir, intent.operationId, target).pipe(
					Effect.andThen(
						persistGcProgress(
							archiveDir,
							intent.operationId,
							intent.completedTargets + offset + 1,
							"gc-collecting",
						),
					),
				),
			{ discard: true },
		)
		yield* repairCatalogs(archiveDir, intent.targets)
		yield* persistGcProgress(archiveDir, intent.operationId, intent.targets.length, "complete")
		// Re-read the durable record to verify (a phase label is never proof).
		yield* verifyRecordedCompletion(archiveDir, intent.dataDir, intent.scratchRoot)
		yield* archiveCompletedOperation(archiveDir, intent.operationId)
	})

/**
 * Validate a tombstone present at the owned path: real directory (not symlink),
 * containing a generation matching the frozen manifest/shard evidence.
 */
const revalidateTombstone = (
	archiveDir: string,
	tomb: string,
	target: GcTarget | GcDeleteCandidate,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		yield* assertNoSymlinkSync(archiveDir, tomb, "archive gc tombstone")
		const info = yield* io(() => lstatSync(tomb))
		if (!info.isDirectory()) {
			return yield* refuse(`archive gc tombstone is not a real directory: ${tomb}`)
		}
		const tombManifestPath = join(tomb, "manifest.json")
		yield* assertNoSymlinkSync(archiveDir, tombManifestPath, "archive gc tombstone manifest")
		yield* assertRealFileSync(tombManifestPath, "archive gc tombstone manifest")
		const actualManifestSha = yield* io(() => sha256FileSync(tombManifestPath))
		if (actualManifestSha !== target.manifestSha256) {
			return yield* refuse(`archive gc tombstone manifest evidence mismatch: ${tomb}`)
		}
		yield* verifyGenerationShards(archiveDir, tomb, target.shards, "archive gc tombstone shard")
	})

/**
 * Preflight the ENTIRE frozen target set read-only before the decision authorizes
 * any mutation. For every target — prefix (already completed), current (resume
 * cursor), and suffix (not yet attempted):
 *
 * - prefix (index < completedTargets): source absent, tombstone absent, pointer
 *   still equals the recorded active generation.
 * - current (index === completedTargets): the documented crash topologies
 *   (source+no-tombstone, source-absent+tombstone-present, both-absent), each
 *   with evidence validation and pointer CAS;
 * - suffix (index > completedTargets): source present with exact frozen
 *   evidence, tombstone absent, and pointer CAS.
 *
 * Fails on any defect so the inspection returns FailClosed — preventing partial
 * deletion where target 1 succeeds but a later target (or a corrupted prefix)
 * fails.
 */
export const preflightGcTargets = (
	archiveDir: string,
	intent: GcOperationIntent,
): Effect.Effect<void, ArchiveError> =>
	Effect.forEach(
		intent.targets,
		(target, i) =>
			Effect.gen(function* () {
				const sourcePath = yield* sourcePathOf(archiveDir, target)
				const tomb = yield* tombstonePath(archiveDir, intent.operationId, target)
				const sourceTopology = yield* classifyArchivePathSync(
					archiveDir,
					sourcePath,
					"archive gc source",
				)
				const tombTopology = yield* classifyArchivePathSync(archiveDir, tomb, "archive gc tombstone")

				if (i < intent.completedTargets) {
					// Prefix: already completed. Both source and tombstone must be absent.
					if (sourceTopology !== "absent")
						return yield* refuse(
							`archive gc completed target still has source: ${target.generationId}`,
						)
					if (tombTopology !== "absent")
						return yield* refuse(
							`archive gc completed target still has tombstone: ${target.generationId}`,
						)
					return yield* revalidatePointer(archiveDir, target)
				}

				if (i === intent.completedTargets) {
					// Current target: the documented crash topologies are permitted.
					if (sourceTopology !== "absent" && tombTopology !== "absent") {
						return yield* refuse(
							`archive gc target has both source and tombstone: ${target.generationId}`,
						)
					}
					if (sourceTopology === "absent" && tombTopology === "absent") {
						return yield* revalidatePointer(archiveDir, target)
					}
					if (sourceTopology !== "absent" && tombTopology === "absent") {
						yield* revalidateSource(archiveDir, target)
						return yield* revalidatePointer(archiveDir, target)
					}
					// Source absent, tombstone present: mid-removal crash topology.
					yield* revalidateTombstone(archiveDir, tomb, target)
					return yield* revalidatePointer(archiveDir, target)
				}

				// Suffix (i > cursor): must be source-present + tombstone-absent.
				// Only the current target may be ahead of the cursor (crash between
				// rename and progress persistence). A suffix target that is already
				// tombstoned or absent indicates impossible out-of-order mutation.
				if (sourceTopology === "absent") {
					return yield* refuse(
						`archive gc suffix target source absent (impossible): ${target.generationId}`,
					)
				}
				if (tombTopology !== "absent") {
					return yield* refuse(
						`archive gc suffix target tombstone present (impossible): ${target.generationId}`,
					)
				}
				yield* revalidateSource(archiveDir, target)
				yield* revalidatePointer(archiveDir, target)
			}),
		{ discard: true },
	)

/**
 * Prove a GC operation's terminal invariants before retiring its journal — a
 * phase label is never proof of durable reality (mirrors 3a's
 * verifyCompletedOperationInvariants). Verifies:
 * - completedTargets === targets.length;
 * - every frozen target's source is absent AND no operation tombstone holds data;
 * - every affected active pointer still equals its recorded CAS identity;
 * - every affected catalog is assertCatalogExact.
 * Any failure fails the effect (the caller preserves the active journal; fail closed).
 */
export const verifyCompletedGcInvariants = (
	archiveDir: string,
	intent: GcOperationIntent,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		if (intent.completedTargets !== intent.targets.length) {
			return yield* refuse(
				`archive gc operation complete requires completedTargets === targets.length (${intent.targets.length}), got ${intent.completedTargets}`,
			)
		}
		yield* Effect.forEach(
			intent.targets,
			(target) =>
				Effect.gen(function* () {
					const sourcePath = yield* sourcePathOf(archiveDir, target)
					const sourceTopology = yield* classifyArchivePathSync(
						archiveDir,
						sourcePath,
						"archive gc complete source",
					)
					if (sourceTopology !== "absent") {
						return yield* refuse(
							`archive gc complete but target source still exists: ${sourcePath}`,
						)
					}
					const tomb = yield* tombstonePath(archiveDir, intent.operationId, target)
					const tombTopology = yield* classifyArchivePathSync(
						archiveDir,
						tomb,
						"archive gc complete tombstone",
					)
					if (tombTopology !== "absent") {
						return yield* refuse(`archive gc complete but tombstone still exists: ${tomb}`)
					}
				}),
			{ discard: true },
		)
		yield* Effect.forEach(
			intent.targets,
			(target) =>
				readActiveGenerationIdStrict(archiveDir, target.signal, target.rangeStart).pipe(
					Effect.flatMap((current) =>
						current !== target.recordedActiveGenerationId
							? refuse(
									`archive gc complete but active pointer changed for ${target.signal}/${target.rangeStart}: ` +
										`recorded ${target.recordedActiveGenerationId}, now ${current}`,
								)
							: Effect.void,
					),
				),
			{ discard: true },
		)
		yield* Effect.forEach(
			new Set(Arr.map(intent.targets, (t) => t.signal)),
			(signal) =>
				io(() => archiveSignal(signal).name).pipe(
					Effect.flatMap((sigName) => assertCatalogExact(archiveDir, sigName)),
				),
			{ discard: true },
		)
	})

// Edge for generation, not yet on Effect; removed when it moves over.
export const verifyCompleteAndArchiveGcPromise = (
	...args: Parameters<typeof verifyCompleteAndArchiveGc>
): Promise<void> => Effect.runPromise(verifyCompleteAndArchiveGc(...args))
export const resumeFrozenTargetsAndCompleteGcPromise = (
	...args: Parameters<typeof resumeFrozenTargetsAndCompleteGc>
): Promise<void> => Effect.runPromise(resumeFrozenTargetsAndCompleteGc(...args))
export const preflightGcTargetsPromise = (...args: Parameters<typeof preflightGcTargets>): Promise<void> =>
	Effect.runPromise(preflightGcTargets(...args))
export const verifyCompletedGcInvariantsPromise = (
	...args: Parameters<typeof verifyCompletedGcInvariants>
): Promise<void> => Effect.runPromise(verifyCompletedGcInvariants(...args))
