// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
import { closeSync, constants, existsSync, fsyncSync, openSync, renameSync, rmSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import type { Chdb } from "../chdb"
import { sha256FileSync } from "../checkpoint-digest"
import { type ArchiveSignal } from "./signals"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { describeError } from "../store-errors"
import { ArchiveError } from "./errors"

const decodeJsonRecord = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

/** chDB calls, syscalls and row decoding fail with their own message, as they did when thrown. */
const io = <A>(run: () => A): Effect.Effect<A, ArchiveError> =>
	Effect.try({ try: run, catch: (cause) => new ArchiveError({ message: describeError(cause) }) })

/** Run one chDB query and decode its JSONEachRow result. */
const queryRows = (
	db: Pick<Chdb, "query">,
	sql: string,
): Effect.Effect<ReadonlyArray<Record<string, unknown>>, ArchiveError> =>
	io(() => readRows(db.query(sql, "JSONEachRow")))

// Bounded Parquet shard export from a restored checkpoint's scratch chDB.
//
// The export runs `SELECT ... INTO OUTFILE '...' FORMAT Parquet` directly on the
// restored instance. The result is a write side effect; it is never returned
// into JavaScript. One Parquet file is written per bounded slice.
//
// Sharding strategy (round 5, per D-016: NO ORDER BY on the export): a sealed
// UTC day is partitioned by UTC-hour windows, then within each hour by
// enumerating each active MergeTree part and splitting its `_part_offset`
// domain into half-open ranges (`>= lo AND < hi`) of physical width ≤
// maxShardRows. The export and source-validation queries use the identical
// predicate `WHERE _part = ? AND _part_offset >= ? AND _part_offset < ? AND
// <UTC date/hour>` — no ORDER BY. Offset holes (other-hour rows in the range)
// are excluded by the UTC date/hour predicate, and counts/bounds are derived
// from the actual matching rows. SYSTEM STOP MERGES freezes the part layout.
//
// Byte bounds are enforced AUTHORITATIVELY: each candidate shard's actual
// `total_uncompressed_size` is measured after writing; if it exceeds
// maxShardBytes the physical range is recursively bisected and re-exported
// until every accepted shard meets both bounds. The only impassable case is a
// single matching row whose size alone exceeds maxShardBytes (distinct failure).
//
// Validation per shard (the round-5 adversarial matrix, apps/cli/test/
// archive-adversarial-matrix.md):
//   H-1  Parquet reopen: row count, UTC day, UTC hour.
//   H-A  Recursive schema compare (measured chDB→Parquet type normalization).
//   H-B  Source-slice row count == reopened shard row count.
//   H-C  Actual uncompressed bytes ≤ maxShardBytes (measured, not sampled).
//   H-D  Multiset complex-value digest: per-row position-bound hash aggregated
//        as an order-independent multiset — detects same-typed column swaps,
//        cross-row value reassociation, and dup/drop (the round-4 commutative
//        defects). NULL-safe and DateTime-normalized (measured).
//   H-E  Explicit source-vs-Parquet event-time min/max in epoch nanoseconds.
//
// Every behavior above was probed against real chDB before this code was
// written. No chDB behavior is assumed.

/**
 * The multiset digest algorithm recorded in each manifest shard; an unknown
 * value fails closed. v3 bound NULL-ness with an explicit isNull(c) flag; v4
 * keeps that and aggregates with fixed-memory accumulators instead of a sort.
 */
export const COMPLEX_DIGEST_ALGORITHM = "cityhash64-bounded-multiset-v4"

/** Digest algorithms this reader accepts in a manifest shard record. */
export const KNOWN_COMPLEX_DIGEST_ALGORITHMS: ReadonlySet<string> = new Set([
	"cityhash64-multiset-v3",
	COMPLEX_DIGEST_ALGORITHM,
])

export interface ExportSettings {
	readonly writerThreads: number
	readonly rowGroupRows: number
	readonly maxShardRows: number
	readonly maxShardBytes: number
	/**
	 * Optional callback invoked after each shard is written and validated, before
	 * the next shard. Used by the adversarial merge-safety probe to inject an
	 * OPTIMIZE TABLE ... FINAL between shard exports, forcing a physical layout
	 * change that STOP MERGES must block.
	 */
	readonly afterShardValidated?: (db: Chdb, signal: ArchiveSignal) => void
}

export interface WrittenShard {
	readonly name: string
	readonly path: string
	readonly rowCount: number
	/** Min event time over the reopened shard, as a UTC epoch-nanosecond decimal string. */
	readonly minEventTimeUnixNano: string
	/** Max event time over the reopened shard, as a UTC epoch-nanosecond decimal string. */
	readonly maxEventTimeUnixNano: string
	readonly sha256: string
	readonly bytes: number
	readonly columns: ReadonlyArray<string>
	/**
	 * Multiset complex-value digest over the reopened shard (fixed-memory
	 * accumulators over per-row position-bound hashes). Detects same-typed column swaps,
	 * cross-row value reassociation, and dup/drop that preserve count and time
	 * extrema. Algorithm recorded alongside it in the manifest.
	 */
	readonly complexDigest: string
}

/** The UTC hours [0..23] that partition a sealed day into primary slices. */
const HOURS_IN_DAY = Array.from({ length: 24 }, (_, hour) => hour)

const shardName = (hour: number, seq: number): string =>
	`${Str.padStart(2, "0")(hour.toString())}-${Str.padStart(4, "0")(seq.toString())}.parquet`

/**
 * Parse a JSONEachRow result into rows (newline-delimited objects, not a JSON
 * array — matching the checkpoint module's readJsonRows idiom).
 */
const readRows = (text: string): ReadonlyArray<Record<string, unknown>> =>
	Arr.map(
		Arr.filter(
			Arr.map(Str.split("\n")(text), (line) => Str.trim(line)),
			(line) => line.length > 0,
		),
		(line) => decodeJsonRecord(line),
	)

/** A JSONEachRow scalar cell as text (64-bit ints arrive quoted); anything else is "". */
const cellText = (value: unknown): string =>
	typeof value === "string"
		? value
		: typeof value === "number" || typeof value === "bigint"
			? String(value)
			: ""

const queryCount = (db: Pick<Chdb, "query">, sql: string): Effect.Effect<number, ArchiveError> =>
	queryRows(db, sql).pipe(
		Effect.flatMap((rows) => {
			const row = rows[0]
			if (row === undefined) return Effect.succeed(0)
			const value = row["count()"] ?? row.count
			const count = typeof value === "number" ? value : Number(value ?? 0)
			return !Number.isSafeInteger(count) || count < 0
				? refuse(`invalid count result: ${String(value)}`)
				: Effect.succeed(count)
		}),
	)

/**
 * Escape a filesystem path for safe embedding in a ClickHouse single-quoted
 * string literal. Escapes backslashes AND single quotes so neither can break
 * out of the literal or introduce escape sequences.
 */
const sqlLiteral = (path: string): string => Str.replace(/'/g, "\\'")(Str.replace(/\\/g, "\\\\")(path))

/**
 * Refuse operator-controlled archive paths containing single quotes or
 * backslashes before export (M-1). The constraint is surfaced visibly rather
 * than silently escaped.
 */
const assertSafePath = (path: string): Effect.Effect<void, ArchiveError> => {
	if (/'/.test(path)) return refuse(`archive path must not contain a single quote: ${path}`)
	if (/\\/.test(path)) return refuse(`archive path must not contain a backslash: ${path}`)
	return Effect.void
}

/** The fixed UTC date + hour predicate appended to every source/export query. */
const hourPredicate = (signal: ArchiveSignal, rangeDate: string, hour: number): string =>
	`toDate(${signal.eventTimeColumn}, 'UTC') = '${rangeDate}' AND toHour(${signal.eventTimeColumn}, 'UTC') = ${hour}`

/** A source column's name and type, captured before export for round-trip comparison. */
export interface SourceColumn {
	readonly name: string
	readonly type: string
}

/**
 * Capture the source table's schema (name + type) via DESCRIBE. The Parquet
 * shard's reopened schema is compared against this to prove the schema
 * round-tripped — not just that it has "some" columns.
 */
export const captureSourceSchema = (
	db: Pick<Chdb, "query">,
	signal: ArchiveSignal,
): Effect.Effect<ReadonlyArray<SourceColumn>, ArchiveError> =>
	queryRows(db, `DESCRIBE ${signal.name} FORMAT JSONEachRow`).pipe(
		Effect.flatMap((rows) => {
			const cols = Arr.map(rows, (r) => ({ name: String(r.name), type: String(r.type) }))
			return cols.length === 0
				? refuse(`source table ${signal.name} has no columns`)
				: Effect.succeed(cols)
		}),
	)

/**
 * Tokenize a ClickHouse type string into a head token and balanced parenthesized
 * inner arguments, e.g. `Array(Map(String, String))` → { head: "Array", inner:
 * "Map(String, String)" }. Returns null for a leaf type with no parentheses.
 */
const splitType = (type: string): { head: string; inner: string } | null => {
	const found = Str.indexOf("(")(type)
	if (Option.isNone(found)) return null
	const open = found.value
	const head = Str.trim(Str.slice(0, open)(type))
	if (!Str.endsWith(")")(type)) return null
	const inner = Str.slice(open + 1, -1)(type)
	return { head, inner }
}

/**
 * Split a comma-separated argument list at top-level commas (ignoring commas
 * inside nested parentheses), so `Map(K, V)` arg lists and `Tuple` args parse.
 */
const splitArgs = (inner: string): string[] => {
	const args: string[] = []
	let depth = 0
	let start = 0
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i]
		if (ch === "(") depth++
		else if (ch === ")") depth--
		else if (ch === "," && depth === 0) {
			args.push(Str.trim(Str.slice(start, i)(inner)))
			start = i + 1
		}
	}
	const last = Str.trim(Str.slice(start)(inner))
	if (last.length > 0) args.push(last)
	return args
}

/**
 * Normalize a ClickHouse type the way chDB's Parquet writer does, per the
 * measured round-trip:
 *   LowCardinality(T)              → normalize(T)
 *   DateTime                       → DateTime64(3, 'UTC')
 *   DateTime64(N)                  → DateTime64(N, 'UTC')
 *   Map(K, V)                      → Map(normalize(K), normalize(V))
 *   Array(T)                       → Array(normalize(T))
 *   Nullable(T)                    → Nullable(normalize(T))
 *   leaf (String, UInt*, Int*, Float*, Bool, …) → unchanged
 *
 * Only these transforms are applied; everything else compares exactly. This is
 * what makes parameterized types survive the comparison (Array(UInt64) stays
 * Array(UInt64)) while the lossy round-3 collapse (head token only) is fixed.
 */
export const normalizeType = (type: string): string => {
	const t = Str.trim(type)
	const split = splitType(t)
	if (!split) {
		// Leaf types with no parameters. DateTime widens; DateTime64(N) gains UTC.
		// DateTime64 already parameterized is handled in the recursive branch below.
		if (/^DateTime$/.test(t)) return "DateTime64(3, 'UTC')"
		return t
	}
	const { head, inner } = split
	if (/^LowCardinality$/i.test(head)) {
		// LowCardinality has exactly one argument; unwrap and recurse.
		return normalizeType(inner)
	}
	if (/^DateTime64$/i.test(head)) {
		// Source DateTime64(9) → Parquet DateTime64(9, 'UTC'). The first arg is the
		// precision; add the UTC timezone. (If a timezone is already present we
		// normalize it to 'UTC' to match the measured output.)
		const args = splitArgs(inner)
		const precision = args[0] ?? "9"
		return `DateTime64(${precision}, 'UTC')`
	}
	if (/^Map$/i.test(head)) {
		const args = splitArgs(inner)
		return `Map(${Arr.join(Arr.map(args, normalizeType), ", ")})`
	}
	if (/^Array$/i.test(head)) {
		return `Array(${normalizeType(inner)})`
	}
	if (/^Nullable$/i.test(head)) {
		return `Nullable(${normalizeType(inner)})`
	}
	// Any other parameterized type (e.g. Decimal, FixedString, Enum): keep its
	// head + raw inner so an unexpected type fails closed rather than collapsing.
	return `${head}(${inner})`
}

/**
 * Build the per-row position-bound hash argument list for the multiset digest:
 * for each column (in order), two arguments — its column INDEX and a NULL-SAFE
 * value form. `cityHash64` of a tuple is ORDER-SENSITIVE (measured: `cityHash64
 * (a,b)` ≠ `cityHash64(b,a)`), so binding index+value to position means a
 * same-typed column exchange changes the row hash.
 *
 * NULL SAFETY (the round-5 repair): chDB's `cityHash64` returns NULL if ANY
 * argument is NULL. Passing a bare nullable column therefore collapses the
 * ENTIRE per-row hash to NULL — a row with NULL `Min`/`Max` (histogram tables)
 * loses value sensitivity for ALL its other columns (verified: two datasets with
 * NULL Min/Max but different Count/Sum produced the identical digest). So a bare
 * value is NEVER passed: each column contributes `columnIndex, isNull(c),
 * if(isNull(c), '', toString(norm(c)))`. The EXPLICIT `isNull(c)` flag is the
 * binding for NULL-ness — a sentinel alone is insufficient because a real
 * Nullable(String) value could equal the sentinel string (verified collision:
 * NULL vs '\x00NULL' produced the same digest). The `if` value is then '' for
 * NULLs (a constant, since the flag already distinguishes NULL) or the
 * normalized value; `cityHash64` is order-sensitive, so flag+value+index bind
 * position, NULL-ness, and value distinctly.
 *
 * TIME NORMALIZATION (round-4 finding): `toString(DateTime)` and `toString
 * (DateTime64(N))` render in the session timezone on the source but UTC on the
 * Parquet side, so a string hash diverges source↔Parquet. Time columns are
 * normalized to a NUMERIC epoch (tz-stable, matches on both sides): bare
 * DateTime → `toUnixTimestamp(c, 'UTC')`; DateTime64(N) →
 * `toUnixTimestamp64Nano(toDateTime64(c, 9))`. All other types (String, UInt*,
 * Map, Array, nested) hash identically via toString (measured: source↔Parquet
 * match for traces/maps/arrays/Array(Map) and logs/bare-DateTime).
 *
 * Returns e.g. `0, isNull(OrgId), if(isNull(OrgId), '', toString(OrgId)), 1, isNull(TimestampTime), if(isNull(TimestampTime), '', toString(toUnixTimestamp(TimestampTime, 'UTC'))), ...`.
 */
const perRowHashArgs = (sourceSchema: ReadonlyArray<SourceColumn>): string =>
	Arr.join(
		Arr.map(sourceSchema, (c, i) => {
			const t = Str.trim(c.type)
			// Normalize TIME-bearing columns to a NUMERIC epoch so toString() of the
			// value matches source↔Parquet (a raw time-type's toString renders in the
			// session timezone on source but UTC on the Parquet side — measured). Bare
			// DateTime/DateTime64 collapse to a scalar epoch; Array(DateTime*) map each
			// element to an epoch. Non-time types hash identically via toString.
			//   DateTime          -> toUnixTimestamp(c, 'UTC')
			//   DateTime64(N)     -> toUnixTimestamp64Nano(toDateTime64(c, 9))
			//   Array(DateTime)   -> arrayMap(x -> toUnixTimestamp(x, 'UTC'), c)
			//   Array(DateTime64) -> arrayMap(x -> toUnixTimestamp64Nano(toDateTime64(x, 9)), c)
			const norm = normalizeValueForHash(c.name, t)
			// Explicit isNull(c) flag is the binding for NULL-ness (a sentinel alone
			// could collide with a real Nullable(String) value — verified). The
			// value is '' when NULL (constant; the flag already distinguishes it).
			return `${i}, isNull(${c.name}), if(isNull(${c.name}), '', toString(${norm}))`
		}),
		", ",
	)

/** Normalize a column value to a timezone-stable form for the digest hash. */
const normalizeValueForHash = (name: string, type: string): string => {
	const t = Str.trim(type)
	if (t === "DateTime") return `toUnixTimestamp(${name}, 'UTC')`
	if (Str.startsWith("DateTime64(")(t)) return `toUnixTimestamp64Nano(toDateTime64(${name}, 9))`
	if (t === "Array(DateTime)") return `arrayMap(x -> toUnixTimestamp(x, 'UTC'), ${name})`
	if (Str.startsWith("Array(DateTime64(")(t))
		return `arrayMap(x -> toUnixTimestamp64Nano(toDateTime64(x, 9)), ${name})`
	return name
}

/**
 * A fixed-memory multiset digest of a slice. Four independent commutative
 * accumulators over position-bound row hashes make it order-independent while
 * retaining row identity and multiplicity. Unlike the former sorted
 * `groupArray`, memory usage does not grow with the number of rows. It detects:
 *   - a same-typed column swap (each affected row's hash changes),
 *   - cross-row value reassociation (a row's hash changes),
 *   - duplicate-one/drop-another (the multiset of row hashes changes),
 * all of which preserve count and time extrema and defeated the round-4
 * commutative per-column sum.
 *
 * `sliceFrom` is the FROM clause (e.g. `traces` or `file('p', Parquet)`, with a
 * WHERE predicate already applied where needed). The aggregation runs inside
 * chDB; no rows are materialized in JavaScript.
 */
export const multisetDigestSql = (sourceSchema: ReadonlyArray<SourceColumn>, sliceFrom: string): string => {
	const args = perRowHashArgs(sourceSchema)
	return `SELECT concat(toString(count()), ':', toString(sumWithOverflow(h)), ':', toString(groupBitXor(h)), ':', toString(sumWithOverflow(cityHash64(h)))) AS d FROM (SELECT cityHash64(${args}) AS h FROM ${sliceFrom})`
}

/** Compute the canonical order-independent digest used by archive validation. */
export const computeMultisetDigest = (
	db: Pick<Chdb, "query">,
	sourceSchema: ReadonlyArray<SourceColumn>,
	sliceFrom: string,
): Effect.Effect<string, ArchiveError> =>
	queryRows(db, multisetDigestSql(sourceSchema, sliceFrom)).pipe(
		Effect.flatMap((rows) => {
			const digest = rows[0]?.d
			return typeof digest !== "string" || !/^\d+:\d+:\d+:\d+$/.test(digest)
				? refuse(`invalid multiset digest result: ${String(digest)}`)
				: Effect.succeed(digest)
		}),
	)

/**
 * Compare a reopened Parquet shard's schema against the captured source schema.
 * Source types are normalized to their Parquet-round-trip form, then compared
 * exactly — so parameterized inner types survive (Array(UInt64) ≠ Array(String))
 * while the measured lossless transforms (LowCardinality unwrap, DateTime widen,
 * timezone add) are tolerated. Exact column name, count, and order are enforced.
 */
export const compareSchema = (
	source: ReadonlyArray<SourceColumn>,
	parquetRows: ReadonlyArray<Record<string, unknown>>,
	shardPath: string,
): Effect.Effect<ReadonlyArray<string>, ArchiveError> => {
	const parquetCols = Arr.map(parquetRows, (r) => ({ name: String(r.name), type: String(r.type) }))
	if (parquetCols.length === 0) {
		return refuse(`archive shard validation failed: ${shardPath} reopened with no columns (schema lost)`)
	}
	// Enforce exact column set and order: every source column must have a
	// positionally-matching Parquet column with an exactly-equal normalized type,
	// and no extra Parquet columns may exist (a drift that adds/drops/reorders
	// columns fails closed).
	if (parquetCols.length !== source.length) {
		return refuse(
			`archive shard validation failed: ${shardPath} column count mismatch: source ${source.length}, Parquet ${parquetCols.length}`,
		)
	}
	return Effect.forEach(
		Arr.zip(source, parquetCols),
		([src, par], i) => {
			if (src.name !== par.name) {
				return refuse(
					`archive shard validation failed: ${shardPath} column ${i} name mismatch: source ${src.name}, Parquet ${par.name}`,
				)
			}
			const srcNorm = normalizeType(src.type)
			const parNorm = normalizeType(par.type)
			if (srcNorm !== parNorm) {
				return refuse(
					`archive shard validation failed: ${shardPath} column ${src.name} type mismatch: source ${src.type} (→${srcNorm}), Parquet ${par.type} (→${parNorm})`,
				)
			}
			return Effect.void
		},
		{ discard: true },
	).pipe(Effect.as(Arr.map(parquetCols, (c) => c.name)))
}

/**
 * The physical slice a shard covers: one part, a half-open `_part_offset` range,
 * and the UTC date/hour predicate. The export query and the source re-query use
 * the IDENTICAL predicate, so the shard's rows and the source slice match.
 */
export interface PartRange {
	readonly part: string
	readonly offsetLo: number
	readonly offsetHiExclusive: number
}

/** Build the exact WHERE predicate for a physical slice (no ORDER BY). */
const slicePredicate = (signal: ArchiveSignal, rangeDate: string, hour: number, range: PartRange): string =>
	`${hourPredicate(signal, rangeDate, hour)} ` +
	`AND _part = '${sqlLiteral(range.part)}' ` +
	`AND _part_offset >= ${range.offsetLo} AND _part_offset < ${range.offsetHiExclusive}`

/**
 * Reopen a written shard and validate it against the source slice it came from.
 * Fails closed on any mismatch. Time evidence is read back as UTC epoch
 * nanoseconds (H-E), independent of the host timezone.
 */
const validateShard = (
	db: Chdb,
	shardPath: string,
	signal: ArchiveSignal,
	rangeDate: string,
	hour: number,
	sourceSchema: ReadonlyArray<SourceColumn>,
	range: PartRange,
): Effect.Effect<
	{
		rowCount: number
		minEventTimeUnixNano: string
		maxEventTimeUnixNano: string
		columns: ReadonlyArray<string>
		complexDigest: string
	},
	ArchiveError
> =>
	Effect.gen(function* () {
		const lit = sqlLiteral(shardPath)
		const pred = slicePredicate(signal, rangeDate, hour, range)
		// H-1: reopen; a garbage file fails here.
		const rowCount = yield* queryCount(db, `SELECT count() FROM file('${lit}', Parquet)`)
		if (rowCount === 0) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} reopened with 0 rows (empty or corrupt Parquet)`,
			)
		}
		// UTC date + hour containment over the reopened shard.
		const dateRow = (yield* queryRows(
			db,
			`SELECT min(toDate(${signal.eventTimeColumn}, 'UTC')) AS dmn, max(toDate(${signal.eventTimeColumn}, 'UTC')) AS dmx, ` +
				`min(toHour(${signal.eventTimeColumn}, 'UTC')) AS hmn, max(toHour(${signal.eventTimeColumn}, 'UTC')) AS hmx ` +
				`FROM file('${lit}', Parquet)`,
		))[0]
		if (cellText(dateRow?.dmn) !== rangeDate || cellText(dateRow?.dmx) !== rangeDate) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} contains rows outside date ${rangeDate}`,
			)
		}
		if (Number(dateRow?.hmn ?? -1) !== hour || Number(dateRow?.hmx ?? -1) !== hour) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} contains rows outside hour ${hour}`,
			)
		}
		// H-A: schema compare.
		const parquetSchemaRows = yield* queryRows(db, `DESCRIBE file('${lit}', Parquet) FORMAT JSONEachRow`)
		const columns = yield* compareSchema(sourceSchema, parquetSchemaRows, shardPath)
		// H-B: source-slice count == reopened shard count.
		const sourceCount = yield* queryCount(db, `SELECT count() FROM ${signal.name} WHERE ${pred}`)
		if (sourceCount !== rowCount) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} source slice has ${sourceCount} rows but Parquet has ${rowCount}`,
			)
		}
		// H-D: multiset complex-value digest. Source slice and reopened Parquet must
		// produce the identical multiset digest. Detects column swaps, row-value
		// reassociation, and dup/drop that preserve count and time extrema.
		const srcDigest = cellText(
			(yield* queryRows(db, multisetDigestSql(sourceSchema, `${signal.name} WHERE ${pred}`)))[0]?.d,
		)
		const parDigest = cellText(
			(yield* queryRows(db, multisetDigestSql(sourceSchema, `file('${lit}', Parquet)`)))[0]?.d,
		)
		if (srcDigest.length === 0 || parDigest.length === 0) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} complex-value digest is empty (src=${srcDigest}, par=${parDigest}); NULL handling regression`,
			)
		}
		if (srcDigest !== parDigest) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} complex-value digest mismatch: source ${srcDigest} != Parquet ${parDigest}`,
			)
		}
		// H-E: explicit source-vs-Parquet event-time min/max in epoch NANOSECONDS.
		// toUnixTimestamp64Nano rejects bare DateTime (code 43), so wrap to
		// DateTime64(col, 9) first (measured). Comparing nanos is timezone-independent.
		const nanoCol = `toUnixTimestamp64Nano(toDateTime64(${signal.eventTimeColumn}, 9))`
		const srcBounds = (yield* queryRows(
			db,
			`SELECT min(${nanoCol}) AS mn, max(${nanoCol}) AS mx FROM ${signal.name} WHERE ${pred}`,
		))[0]
		const parBounds = (yield* queryRows(
			db,
			`SELECT min(${nanoCol}) AS mn, max(${nanoCol}) AS mx FROM file('${lit}', Parquet)`,
		))[0]
		const srcMin = cellText(srcBounds?.mn)
		const srcMax = cellText(srcBounds?.mx)
		const parMin = cellText(parBounds?.mn)
		const parMax = cellText(parBounds?.mx)
		if (srcMin !== parMin || srcMax !== parMax) {
			return yield* refuse(
				`archive shard validation failed: ${shardPath} event-time bounds mismatch: source [${srcMin}, ${srcMax}] != Parquet [${parMin}, ${parMax}] (nanos)`,
			)
		}
		return {
			rowCount,
			minEventTimeUnixNano: parMin,
			maxEventTimeUnixNano: parMax,
			columns,
			complexDigest: parDigest,
		}
	})

/**
 * Read a shard's ACTUAL total uncompressed size from its Parquet metadata
 * (H-C). The plan's bound is on estimated uncompressed bytes, not compressed
 * on-disk size; compression can keep a 1 GiB-uncompressed shard under a 256 MiB
 * compressed ceiling, so the on-disk stat is insufficient. This is AUTHORITATIVE
 * measurement, not a sample-based estimate — the caller refines by bisecting the
 * physical range if this exceeds maxShardBytes.
 *
 * Returns { uncompressed, onDiskBytes }. Does NOT fail on overflow; the caller
 * decides whether to refine or (for a single-row range) fail distinctly.
 */
export const measureShardBytes = (
	db: Chdb,
	shardPath: string,
): Effect.Effect<{ uncompressed: number; onDiskBytes: number }, ArchiveError> => {
	const lit = sqlLiteral(shardPath)
	// ClickHouse's real interface is `file('<path>', ParquetMetadata)` exposing
	// `total_uncompressed_size` — NOT DuckDB's `parquet_metadata()` function
	// (which does not exist in bundled chDB).
	return queryRows(
		db,
		`SELECT total_uncompressed_size AS uncompressed FROM file('${lit}', ParquetMetadata)`,
	).pipe(
		Effect.flatMap((rows) =>
			io(() => ({
				uncompressed: Number(rows[0]?.uncompressed ?? 0),
				onDiskBytes: statSync(shardPath).size,
			})),
		),
	)
}

/**
 * A planned shard: one part, a half-open `_part_offset` range, and the UTC
 * date/hour. The export and source-validation use the identical predicate (no
 * ORDER BY). The byte bound is enforced authoritatively in the export loop by
 * measuring each candidate and bisecting if it overflows.
 */
export interface ShardPlan {
	readonly hour: number
	readonly range: PartRange
	/** Matching source rows in this slice (from the actual predicate count). */
	readonly matchingRows: number
}

/** Count the source rows for one UTC hour of a sealed date. */
export const countHourRows = (
	db: Chdb,
	signal: ArchiveSignal,
	rangeDate: string,
	hour: number,
): Effect.Effect<number, ArchiveError> =>
	queryCount(db, `SELECT count() FROM ${signal.name} WHERE ${hourPredicate(signal, rangeDate, hour)}`)

/**
 * Enumerate the active MergeTree parts for one UTC hour, each with its physical
 * `_part_offset` [min, max] domain and the count of rows in that domain that
 * ALSO match the UTC date/hour predicate. Re-derived per restored snapshot under
 * SYSTEM STOP MERGES, so it is a stable snapshot of the physical layout.
 *
 * A part's offset domain is its min..max `_part_offset` (inclusive); rows in
 * that domain whose event time is OUTSIDE the sealed hour are offset holes,
 * excluded later by the predicate. We do NOT assume the matching rows are
 * contiguous within the domain.
 */
export interface PartDomain {
	readonly part: string
	readonly offsetMin: number
	readonly offsetMax: number
	readonly matchingRows: number
}
export const enumeratePartsForHour = (
	db: Chdb,
	signal: ArchiveSignal,
	rangeDate: string,
	hour: number,
): Effect.Effect<ReadonlyArray<PartDomain>, ArchiveError> => {
	const pred = hourPredicate(signal, rangeDate, hour)
	// Per-part offset domain over the WHOLE part (min/max _part_offset), plus the
	// count of rows in that part that match the hour predicate. We page the
	// physical offset domain and let the hour predicate filter holes.
	return queryRows(
		db,
		`SELECT _part AS part, min(_part_offset) AS lo, max(_part_offset) AS hi, ` +
			`countIf(${pred}) AS matching ` +
			`FROM ${signal.name} GROUP BY _part ` +
			`HAVING matching > 0 ORDER BY _part`,
	).pipe(
		Effect.map((rows) =>
			Arr.map(rows, (r) => ({
				part: String(r.part),
				offsetMin: Number(r.lo),
				offsetMax: Number(r.hi),
				matchingRows: Number(r.matching),
			})),
		),
	)
}

/**
 * Build the shard plan for one hour: for each active part, split its physical
 * `_part_offset` domain [offsetMin, offsetMax] into half-open ranges of width at
 * most `maxShardRows`. `expectedRows` is the COUNT of matching rows (from the
 * hour predicate), used only as an upper bound sanity check; the actual matching
 * count per range is recounted during export. A conservative byte-aware sizing
 * halves the row width when the part's average bytes/row (matchingRows over the
 * domain) suggests the byte bound would be exceeded — this only picks the
 * INITIAL range size; authoritative measurement refines afterward.
 */
export const planHourShards = (
	hour: number,
	parts: ReadonlyArray<PartDomain>,
	settings: ExportSettings,
): ShardPlan[] => {
	const rowsPerShard = Math.max(1, settings.maxShardRows)
	return Arr.flatMap(parts, (p) =>
		Arr.makeBy(Math.max(0, Math.ceil((p.offsetMax - p.offsetMin + 1) / rowsPerShard)), (i) => {
			const lo = p.offsetMin + i * rowsPerShard
			return {
				hour,
				range: {
					part: p.part,
					offsetLo: lo,
					offsetHiExclusive: Math.min(lo + rowsPerShard, p.offsetMax + 1),
				},
				matchingRows: p.matchingRows,
			}
		}),
	)
}

/**
 * Export one signal for a sealed UTC day as bounded Parquet shards under
 * `shardsDir`. Flow:
 *
 * 1. SYSTEM STOP MERGES freezes the part layout. Merges restart
 *    after any later failure (schema capture,
 *    planning, write, validation, callback) always restarts merges.
 * 2. For each UTC hour with rows: enumerate the active parts and split each
 *    part's `_part_offset` domain into half-open ranges of width ≤ maxShardRows.
 * 3. Export each range with the identical predicate (NO ORDER BY; D-016) to a
 *    uniquely owned candidate file; measure its actual uncompressed size.
 * 4. AUTHORITATIVE byte refinement: if a candidate exceeds maxShardBytes,
 *    recursively bisect the physical range and re-export each half, skipping
 *    empty halves, until every accepted shard meets both bounds. The only
 *    impassable case is a single matching row whose size alone exceeds
 *    maxShardBytes — failed distinctly.
 * 5. Validate each accepted shard (reopen, schema, source count, multiset
 *    digest, nanosecond bounds) and assign its final sequential name.
 * 6. After all shards for the hour, re-count and verify the hour total is
 *    unchanged (detects concurrent data loss/gain even though merges are frozen).
 */
export const exportSignalShards = (
	db: Chdb,
	signal: ArchiveSignal,
	rangeDate: string,
	shardsDir: string,
	settings: ExportSettings,
): Effect.Effect<WrittenShard[], ArchiveError> =>
	Effect.gen(function* () {
		yield* assertSafePath(shardsDir)
		yield* io(() => db.exec(`SYSTEM STOP MERGES ${signal.name}`))
		// Everything after a successful stop runs before START MERGES, success or
		// not; a START MERGES failure wins, as it did from a finally block.
		const outcome = yield* Effect.exit(
			Effect.gen(function* () {
				const sourceSchema = yield* captureSourceSchema(db, signal)
				// Build the full-day shard plan: every UTC hour with rows, every active
				// part, split into half-open ranges of width <= maxShardRows.
				const hours = yield* Effect.forEach(HOURS_IN_DAY, (hour) =>
					countHourRows(db, signal, rangeDate, hour).pipe(
						Effect.flatMap((hourRows) =>
							hourRows === 0
								? Effect.succeedNone
								: enumeratePartsForHour(db, signal, rangeDate, hour).pipe(
										Effect.map((parts) =>
											Option.some({
												hour,
												hourRows,
												plans: planHourShards(hour, parts, settings),
											}),
										),
									),
						),
					),
				).pipe(Effect.map(Arr.getSomes))
				const plansByHour = new Map(Arr.map(hours, (entry) => [entry.hour, entry.plans] as const))
				const shards = yield* exportShardPlans(
					db,
					signal,
					rangeDate,
					shardsDir,
					settings,
					sourceSchema,
					plansByHour,
				)
				// Per-hour re-count over the WHOLE hour: detects concurrent data loss/gain
				// even though merges are frozen.
				yield* Effect.forEach(
					hours,
					({ hour, hourRows: preExportRows }) =>
						countHourRows(db, signal, rangeDate, hour).pipe(
							Effect.flatMap((liveTotal) =>
								liveTotal !== preExportRows
									? refuse(
											`archive export hour ${hour} row count changed from ${preExportRows} to ${liveTotal} during export; aborting`,
										)
									: Effect.void,
							),
						),
					{ discard: true },
				)
				return shards
			}),
		)
		// Always restart merges, even on failure, so the scratch store is clean.
		yield* io(() => db.exec(`SYSTEM START MERGES ${signal.name}`))
		return yield* outcome
	}).pipe(Effect.uninterruptible)

/**
 * The write→measure→refine→validate→name pipeline over a pre-built per-hour
 * shard plan ({@link exportSignalShards} builds the full-day plan), applying
 * `maxShardRows`/`maxShardBytes` bisection and reopen validation
 * (count/schema/digest/UTC-time).
 *
 * `plansByHour` maps each UTC hour to its ordered shard plans. A per-hour
 * sequential counter names that hour's shards `HH-NNNN.parquet`. The caller
 * must have already issued `SYSTEM STOP MERGES` and captured `sourceSchema`.
 */
const fsyncPath = (path: string): Effect.Effect<void, ArchiveError> =>
	Effect.acquireUseRelease(
		io(() => openSync(path, constants.O_RDONLY)),
		(fd) => io(() => fsyncSync(fd)),
		(fd) => Effect.sync(() => closeSync(fd)),
	)

const exportShardPlans = (
	db: Chdb,
	signal: ArchiveSignal,
	rangeDate: string,
	shardsDir: string,
	settings: ExportSettings,
	sourceSchema: ReadonlyArray<SourceColumn>,
	plansByHour: ReadonlyMap<number, ReadonlyArray<ShardPlan>>,
): Effect.Effect<WrittenShard[], ArchiveError> =>
	Effect.suspend(() => {
		const shards: WrittenShard[] = []
		/** Owned candidate files created during byte refinement, cleaned up afterwards. */
		const candidates: string[] = []
		// A monotonic counter for owned candidate file names, so bisect recursion
		// never collides. Final sequential shard names are assigned only after a
		// candidate passes all validation.
		let candidateSeq = 0
		// Recursively export a physical range, refining by bisection when the byte
		// bound is exceeded. Accepts validated shards into `shards` with their final
		// HH-NNNN name; fails on the single-row-oversize impossibility.
		const exportRange = (
			hour: number,
			range: PartRange,
			finalSeq: () => number,
		): Effect.Effect<void, ArchiveError> =>
			Effect.gen(function* () {
				const pred = slicePredicate(signal, rangeDate, hour, range)
				const matching = yield* queryCount(db, `SELECT count() FROM ${signal.name} WHERE ${pred}`)
				if (matching === 0) return // empty half (no matching rows in this range) — skip
				const width = range.offsetHiExclusive - range.offsetLo
				const candidate = join(shardsDir, `.candidate-${candidateSeq++}.parquet`)
				candidates.push(candidate)
				yield* io(() => rmSync(candidate, { force: true })) // INTO OUTFILE refuses to overwrite
				yield* assertSafePath(candidate)
				yield* io(() =>
					db.query(
						`SELECT * FROM ${signal.name} WHERE ${pred} ` +
							`INTO OUTFILE '${sqlLiteral(candidate)}' FORMAT Parquet ` +
							`SETTINGS max_threads = ${settings.writerThreads}, ` +
							`output_format_parquet_row_group_size = ${settings.rowGroupRows}`,
						"Null",
					),
				)
				const { uncompressed, onDiskBytes } = yield* measureShardBytes(db, candidate)
				if (uncompressed > settings.maxShardBytes) {
					// Refine: remove the proven-owned candidate, bisect the physical range.
					yield* io(() => rmSync(candidate))
					if (width <= 1 || matching === 1) {
						// A single matching row whose size alone exceeds the bound: the one
						// genuinely impossible case. Fail distinctly.
						return yield* refuse(
							`archive single row exceeds maxShardBytes uncompressed (${uncompressed} > ${settings.maxShardBytes}) ` +
								`in ${signal.name} hour ${hour} part ${range.part} offset ${range.offsetLo}; ` +
								`raise maxShardBytes`,
						)
					}
					const mid = range.offsetLo + Math.floor(width / 2)
					yield* exportRange(
						hour,
						{ part: range.part, offsetLo: range.offsetLo, offsetHiExclusive: mid },
						finalSeq,
					)
					yield* exportRange(
						hour,
						{ part: range.part, offsetLo: mid, offsetHiExclusive: range.offsetHiExclusive },
						finalSeq,
					)
					return
				}
				// Candidate passes the byte bound: validate it, then assign its final
				// name. validateShard reopens and checks schema/count/digest/nanos.
				const validated = yield* validateShard(
					db,
					candidate,
					signal,
					rangeDate,
					hour,
					sourceSchema,
					range,
				)
				const name = shardName(hour, finalSeq())
				const finalPath = join(shardsDir, name)
				yield* assertSafePath(finalPath)
				if (existsSync(finalPath))
					return yield* refuse(`archive shard already exists; refusing to overwrite: ${finalPath}`)
				// Promote the candidate to its final name (rename is atomic on same fs).
				yield* io(() => renameSync(candidate, finalPath))
				candidates[candidates.length - 1] = finalPath
				const sha256 = yield* io(() => sha256FileSync(finalPath))
				shards.push({
					name,
					path: finalPath,
					rowCount: validated.rowCount,
					minEventTimeUnixNano: validated.minEventTimeUnixNano,
					maxEventTimeUnixNano: validated.maxEventTimeUnixNano,
					sha256,
					bytes: onDiskBytes,
					columns: validated.columns,
					complexDigest: validated.complexDigest,
				})
				// The crash seam below is authoritative only after this individual
				// shard and its directory entry are durable. syncTree after the whole
				// export is still retained as the aggregate durability barrier.
				yield* fsyncPath(finalPath)
				yield* fsyncPath(shardsDir)
				yield* io(() => settings.afterShardValidated?.(db, signal))
			})
		// Remove any candidate files that were not promoted (e.g. after a failure
		// during refinement). Promoted shards were renamed and their entries updated
		// to the final HH-NNNN.parquet path; unpromoted candidates keep the
		// `.candidate-N.parquet` name and must not survive a failure.
		const removeUnpromoted = Effect.forEach(
			candidates,
			(c) =>
				existsSync(c) && Str.startsWith(".candidate-")(basename(c))
					? io(() => rmSync(c)).pipe(Effect.ignore) // best-effort cleanup
					: Effect.void,
			{ discard: true },
		)
		return assertSafePath(shardsDir).pipe(
			Effect.andThen(
				Effect.forEach(
					plansByHour,
					([, plans]) => {
						let seq = 0
						const nextSeq = () => seq++
						return Effect.forEach(plans, (plan) => exportRange(plan.hour, plan.range, nextSeq), {
							discard: true,
						})
					},
					{ discard: true },
				),
			),
			Effect.as(shards),
			Effect.ensuring(Effect.suspend(() => removeUnpromoted)),
		)
	})

// Edge for archive modules not yet on Effect; removed as each one moves over.
export const exportSignalShardsOrThrow = (...args: Parameters<typeof exportSignalShards>): WrittenShard[] =>
	Effect.runSync(exportSignalShards(...args))
export const captureSourceSchemaOrThrow = (
	...args: Parameters<typeof captureSourceSchema>
): ReadonlyArray<SourceColumn> => Effect.runSync(captureSourceSchema(...args))
export const computeMultisetDigestOrThrow = (...args: Parameters<typeof computeMultisetDigest>): string =>
	Effect.runSync(computeMultisetDigest(...args))
