import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { sha256FileSync } from "../checkpoint-digest"
import { Effect, Schema, Array as Arr, Record as Rec } from "effect"
import type { ArchiveTuningRecord } from "./config"
import { NonNegativeSafeInt, Sha256Lower } from "./schemas"
import { KNOWN_COMPLEX_DIGEST_ALGORITHMS } from "./export"
import {
	assertNoSymlinkSync,
	assertRealFileSync,
	generationManifestPath,
	nextMidnightUtc,
	validateArchiveId,
	validateRangeDate,
} from "./paths"
import { isArchiveSignalName } from "./signals"
import { decodeJsonSync } from "../json"
import { describeError } from "../store-errors"
import { ArchiveError } from "./errors"

// Versioned, strict archive manifest and pointer formats.
//
// A generation manifest is the authoritative completion record for one sealed
// UTC-day export of one signal. It is written only after every shard is
// validated and is never edited after commit. The active pointer selects
// exactly one generation per (signal, range); selection changes only by atomic
// replacement of `active.json`. Unknown format versions, missing/wrong fields,
// path escape, count mismatch, or checksum mismatch fail closed. Mirrors the
// checkpoint module's `formatVersion` discipline.

// Manifest format version history:
//   1 — round 4. Shard time evidence as timezone-less ISO strings parsed with
//       Date.parse (host-timezone-dependent); commutative per-column-sum digest.
//   2 — round 5. Shard time evidence as UTC epoch-nanosecond DECIMAL STRINGS
//       (parsed with BigInt, host-timezone-independent); multiset digest with an
//       explicit algorithm field; bare `tuningConfigName` string.
//   3 — config/calibration gate. `tuningConfigName` replaced by structured,
//       SHA-256-bound `tuningConfig` identity ({ formatVersion, configName,
//       sha256 } | null). A v2 manifest lacks this structured field; a v3
//       reader rejects v2 (and v1) fail-closed, preserving files, because the
//       config-identity semantics changed and a silent null would lose identity.
//       (Older archives are not migrated in place; re-export to re-validate.)
//       Calibration was later removed: new generations write `tuningConfig:
//       null`, and older identities still parse.
const MANIFEST_FORMAT_VERSION = 3
const ACTIVE_POINTER_FORMAT_VERSION = 1

export interface ArchiveShardRecord {
	/** Shard file name, e.g. `00-0000.parquet` (hour + sequence). */
	readonly name: string
	/** Row count READ BACK from the reopened Parquet file (not the source count). */
	readonly rowCount: number
	/** Min event time, UTC epoch nanoseconds as a decimal string (host-tz-independent). */
	readonly minEventTimeUnixNano: string
	/** Max event time, UTC epoch nanoseconds as a decimal string (host-tz-independent). */
	readonly maxEventTimeUnixNano: string
	/** SHA-256 of the shard file bytes. */
	readonly sha256: string
	/** Shard file size in bytes (on-disk, compressed). */
	readonly bytes: number
	/** Column names read back from the reopened Parquet (schema round-trip proof). */
	readonly columns: ReadonlyArray<string>
	/**
	 * Complex-value digest over the reopened shard (algorithm named by
	 * complexDigestAlgorithm). Detects same-typed column swaps, cross-row value
	 * reassociation, and dup/drop that preserve count and time extrema.
	 */
	readonly complexDigest: string
	/** The digest algorithm that produced {@link complexDigest} (e.g. cityhash64-multiset-v3). */
	readonly complexDigestAlgorithm: string
}

/**
 * The identity of the calibration config that tuned an older generation.
 * Calibration was removed, so new manifests record `null`; this stays readable.
 */
export interface TuningConfigIdentity {
	readonly formatVersion: number
	/** A safe logical name derived from the config file's basename (no path). */
	readonly configName: string
	/** SHA-256 of the exact config bytes loaded (64 lowercase hex chars). */
	readonly sha256: string
}

/** Every calibration config format a published manifest may name. */
const KNOWN_TUNING_CONFIG_FORMAT_VERSIONS: ReadonlySet<number> = new Set([1, 2, 3])

export interface ArchiveGenerationManifest {
	readonly formatVersion: 3
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
	readonly rangeEndExclusive: string
	readonly checkpointId: string
	readonly checkpointManifestFingerprint: string
	readonly createdAt: string
	readonly mapleVersion: string
	readonly chdbVersion: string
	readonly schemaFingerprint: string
	readonly sourceRowCount: number
	readonly archivedRowCount: number
	readonly tuning: ArchiveTuningRecord
	/** The calibration config identity of an older generation; `null` for new ones. */
	readonly tuningConfig: TuningConfigIdentity | null
	readonly shards: ReadonlyArray<ArchiveShardRecord>
}

export interface ArchiveActivePointer {
	readonly formatVersion: 1
	readonly generationId: string
	readonly signal: string
	readonly rangeStart: string
	readonly selectedAt: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const MANIFEST_KEYS = new Set([
	"formatVersion",
	"generationId",
	"signal",
	"rangeStart",
	"rangeEndExclusive",
	"checkpointId",
	"checkpointManifestFingerprint",
	"createdAt",
	"mapleVersion",
	"chdbVersion",
	"schemaFingerprint",
	"sourceRowCount",
	"archivedRowCount",
	"tuning",
	"tuningConfig",
	"shards",
])

const TUNING_KEYS = new Set([
	"writerThreads",
	"rowGroupRows",
	"maxShardRows",
	"maxShardBytes",
	"targetChunkBytes",
	"minFreeSpaceReserve",
])

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

/** Reads and syscalls fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: (cause) => new ArchiveError({ message: describeError(cause) }) })

const assertExactOwnKeys = (
	record: Record<string, unknown>,
	keys: ReadonlySet<string>,
	label = "",
): Effect.Effect<void, ArchiveError> => {
	const location = label.length > 0 ? `${label} ` : ""
	const missing = Arr.findFirst([...keys], (key) => !Rec.has(record, key))
	if (missing._tag === "Some") {
		return refuse(
			`invalid archive manifest ${location}field: ${missing.value} (required in formatVersion 3)`,
		)
	}
	const unknown = Arr.findFirst(Rec.keys(record), (key) => !keys.has(key))
	if (unknown._tag === "Some") return refuse(`unknown archive manifest ${location}field: ${unknown.value}`)
	return Effect.void
}

const requiredString = (
	record: Record<string, unknown>,
	key: string,
): Effect.Effect<string, ArchiveError> => {
	const value = record[key]
	return typeof value !== "string" || value.length === 0
		? refuse(`invalid archive manifest field: ${key}`)
		: Effect.succeed(value)
}

const decodeCount = Schema.decodeUnknownEffect(NonNegativeSafeInt)

const requiredCount = (record: Record<string, unknown>, key: string): Effect.Effect<number, ArchiveError> =>
	decodeCount(record[key]).pipe(
		Effect.mapError(
			() =>
				new ArchiveError({
					message: `invalid archive manifest field: ${key} (must be a safe non-negative integer)`,
				}),
		),
	)

const requiredPositiveInteger = (
	record: Record<string, unknown>,
	key: string,
): Effect.Effect<number, ArchiveError> => {
	const value = record[key]
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		return refuse(`invalid archive manifest tuning field: ${key} (must be a positive integer)`)
	}
	return Effect.succeed(value)
}

/** The same 64-hex rule the journal enforces, stated once in ./schemas. */
const isSha256Hex = (value: string): boolean => Schema.decodeResult(Sha256Lower)(value)._tag === "Success"

/** A safe logical config name (no path separators, no traversal). */
const SAFE_CONFIG_NAME = /^[A-Za-z0-9._-]+$/

/**
 * Strictly parse the structured `tuningConfig` identity field of a manifest.
 * Accepts `null` (every new generation) or a record with exactly
 * `{ formatVersion, configName, sha256 }` written by an older calibrated
 * create. Rejects unknown subfields, a bad SHA-256, an unsafe config name, or
 * a config formatVersion Maple never wrote.
 */
const parseTuningConfig = (value: unknown): Effect.Effect<TuningConfigIdentity | null, ArchiveError> =>
	Effect.gen(function* () {
		if (value === null) return null
		if (!isRecord(value)) {
			return yield* refuse("invalid archive manifest field: tuningConfig (must be null or a record)")
		}
		const knownKeys = new Set(["formatVersion", "configName", "sha256"])
		const unknown = Arr.findFirst(Rec.keys(value), (key) => !knownKeys.has(key))
		if (unknown._tag === "Some") {
			return yield* refuse(`unknown archive manifest tuningConfig field: ${unknown.value}`)
		}
		const formatVersion = value.formatVersion
		if (typeof formatVersion !== "number" || !KNOWN_TUNING_CONFIG_FORMAT_VERSIONS.has(formatVersion)) {
			return yield* refuse(
				`invalid archive manifest tuningConfig.formatVersion (known versions: 1, 2, 3): ${String(formatVersion)}`,
			)
		}
		const configName = yield* requiredString(value, "configName")
		if (!SAFE_CONFIG_NAME.test(configName)) {
			return yield* refuse(
				`invalid archive manifest tuningConfig.configName (unsafe name): ${configName}`,
			)
		}
		const sha256 = yield* requiredString(value, "sha256")
		if (!isSha256Hex(sha256)) {
			return yield* refuse(
				`invalid archive manifest tuningConfig.sha256 (must be 64 hex chars): ${sha256}`,
			)
		}
		return { formatVersion, configName, sha256 }
	})

/**
 * Parse the path-independent portion of resolveArchiveTuning's effective
 * values. A manifest records no roots, but must preserve the same numeric and
 * cross-field invariants that governed its writer.
 */
const parseTuningRecord = (value: unknown): Effect.Effect<ArchiveTuningRecord, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) return yield* refuse("invalid archive manifest field: tuning")
		yield* assertExactOwnKeys(value, TUNING_KEYS, "tuning")
		const tuning = {
			writerThreads: yield* requiredPositiveInteger(value, "writerThreads"),
			rowGroupRows: yield* requiredPositiveInteger(value, "rowGroupRows"),
			maxShardRows: yield* requiredPositiveInteger(value, "maxShardRows"),
			maxShardBytes: yield* requiredPositiveInteger(value, "maxShardBytes"),
			targetChunkBytes: yield* requiredPositiveInteger(value, "targetChunkBytes"),
			minFreeSpaceReserve: yield* requiredPositiveInteger(value, "minFreeSpaceReserve"),
		}
		if (tuning.rowGroupRows > tuning.maxShardRows) {
			return yield* refuse("archive tuning rowGroupRows must not exceed maxShardRows")
		}
		const minShardBytesForRowGroup = tuning.rowGroupRows * 1024
		if (tuning.maxShardBytes < minShardBytesForRowGroup) {
			return yield* refuse(
				`archive tuning maxShardBytes (${tuning.maxShardBytes}) is too small for rowGroupRows ` +
					`(${tuning.rowGroupRows}); raise maxShardBytes or lower rowGroupRows`,
			)
		}
		if (tuning.minFreeSpaceReserve >= tuning.targetChunkBytes) {
			return yield* refuse("archive tuning minFreeSpaceReserve must be smaller than targetChunkBytes")
		}
		if (tuning.writerThreads > 32) {
			return yield* refuse("archive tuning writerThreads must not exceed 32")
		}
		return tuning
	})

/**
 * A required ISO-8601 string for MANIFEST-LEVEL timestamps (createdAt,
 * selectedAt) and the canonical `rangeEndExclusive` (always a `...Z` ISO from
 * nextMidnightUtc). These are NOT shard event-time evidence — that uses epoch
 * nanoseconds (see requiredNanoDecimal) to be host-timezone-independent.
 */
const requiredIso = (record: Record<string, unknown>, key: string): Effect.Effect<string, ArchiveError> =>
	requiredString(record, key).pipe(
		Effect.flatMap((value) => {
			const parsed = Date.parse(value)
			// GC orders generations by these strings, so merely accepting anything
			// Date.parse understands is unsafe: offsets and non-padded forms do not sort
			// chronologically. Writers emit canonical UTC ISO strings; readers require
			// the exact same representation.
			return !Number.isFinite(parsed) || new Date(parsed).toISOString() !== value
				? refuse(`invalid archive manifest field: ${key} (must be canonical UTC ISO-8601)`)
				: Effect.succeed(value)
		}),
	)

/** A non-negative decimal integer string (epoch nanoseconds), parsed as BigInt. */
const NANO_DECIMAL = /^[0-9]+$/
const requiredNanoDecimal = (
	record: Record<string, unknown>,
	key: string,
): Effect.Effect<bigint, ArchiveError> =>
	requiredString(record, key).pipe(
		Effect.flatMap((value) =>
			NANO_DECIMAL.test(value)
				? Effect.succeed(BigInt(value))
				: refuse(
						`invalid archive manifest field: ${key} (must be a non-negative decimal integer string)`,
					),
		),
	)

const parseShardRecord = (
	value: unknown,
	rangeStart: string,
	rangeEndExclusive: string,
): Effect.Effect<ArchiveShardRecord, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) return yield* refuse("invalid archive shard record")
		const name = yield* requiredString(value, "name")
		if (!/^[0-9a-z._-]+\.parquet$/i.test(name))
			return yield* refuse(`invalid archive shard name: ${name}`)
		const columnsRaw = value.columns
		if (!Arr.isArray(columnsRaw) || columnsRaw.length === 0) {
			return yield* refuse("invalid archive shard record field: columns (must be a nonempty array)")
		}
		const columns = yield* Effect.forEach(columnsRaw, (c: unknown) =>
			typeof c !== "string" || c.length === 0
				? refuse("invalid archive shard column name")
				: Effect.succeed(c),
		)
		const sha256 = yield* requiredString(value, "sha256")
		if (!isSha256Hex(sha256))
			return yield* refuse(`invalid archive shard sha256 (must be 64 hex chars): ${sha256}`)
		const rowCount = yield* requiredCount(value, "rowCount")
		const minNano = yield* requiredNanoDecimal(value, "minEventTimeUnixNano")
		const maxNano = yield* requiredNanoDecimal(value, "maxEventTimeUnixNano")
		if (minNano > maxNano) {
			return yield* refuse(`archive shard ${name}: minEventTimeUnixNano > maxEventTimeUnixNano`)
		}
		// Bind shard time evidence to the sealed range in EPOCH NANOSECONDS
		// (host-timezone-independent). The range bounds are computed from the UTC
		// rangeDate and its next-midnight ISO as nanos; a shard whose min/max falls
		// outside [rangeStart 00:00:00 UTC, next midnight UTC) is rejected. A valid
		// 23:30 UTC late-day shard is accepted under ANY host timezone.
		const rangeStartNano = BigInt(Date.parse(`${rangeStart}T00:00:00.000Z`)) * 1_000_000n
		const rangeEndNano = BigInt(Date.parse(rangeEndExclusive)) * 1_000_000n
		if (minNano < rangeStartNano || maxNano >= rangeEndNano) {
			return yield* refuse(
				`archive shard ${name}: event time [${minNano}, ${maxNano}] ns outside sealed range ` +
					`[${rangeStartNano}, ${rangeEndNano}) ns`,
			)
		}
		const bytes = yield* requiredCount(value, "bytes")
		const complexDigestAlgorithm = yield* requiredString(value, "complexDigestAlgorithm")
		if (!KNOWN_COMPLEX_DIGEST_ALGORITHMS.has(complexDigestAlgorithm)) {
			return yield* refuse(
				`invalid archive shard complexDigestAlgorithm: ${complexDigestAlgorithm} ` +
					`(known: ${Arr.join([...KNOWN_COMPLEX_DIGEST_ALGORITHMS], ", ")}); the manifest is preserved as-is`,
			)
		}
		const complexDigest = yield* requiredString(value, "complexDigest")
		const digestPattern =
			complexDigestAlgorithm === "cityhash64-bounded-multiset-v4" ? /^\d+:\d+:\d+:\d+$/ : /^\d+$/
		if (!digestPattern.test(complexDigest))
			return yield* refuse(
				`invalid archive shard complexDigest for ${complexDigestAlgorithm}: ${complexDigest}`,
			)
		return {
			name,
			rowCount,
			minEventTimeUnixNano: minNano.toString(),
			maxEventTimeUnixNano: maxNano.toString(),
			sha256,
			bytes,
			columns,
			complexDigest,
			complexDigestAlgorithm,
		}
	})

/**
 * Strictly parse an archive generation manifest. Binds the manifest to its
 * expected (signal, range, generation) location and rejects unknown format
 * versions, absent/wrongly typed fields, negative or non-finite counts, signal
 * or range mismatch, and malformed shard records.
 */
export const parseArchiveGenerationManifest = (
	value: unknown,
	expectedSignal?: string,
	expectedRange?: string,
	expectedGenerationId?: string,
): Effect.Effect<ArchiveGenerationManifest, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value)) {
			return yield* refuse("malformed archive generation manifest (not a record)")
		}
		// Fail closed on an unknown OR older format version, preserving the files for
		// inspection. v3 introduced the structured, SHA-256-bound `tuningConfig`
		// identity; a v2 manifest (bare `tuningConfigName`) is incompatible with this
		// reader because the config-identity semantics changed — silently treating
		// the missing field as null would lose the config identity. Surface it
		// distinctly so the operator re-exports.
		if (value.formatVersion !== MANIFEST_FORMAT_VERSION) {
			return yield* refuse(
				`unsupported archive manifest formatVersion ${String(value.formatVersion)} (expected ${MANIFEST_FORMAT_VERSION}); ` +
					`the manifest is preserved as-is. v3 introduced the structured tuningConfig identity (v2 used a bare name and v1 used timezone-dependent time evidence); re-export the range to re-validate.`,
			)
		}
		yield* assertExactOwnKeys(value, MANIFEST_KEYS)
		const signal = yield* requiredString(value, "signal")
		if (!isArchiveSignalName(signal)) return yield* refuse(`unknown archive signal: ${signal}`)
		if (expectedSignal && signal !== expectedSignal) {
			return yield* refuse(
				`archive manifest signal mismatch: expected ${expectedSignal}, got ${signal}`,
			)
		}
		const rangeStart = yield* requiredString(value, "rangeStart").pipe(Effect.flatMap(validateRangeDate))
		if (expectedRange && rangeStart !== expectedRange) {
			return yield* refuse(
				`archive manifest range mismatch: expected ${expectedRange}, got ${rangeStart}`,
			)
		}
		const generationId = yield* requiredString(value, "generationId").pipe(
			Effect.flatMap((id) => validateArchiveId(id, "generation")),
		)
		if (expectedGenerationId && generationId !== expectedGenerationId) {
			return yield* refuse(
				`archive manifest generation mismatch: expected ${expectedGenerationId}, got ${generationId}`,
			)
		}
		// Parse and validate rangeEndExclusive BEFORE the shards so each shard record
		// can be bound to the sealed range (blocker #6).
		const rangeEndExclusive = yield* requiredIso(value, "rangeEndExclusive")
		// rangeEndExclusive must be the next midnight after rangeStart (exclusive end).
		const expectedEnd = nextMidnightUtc(rangeStart)
		if (rangeEndExclusive !== expectedEnd) {
			return yield* refuse(
				`archive manifest rangeEndExclusive must be next-midnight ${expectedEnd}, got ${rangeEndExclusive}`,
			)
		}
		const shardsRaw = value.shards
		if (!Arr.isArray(shardsRaw)) return yield* refuse("invalid archive manifest field: shards")
		const shards = yield* Effect.forEach(shardsRaw, (s: unknown) =>
			parseShardRecord(s, rangeStart, rangeEndExclusive),
		)
		// Cross-field validation (H-7): unique shard names, shard-row sum equals
		// archivedRowCount, source count equals archived count.
		const duplicate = Arr.findFirst(shards, (shard, index) =>
			Arr.some(Arr.take(shards, index), (earlier) => earlier.name === shard.name),
		)
		if (duplicate._tag === "Some") {
			return yield* refuse(`archive manifest has duplicate shard name: ${duplicate.value.name}`)
		}
		const shardRowSum = Arr.reduce(shards, 0, (sum, shard) => sum + shard.rowCount)
		const sourceRowCount = yield* requiredCount(value, "sourceRowCount")
		const archivedRowCount = yield* requiredCount(value, "archivedRowCount")
		if (shardRowSum !== archivedRowCount) {
			return yield* refuse(
				`archive manifest shard row sum (${shardRowSum}) != archivedRowCount (${archivedRowCount})`,
			)
		}
		if (sourceRowCount !== archivedRowCount) {
			return yield* refuse(
				`archive manifest sourceRowCount (${sourceRowCount}) != archivedRowCount (${archivedRowCount})`,
			)
		}
		const checkpointId = yield* requiredString(value, "checkpointId").pipe(
			Effect.flatMap((id) => validateArchiveId(id, "checkpoint")),
		)
		const checkpointManifestFingerprint = yield* requiredString(value, "checkpointManifestFingerprint")
		const createdAt = yield* requiredIso(value, "createdAt")
		const mapleVersion = yield* requiredString(value, "mapleVersion")
		const chdbVersion = yield* requiredString(value, "chdbVersion")
		const schemaFingerprint = yield* requiredString(value, "schemaFingerprint")
		const tuning = yield* parseTuningRecord(value.tuning)
		// v3 requires its own explicit tuningConfig key. The value is either null
		// or the strict, SHA-256-bound identity parsed above.
		const tuningConfig = yield* parseTuningConfig(value.tuningConfig)
		return {
			formatVersion: MANIFEST_FORMAT_VERSION,
			generationId,
			signal,
			rangeStart,
			rangeEndExclusive,
			checkpointId,
			checkpointManifestFingerprint,
			createdAt,
			mapleVersion,
			chdbVersion,
			schemaFingerprint,
			sourceRowCount,
			archivedRowCount,
			tuning,
			tuningConfig,
			shards,
		}
	})

/**
 * Read and strictly parse a generation manifest from its on-disk path. Binds
 * the manifest to its (signal, range, generation) directory so a manifest
 * copied or moved to the wrong location is rejected.
 */
export const readArchiveGenerationManifest = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
): Effect.Effect<ArchiveGenerationManifest, ArchiveError> =>
	Effect.gen(function* () {
		const path = yield* io(() => generationManifestPath(archiveDir, signal, rangeDate, generationId))
		// Refuse a symlinked descendant on the READ path (the C-1 write fix's mirror):
		// a planted symlink on the signal/range/generation/manifest chain would be
		// followed by readFileSync, reading attacker-controlled content from outside
		// the archive root. This is the single chokepoint for manifest reads.
		yield* assertNoSymlinkSync(archiveDir, path, "archive manifest")
		yield* assertRealFileSync(path, "archive manifest")
		const parsed = yield* io(() => decodeJsonSync(readFileSync(path, "utf8")))
		return yield* parseArchiveGenerationManifest(parsed, signal, rangeDate, generationId)
	})

export const parseArchiveActivePointer = (
	value: unknown,
	expectedSignal?: string,
	expectedRange?: string,
): Effect.Effect<ArchiveActivePointer, ArchiveError> =>
	Effect.gen(function* () {
		if (!isRecord(value) || value.formatVersion !== ACTIVE_POINTER_FORMAT_VERSION) {
			return yield* refuse("unsupported or malformed archive active pointer")
		}
		const signal = yield* requiredString(value, "signal")
		const rangeStart = yield* requiredString(value, "rangeStart").pipe(Effect.flatMap(validateRangeDate))
		// Bind the pointer to its on-disk (signal, range) directory so a pointer
		// copied or moved to the wrong range cannot be silently accepted (H-7).
		if (expectedSignal && signal !== expectedSignal) {
			return yield* refuse(
				`active pointer signal mismatch: expected ${expectedSignal}, recorded ${signal}`,
			)
		}
		if (expectedRange && rangeStart !== expectedRange) {
			return yield* refuse(
				`active pointer range mismatch: expected ${expectedRange}, recorded ${rangeStart}`,
			)
		}
		const generationId = yield* requiredString(value, "generationId").pipe(
			Effect.flatMap((id) => validateArchiveId(id, "generation")),
		)
		const selectedAt = yield* requiredIso(value, "selectedAt")
		return {
			formatVersion: ACTIVE_POINTER_FORMAT_VERSION,
			generationId,
			signal,
			rangeStart,
			selectedAt,
		}
	})

/** Resolve the shard file path for a record within a generation. */
export const shardFilePath = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
	shardName: string,
): string =>
	join(generationManifestPath(archiveDir, signal, rangeDate, generationId), "..", "shards", shardName)

/** A shard's recorded identity: what a manifest promises and what GC freezes as evidence. */
export interface ShardEvidence {
	readonly name: string
	readonly bytes: number
	readonly sha256: string
}

/**
 * Check every shard under `generationDir/shards` is a real file with its recorded byte size
 * and SHA-256, returning the observed evidence. Fails on the first defect.
 */
export const verifyGenerationShards = (
	archiveDir: string,
	generationDir: string,
	shards: ReadonlyArray<ShardEvidence>,
	label: string,
): Effect.Effect<ReadonlyArray<ShardEvidence>, ArchiveError> =>
	Effect.forEach(shards, (shard) =>
		Effect.gen(function* () {
			const path = join(generationDir, "shards", shard.name)
			const shardLabel = `${label} ${shard.name}`
			yield* assertNoSymlinkSync(archiveDir, path, shardLabel)
			yield* assertRealFileSync(path, shardLabel)
			const bytes = yield* io(() => statSync(path).size)
			if (bytes !== shard.bytes)
				return yield* refuse(
					`${shardLabel} byte size mismatch: recorded ${shard.bytes}, actual ${bytes}`,
				)
			const sha256 = yield* io(() => sha256FileSync(path))
			if (sha256 !== shard.sha256)
				return yield* refuse(
					`${shardLabel} SHA-256 mismatch: recorded ${shard.sha256}, actual ${sha256} (${generationDir})`,
				)
			return { name: shard.name, bytes, sha256 }
		}),
	)

// Edge for archive modules not yet on Effect; removed as each one moves over.
export const parseArchiveGenerationManifestOrThrow = (
	...args: Parameters<typeof parseArchiveGenerationManifest>
): ArchiveGenerationManifest => Effect.runSync(parseArchiveGenerationManifest(...args))
export const readArchiveGenerationManifestOrThrow = (
	...args: Parameters<typeof readArchiveGenerationManifest>
): ArchiveGenerationManifest => Effect.runSync(readArchiveGenerationManifest(...args))
export const parseArchiveActivePointerOrThrow = (
	...args: Parameters<typeof parseArchiveActivePointer>
): ArchiveActivePointer => Effect.runSync(parseArchiveActivePointer(...args))
export const verifyGenerationShardsOrThrow = (
	...args: Parameters<typeof verifyGenerationShards>
): ReadonlyArray<ShardEvidence> => Effect.runSync(verifyGenerationShards(...args))
