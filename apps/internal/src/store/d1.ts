/**
 * The D1 calls the store and collector make: one statement or one atomic batch, each in a span,
 * failing with `StoreError`. Rows come back unknown and are decoded by the caller's schema.
 */
import { Array as Arr, Effect, Option, Schema } from "effect"

/** The D1 database's name, for the spans' `db.namespace` (alchemy names it per stage). */
const INTERNAL_D1_DATABASE = "maple-internal"

export class StoreError extends Schema.TaggedError<StoreError>()("@maple/internal/StoreError", {
	operation: Schema.String,
	message: Schema.String,
	cause: Schema.optionalKey(Schema.Defect()),
}) {}

export interface Statement {
	readonly sql: string
	readonly params: ReadonlyArray<string | number | null>
}

export const statement = (sql: string, ...params: ReadonlyArray<string | number | null>): Statement => ({
	sql,
	params,
})

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const JsonValue = Schema.Union([Schema.String, Schema.Number, Schema.Null])
/** A JSON array of values (a list of names) or of row tuples, as one bound parameter. */
export const encodeJsonParam = Schema.encodeSync(
	Schema.fromJsonString(Schema.Array(Schema.Union([JsonValue, Schema.Array(JsonValue)]))),
)

/** Rows past this go to a second `json_each` statement, well under D1's 2 MB value limit. */
export const ROWS_PER_JSON = 5000

/**
 * One statement per {@link ROWS_PER_JSON} rows, with every row in a single JSON parameter, so a
 * write costs a constant number of D1 queries however many rows it carries.
 */
export const jsonRowsStatements = <A>(
	sql: string,
	rows: ReadonlyArray<A>,
	toTuple: (row: A) => ReadonlyArray<string | number | null>,
): ReadonlyArray<Statement> =>
	Arr.map(Arr.chunksOf(rows, ROWS_PER_JSON), (chunk) =>
		statement(sql, encodeJsonParam(Arr.map(chunk, toTuple))),
	)

/** Run statements as one D1 batch: all apply or none do. Returns each statement's rows, in order. */
export const d1Batch = (
	db: D1Database,
	operation: string,
	statements: ReadonlyArray<Statement>,
): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, StoreError> =>
	Arr.isReadonlyArrayNonEmpty(statements)
		? Effect.tryPromise({
				try: () => db.batch(Arr.map(statements, (s) => db.prepare(s.sql).bind(...s.params))),
				catch: (cause) => new StoreError({ operation, message: messageOf(cause), cause }),
			}).pipe(
				Effect.map((results) => Arr.map(results, (result): ReadonlyArray<unknown> => result.results)),
				Effect.tap(() =>
					Effect.annotateCurrentSpan({ "maple.internal.d1.statements": statements.length }),
				),
				Effect.withSpan("internal.d1.batch", {
					kind: "client",
					attributes: {
						"db.system.name": "sqlite",
						"db.namespace": INTERNAL_D1_DATABASE,
						"db.operation.name": operation,
					},
				}),
			)
		: Effect.succeed([])

/** Run one statement and decode its rows. */
export const d1Query = <A>(
	db: D1Database,
	operation: string,
	row: Schema.Decoder<A>,
	s: Statement,
): Effect.Effect<ReadonlyArray<A>, StoreError> =>
	d1Batch(db, operation, [s]).pipe(
		Effect.flatMap((results) => decodeRows(operation, row, Arr.flatten(results))),
	)

/** Decode one statement's rows, as a `StoreError` when D1 returns something unexpected. */
export const decodeRows = <A>(
	operation: string,
	row: Schema.Decoder<A>,
	rows: unknown,
): Effect.Effect<ReadonlyArray<A>, StoreError> =>
	Schema.decodeUnknownEffect(Schema.Array(row))(rows).pipe(
		Effect.mapError((error) => new StoreError({ operation, message: error.message })),
	)

/** Rows of the batch result at `index`, empty when the batch had fewer statements. */
export const rowsAt = (
	results: ReadonlyArray<ReadonlyArray<unknown>>,
	index: number,
): ReadonlyArray<unknown> => Option.getOrElse(Arr.get(results, index), (): ReadonlyArray<unknown> => [])
