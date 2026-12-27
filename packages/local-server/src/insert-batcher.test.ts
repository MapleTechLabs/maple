import { expect, it } from "vitest"
import { Cause, Effect, Exit, Logger, Schema } from "effect"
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

it("says in the server's own output which rows were not stored, except while shutting down", async () => {
	const logs: string[] = []
	const insert = (cause: Error) =>
		Effect.runPromiseExit(
			new InsertBatcher({
				exec: () => {
					throw cause
				},
			})
				.insert([{ datasource: "traces", ndjson: row }])
				.pipe(
					Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(String(message)))])),
				),
		)

	await insert(new ChdbClosedError({ message: "chDB connection is closed" }))
	expect(logs).toEqual([])
	await insert(new Error("Code: 243. No space left on device"))
	expect(logs).toEqual(["rows for traces were not stored: Code: 243. No space left on device"])
})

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
					cause: new Error("memory limit exceeded"),
				}),
			),
		).toBe(false)
	}
})
