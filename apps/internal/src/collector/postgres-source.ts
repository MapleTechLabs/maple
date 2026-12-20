/**
 * Postgres "set up" features: rows created per org per day, and the orgs-ever snapshot. Table names
 * come only from the catalog. `created_at` is timestamptz in some tables and epoch millis in others,
 * so the column type is read from information_schema once per fire.
 */
import { Array as Arr, Effect, Number as Num, Option, Schema, String as Str } from "effect"
import { DAY_SECONDS } from "../store/days.ts"
import { PgReader, type PgQueryError } from "./postgres.ts"
import type { PostgresSource, Range, UsageRow } from "./sources.ts"

export type CreatedAtKind = "timestamp" | "millis"

export interface PgTable {
	readonly source: PostgresSource
	readonly createdAt: CreatedAtKind
}

const SAFE_NAME = /^[a-z][a-z0-9_]*$/

const ColumnRow = Schema.Struct({
	table_name: Schema.String,
	column_name: Schema.String,
	data_type: Schema.String,
})

const kindOf = (dataType: string): Option.Option<CreatedAtKind> => {
	if (Str.startsWith("timestamp")(dataType)) return Option.some("timestamp")
	if (dataType === "bigint" || dataType === "numeric" || dataType === "integer")
		return Option.some("millis")
	return Option.none()
}

const decodeFailure = (error: Schema.SchemaError) => ({ message: error.message })

/**
 * The catalog tables that exist with `org_id` and a usable `created_at`. A missing table is skipped,
 * not an error, so a feature can ship before its migration reaches an environment.
 */
export const inspectTables = (
	sources: ReadonlyArray<PostgresSource>,
): Effect.Effect<ReadonlyArray<PgTable>, PgQueryError | { readonly message: string }, PgReader> =>
	Effect.gen(function* () {
		const safe = Arr.filter(sources, (s) => SAFE_NAME.test(s.table))
		if (!Arr.isReadonlyArrayNonEmpty(safe)) return []
		const pg = yield* PgReader
		const names = Arr.join(
			Arr.map(safe, (s) => `'${s.table}'`),
			", ",
		)
		const raw = yield* pg.query(
			`SELECT table_name, column_name, data_type FROM information_schema.columns
			WHERE table_schema = 'public' AND column_name IN ('org_id', 'created_at') AND table_name IN (${names})`,
			[],
		)
		const columns = yield* Schema.decodeUnknownEffect(Schema.Array(ColumnRow))(raw).pipe(
			Effect.mapError(decodeFailure),
		)
		const column = (table: string, name: string) =>
			Arr.findFirst(columns, (c) => c.table_name === table && c.column_name === name)
		return Arr.getSomes(
			Arr.map(safe, (source) =>
				Option.isNone(column(source.table, "org_id"))
					? Option.none()
					: Option.map(
							Option.flatMap(column(source.table, "created_at"), (c) => kindOf(c.data_type)),
							(createdAt) => ({ source, createdAt }),
						),
			),
		)
	}).pipe(
		Effect.withSpan("internal.postgres.inspect_tables", { attributes: { "db.system": "postgresql" } }),
	)

const bound = (kind: CreatedAtKind, param: string): string =>
	kind === "timestamp" ? `to_timestamp(${param}::double precision)` : `(${param}::bigint * 1000)`

const dayOfCreated = (kind: CreatedAtKind): string =>
	kind === "timestamp"
		? "floor(extract(epoch from created_at) / 86400)::int"
		: "floor(created_at / 86400000.0)::int"

const PgUsageRow = Schema.Struct({ org: Schema.String, day: Schema.Number, events: Schema.Number })
const decodePgUsage = Schema.decodeUnknownEffect(Schema.Array(PgUsageRow))

/** Rows created per org and day in `range`, excluding the internal org. */
export const fetchCreated = (
	table: PgTable,
	range: Range,
	internalOrgId: string,
): Effect.Effect<ReadonlyArray<UsageRow>, { readonly message: string }, PgReader> =>
	Effect.gen(function* () {
		const pg = yield* PgReader
		const kind = table.createdAt
		const raw = yield* pg.query(
			`SELECT org_id AS org, ${dayOfCreated(kind)} AS day, count(*)::int AS events
			FROM "${table.source.table}"
			WHERE created_at >= ${bound(kind, "$1")} AND created_at < ${bound(kind, "$2")} AND org_id <> $3::text
			GROUP BY 1, 2`,
			[range.start, range.end, internalOrgId],
		)
		const rows = yield* decodePgUsage(raw).pipe(Effect.mapError(decodeFailure))
		yield* Effect.annotateCurrentSpan({ "maple.internal.rows": rows.length })
		return Arr.map(rows, (row) => ({ feature: table.source.feature, ...row }))
	}).pipe(
		Effect.withSpan("internal.postgres.query", {
			kind: "client",
			attributes: {
				"db.system": "postgresql",
				"maple.internal.source": table.source.name,
				"maple.internal.feature": table.source.feature,
				"db.collection.name": table.source.table,
				"maple.internal.range.start": range.start,
				"maple.internal.range.end": range.end,
			},
		}),
	)

export interface EverCount {
	readonly feature: string
	readonly orgs: number
	readonly first30d: number
}

const EverRow = Schema.Struct({ orgs: Schema.Number, first30d: Schema.Number })

/** Orgs that ever created a row, and how many created their first in the last 30 days. */
export const fetchEver = (
	table: PgTable,
	nowSeconds: number,
	internalOrgId: string,
): Effect.Effect<EverCount, { readonly message: string }, PgReader> =>
	Effect.gen(function* () {
		const pg = yield* PgReader
		const since = Num.subtract(nowSeconds, Num.multiply(30, DAY_SECONDS))
		const raw = yield* pg.query(
			`SELECT count(*)::int AS orgs, (count(*) FILTER (WHERE first_at >= ${bound(table.createdAt, "$2")}))::int AS "first30d"
			FROM (SELECT org_id, min(created_at) AS first_at FROM "${table.source.table}" WHERE org_id <> $1::text GROUP BY org_id) s`,
			[internalOrgId, since],
		)
		const rows = yield* Schema.decodeUnknownEffect(Schema.Array(EverRow))(raw).pipe(
			Effect.mapError(decodeFailure),
		)
		const row = Option.getOrElse(Arr.head(rows), () => ({ orgs: 0, first30d: 0 }))
		return { feature: table.source.feature, ...row }
	}).pipe(
		Effect.withSpan("internal.postgres.ever", {
			kind: "client",
			attributes: {
				"db.system": "postgresql",
				"maple.internal.feature": table.source.feature,
				"db.collection.name": table.source.table,
			},
		}),
	)
