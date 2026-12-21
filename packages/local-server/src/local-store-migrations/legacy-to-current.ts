// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
import { createHash } from "node:crypto"
import { quoteClickHouseString } from "@maple/domain/clickhouse"
import {
	Number as Num,
	DateTime as DT,
	Effect,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
	Struct,
} from "effect"
import { decodeJsonEachRow, decodeJsonObjectRows } from "../chdb-rows"
import { LEGACY_LOCAL_SCHEMA } from "../schema-identity"
import { localSchemaIdentity, localSchemaSnapshot } from "../local-schema-history"
import { assertPhysicalSchema } from "../schema-physical"
import { strictDecoder, UnsignedDecimal } from "./journal-codecs"
import type { LocalSchemaColumn } from "../schema-manifest"
import type {
	LocalStoreMigrationModule,
	MigrationModuleContext,
	MigrationOperation,
	StateDispositionEntry,
} from "../local-store-migration-module"
import { encodeJson } from "../json"
import {
	asMigrationError,
	LocalMigrationStepError,
	migrationFailed,
	type LocalStoreMigrationFailedError,
	type MigrationError,
} from "./errors"

// Batch bounds keep memory bounded and the journal resumable. Consecutive
// same-side queries share one cached connection, but each batch still
// alternates a source SELECT with a target INSERT, and chDB allows one
// connection per process — so every batch pays one full store reopen per
// side, and bounds this size dominate real-store migration time.
export const LEGACY_RAW_TABLES = [
	{
		name: "logs",
		timeColumn: "TimestampTime",
		retentionDays: 30,
		batchRows: 2000,
		batchBytes: Num.multiply(Num.multiply(4, 1024), 1024),
	},
	{
		name: "traces",
		timeColumn: "Timestamp",
		retentionDays: 30,
		batchRows: 2000,
		batchBytes: Num.multiply(Num.multiply(4, 1024), 1024),
	},
	{
		name: "metrics_sum",
		timeColumn: "TimeUnix",
		retentionDays: 90,
		batchRows: 4000,
		batchBytes: Num.multiply(Num.multiply(4, 1024), 1024),
	},
	{
		name: "metrics_gauge",
		timeColumn: "TimeUnix",
		retentionDays: 90,
		batchRows: 4000,
		batchBytes: Num.multiply(Num.multiply(4, 1024), 1024),
	},
	{
		name: "metrics_histogram",
		timeColumn: "TimeUnix",
		retentionDays: 90,
		batchRows: 2000,
		batchBytes: Num.multiply(Num.multiply(4, 1024), 1024),
	},
	{
		name: "metrics_exponential_histogram",
		timeColumn: "TimeUnix",
		retentionDays: 90,
		batchRows: 2000,
		batchBytes: Num.multiply(Num.multiply(4, 1024), 1024),
	},
] as const

type LegacyRawTable = (typeof LEGACY_RAW_TABLES)[number]

const RAW_TABLE_NAMES = new Set<string>(Arr.map(LEGACY_RAW_TABLES, (table) => table.name))
const OPERATIONAL_TABLE_NAMES = new Set([
	"alert_checks",
	"session_events",
	"session_replay_events",
	"session_replays",
])

export interface TableInventory {
	readonly table: string
	readonly rowCount: string
	readonly retentionStartAt: string
	readonly minTime: string | null
	readonly maxTime: string | null
	readonly hashSum: string
	readonly hashXor: string
}

export interface CopyProgress {
	readonly rows: number
	readonly bytes: number
	readonly lastTimestamp: string | null
	readonly lastHash: string | null
	readonly lastTieBreak: string | null
	/** Cumulative ordinal consumed within the final composite-key group. */
	readonly duplicateCount: number
	readonly duplicateGroupExhausted: boolean
}

export interface PendingBatch {
	readonly table: string
	readonly rowCount: number
	readonly byteLength: number
	readonly firstTimestamp: string | null
	readonly firstHash: string | null
	readonly firstTieBreak: string | null
	readonly lastTimestamp: string | null
	readonly lastHash: string | null
	readonly lastTieBreak: string | null
	readonly lastKeyCount: number
	readonly lastKeyExhausted: boolean
	readonly signature: string
}

export interface LegacyModuleState {
	readonly module: "local-0000-to-0001-raw-replay"
	readonly version: 1
}

export interface RawReplayProgress {
	readonly sourceInventory: Readonly<Record<string, TableInventory>>
	readonly copied: Readonly<Record<string, CopyProgress>>
	readonly pendingBatch?: PendingBatch
}

const emptyCopyProgress = (): CopyProgress => ({
	rows: 0,
	bytes: 0,
	lastTimestamp: null,
	lastHash: null,
	lastTieBreak: null,
	duplicateCount: 0,
	duplicateGroupExhausted: false,
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))
const NullableString = Schema.NullOr(Schema.String)
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * A ClickHouse UInt64 cursor, or `null` for "no cursor yet".
 *
 * Textual because a UInt64 does not survive a JS number, and pattern-checked
 * because these values are interpolated into the numeric SQL comparisons that
 * drive the resumable copy — anything that could change their meaning has to
 * fail here rather than there.
 */
const Uint64Cursor = Schema.NullOr(UnsignedDecimal)

/** Only tables this build knows how to replay. */
const RawTable = Schema.Literals([...RAW_TABLE_NAMES])

const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/i))

const TableInventorySchema = Schema.Struct({
	table: NonEmptyString,
	rowCount: NonEmptyString,
	retentionStartAt: NonEmptyString,
	minTime: NullableString,
	maxTime: NullableString,
	hashSum: NonEmptyString,
	hashXor: NonEmptyString,
})

const CopyProgressSchema = Schema.Struct({
	rows: NonNegativeInt,
	bytes: NonNegativeInt,
	lastTimestamp: NullableString,
	lastHash: Uint64Cursor,
	lastTieBreak: Uint64Cursor,
	/** Cumulative ordinal consumed within the final composite-key group. */
	duplicateCount: NonNegativeInt,
	duplicateGroupExhausted: Schema.Boolean,
})

const PendingBatchSchema = Schema.Struct({
	table: RawTable,
	// Positive, not merely non-negative: an empty batch would commit nothing
	// while advancing the cursor past the rows it claims to cover.
	rowCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
	byteLength: NonNegativeInt,
	firstTimestamp: NullableString,
	firstHash: Uint64Cursor,
	firstTieBreak: Uint64Cursor,
	lastTimestamp: NullableString,
	lastHash: Uint64Cursor,
	lastTieBreak: Uint64Cursor,
	lastKeyCount: NonNegativeInt,
	lastKeyExhausted: Schema.Boolean,
	signature: Sha256Hex,
})

/**
 * Keyed by `Schema.String`, not by `RawTable`, and the keys are checked below.
 *
 * A record keyed on the literal union requires *every* table to be present, but
 * both maps legitimately hold a subset: `copied` starts empty and fills one
 * table at a time as the replay progresses. Keying it strictly would reject the
 * journal of every partially-progressed migration and strand it.
 */
const RawReplayProgressSchema = Schema.Struct({
	sourceInventory: Schema.Record(Schema.String, TableInventorySchema),
	copied: Schema.Record(Schema.String, CopyProgressSchema),
	pendingBatch: Schema.optionalKey(PendingBatchSchema),
})

const LegacyStateSchema = Schema.Struct({
	module: Schema.Literal("local-0000-to-0001-raw-replay"),
	version: Schema.Literal(1),
})

const decodeProgressStrict = strictDecoder(RawReplayProgressSchema)

const LEGACY_MODULE_ID = "local-0000-to-0001-raw-replay"

// A sync decoder by the module contract; the coordinator runs it inside Effect.try.
const decodeRawReplayProgress = (value: unknown): RawReplayProgress => {
	const progress = decodeProgressStrict(value)
	// Two invariants the schema is not the right place to state, both about the
	// map *keys* rather than the values.
	for (const [table, inventory] of Rec.toEntries(progress.sourceInventory)) {
		if (!RAW_TABLE_NAMES.has(table))
			throw new LocalMigrationStepError({
				message: `legacy raw replay sourceInventory has unknown table ${table}`,
				moduleId: LEGACY_MODULE_ID,
			})
		// An inventory is keyed by table and also carries its own `table` field.
		// If those disagree the journal describes a copy of one table under
		// another's cursor.
		if (inventory.table !== table)
			throw new LocalMigrationStepError({
				message: `legacy raw replay sourceInventory.${table}.table does not match its key`,
				moduleId: LEGACY_MODULE_ID,
			})
	}
	for (const table of Rec.keys(progress.copied)) {
		if (!RAW_TABLE_NAMES.has(table))
			throw new LocalMigrationStepError({
				message: `legacy raw replay copied has unknown table ${table}`,
				moduleId: LEGACY_MODULE_ID,
			})
	}
	return progress
}

const asProgress = (value: RawReplayProgress | undefined): RawReplayProgress =>
	value ?? { sourceInventory: {}, copied: {} }

/**
 * Row shapes read back out of chDB.
 *
 * `rowCount` and the hash aggregates are `string | number` on purpose: a UInt64
 * arrives quoted or unquoted depending on the libchdb build, and `numberString`
 * normalizes it. What must not happen is a `Number` decode above 2^53, which is
 * why nothing here is `Schema.Number` alone.
 */
const Uint64Wire = Schema.Union([Schema.String, Schema.Number])

const ColumnRowSchema = Schema.Struct({
	name: Schema.String,
	type: Schema.String,
	position: Schema.Number,
	default_kind: Schema.String,
	default_expression: Schema.String,
	compression_codec: Schema.String,
})

const NameRow = Schema.Struct({ name: Schema.String })

const InventoryRow = Schema.Struct({
	rowCount: Uint64Wire,
	minTime: Schema.NullOr(Schema.String),
	maxTime: Schema.NullOr(Schema.String),
	hashSum: Uint64Wire,
	hashXor: Uint64Wire,
})

const RowCountRow = Schema.Struct({ rowCount: Uint64Wire })

const decodeColumnRows = decodeJsonEachRow(ColumnRowSchema)
const decodeNameRows = decodeJsonEachRow(NameRow)
const decodeInventoryRows = decodeJsonEachRow(InventoryRow)
const decodeRowCountRows = decodeJsonEachRow(RowCountRow)

const identifier = (value: string): Effect.Effect<string, LocalStoreMigrationFailedError> =>
	/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
		? Effect.succeed(`\`${value}\``)
		: Effect.fail(migrationFailed(`unsafe ClickHouse identifier: ${value}`))

const columnList = (columns: ReadonlyArray<LocalSchemaColumn>) =>
	Effect.map(
		Effect.forEach(columns, (column) => identifier(column.name)),
		(names) => Arr.join(names, ", "),
	)

const sqlString = quoteClickHouseString
const timestampLiteral = (value: string): string => `parseDateTime64BestEffort(${sqlString(value)}, 9, 'UTC')`

/** Nanoseconds-since-epoch for a raw time column, exact for both DateTime and
 * DateTime64(9). Cursor comparisons MUST use this integer form: the server
 * renders DateTime64 values in its own timezone with no offset marker, so a
 * rendered-string round trip through parseDateTime64BestEffort(..., 'UTC')
 * shifts by the host's UTC offset — skipping rows on hosts east of UTC and
 * re-matching the same rows forever on hosts west of it. */
const nsExpression = (column: string): string => `toUnixTimestamp64Nano(toDateTime64(${column}, 9))`

/** Journal cursor values are interpolated into SQL as bare integer literals;
 * anything but digits (e.g. a rendered-timestamp cursor from a pre-fix
 * journal) must fail closed here rather than parse as something else. */
const uint64Literal = (value: string, label: string): Effect.Effect<string, LocalStoreMigrationFailedError> =>
	/^\d+$/.test(value)
		? Effect.succeed(value)
		: Effect.fail(migrationFailed(`${label} is not an unsigned integer cursor value: ${value}`))

const retentionStartAt = (
	cutoffAt: string,
	retentionDays: number,
): Effect.Effect<string, LocalStoreMigrationFailedError> =>
	Option.match(DT.make(cutoffAt), {
		onNone: () => Effect.fail(migrationFailed(`invalid migration cutoff: ${cutoffAt}`)),
		onSome: (cutoff) =>
			Effect.succeed(
				DT.formatIso(
					DT.makeUnsafe(
						Num.subtract(
							cutoff.epochMilliseconds,
							Num.multiply(
								Num.multiply(Num.multiply(Num.multiply(retentionDays, 24), 60), 60),
								1000,
							),
						),
					),
				),
			),
	})

const numberString = (value: unknown): string => String(value)

/** Decodes chDB output inside the lifecycle, keeping a decode failure in the typed channel. */
const decodeRows = <A>(decode: (output: string) => A, output: string) =>
	Effect.try({ try: () => decode(output), catch: asMigrationError })

const V1_SESSION = () => ({ schemaSql: localSchemaSnapshot(1).sql, bootstrapSchema: false })

const querySource = (context: MigrationModuleContext, sql: string) =>
	context.openSource(
		(db) => Effect.try({ try: () => db.query(sql), catch: asMigrationError }),
		V1_SESSION(),
	)

const queryTarget = (context: MigrationModuleContext, sql: string) =>
	context.openTarget(
		(db) => Effect.try({ try: () => db.query(sql), catch: asMigrationError }),
		V1_SESSION(),
	)

const executeTarget = (context: MigrationModuleContext, sql: string) =>
	context.openTarget((db) => Effect.try({ try: () => db.exec(sql), catch: asMigrationError }), V1_SESSION())

const query = (context: MigrationModuleContext, side: "source" | "target", sql: string) =>
	side === "source" ? querySource(context, sql) : queryTarget(context, sql)

/** Runs `sql` on one side and decodes its JSONEachRow output. */
const queryRows = <A>(
	context: MigrationModuleContext,
	side: "source" | "target",
	sql: string,
	decode: (output: string) => A,
) => Effect.flatMap(query(context, side, sql), (output) => decodeRows(decode, output))

const tableColumns = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	side: "source" | "target",
	table: string,
) {
	const sql = `SELECT name, type, position, default_kind, default_expression, compression_codec FROM system.columns WHERE database = 'default' AND table = ${sqlString(table)} ORDER BY position`
	const rows = yield* queryRows(context, side, sql, decodeColumnRows)
	return Arr.map(rows, (row): LocalSchemaColumn => ({
		name: row.name,
		type: row.type,
		...(row.default_kind ? { defaultKind: row.default_kind } : undefined),
		...(row.default_expression ? { defaultExpression: row.default_expression } : undefined),
		...(!(!row.compression_codec || row.compression_codec === "NONE")
			? {
					codec: row.compression_codec,
				}
			: undefined),
	}))
})

const tableExists = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	side: "source" | "target",
	table: string,
) {
	const sql = `SELECT name FROM system.tables WHERE database = 'default' AND name = ${sqlString(table)}`
	const rows = yield* queryRows(context, side, sql, decodeNameRows)
	return rows.length > 0
})

const assertKnownSourceObjects = Effect.fnUntraced(function* (context: MigrationModuleContext) {
	const known = new Set(Arr.map(localSchemaSnapshot(1).manifest.objects, (object) => object.name))
	const rows = yield* queryRows(
		context,
		"source",
		"SELECT name FROM system.tables WHERE database = 'default' ORDER BY name",
		decodeNameRows,
	)
	const unknown = Arr.findFirst(rows, (row) => !known.has(row.name))
	if (Option.isSome(unknown))
		return yield* migrationFailed(
			`source contains an unknown local-store object: ${unknown.value.name}; migration is unsupported`,
		)
})

const normalizeType = (value: string): string =>
	Str.trim(Str.replace(/\s*,\s*/g, ", ")(Str.replace(/\s+/g, " ")(value)))

const ensureSourceTargetColumns = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	table: LegacyRawTable,
) {
	const sourceColumns = yield* tableColumns(context, "source", table.name)
	const targetColumns = yield* tableColumns(context, "target", table.name)
	const targetByName = new Map(Arr.map(targetColumns, (column) => [column.name, column]))
	yield* Effect.forEach(sourceColumns, (source) => {
		if (Str.startsWith("__maple_")(source.name))
			return Effect.fail(
				migrationFailed(`${table.name}.${source.name} uses a reserved migration column name`),
			)
		const target = targetByName.get(source.name)
		return !target || normalizeType(target.type) !== normalizeType(source.type)
			? Effect.fail(
					migrationFailed(`${table.name}.${source.name} is not type-compatible with the target`),
				)
			: Effect.void
	})
	const sourceNames = new Set(Arr.map(sourceColumns, (column) => column.name))
	const undeclared = Arr.findFirst(
		targetColumns,
		(target) => !sourceNames.has(target.name) && target.defaultKind === undefined,
	)
	if (Option.isSome(undeclared))
		return yield* migrationFailed(
			`${table.name}.${undeclared.value.name} is new in the target and has no declared default or transform`,
		)
	return sourceColumns
})

const inventory = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	side: "source" | "target",
	table: LegacyRawTable,
	columns: ReadonlyArray<LocalSchemaColumn>,
	cutoffAt: string,
) {
	const lowerBound = yield* retentionStartAt(cutoffAt, table.retentionDays)
	const names = yield* columnList(columns)
	const time = yield* identifier(table.timeColumn)
	const tableName = yield* identifier(table.name)
	const hash = `cityHash64(toString(tuple(${names})))`
	// UInt64 aggregates leave SQL as strings: chDB emits 64-bit integers as
	// JSON numbers, and JS Number rounding above 2^53 corrupts them.
	const sql = `SELECT count() AS rowCount, min(${time}) AS minTime, max(${time}) AS maxTime, toString(sum(${hash})) AS hashSum, toString(groupBitXor(${hash})) AS hashXor FROM ${tableName} WHERE ${time} >= ${timestampLiteral(lowerBound)} AND ${time} <= ${timestampLiteral(cutoffAt)}`
	const rows = yield* queryRows(context, side, sql, decodeInventoryRows)
	const row = rows[0]
	if (row === undefined) return yield* migrationFailed(`inventory query returned no row for ${table.name}`)
	return {
		table: table.name,
		rowCount: numberString(row.rowCount),
		retentionStartAt: lowerBound,
		minTime: row.minTime === null ? null : row.minTime,
		maxTime: row.maxTime === null ? null : row.maxTime,
		hashSum: numberString(row.hashSum),
		hashXor: numberString(row.hashXor),
	} satisfies TableInventory
})

const inventoriesEqual = (a: TableInventory, b: TableInventory): boolean =>
	a.table === b.table &&
	a.rowCount === b.rowCount &&
	a.retentionStartAt === b.retentionStartAt &&
	a.minTime === b.minTime &&
	a.maxTime === b.maxTime &&
	a.hashSum === b.hashSum &&
	a.hashXor === b.hashXor

const tableTotalRowCount = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	side: "source" | "target",
	table: string,
) {
	const tableName = yield* identifier(table)
	const sql = `SELECT count() AS rowCount FROM ${tableName}`
	const rows = yield* queryRows(context, side, sql, decodeRowCountRows)
	if (rows[0] === undefined) return yield* migrationFailed(`row-count query returned no row for ${table}`)
	return numberString(rows[0].rowCount)
})

/** Key columns are JSON scalars (strings or numbers) from `JSONEachRow`. */
const keyText = (value: unknown): string => String(value)

const keyOf = (row: Record<string, unknown>): string =>
	`${keyText(row.__maple_timestamp ?? "")}\0${keyText(row.__maple_hash ?? "")}\0${keyText(row.__maple_tie_break ?? "")}`

const copyProgressFor = (progress: RawReplayProgress, table: string): CopyProgress =>
	progress.copied[table] ?? emptyCopyProgress()

const canonicalJson = (value: unknown): string => {
	if (Arr.isArray(value)) return `[${Arr.join(Arr.map(value, canonicalJson), ",")}]`
	if (isRecord(value))
		return `{${Arr.join(
			Arr.map(Rec.keys(value).sort(), (key) => `${encodeJson(key)}:${canonicalJson(value[key])}`),
			",",
		)}}`
	return encodeJson(value)
}

const batchSignature = (table: string, rows: ReadonlyArray<Record<string, unknown>>): string =>
	createHash("sha256")
		.update(`${table}\n${rows.length}\n${Arr.join(Arr.map(rows, canonicalJson), "\n")}`)
		.digest("hex")

/** Keep the cursor ordinal cumulative when an equal composite-key group spans
 * multiple row- or byte-bounded batches. Resetting this to the local batch
 * count would make the next query replay the same indistinguishable rows. */
export const advanceDuplicateKeyProgress = (
	previous: CopyProgress,
	previousKey: string | null,
	lastKey: string,
	selectedLastKeyCount: number,
): Pick<CopyProgress, "duplicateCount" | "duplicateGroupExhausted"> => ({
	duplicateCount:
		previousKey === lastKey && !previous.duplicateGroupExhausted
			? Num.sum(previous.duplicateCount, selectedLastKeyCount)
			: selectedLastKeyCount,
	duplicateGroupExhausted: false,
})

/** Describe the continuation for a composite-key group. While the group is
 * still open, OFFSET skips the cumulative ordinal already copied; once the
 * group is exhausted, a strict cursor moves to the next distinct key. The
 * offset is essential when one equal-key group is larger than a row/byte
 * batch: fetching only LIMIT rows and filtering them in JavaScript would
 * return an empty batch and stop the replay early. */
export const duplicateCursorContinuation = (
	progress: Pick<
		CopyProgress,
		"lastTimestamp" | "lastHash" | "lastTieBreak" | "duplicateCount" | "duplicateGroupExhausted"
	>,
): { readonly comparison: ">=" | ">"; readonly offset: number } => ({
	comparison: progress.duplicateGroupExhausted ? ">" : ">=",
	offset:
		progress.lastTimestamp !== null &&
		progress.lastHash !== null &&
		progress.lastTieBreak !== null &&
		!progress.duplicateGroupExhausted
			? progress.duplicateCount
			: 0,
})

const duplicateGroupCount = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	table: LegacyRawTable,
	columns: ReadonlyArray<LocalSchemaColumn>,
	progress: CopyProgress,
) {
	if (
		progress.lastTimestamp === null ||
		progress.lastHash === null ||
		progress.lastTieBreak === null ||
		progress.duplicateGroupExhausted
	)
		return 0
	const names = yield* columnList(columns)
	const hash = `cityHash64(toString(tuple(${names})))`
	const tie = `sipHash64(toString(tuple(${names})))`
	const tableName = yield* identifier(table.name)
	const time = yield* identifier(table.timeColumn)
	const lastTimestamp = yield* uint64Literal(progress.lastTimestamp, "lastTimestamp")
	const lastHash = yield* uint64Literal(progress.lastHash, "lastHash")
	const lastTieBreak = yield* uint64Literal(progress.lastTieBreak, "lastTieBreak")
	const sql = `SELECT count() AS rowCount FROM ${tableName} WHERE ${nsExpression(time)} = ${lastTimestamp} AND ${hash} = ${lastHash} AND ${tie} = ${lastTieBreak}`
	const rows = yield* queryRows(context, "source", sql, decodeRowCountRows)
	return rows[0] === undefined ? 0 : Number(rows[0].rowCount)
})

/**
 * Replay SELECTs re-enable quoted 64-bit JSON output for THIS query only. The
 * shared connection pins `output_format_json_quote_64bit_integers=0`, under
 * which raw UInt64 data columns (trace Duration, histogram counts and
 * Array(UInt64) buckets) decode as lossy JS numbers above 2^53 — the copy
 * would then reinsert a silently different integer. Quoted output round-trips
 * exactly: JSONEachRow input accepts quoted 64-bit integers, arrays included.
 */
const EXACT_INT64_SETTINGS = "SETTINGS output_format_json_quote_64bit_integers = 1"

/** First fetch of a table is capped small: the byte budget is applied only
 * AFTER a batch is materialized and decoded, so `batchRows` full rows land in
 * memory first. With multi-megabyte log bodies that is gigabytes; seed
 * conservatively and let the observed average row size grow the limit. */
const INITIAL_FETCH_ROWS = 128

export const nextFetchRowLimit = (
	table: Pick<LegacyRawTable, "batchRows" | "batchBytes">,
	fetchedRows: number,
	fetchedBytes: number,
): number => {
	if (fetchedRows === 0 || fetchedBytes <= 0) return INITIAL_FETCH_ROWS
	const averageRowBytes = Num.divideUnsafe(fetchedBytes, fetchedRows)
	// Aim slightly past the byte budget so a typical batch still fills it.
	const target = Math.ceil(Num.divideUnsafe(Num.multiply(table.batchBytes, 1.25), averageRowBytes))
	return Num.ReducerMax.combine(1, Num.ReducerMin.combine(table.batchRows, target))
}

/** The `AND (...)` cursor predicate after `progress`'s last copied key, or "" at the start. */
const cursorSql = (
	progress: CopyProgress,
	timeNs: string,
	hashExpression: string,
	tieBreakExpression: string,
): Effect.Effect<string, LocalStoreMigrationFailedError> => {
	const { lastTimestamp, lastHash, lastTieBreak } = progress
	if (lastTimestamp === null || lastHash === null || lastTieBreak === null) return Effect.succeed("")
	const { comparison } = duplicateCursorContinuation(progress)
	return Effect.all([
		uint64Literal(lastTimestamp, "lastTimestamp"),
		uint64Literal(lastHash, "lastHash"),
		uint64Literal(lastTieBreak, "lastTieBreak"),
	]).pipe(
		Effect.map(
			([time, hash, tie]) =>
				`AND (${timeNs} > ${time} OR (${timeNs} = ${time} AND (${hashExpression} > ${hash} OR (${hashExpression} = ${hash} AND ${tieBreakExpression} ${comparison} ${tie}))))`,
		),
	)
}

/**
 * The replay SELECT after `progress`'s cursor. The cursor triple and the SELECTed
 * __maple_* aliases are toString()'d UInt64s (chDB emits 64-bit ints as JSON
 * numbers; JS rounding above 2^53 once turned a rounded-down hash cursor into an
 * infinite re-copy loop). ORDER BY stays on the raw numeric expressions: ordering
 * the string aliases would sort lexicographically and diverge from the cursor.
 */
const replaySelectSql = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	table: LegacyRawTable,
	columns: ReadonlyArray<LocalSchemaColumn>,
	progress: CopyProgress,
	limit: number,
) {
	const list = yield* columnList(columns)
	const tableName = yield* identifier(table.name)
	const time = yield* identifier(table.timeColumn)
	const hashExpression = `cityHash64(toString(tuple(${list})))`
	const tieBreakExpression = `sipHash64(toString(tuple(${list})))`
	const timeNs = nsExpression(time)
	const continuation = duplicateCursorContinuation(progress)
	const cursor = yield* cursorSql(progress, timeNs, hashExpression, tieBreakExpression)
	const offset = continuation.offset === 0 ? "" : ` OFFSET ${continuation.offset}`
	const lowerBound = yield* retentionStartAt(context.cutoffAt, table.retentionDays)
	return {
		columnList: list,
		tableName,
		sql: `SELECT ${list}, toString(${timeNs}) AS __maple_timestamp, toString(${hashExpression}) AS __maple_hash, toString(${tieBreakExpression}) AS __maple_tie_break FROM ${tableName} WHERE ${time} >= ${timestampLiteral(lowerBound)} AND ${time} <= ${timestampLiteral(context.cutoffAt)} ${cursor} ORDER BY ${timeNs}, ${hashExpression}, ${tieBreakExpression} LIMIT ${limit}${offset} ${EXACT_INT64_SETTINGS}`,
	}
})

const withoutCursorColumns = (row: Record<string, unknown>): Record<string, unknown> => {
	const copy = { ...row }
	delete copy.__maple_timestamp
	delete copy.__maple_hash
	delete copy.__maple_tie_break
	return copy
}

interface BatchCandidate {
	readonly row: Record<string, unknown>
	readonly copy: Record<string, unknown>
	readonly encoded: string
}

/** The longest prefix of `candidates` whose newline-joined encoding fits `batchBytes` (always at least one row). */
const boundedBatch = (
	candidates: ReadonlyArray<BatchCandidate>,
	batchBytes: number,
): { readonly selected: ReadonlyArray<BatchCandidate>; readonly byteLength: number } => {
	const fit = Arr.reduce(
		candidates,
		{ selected: Arr.empty<BatchCandidate>(), byteLength: 0, full: false },
		(acc, candidate) => {
			if (acc.full) return acc
			const candidateBytes = Buffer.byteLength(candidate.encoded)
			if (
				acc.selected.length > 0 &&
				Num.increment(Num.sum(acc.byteLength, candidateBytes)) > batchBytes
			)
				return { ...acc, full: true }
			return {
				selected: Arr.append(acc.selected, candidate),
				byteLength: Num.sum(
					Num.sum(acc.byteLength, candidateBytes),
					acc.selected.length === 0 ? 0 : 1,
				),
				full: false,
			}
		},
	)
	return { selected: fit.selected, byteLength: fit.byteLength }
}

/** One bounded batch: journal it as pending, insert it, then journal the advanced cursor. */
const copyBatch = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	table: LegacyRawTable,
	columns: ReadonlyArray<LocalSchemaColumn>,
	loop: { current: RawReplayProgress; progress: CopyProgress; fetchRows: number },
) {
	const { progress } = loop
	if (progress.duplicateCount > 0 && !progress.duplicateGroupExhausted) {
		const groupCount = yield* duplicateGroupCount(context, table, columns, progress)
		if (progress.duplicateCount >= groupCount) {
			loop.progress = { ...progress, duplicateGroupExhausted: true }
			loop.current = {
				...loop.current,
				copied: { ...loop.current.copied, [table.name]: loop.progress },
			}
			yield* context.saveStep({ progress: loop.current })
			return true
		}
	}
	const select = yield* replaySelectSql(context, table, columns, progress, loop.fetchRows)
	const output = yield* querySource(context, select.sql)
	const rawRows = yield* decodeRows(decodeJsonObjectRows, output)
	loop.fetchRows = nextFetchRowLimit(table, rawRows.length, Buffer.byteLength(output))
	if (rawRows.length === 0) return false
	const candidates = Arr.map(rawRows, (row): BatchCandidate => {
		const copy = withoutCursorColumns(row)
		return { row, copy, encoded: encodeJson(copy) }
	})
	const { selected, byteLength } = boundedBatch(candidates, table.batchBytes)
	if (selected.length === 0)
		return yield* migrationFailed(`could not form a bounded batch for ${table.name}`)
	const rows = Arr.map(selected, (candidate) => candidate.row)
	const payload = Arr.map(selected, (candidate) => candidate.copy)
	const first = rows[0]
	const last = rows.at(-1)
	if (first === undefined || last === undefined)
		return yield* migrationFailed(`could not form a bounded batch for ${table.name}`)
	const lastKey = keyOf(last)
	const selectedLastKeyCount = Arr.filter(rows, (row) => keyOf(row) === lastKey).length
	const priorKey =
		progress.lastTimestamp === null || progress.lastHash === null || progress.lastTieBreak === null
			? null
			: `${progress.lastTimestamp}\0${progress.lastHash}\0${progress.lastTieBreak}`
	const { duplicateCount: lastKeyCount, duplicateGroupExhausted: lastKeyExhausted } =
		advanceDuplicateKeyProgress(progress, priorKey, lastKey, selectedLastKeyCount)
	const pending: PendingBatch = {
		table: table.name,
		rowCount: payload.length,
		byteLength,
		firstTimestamp: first.__maple_timestamp === undefined ? null : keyText(first.__maple_timestamp),
		firstHash: first.__maple_hash === undefined ? null : keyText(first.__maple_hash),
		firstTieBreak: first.__maple_tie_break === undefined ? null : keyText(first.__maple_tie_break),
		lastTimestamp: last.__maple_timestamp === undefined ? null : keyText(last.__maple_timestamp),
		lastHash: last.__maple_hash === undefined ? null : keyText(last.__maple_hash),
		lastTieBreak: last.__maple_tie_break === undefined ? null : keyText(last.__maple_tie_break),
		lastKeyCount,
		lastKeyExhausted,
		signature: batchSignature(table.name, payload),
	}
	loop.current = { ...loop.current, pendingBatch: pending }
	yield* context.saveStep({ progress: loop.current })
	yield* executeTarget(
		context,
		`INSERT INTO ${select.tableName} (${select.columnList}) FORMAT JSONEachRow\n${Arr.join(
			Arr.map(selected, (candidate) => candidate.encoded),
			"\n",
		)}`,
	)
	loop.progress = {
		rows: Num.sum(progress.rows, payload.length),
		bytes: Num.sum(progress.bytes, byteLength),
		lastTimestamp: pending.lastTimestamp,
		lastHash: pending.lastHash,
		lastTieBreak: pending.lastTieBreak,
		duplicateCount: pending.lastKeyCount,
		duplicateGroupExhausted: pending.lastKeyExhausted,
	}
	loop.current = {
		...Struct.omit(loop.current, ["pendingBatch"]),
		copied: { ...loop.current.copied, [table.name]: loop.progress },
	}
	yield* context.saveStep({ progress: loop.current })
	return true
})

const copyTable = (
	context: MigrationModuleContext,
	table: LegacyRawTable,
	columns: ReadonlyArray<LocalSchemaColumn>,
	initial: RawReplayProgress,
): Effect.Effect<RawReplayProgress, MigrationError> =>
	Effect.suspend(() => {
		const loop = {
			current: initial,
			progress: copyProgressFor(initial, table.name),
			fetchRows: Num.ReducerMin.combine(table.batchRows, INITIAL_FETCH_ROWS),
		}
		let more = true
		return Effect.whileLoop({
			while: () => more,
			body: () => copyBatch(context, table, columns, loop),
			step: (copied) => {
				more = copied
			},
		}).pipe(Effect.map(() => loop.current))
	})

const recoverPendingBatch = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	progress: RawReplayProgress,
) {
	const pending = progress.pendingBatch
	if (!pending) return progress
	const found = Arr.findFirst(LEGACY_RAW_TABLES, (candidate) => candidate.name === pending.table)
	if (Option.isNone(found))
		return yield* migrationFailed(`journal contains an unknown pending table: ${pending.table}`)
	const table = found.value
	const columns = yield* ensureSourceTargetColumns(context, table)
	const current = yield* inventory(context, "target", table, columns, context.cutoffAt)
	const previous = copyProgressFor(progress, table.name)
	const targetRows = Number(current.rowCount)
	if (targetRows === previous.rows) return Struct.omit(progress, ["pendingBatch"])
	if (targetRows !== Num.sum(previous.rows, pending.rowCount))
		return yield* migrationFailed(
			"pending migration batch has ambiguous target state; refusing to guess or duplicate rows",
		)
	// Same quoted-64-bit output as the source SELECT: the recovered batch
	// signature is computed over the re-encoded rows and must match byte for byte.
	const select = yield* replaySelectSql(context, table, columns, previous, pending.rowCount)
	const inserted = yield* queryRows(context, "target", select.sql, decodeJsonObjectRows)
	if (inserted.length !== pending.rowCount)
		return yield* migrationFailed(
			"pending migration batch row count changed while recovering; refusing to guess",
		)
	const payload = Arr.map(inserted, withoutCursorColumns)
	const first = inserted[0]
	const last = inserted.at(-1)
	if (first === undefined || last === undefined)
		return yield* migrationFailed("pending migration batch is empty while recovering; refusing to guess")
	const firstKey = keyOf(first)
	const lastKey = keyOf(last)
	const expectedFirstKey = `${pending.firstTimestamp ?? ""}\0${pending.firstHash ?? ""}\0${pending.firstTieBreak ?? ""}`
	const expectedLastKey = `${pending.lastTimestamp ?? ""}\0${pending.lastHash ?? ""}\0${pending.lastTieBreak ?? ""}`
	if (firstKey !== expectedFirstKey || lastKey !== expectedLastKey)
		return yield* migrationFailed(
			"pending migration batch key range changed while recovering; refusing to guess",
		)
	if (batchSignature(table.name, payload) !== pending.signature)
		return yield* migrationFailed(
			"pending migration batch signature does not match target rows; refusing to guess",
		)
	return {
		...Struct.omit(progress, ["pendingBatch"]),
		copied: {
			...progress.copied,
			[table.name]: {
				rows: Num.sum(previous.rows, pending.rowCount),
				bytes: Num.sum(previous.bytes, pending.byteLength),
				lastTimestamp: pending.lastTimestamp,
				lastHash: pending.lastHash,
				lastTieBreak: pending.lastTieBreak,
				duplicateCount: pending.lastKeyCount,
				duplicateGroupExhausted: pending.lastKeyExhausted,
			},
		},
	} satisfies RawReplayProgress
})

const derivedDisposition = (name: string): StateDispositionEntry => ({
	name,
	classification: "derived",
	disposition: "rebuild-within-retention-horizon",
	preservationInterval:
		"within the retention horizon of the raw source tables; older aggregate-only rows remain under legacy semantics",
	guarantee:
		"recomputed from retained raw telemetry; aggregate-only history stays with the retained legacy source and is not given a fabricated new dimension",
})

const knownDispositions: ReadonlyArray<StateDispositionEntry> = [
	...Arr.map(LEGACY_RAW_TABLES, (table) => ({
		name: table.name,
		classification: "authoritative" as const,
		disposition: "preserve-exact" as const,
		preservationInterval: `[cutoff - ${table.retentionDays} days, cutoff]`,
		sourceRetentionDays: table.retentionDays,
		targetRetentionDays: table.retentionDays,
		guarantee:
			"all source columns and rows inside this table's configured retention horizon are copied explicitly after exact type compatibility checks; rows older than the interval remain in the retained source",
	})),
	...Arr.map(["alert_checks", "session_events", "session_replay_events", "session_replays"], (name) => ({
		name,
		classification: "operational" as const,
		disposition: "retain-as-legacy-rollback-only" as const,
		preservationInterval: "entire retained source store",
		guarantee:
			"not copied into the new target; the old store remains available for rollback and inspection",
	})),
	...Arr.map(
		Arr.filter(
			[...localSchemaSnapshot(1).manifest.objects],
			(object) =>
				!RAW_TABLE_NAMES.has(object.name) &&
				!OPERATIONAL_TABLE_NAMES.has(object.name) &&
				object.kind === "table",
		),
		(object) => derivedDisposition(object.name),
	),
	...Arr.map(
		Arr.filter([...localSchemaSnapshot(1).manifest.objects], (object) => object.kind !== "table"),
		(object) => ({
			name: object.name,
			classification: "derived" as const,
			disposition: "rebuild-complete" as const,
			preservationInterval:
				"within the retention horizon of the raw source tables; older aggregate-only rows remain under legacy semantics",
			guarantee: "recreated by the v1 target schema and repopulated by retained raw replay",
		}),
	),
	{
		name: "checkpoint tree",
		classification: "operational",
		disposition: "retain-as-legacy-rollback-only",
		preservationInterval: "entire retained checkpoint tree",
		guarantee:
			"moves with the retained source; current-schema restore does not claim these fingerprint-bound checkpoints are compatible",
	},
	{
		name: "archive manifests and calibration",
		classification: "operational",
		disposition: "preserve-exact",
		preservationInterval: "external archive root",
		guarantee:
			"the external ~/.maple/archive tree is not rewritten by local-store migration; its own schema and fingerprint checks remain authoritative",
	},
	{
		name: "source marker and store identity",
		classification: "operational",
		disposition: "retain-as-legacy-rollback-only",
		preservationInterval: "pre-cutover source",
		guarantee: "the source marker and stable store id are retained beside the rollback directory",
	},
	{
		name: "active-store selection",
		classification: "operational",
		disposition: "preserve-exact",
		preservationInterval: "promotion commit",
		guarantee:
			"the configured data path remains the active path; selection changes only after target verification and the promotion journal is durable",
	},
	{
		name: "open sentinel, PID, and maintenance lock",
		classification: "ephemeral",
		disposition: "invalidate",
		preservationInterval: "migration operation",
		guarantee:
			"the source must be stopped and clean; no live-process or open-sentinel state is copied to the target, and the shared lock is released normally",
	},
	{
		name: "migration journal",
		classification: "operational",
		disposition: "preserve-exact",
		preservationInterval: "planned through promoted",
		guarantee:
			"durably records identities, cutoff, current module step, typed module state, progress, verification, and promotion recovery state",
	},
] as const

const operations: ReadonlyArray<MigrationOperation> = [
	{
		id: "preflight",
		description:
			"Validate the stopped source, chDB identity, raw-table columns, capacity, and migration cutoff",
		requiresQuiescence: true,
		phase: "preflight-complete",
	},
	{
		id: "bootstrap-target",
		description: "Create a fresh v1-schema target and mark it staged",
		requiresQuiescence: true,
		phase: "target-created",
	},
	{
		id: "replay-raw-telemetry",
		description: "Copy the six authoritative raw tables with bounded, resumable JSONEachRow batches",
		requiresQuiescence: true,
		phase: "copying",
	},
	{
		id: "verify-and-promote",
		description:
			"Recheck source inventories, verify the v1 physical schema, then promote and retain the source",
		requiresQuiescence: true,
		phase: "copy-verified",
	},
]

const legacyPreflight = Effect.fnUntraced(function* (context: MigrationModuleContext) {
	yield* context.ensureCapacity
	yield* assertKnownSourceObjects(context)
	yield* Effect.forEach(LEGACY_RAW_TABLES, (table) =>
		Effect.flatMap(tableExists(context, "source", table.name), (exists) =>
			exists
				? Effect.void
				: Effect.fail(migrationFailed(`source authoritative table is missing: ${table.name}`)),
		),
	)
	return { module: "local-0000-to-0001-raw-replay", version: 1 } as const
})

const decodeLegacyState = strictDecoder(LegacyStateSchema)

const decodeLegacyProgress = (value: unknown): RawReplayProgress | undefined =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), decodeRawReplayProgress))

const assertV1TargetSchema = (context: MigrationModuleContext, bootstrapSchema: boolean) =>
	context.openTarget(
		(db) =>
			Effect.try({
				try: () => assertPhysicalSchema(db, localSchemaSnapshot(1).manifest),
				catch: asMigrationError,
			}),
		{ schemaSql: localSchemaSnapshot(1).sql, bootstrapSchema },
	)

const legacyPrepareTarget = (context: MigrationModuleContext, state: LegacyModuleState) =>
	Effect.as(assertV1TargetSchema(context, true), state)

const legacyApply = (
	context: MigrationModuleContext,
	_state: LegacyModuleState,
	progressValue: RawReplayProgress | undefined,
): Effect.Effect<RawReplayProgress, MigrationError> =>
	Effect.reduce(
		LEGACY_RAW_TABLES,
		() => asProgress(progressValue),
		(progress, table) =>
			Effect.gen(function* () {
				const columns = yield* ensureSourceTargetColumns(context, table)
				if (progress.sourceInventory[table.name] !== undefined)
					return yield* copyTable(context, table, columns, progress)
				const inventoried: RawReplayProgress = {
					...progress,
					sourceInventory: {
						...progress.sourceInventory,
						[table.name]: yield* inventory(context, "source", table, columns, context.cutoffAt),
					},
				}
				yield* context.saveStep({ progress: inventoried })
				return yield* copyTable(context, table, columns, inventoried)
			}),
	)

const legacyVerify = Effect.fnUntraced(function* (
	context: MigrationModuleContext,
	_state: LegacyModuleState,
	progressValue: RawReplayProgress,
) {
	const progress = asProgress(progressValue)
	yield* Effect.forEach(LEGACY_RAW_TABLES, (table) =>
		Effect.gen(function* () {
			const columns = yield* tableColumns(context, "source", table.name)
			const before = progress.sourceInventory[table.name]
			if (before === undefined)
				return yield* migrationFailed(`source inventory is missing for ${table.name}`)
			const after = yield* inventory(context, "source", table, columns, context.cutoffAt)
			if (!inventoriesEqual(before, after))
				return yield* migrationFailed(
					`source changed during migration: ${table.name}; promotion refused`,
				)
			const targetInventory = yield* inventory(context, "target", table, columns, context.cutoffAt)
			if (!inventoriesEqual(before, targetInventory))
				return yield* migrationFailed(`target verification failed for ${table.name}`)
			const totalRows = yield* tableTotalRowCount(context, "target", table.name)
			if (totalRows !== targetInventory.rowCount)
				return yield* migrationFailed(
					`target contains rows outside the migration interval for ${table.name}`,
				)
		}),
	)
	yield* assertV1TargetSchema(context, false)
})

const legacyRecover = (
	context: MigrationModuleContext,
	state: LegacyModuleState | undefined,
	progressValue: RawReplayProgress | undefined,
): Effect.Effect<
	{ readonly state?: LegacyModuleState | undefined; readonly progress?: RawReplayProgress | undefined },
	MigrationError
> =>
	Effect.map(recoverPendingBatch(context, asProgress(progressValue)), (progress) => ({
		state,
		progress,
	}))

export const legacyToCurrentModule: LocalStoreMigrationModule<LegacyModuleState, RawReplayProgress> = {
	id: "local-0000-to-0001-raw-replay",
	moduleVersion: 1,
	description: "Rebuild the v1 local store from the known fingerprint-only legacy store",
	from: LEGACY_LOCAL_SCHEMA,
	// Read on use: building it hashes the v1 snapshot, which no CLI command should pay at import.
	get to() {
		return localSchemaIdentity(1)
	},
	operations,
	dispositions: knownDispositions,
	decodeState: decodeLegacyState,
	decodeProgress: decodeLegacyProgress,
	preflight: legacyPreflight,
	prepareTarget: legacyPrepareTarget,
	apply: legacyApply,
	verify: legacyVerify,
	recover: legacyRecover,
}

/** Internal seams exported for regression tests only. */
export const __testables = { copyTable }
