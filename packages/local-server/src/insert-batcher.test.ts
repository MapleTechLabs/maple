import { expect, it } from "vitest"
import { Cause, Effect, Exit, Schema } from "effect"
import { ChdbClosedError } from "./chdb"
import { InsertBatcher, isInsertShutdownError, LocalInsertError } from "./insert-batcher"

/** A connection that refuses statements once closed, as `Chdb` does. */
const fakeDb = () => {
	const executed: string[] = []
	let closed = false
	return {
		executed,
		close: () => {
			closed = true
		},
		exec: (sql: string) => {
			if (closed) throw new ChdbClosedError({ message: "chDB connection is closed" })
			executed.push(sql)
		},
	}
}

const row = JSON.stringify({ TraceId: "t1", SpanId: "s1" })

it("InsertBatcher.close", async () => {
	{
		// commits an export queued just before shutdown instead of failing it on a closed connection
		const db = fakeDb()
		const batcher = new InsertBatcher(db)
		const pending = Effect.runPromiseExit(batcher.insert([{ datasource: "traces", ndjson: row }]))

		// Shutdown order: the batcher closes, then chDB, both before the queue's timer tick.
		batcher.close()
		db.close()

		expect(await pending).toEqual(Exit.succeed(1))
		expect(db.executed).toHaveLength(1)
	}
	{
		// refuses exports that arrive after close without touching the connection
		const db = fakeDb()
		const batcher = new InsertBatcher(db)
		batcher.close()

		const exit = await Effect.runPromiseExit(batcher.insert([{ datasource: "traces", ndjson: row }]))

		expect(Exit.isFailure(exit)).toBe(true)
		if (Exit.isFailure(exit)) {
			const error = Cause.squash(exit.cause)
			expect(Schema.is(LocalInsertError)(error)).toBe(true)
			if (Schema.is(LocalInsertError)(error)) expect(isInsertShutdownError(error)).toBe(true)
		}
		expect(db.executed).toEqual([])
		expect(
			isInsertShutdownError(
				new LocalInsertError({
					message: "failed",
					datasource: "traces",
					accepted: 0,
					shared: false,
					cause: new ChdbClosedError({ message: "closed" }),
				}),
			),
		).toBe(true)
		expect(
			isInsertShutdownError(
				new LocalInsertError({
					message: "failed",
					datasource: "traces",
					accepted: 0,
					shared: false,
					cause: new Error("memory limit exceeded"),
				}),
			),
		).toBe(false)
	}
})
