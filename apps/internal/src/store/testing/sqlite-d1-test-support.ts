/**
 * A D1-compatible database over node:sqlite for tests, with the app's migration applied, so the
 * store and collector SQL runs against real SQLite. `batch` is one transaction, as on D1.
 */
import { Array as Arr, Cause, Effect, Exit, Schema } from "effect"
import { readFileSync } from "node:fs"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"

const MIGRATION = new URL("../migrations/0001_init.sql", import.meta.url)

type Row = Record<string, unknown>

const meta = (changes: number): D1Meta & Record<string, unknown> => ({
	duration: 0,
	size_after: 0,
	rows_read: 0,
	rows_written: changes,
	last_row_id: 0,
	changed_db: changes > 0,
	changes,
})

// The overload hands callers the row type they ask for; they decode what they read.
function resultOf<T>(rows: ReadonlyArray<Row>): D1Result<T>
function resultOf(rows: ReadonlyArray<Row>): D1Result<Row> {
	return { success: true, meta: meta(0), results: [...rows] }
}

/** What D1 binds: booleans become 0 or 1, anything else that is not SQL is refused. */
const BindValue = Schema.Union([Schema.Null, Schema.Number, Schema.String, Schema.BigInt, Schema.Boolean])
const decodeParams = Schema.decodeUnknownEffect(Schema.Array(BindValue))
const toInput = (value: typeof BindValue.Type): SQLInputValue =>
	typeof value === "boolean" ? (value ? 1 : 0) : value

/** What the test D1 rejects with; its message is SQLite's, as D1's would be. */
export class SqliteD1Error extends Schema.TaggedError<SqliteD1Error>()("SqliteD1Error", {
	message: Schema.String,
}) {}

const toError = (cause: unknown): SqliteD1Error =>
	new SqliteD1Error({ message: cause instanceof Error ? cause.message : String(cause) })

/** Run a test-double effect as the Promise D1's API returns, rejecting with the error itself. */
const toPromise = <A>(effect: Effect.Effect<A, SqliteD1Error>): Promise<A> =>
	Effect.runPromiseExit(effect).then((exit) =>
		Exit.match(exit, {
			onSuccess: (value) => value,
			onFailure: (cause) => Promise.reject(Cause.squash(cause)),
		}),
	)

class SqliteStatement implements D1PreparedStatement {
	constructor(
		readonly sqlite: DatabaseSync,
		readonly sql: string,
		readonly params: ReadonlyArray<unknown>,
	) {}

	bind(...values: Array<unknown>): D1PreparedStatement {
		return new SqliteStatement(this.sqlite, this.sql, values)
	}

	rows(): Effect.Effect<ReadonlyArray<Row>, SqliteD1Error> {
		const { sqlite, sql } = this
		return decodeParams(this.params).pipe(
			Effect.mapError(
				(error) => new SqliteD1Error({ message: `unsupported D1 bind value: ${error.message}` }),
			),
			Effect.flatMap((params) =>
				Effect.try({
					try: () => sqlite.prepare(sql).all(...Arr.map(params, toInput)),
					catch: toError,
				}),
			),
		)
	}

	first<T>(colName?: string): Promise<T | null>
	first(): Promise<never> {
		return Promise.reject(new Error("first is not supported by the test D1"))
	}

	run<T>(): Promise<D1Result<T>> {
		return this.all<T>()
	}

	all<T>(): Promise<D1Result<T>> {
		return toPromise(Effect.map(this.rows(), (rows) => resultOf<T>(rows)))
	}

	raw<T = Array<unknown>>(options: { columnNames: true }): Promise<[Array<string>, ...Array<T>]>
	raw<T = Array<unknown>>(options?: { columnNames?: false }): Promise<Array<T>>
	raw(): Promise<never> {
		return Promise.reject(new Error("raw is not supported by the test D1"))
	}
}

export class SqliteD1 implements D1Database {
	readonly sqlite: DatabaseSync
	/** Statements per batch call, for tests that count round trips. */
	readonly batches: Array<number> = []
	/** Set to make the next batch fail before it applies anything. */
	failNextBatch: string | null = null

	constructor() {
		this.sqlite = new DatabaseSync(":memory:")
		this.sqlite.exec(readFileSync(MIGRATION, "utf8"))
	}

	prepare(query: string): D1PreparedStatement {
		return new SqliteStatement(this.sqlite, query, [])
	}

	batch<T>(statements: Array<D1PreparedStatement>): Promise<Array<D1Result<T>>> {
		this.batches.push(statements.length)
		const failure = this.failNextBatch
		this.failNextBatch = null
		const { sqlite } = this
		const exec = (sql: string) => Effect.sync(() => sqlite.exec(sql))
		const transaction = Effect.gen(function* () {
			if (failure !== null) return yield* new SqliteD1Error({ message: failure })
			yield* exec("BEGIN")
			const results = yield* Effect.forEach(statements, (s) =>
				s instanceof SqliteStatement
					? Effect.map(s.rows(), (rows) => resultOf<T>(rows))
					: Effect.fail(new SqliteD1Error({ message: "foreign statement" })),
			).pipe(Effect.tapError(() => exec("ROLLBACK")))
			yield* exec("COMMIT")
			return results
		})
		return toPromise(transaction)
	}

	exec(query: string): Promise<D1ExecResult> {
		this.sqlite.exec(query)
		return Promise.resolve({ count: 0, duration: 0 })
	}

	withSession(): D1DatabaseSession {
		throw new Error("withSession is not supported by the test D1")
	}

	dump(): Promise<ArrayBuffer> {
		return Promise.reject(new Error("dump is not supported by the test D1"))
	}

	/** Read rows directly, for assertions. */
	all(sql: string, ...params: Array<SQLInputValue>): Array<Row> {
		return this.sqlite.prepare(sql).all(...params)
	}

	run(sql: string, ...params: Array<SQLInputValue>): void {
		this.sqlite.prepare(sql).run(...params)
	}
}
