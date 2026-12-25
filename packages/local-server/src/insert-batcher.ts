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

import { Number as Num, Effect, Option, Result, Schema, Array as Arr } from "effect"
import { ChdbClosedError, type Chdb } from "./chdb"
import {
	buildBatchedInsertStatements,
	buildInsertStatements,
	buildRowCheckSql,
	hasInsertTemplate,
	MAX_ESCAPED_PAYLOAD_BYTES,
} from "./inserts"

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
	/** `cause` is about an insert shared with other exports, and may quote their rows. */
	shared: Schema.Boolean,
	cause: Schema.Defect(),
}) {}

/** What the sender may read about the failure: never an engine error that can quote another sender's rows. */
export const insertErrorDetail = (error: LocalInsertError, describe: (cause: unknown) => string): string =>
	error.shared
		? "an insert it shared with other exports failed, so its rows may be stored only in part"
		: describe(error.cause)

/**
 * Row checks after one failed insert. Finding one bad export among 256 takes 17, and
 * they block the JS thread, so exports still unchecked after this many are retried alone.
 */
export const MAX_ROW_CHECKS = 64

interface InsertFailure {
	readonly datasource: string
	readonly cause: unknown
	readonly shared: boolean
}

/**
 * The engine's codes for a row it cannot read, collected by reading bad rows of every input
 * type. Any other code may be about the engine or the whole statement.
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
const ENGINE_ERROR_CODE = /^Code: (\d+)\./

const isUnreadableRowError = (cause: unknown): boolean =>
	cause instanceof Error &&
	Option.exists(Option.fromNullishOr(ENGINE_ERROR_CODE.exec(cause.message)?.[1]), (code) =>
		UNREADABLE_ROW_CODES.has(code),
	)

interface QueuedExport {
	readonly batches: ReadonlyArray<InsertBatch>
	readonly settle: (outcome: Result.Result<number, LocalInsertError>) => void
	accepted: number
	failure: InsertFailure | undefined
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
	readonly #maxPayloadBytes: number
	#queue: QueuedExport[] = []
	#queuedBytes = 0
	#timer: ReturnType<typeof setTimeout> | undefined
	#closed = false

	/** `maxPayloadBytes` is lowered only by the simulation, to split statements with small rows. */
	constructor(db: Pick<Chdb, "exec">, maxPayloadBytes = MAX_ESCAPED_PAYLOAD_BYTES) {
		this.#db = db
		this.#maxPayloadBytes = maxPayloadBytes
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
		)
	}

	#enqueue(batches: ReadonlyArray<InsertBatch>): Promise<Result.Result<number, LocalInsertError>> {
		const unknown = Arr.findFirst(batches, (batch) => !hasInsertTemplate(batch.datasource))
		if (Option.isSome(unknown))
			return Promise.resolve(
				Result.fail(
					failed(0, {
						datasource: unknown.value.datasource,
						cause: "no insert mapping",
						shared: false,
					}),
				),
			)
		if (batches.length === 0) return Promise.resolve(Result.succeed(0))
		const first = batches[0]
		if (this.#closed && first !== undefined)
			return Promise.resolve(
				Result.fail(
					failed(0, {
						datasource: first.datasource,
						cause: SERVER_SHUTTING_DOWN_CAUSE,
						shared: false,
					}),
				),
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
		if (this.#queuedBytes >= this.#maxPayloadBytes) this.flush()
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
				for (const { queued } of parts)
					queued.failure ??= { datasource, cause: inserted.failure, shared: true }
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
			this.#maxPayloadBytes,
		)
		for (const statement of statements) {
			// Only an export split over several statements can have failed in an earlier one.
			if (Arr.some(statement.parts, ({ owner }) => owner.queued.failure !== undefined)) continue
			const inserted = Result.try(() => this.#db.exec(statement.sql))
			if (Result.isSuccess(inserted))
				for (const { owner, rowCount } of statement.parts)
					owner.queued.accepted = Num.sum(owner.queued.accepted, rowCount)
			else if (statement.parts.length === 1 && statement.parts[0] !== undefined)
				statement.parts[0].owner.queued.failure = {
					datasource,
					cause: inserted.failure,
					shared: false,
				}
			else
				this.#retry(
					datasource,
					Arr.map(statement.parts, ({ owner }) => owner),
					inserted.failure,
				)
		}
	}

	/**
	 * A shared statement fails whole. The engine reads every row before it writes one, so
	 * a row it cannot read means nothing was stored: find the exports with such rows by
	 * reading alone, in halves, and insert the others together. After any other failure
	 * each export is inserted alone.
	 */
	#retry(datasource: string, parts: ReadonlyArray<QueuedPart>, cause: unknown): void {
		if (!isUnreadableRowError(cause)) return this.#insertEachAlone(datasource, parts, cause)
		const readable: QueuedPart[] = []
		const unchecked: QueuedPart[] = []
		let unreadable = 0
		let checks = 0
		const check = (half: ReadonlyArray<QueuedPart>): void => {
			if (checks >= MAX_ROW_CHECKS) {
				unchecked.push(...half)
				return
			}
			checks = Num.increment(checks)
			const sql = buildRowCheckSql(
				datasource,
				Arr.join(
					Arr.map(half, ({ ndjson }) => ndjson),
					"\n",
				),
			)
			const read = Result.try(() => this.#db.exec(sql))
			const [first] = half
			if (Result.isSuccess(read)) readable.push(...half)
			else if (half.length === 1 && first !== undefined) {
				if (isUnreadableRowError(read.failure)) {
					unreadable = Num.increment(unreadable)
					first.queued.failure = { datasource, cause: read.failure, shared: false }
				} else unchecked.push(first)
			} else {
				const [left, right] = Arr.splitAt(half, Math.ceil(Num.divideUnsafe(half.length, 2)))
				check(left)
				check(right)
			}
		}
		check(parts)
		if (unreadable === 0) return this.#insertEachAlone(datasource, parts, cause)
		this.#insertDatasource(datasource, readable)
		this.#insertEachAlone(datasource, unchecked, cause)
	}

	/**
	 * Two failures in a row read as the table failing for everyone (too many parts,
	 * memory), and the rest fail untried.
	 */
	#insertEachAlone(datasource: string, parts: ReadonlyArray<QueuedPart>, cause: unknown): void {
		let failedInARow = 0
		for (const part of parts) {
			if (failedInARow >= 2) part.queued.failure = { datasource, cause, shared: true }
			else failedInARow = this.#insertAlone(datasource, part) ? 0 : Num.increment(failedInARow)
		}
	}

	#insertAlone(datasource: string, part: QueuedPart): boolean {
		for (const statement of buildInsertStatements(datasource, part.ndjson, this.#maxPayloadBytes)) {
			const inserted = Result.try(() => this.#db.exec(statement.sql))
			if (Result.isFailure(inserted)) {
				part.queued.failure = { datasource, cause: inserted.failure, shared: false }
				return false
			}
			part.queued.accepted = Num.sum(part.queued.accepted, statement.rowCount)
		}
		return true
	}
}

const failed = (accepted: number, failure: InsertFailure) =>
	new LocalInsertError({
		message: `chDB insert (${failure.datasource}) failed`,
		datasource: failure.datasource,
		accepted,
		shared: failure.shared,
		cause: failure.cause,
	})
