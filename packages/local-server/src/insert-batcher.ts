// Coalesces the chDB inserts of concurrent OTLP exports. chDB runs one
// statement at a time on the JS thread, and a traces insert costs nearly the
// same for one span as for fifty, so exports that each insert on arrival
// wait for every insert ahead of them. Exports queued together share one insert
// per datasource instead, and each still answers only after its rows commit.
//
// The window is one timer tick. While an insert runs, the thread is blocked and
// new requests wait in the socket; once it returns, they are all read before
// the next tick and go into one insert. So a lone export waits for nothing,
// and the busier the server, the larger each insert.

import { Number as Num, Effect, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { ChdbClosedError, type Chdb } from "./chdb"
import {
	buildBatchedInsertStatements,
	buildInsertStatements,
	hasInsertTemplate,
	type InsertStatement,
	MAX_ESCAPED_PAYLOAD_BYTES,
} from "./inserts"
import { describeError } from "./store-errors"

export interface InsertBatch {
	readonly datasource: string
	readonly ndjson: string
}

export const SERVER_SHUTTING_DOWN_CAUSE = "local server is shutting down"

/** True when an insert failed only because the local server or chDB is shutting down. */
export const isInsertShutdownError = (error: LocalInsertError): boolean =>
	error.cause === SERVER_SHUTTING_DOWN_CAUSE || Schema.is(ChdbClosedError)(error.cause)

/** An export's insert failed. Its rows before `datasource` are committed, its later ones are not. */
export class LocalInsertError extends Schema.TaggedError<LocalInsertError>()("@maple/cli/LocalInsertError", {
	message: Schema.String,
	datasource: Schema.String,
	/** Rows committed before the failure. */
	accepted: Schema.Number,
	cause: Schema.Defect(),
}) {}

/**
 * The engine's codes for a row it cannot read, collected by reading bad rows of every input
 * type. It reads all rows of a statement before it writes one.
 */
const UNREADABLE_ROW_CODES: ReadonlySet<string> = new Set([
	"25", // CANNOT_PARSE_ESCAPE_SEQUENCE
	"26", // CANNOT_PARSE_QUOTED_STRING
	"27", // CANNOT_PARSE_INPUT_ASSERTION_FAILED
	"41", // CANNOT_PARSE_DATETIME
	"72", // CANNOT_PARSE_NUMBER
	"117", // INCORRECT_DATA
	"130", // CANNOT_READ_ARRAY_FROM_TEXT
	"467", // CANNOT_PARSE_BOOL
])
const TOO_MANY_PARTS = "252"
const ENGINE_ERROR_CODE = /^Code: (\d+)\./

/**
 * Whether a failed insert left no row in any table: a row the engine cannot read, or more
 * partitions than one insert may touch, which the base table refuses before any table is
 * written. The same errors from a view say so, and then rows may be stored.
 */
const storedNothing = (cause: unknown): boolean => {
	if (!(cause instanceof Error) || Str.includes("while pushing to view")(cause.message)) return false
	const code = ENGINE_ERROR_CODE.exec(cause.message)?.[1] ?? ""
	return (
		UNREADABLE_ROW_CODES.has(code) ||
		(code === TOO_MANY_PARTS && Str.includes("Too many partitions for single INSERT")(cause.message))
	)
}

interface QueuedExport {
	readonly batches: ReadonlyArray<InsertBatch>
	readonly settle: (outcome: Result.Result<number, LocalInsertError>) => void
	accepted: number
	failure: { readonly datasource: string; readonly cause: unknown } | undefined
}

/** One export's rows of one datasource, the unit a shared statement carries. */
interface QueuedPart {
	readonly queued: QueuedExport
	readonly ndjson: string
}

const byDatasource = (a: InsertBatch, b: InsertBatch) =>
	a.datasource < b.datasource ? -1 : a.datasource > b.datasource ? 1 : 0

/**
 * Queues each export's rows until the next timer tick, or until a statement's
 * worth is queued, then inserts them all. Every other statement on the
 * connection runs {@link InsertBatcher.flush} first (`Chdb.beforeEachStatement`),
 * so statements still run in the order the requests asked for them.
 */
export class InsertBatcher {
	readonly #db: Pick<Chdb, "exec">
	#queue: QueuedExport[] = []
	#queuedBytes = 0
	#timer: ReturnType<typeof setTimeout> | undefined
	#closed = false

	constructor(db: Pick<Chdb, "exec">) {
		this.#db = db
	}

	/** Builds the batcher that every statement on `db` flushes first. */
	static attach(db: Chdb): InsertBatcher {
		const batcher = new InsertBatcher(db)
		db.beforeEachStatement(() => batcher.flush())
		return batcher
	}

	/**
	 * Commit everything queued and refuse later exports. Runs before chDB closes, so an
	 * accepted export never meets a closed connection on the next tick.
	 */
	close(): void {
		this.#closed = true
		this.flush()
	}

	/** Succeeds with the rows committed once they all are; fails at the first insert that fails. */
	insert(batches: ReadonlyArray<InsertBatch>): Effect.Effect<number, LocalInsertError> {
		return Effect.flatMap(
			Effect.promise(() => this.#enqueue(batches)),
			Effect.fromResult,
		).pipe(
			// Many exporters drop the response body, so the server's own output has to say it too.
			Effect.tapError((error) =>
				isInsertShutdownError(error)
					? Effect.void
					: Effect.logError(
							`rows for ${error.datasource} were not stored: ${Str.slice(0, 500)(describeError(error.cause))}`,
						),
			),
		)
	}

	#enqueue(batches: ReadonlyArray<InsertBatch>): Promise<Result.Result<number, LocalInsertError>> {
		const unknown = Arr.findFirst(batches, (batch) => !hasInsertTemplate(batch.datasource))
		if (Option.isSome(unknown))
			return Promise.resolve(
				Result.fail(failed(0, { datasource: unknown.value.datasource, cause: "no insert mapping" })),
			)
		if (batches.length === 0) return Promise.resolve(Result.succeed(0))
		const first = batches[0]
		if (this.#closed && first !== undefined)
			return Promise.resolve(
				Result.fail(failed(0, { datasource: first.datasource, cause: SERVER_SHUTTING_DOWN_CAUSE })),
			)
		const { promise, resolve } = Promise.withResolvers<Result.Result<number, LocalInsertError>>()
		// Each export inserts its datasources in name order, the one order flush can keep
		// for every export at once, so its rows before a failed insert are always the same.
		this.#queue.push({
			batches: [...batches].sort(byDatasource),
			settle: resolve,
			accepted: 0,
			failure: undefined,
		})
		// Escaping only grows the payload, so this undercounts by the escaped `\` and `'`.
		for (const batch of batches)
			this.#queuedBytes = Num.sum(this.#queuedBytes, Buffer.byteLength(batch.ndjson, "utf8"))
		if (this.#queuedBytes >= MAX_ESCAPED_PAYLOAD_BYTES) this.flush()
		// @effect-diagnostics-next-line globalTimers:off -- Promise-based batcher behind Bun's server
		else this.#timer ??= setTimeout(() => this.flush(), 0)
		return promise
	}

	/** Insert everything queued now, one datasource at a time. Never throws, and settles every export it took. */
	flush(): void {
		clearTimeout(this.#timer)
		this.#timer = undefined
		const queue = this.#queue
		if (queue.length === 0) return
		this.#queue = []
		this.#queuedBytes = 0
		const datasources = [
			...new Set(Arr.flatMap(queue, ({ batches }) => Arr.map(batches, ({ datasource }) => datasource))),
		].sort()
		for (const datasource of datasources) {
			// An export whose insert already failed stops there, as it did when it inserted alone.
			const parts = Arr.flatMap(queue, (owner): QueuedPart[] => {
				if (owner.failure !== undefined) return []
				const own = Arr.filter(owner.batches, (batch) => batch.datasource === datasource)
				return own.length === 0
					? []
					: [
							{
								queued: owner,
								ndjson: Arr.join(
									Arr.map(own, (batch) => batch.ndjson),
									"\n",
								),
							},
						]
			})
			// Whatever throws here, every export still settles below rather than waiting forever.
			const inserted = Result.try(() => this.#insertDatasource(datasource, parts))
			if (Result.isFailure(inserted))
				for (const { queued } of parts) queued.failure ??= { datasource, cause: inserted.failure }
		}
		for (const owner of queue)
			owner.settle(
				owner.failure === undefined
					? Result.succeed(owner.accepted)
					: Result.fail(failed(owner.accepted, owner.failure)),
			)
	}

	#insertDatasource(datasource: string, parts: ReadonlyArray<QueuedPart>): void {
		const statements = buildBatchedInsertStatements(
			datasource,
			Arr.map(parts, (part) => ({ owner: part, ndjson: part.ndjson })),
		)
		for (const statement of statements) {
			// Only an export split over several statements can have failed in an earlier one.
			if (Arr.some(statement.parts, ({ owner }) => owner.queued.failure !== undefined)) continue
			const inserted = Result.try(() => this.#db.exec(statement.sql))
			if (Result.isSuccess(inserted))
				for (const { owner, rowCount } of statement.parts)
					owner.queued.accepted = Num.sum(owner.queued.accepted, rowCount)
			else if (statement.parts.length === 1 && statement.parts[0] !== undefined) {
				const { queued } = statement.parts[0].owner
				// A small statement can still go in: it holds fewer days, or ends before the bad row.
				if (statement.smaller !== undefined && storedNothing(inserted.failure))
					this.#insertInOrder(datasource, queued, statement.smaller())
				else queued.failure = { datasource, cause: inserted.failure }
			} else
				this.#retryAlone(
					datasource,
					Arr.map(statement.parts, ({ owner }) => owner),
					inserted.failure,
				)
		}
	}

	/**
	 * A shared statement fails whole, so retry each export alone and only the one
	 * with a row the engine refuses fails. Two failures in a row read as the table
	 * failing for everyone (too many parts, memory), and the rest fail untried.
	 */
	#retryAlone(datasource: string, parts: ReadonlyArray<QueuedPart>, cause: unknown): void {
		let failedInARow = 0
		for (const part of parts) {
			if (failedInARow >= 2) part.queued.failure = { datasource, cause }
			else
				failedInARow = this.#insertInOrder(
					datasource,
					part.queued,
					buildInsertStatements(datasource, part.ndjson),
				)
					? 0
					: Num.increment(failedInARow)
		}
	}

	/** Inserts one export's statements until one fails. */
	#insertInOrder(
		datasource: string,
		queued: QueuedExport,
		statements: ReadonlyArray<InsertStatement>,
	): boolean {
		for (const statement of statements) {
			const inserted = Result.try(() => this.#db.exec(statement.sql))
			if (Result.isFailure(inserted)) {
				queued.failure = { datasource, cause: inserted.failure }
				return false
			}
			queued.accepted = Num.sum(queued.accepted, statement.rowCount)
		}
		return true
	}
}

const failed = (accepted: number, failure: { readonly datasource: string; readonly cause: unknown }) =>
	new LocalInsertError({
		message: `chDB insert (${failure.datasource}) failed`,
		datasource: failure.datasource,
		accepted,
		cause: failure.cause,
	})
