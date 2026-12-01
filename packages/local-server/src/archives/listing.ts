import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { sha256File } from "../checkpoint-digest"
import {
	readArchiveGenerationManifest,
	parseArchiveActivePointer,
	shardFilePath,
	type ArchiveGenerationManifest,
} from "./manifest"
import {
	activePointerPath,
	assertNoSymlinkSync,
	assertRealFileSync,
	catalogPath,
	generationManifestPath,
	generationsRoot,
	signalRoot,
} from "./paths"
import { ARCHIVE_SIGNALS, type ArchiveSignalName } from "./signals"
import { withMaintenanceLock } from "../checkpoints"
import { durableWrite } from "../durable-files"
import { decodeJsonSync, encodeJson } from "../json"
import { Effect, Option, Order, Schema, Array as Arr, String as Str } from "effect"
import { describeError } from "../store-errors"
import { ArchiveError } from "./errors"

// Archive read-side: listing, active-path resolution, and catalog rebuild.
//
// `archive list` reports the active generation per (signal, range) with sizes
// and paths, and only ever exposes the active generation's Parquet paths — a
// superseded generation is retained on disk but never returned to queries or to
// the listing, so late-arrival history cannot be double-counted. The catalog is
// a rebuildable index: if `catalog.jsonl` is missing or truncated, it can be
// regenerated from the authoritative generation manifests without rescanning
// Parquet bytes.

export interface ActiveGenerationSummary {
	readonly signal: string
	readonly rangeStart: string
	readonly generationId: string
	readonly archivedRowCount: number
	readonly shardCount: number
	readonly createdAt: string
	readonly checkpointId: string
	/** Absolute paths of the active generation's Parquet shards, in order. */
	readonly shardPaths: ReadonlyArray<string>
	/** Total bytes of the active generation's shards. */
	readonly shardBytes: number
}

export interface ArchiveListingError {
	readonly signal: string
	readonly rangeStart: string
	readonly error: string
}

export interface ArchiveListing {
	readonly archiveDir: string
	/** Listing validates topology and manifest-bound sizes, but does not hash shard contents. */
	readonly integrity: "metadata-only"
	readonly active: ReadonlyArray<ActiveGenerationSummary>
	readonly signals: ReadonlyArray<string>
	/** Preserved errors surfaced (not silently skipped) so a corrupt range is visible (H-7). */
	readonly errors: ReadonlyArray<ArchiveListingError>
}

const shardBytes = (manifest: Pick<ArchiveGenerationManifest, "shards">): number =>
	Arr.reduce(manifest.shards, 0, (sum, shard) => sum + shard.bytes)

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

/** Syscalls and path builders fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: (cause) => new ArchiveError({ message: describeError(cause) }) })

const RANGE_ENTRY = /^\d{4}-\d{2}-\d{2}$/

/** What one range contributes: a summary, a surfaced error, and whether its manifest read. */
interface RangeOutcome {
	readonly summary: Option.Option<ActiveGenerationSummary>
	readonly error: Option.Option<ArchiveListingError>
	readonly manifestRead: boolean
}

const SKIP: RangeOutcome = { summary: Option.none(), error: Option.none(), manifestRead: false }

const listRange = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
): Effect.Effect<RangeOutcome, ArchiveError> =>
	Effect.gen(function* () {
		const pointerPath = yield* io(() => activePointerPath(archiveDir, signal, rangeDate))
		if (!existsSync(pointerPath)) return SKIP
		const surfaced = (prefix: string, error: ArchiveError, manifestRead: boolean): RangeOutcome => ({
			summary: Option.none(),
			error: Option.some({ signal, rangeStart: rangeDate, error: `${prefix}: ${error.message}` }),
			manifestRead,
		})
		const pointer = yield* Effect.result(
			Effect.gen(function* () {
				// Refuse a symlinked or non-regular pointer path (HIGH-1 read-side):
				// a symlinked range dir or a non-file (socket, device) would make
				// this read attacker-controlled or undefined content.
				yield* assertNoSymlinkSync(archiveDir, pointerPath, "archive active pointer")
				yield* assertRealFileSync(pointerPath, "archive active pointer")
				const raw = yield* io(() => decodeJsonSync(readFileSync(pointerPath, "utf8")))
				return yield* parseArchiveActivePointer(raw, signal, rangeDate)
			}),
		)
		if (pointer._tag === "Failure") return surfaced("active pointer", pointer.failure, false)
		const generationId = pointer.success.generationId
		const read = yield* Effect.result(
			readArchiveGenerationManifest(archiveDir, signal, rangeDate, generationId),
		)
		if (read._tag === "Failure") return surfaced("manifest", read.failure, false)
		const manifest = read.success
		// Cheap metadata listing verifies path topology, regular-file type, and
		// manifest-bound byte size. Content hashing is deliberately reserved for
		// explicit `archive verify`, which streams every shard with bounded memory.
		const shardPaths = yield* Effect.result(
			Effect.forEach(manifest.shards, (shard) =>
				Effect.gen(function* () {
					const p = yield* io(() =>
						shardFilePath(archiveDir, signal, rangeDate, generationId, shard.name),
					)
					yield* assertNoSymlinkSync(archiveDir, p, "archive shard")
					yield* assertRealFileSync(p, "archive shard")
					const actualBytes = yield* io(() => statSync(p).size)
					if (actualBytes !== shard.bytes) {
						return yield* refuse(
							`shard ${shard.name} byte size mismatch: manifest ${shard.bytes}, actual ${actualBytes}`,
						)
					}
					return p
				}),
			),
		)
		if (shardPaths._tag === "Failure") return surfaced("shard path", shardPaths.failure, true)
		return {
			summary: Option.some({
				signal,
				rangeStart: rangeDate,
				generationId,
				archivedRowCount: manifest.archivedRowCount,
				shardCount: manifest.shards.length,
				createdAt: manifest.createdAt,
				checkpointId: manifest.checkpointId,
				shardPaths: shardPaths.success,
				shardBytes: shardBytes(manifest),
			}),
			error: Option.none(),
			manifestRead: true,
		}
	})

/**
 * List the active generation for every (signal, range) that has an `active.json`
 * pointer. Superseded generations are present on disk but never appear here. A
 * malformed or unreadable active pointer or manifest for one range is SURFACED in
 * `errors` (not silently skipped) so the operator sees corrupt state; unaffected
 * ranges are still listed. The pointer/manifest files themselves are preserved
 * untouched.
 */
export const listActiveGenerations = (archiveDir: string): Effect.Effect<ArchiveListing, ArchiveError> =>
	Effect.gen(function* () {
		const perSignal = yield* Effect.forEach(ARCHIVE_SIGNALS, (signal) =>
			Effect.gen(function* () {
				const sRoot = yield* io(() => signalRoot(archiveDir, signal.name))
				if (!existsSync(sRoot)) return [] as ReadonlyArray<RangeOutcome>
				const entries = yield* Effect.result(io(() => readdirSync(sRoot)))
				if (entries._tag === "Failure") {
					return [
						{
							summary: Option.none(),
							error: Option.some({
								signal: signal.name,
								rangeStart: "",
								error: `signal root unreadable: ${entries.failure.message}`,
							}),
							manifestRead: false,
						},
					]
				}
				const ranges = Arr.filter(entries.success, (entry) => RANGE_ENTRY.test(entry))
				return yield* Effect.forEach(ranges, (rangeDate) =>
					listRange(archiveDir, signal.name, rangeDate),
				)
			}).pipe(Effect.map((outcomes) => ({ signal: signal.name, outcomes }))),
		)
		const outcomes = Arr.flatMap(perSignal, (entry) => entry.outcomes)
		return {
			archiveDir,
			integrity: "metadata-only" as const,
			active: Arr.getSomes(Arr.map(outcomes, (outcome) => outcome.summary)),
			signals: Arr.map(
				Arr.filter(perSignal, (entry) => Arr.some(entry.outcomes, (outcome) => outcome.manifestRead)),
				(entry) => entry.signal,
			),
			errors: Arr.getSomes(Arr.map(outcomes, (outcome) => outcome.error)),
		}
	})

export const ARCHIVE_VERIFY_BUFFER_BYTES = 1024 * 1024

/** Compute SHA-256 with a fixed 1 MiB stream buffer rather than allocating a
 * full shard-sized buffer. Verification processes one shard at a time. */
const sha256FileStreaming = (path: string): Effect.Effect<string, ArchiveError> =>
	Effect.tryPromise({
		try: () => sha256File(path, ARCHIVE_VERIFY_BUFFER_BYTES),
		catch: (cause) => new ArchiveError({ message: describeError(cause) }),
	})

export interface ArchiveVerification {
	readonly archiveDir: string
	readonly signals: ReadonlyArray<string>
	readonly generationCount: number
	readonly shardCount: number
	readonly verifiedBytes: number
}

const verifyGenerationSummaries = (
	archiveDir: string,
	active: ReadonlyArray<ActiveGenerationSummary>,
	signals: ReadonlyArray<string>,
): Effect.Effect<ArchiveVerification, ArchiveError> =>
	Effect.forEach(active, (summary) =>
		readArchiveGenerationManifest(
			archiveDir,
			summary.signal,
			summary.rangeStart,
			summary.generationId,
		).pipe(
			Effect.flatMap((manifest) =>
				Effect.forEach(manifest.shards, (shard) =>
					Effect.gen(function* () {
						const path = yield* io(() =>
							shardFilePath(
								archiveDir,
								summary.signal,
								summary.rangeStart,
								summary.generationId,
								shard.name,
							),
						)
						yield* assertNoSymlinkSync(archiveDir, path, "archive shard")
						yield* assertRealFileSync(path, "archive shard")
						const actualBytes = yield* io(() => statSync(path).size)
						if (actualBytes !== shard.bytes) {
							return yield* refuse(
								`shard ${summary.signal}/${summary.rangeStart}/${shard.name} byte size mismatch: ` +
									`manifest ${shard.bytes}, actual ${actualBytes}`,
							)
						}
						const actualSha = yield* sha256FileStreaming(path)
						if (actualSha !== shard.sha256) {
							return yield* refuse(
								`shard ${summary.signal}/${summary.rangeStart}/${shard.name} SHA-256 mismatch: ` +
									`manifest ${Str.slice(0, 16)(shard.sha256)}…, actual ${Str.slice(0, 16)(actualSha)}…`,
							)
						}
						return actualBytes
					}),
				),
			),
		),
	).pipe(
		Effect.map((perGeneration) => {
			const shardSizes = Arr.flatten(perGeneration)
			return {
				archiveDir,
				signals,
				generationCount: active.length,
				shardCount: shardSizes.length,
				verifiedBytes: Arr.reduce(shardSizes, 0, (sum, bytes) => sum + bytes),
			}
		}),
	)

const describeListingErrors = (errors: ReadonlyArray<ArchiveListingError>): string =>
	Arr.join(
		Arr.map(errors, (error) => `${error.signal}/${error.rangeStart || "(root)"}: ${error.error}`),
		"; ",
	)

/** Explicitly verify every selected active shard against its manifest SHA-256.
 * Listing errors fail the operation before any partial success is reported. */
export const verifyActiveGenerations = (
	archiveDir: string,
	signal?: ArchiveSignalName,
): Effect.Effect<ArchiveVerification, ArchiveError> =>
	Effect.gen(function* () {
		const listing = yield* listActiveGenerations(archiveDir)
		const relevantErrors = signal
			? Arr.filter(listing.errors, (error) => error.signal === signal)
			: listing.errors
		if (relevantErrors.length > 0) {
			return yield* refuse(
				`refusing archive integrity verification: ${describeListingErrors(relevantErrors)}`,
			)
		}
		const active = signal
			? Arr.filter(listing.active, (summary) => summary.signal === signal)
			: listing.active
		return yield* verifyGenerationSummaries(archiveDir, active, signal ? [signal] : listing.signals)
	})

/** Verify exactly one active generation for a signal/day without re-hashing
 * unrelated archive history. Used immediately before destructive live
 * retirement. */
export const verifyActiveGeneration = (
	archiveDir: string,
	signal: ArchiveSignalName,
	rangeDate: string,
): Effect.Effect<ArchiveVerification, ArchiveError> =>
	Effect.gen(function* () {
		const listing = yield* listActiveGenerations(archiveDir)
		const relevantErrors = Arr.filter(
			listing.errors,
			(error) => error.signal === signal && (error.rangeStart === "" || error.rangeStart === rangeDate),
		)
		if (relevantErrors.length > 0) {
			return yield* refuse(
				`refusing archive integrity verification: ${describeListingErrors(relevantErrors)}`,
			)
		}
		const active = Arr.filter(
			listing.active,
			(summary) => summary.signal === signal && summary.rangeStart === rangeDate,
		)
		if (active.length !== 1) {
			return yield* refuse(`archive date ${rangeDate} lacks one active ${signal} generation`)
		}
		return yield* verifyGenerationSummaries(archiveDir, active, [signal])
	})

/**
 * Resolve the active Parquet shard paths for one signal across all sealed
 * ranges, excluding superseded generations. This is the machine-readable output
 * an operator feeds to DuckDB's `read_parquet`. Returns the paths grouped by
 * range in ascending order.
 *
 * Fail-closed on malformed topology or manifest-bound byte-size mismatches, but
 * deliberately does not hash shard contents. Run `archive verify` for explicit
 * bounded-memory integrity verification before querying when required.
 */
export const activeParquetPaths = (
	archiveDir: string,
	signal: ArchiveSignalName,
): Effect.Effect<ReadonlyArray<string>, ArchiveError> =>
	Effect.gen(function* () {
		const listing = yield* listActiveGenerations(archiveDir)
		const relevantErrors = Arr.filter(listing.errors, (e) => e.signal === signal)
		if (relevantErrors.length > 0) {
			return yield* refuse(
				`refusing to return active Parquet paths for ${signal}: ${relevantErrors.length} malformed range(s) — ` +
					`${describeListingErrors(relevantErrors)}. Run 'maple archive rebuild ${signal}' or inspect the archive.`,
			)
		}
		const forSignal = Arr.sort(
			Arr.filter(listing.active, (summary) => summary.signal === signal),
			Order.mapInput(Order.String, (summary: ActiveGenerationSummary) => summary.rangeStart),
		)
		return Arr.flatMap(forSignal, (summary) => summary.shardPaths)
	})

export interface CatalogEntry {
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
	readonly checkpointId: string
	readonly archivedRowCount: number
	readonly shardCount: number
	readonly createdAt: string
}

const serializeCatalogEntries = (entries: ReadonlyArray<CatalogEntry>): string =>
	`${Arr.join(
		Arr.map(entries, (entry) => encodeJson({ ...entry, formatVersion: 1 as const })),
		"\n",
	)}\n`

/**
 * Read every authoritative manifest for a signal and derive the exact canonical
 * catalog entries without mutating the catalog. This is shared by rebuild and
 * crash reconciliation so a journal phase can never substitute for observed
 * catalog state.
 */
export const authoritativeCatalogEntries = (
	archiveDir: string,
	signal: ArchiveSignalName,
): Effect.Effect<ReadonlyArray<CatalogEntry>, ArchiveError> =>
	Effect.gen(function* () {
		const sRoot = yield* io(() => signalRoot(archiveDir, signal))
		if (!existsSync(sRoot)) return []
		const ranges = yield* io(() => readdirSync(sRoot)).pipe(
			Effect.mapBoth({
				onFailure: (error) =>
					new ArchiveError({
						message: `archive catalog rebuild: signal root unreadable: ${error.message}`,
					}),
				onSuccess: (entries) =>
					Arr.sort(
						Arr.filter(entries, (entry) => RANGE_ENTRY.test(entry)),
						Order.String,
					),
			}),
		)
		const perRange = yield* Effect.forEach(ranges, (rangeDate) =>
			Effect.gen(function* () {
				const gensRoot = yield* io(() => generationsRoot(archiveDir, signal, rangeDate))
				if (!existsSync(gensRoot)) return []
				const generationIds = yield* io(() => readdirSync(gensRoot)).pipe(
					Effect.mapError(
						(error) =>
							new ArchiveError({
								message: `archive catalog rebuild: generations root unreadable for ${signal}/${rangeDate}: ${error.message}`,
							}),
					),
				)
				return yield* Effect.forEach(Arr.sort(generationIds, Order.String), (generationId) =>
					Effect.gen(function* () {
						const manifestPath = yield* io(() =>
							generationManifestPath(archiveDir, signal, rangeDate, generationId),
						)
						if (!existsSync(manifestPath)) {
							return yield* refuse(
								`archive catalog rebuild: generation ${signal}/${rangeDate}/${generationId} is missing its manifest; ` +
									`remove the orphan generation directory or restore the manifest before rebuilding`,
							)
						}
						const manifest = yield* readArchiveGenerationManifest(
							archiveDir,
							signal,
							rangeDate,
							generationId,
						)
						return {
							generationId: manifest.generationId,
							signal: manifest.signal,
							rangeStart: manifest.rangeStart,
							checkpointId: manifest.checkpointId,
							archivedRowCount: manifest.archivedRowCount,
							shardCount: manifest.shards.length,
							createdAt: manifest.createdAt,
						}
					}),
				)
			}),
		)
		return Arr.flatten(perRange)
	})

/**
 * Assert that the on-disk catalog is byte-for-byte the canonical index derived
 * from authoritative manifests. Missing, duplicated, reordered, truncated, or
 * tampered entries all fail closed.
 */
export const assertCatalogExact = (
	archiveDir: string,
	signal: ArchiveSignalName,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const path = yield* io(() => catalogPath(archiveDir, signal))
		yield* assertNoSymlinkSync(archiveDir, path, "archive catalog")
		yield* assertRealFileSync(path, "archive catalog")
		const entries = yield* authoritativeCatalogEntries(archiveDir, signal)
		const expected = yield* io(() => serializeCatalogEntries(entries))
		const actual = yield* io(() => readFileSync(path, "utf8"))
		if (actual !== expected) {
			return yield* refuse(
				`archive catalog does not exactly match authoritative manifests for ${signal}`,
			)
		}
	})

/**
 * Rebuild `catalog.jsonl` for a signal from the authoritative generation
 * manifests. Every promoted generation (active or superseded) appears once,
 * because the catalog indexes all retained generations, not just the active one.
 *
 * Fail-closed (H-7): the rebuild PREFLIGHTS every manifest before writing. If
 * any generation manifest is missing, malformed, or on a symlinked path, the
 * existing catalog is PRESERVED untouched and the call fails. A partial rebuild
 * that silently drops corrupt generations would make the catalog lie about what
 * is archived, which is worse than a visible error. The operator inspects the
 * named generation and recovers.
 */
export const rebuildCatalog = (
	archiveDir: string,
	signal: ArchiveSignalName,
): Effect.Effect<ReadonlyArray<CatalogEntry>, ArchiveError> =>
	Effect.gen(function* () {
		const sRoot = yield* io(() => signalRoot(archiveDir, signal))
		if (!existsSync(sRoot)) return []
		// Preflight every authoritative manifest before touching the catalog.
		const entries = yield* authoritativeCatalogEntries(archiveDir, signal)
		// A durable atomic write (temp + fsync + rename + dir sync), so an ENOSPC,
		// short write, or interruption cannot destroy the prior catalog.
		const path = yield* io(() => catalogPath(archiveDir, signal))
		yield* assertNoSymlinkSync(archiveDir, path, "archive catalog")
		const text = yield* io(() => serializeCatalogEntries(entries))
		yield* durableWrite(path, text).pipe(
			Effect.mapError((error) => new ArchiveError({ message: error.message })),
		)
		return entries
	})

/**
 * Operator-facing catalog rebuild entry point. Catalog reconstruction takes a
 * snapshot of authoritative manifests and must therefore share the maintenance
 * lock with create and GC; otherwise a stale snapshot can overwrite their
 * freshly published catalog.
 */
export const rebuildCatalogWithMaintenanceLock = (
	dataDir: string,
	archiveDir: string,
	signal: ArchiveSignalName,
	operationId: string,
): Effect.Effect<ReadonlyArray<CatalogEntry>, ArchiveError> =>
	// The maintenance lock is still a Promise API; the rebuild runs once inside it.
	Effect.tryPromise({
		try: () =>
			withMaintenanceLock(dataDir, operationId, () =>
				Effect.runPromise(rebuildCatalog(archiveDir, signal)),
			),
		catch: (cause) =>
			Schema.is(ArchiveError)(cause) ? cause : new ArchiveError({ message: describeError(cause) }),
	})

// Edge for archive modules not yet on Effect; removed as each one moves over.
export const listActiveGenerationsOrThrow = (archiveDir: string): ArchiveListing =>
	Effect.runSync(listActiveGenerations(archiveDir))
export const authoritativeCatalogEntriesOrThrow = (
	archiveDir: string,
	signal: ArchiveSignalName,
): ReadonlyArray<CatalogEntry> => Effect.runSync(authoritativeCatalogEntries(archiveDir, signal))
export const assertCatalogExactOrThrow = (archiveDir: string, signal: ArchiveSignalName): void =>
	Effect.runSync(assertCatalogExact(archiveDir, signal))
export const rebuildCatalogPromise = (
	archiveDir: string,
	signal: ArchiveSignalName,
): Promise<ReadonlyArray<CatalogEntry>> => Effect.runPromise(rebuildCatalog(archiveDir, signal))
export const verifyActiveGenerationPromise = (
	archiveDir: string,
	signal: ArchiveSignalName,
	rangeDate: string,
): Promise<ArchiveVerification> => Effect.runPromise(verifyActiveGeneration(archiveDir, signal, rangeDate))
