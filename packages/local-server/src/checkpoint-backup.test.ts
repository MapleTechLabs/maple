import { Array as Arr, Effect, Logger, String as Str } from "effect"
import { expect, test } from "vitest"
import { ChdbClosedError } from "./chdb"
import { cancelCheckpointBackup } from "./checkpoint-backup"

const row = (status: string) => JSON.stringify({ status, files: 1, error: "", queryId: "q" })
const outOfMemory = new Error("Code: 241. DB::Exception: Memory limit exceeded")

/** Cancels against an engine that answers progress reads in this order and refuses the first `failedKills` KILLs. */
const cancel = async (reads: ReadonlyArray<string | Error>, failedKills = 0) => {
	const unread = [...reads]
	const kills: string[] = []
	const logs: string[] = []
	const db = {
		query: () => {
			const next = unread.shift() ?? new ChdbClosedError({ message: "read after the copy ended" })
			if (next instanceof Error) throw next
			return next
		},
		exec: (sql: string) => {
			kills.push(sql)
			if (kills.length <= failedKills) throw outOfMemory
		},
	}
	await Effect.runPromise(
		cancelCheckpointBackup(db, "id").pipe(
			Effect.provide(Logger.layer([Logger.make(({ message }) => logs.push(String(message)))])),
		),
	)
	return { unread: unread.length, kills, logs }
}

test("cancelCheckpointBackup", async () => {
	{
		// a failed read or KILL is tried again until the copy has ended, and logged once
		const running = row("CREATING_BACKUP")
		const { unread, kills, logs } = await cancel(
			[outOfMemory, running, outOfMemory, running, row("BACKUP_CANCELLED")],
			1,
		)
		expect(unread).toBe(0)
		expect(kills).toHaveLength(2)
		expect(Arr.every(kills, Str.startsWith("KILL QUERY WHERE query_id = 'q'"))).toBe(true)
		expect(logs).toHaveLength(1)
		expect(logs[0]).toContain("Memory limit exceeded")
	}
	{
		// a read without a row means the engine never knew the copy
		expect(await cancel(["", row("CREATING_BACKUP")])).toEqual({ unread: 1, kills: [], logs: [] })
	}
	{
		// a read that throws or cannot be decoded does not
		for (const failed of [outOfMemory, "{", "{}"]) {
			const { unread, kills, logs } = await cancel([failed, row("BACKUP_CANCELLED")])
			expect({ unread, kills, logged: logs.length }).toEqual({ unread: 0, kills: [], logged: 1 })
		}
	}
	{
		// nothing left to stop: the copy ended, or the engine is closed
		for (const read of [row("BACKUP_CREATED"), new ChdbClosedError({ message: "closed" })])
			expect(await cancel([read])).toEqual({ unread: 0, kills: [], logs: [] })
	}
})
