import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, Effect, Number as Num, Record as Rec, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { writeBackupConfig } from "@maple/local-server/checkpoints"
import { __testables, RequestQuiescenceGate } from "@maple/local-server/serve"
import { type OpenedStore, openStore, serveCheckpointWith } from "./eventing-test-support"
import { describeWithChdb } from "./libchdb-test-support"

const TOKEN = "maintenance-secret"
const FILLER_ROWS = 60_000
/** Many files, since the engine looks for a cancelled copy only between two of them. */
const FILLER_PARTS = 60
/** With this many bytes per second the filler keeps a copy running while the tests act on the store. */
const COPY_SPEED = 15_000_000
const FILLER = `INSERT INTO filler SELECT number, randomString(1000) FROM numbers(${FILLER_ROWS})`

describeWithChdb("checkpoint copy beside live requests", () => {
	const root = mkdtempSync(join(tmpdir(), "maple-checkpoint-backup-"))
	const dataDir = join(root, "data")
	let db: Chdb
	let control: OpenedStore

	const scalar = (sql: string): string => Str.trim(db.query(sql, "TSVRaw"))
	const lines = (sql: string): ReadonlyArray<string> =>
		Arr.filter(Str.split("\n")(scalar(sql)), Str.isNonEmpty)
	const statusOf = (id: string): string =>
		scalar(`SELECT toString(status) FROM system.backups WHERE id = '${id}'`)
	const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

	/** Rows per table. Merges may fold the rows of a merging engine at any time, so those count with FINAL. */
	const counts = (database: string): Record<string, number> =>
		Rec.fromEntries(
			Arr.map(
				lines(
					`SELECT name || ' ' || (engine = 'MergeTree' ? '' : 'FINAL') FROM system.tables
					 WHERE database = '${database}' AND engine LIKE '%MergeTree' ORDER BY name`,
				),
				(row): [string, number] => {
					const table = Str.replace(/ .*/, "")(row)
					return [table, Number(scalar(`SELECT count() FROM ${database}.${row}`))]
				},
			),
		)

	const checkpoint = (
		gate: RequestQuiescenceGate,
		id: string,
		store = control,
		signal: AbortSignal | null = null,
	) => {
		mkdirSync(join(dataDir, "backups", "snapshots", id), { recursive: true })
		return serveCheckpointWith(
			store,
			__testables.handleCheckpointBackup(
				db,
				dataDir,
				gate,
				TOKEN,
				new Request("http://127.0.0.1/local/checkpoint/backup", {
					method: "POST",
					headers: { "x-maple-maintenance-token": TOKEN },
					body: JSON.stringify({ checkpointId: id }),
					signal,
				}),
			),
		)
	}

	/** Resolves once the copy of `id` runs and requests are admitted again. */
	const copying = async (gate: RequestQuiescenceGate, id: string): Promise<void> => {
		const leave = gate.enter()
		leave?.()
		const status = statusOf(id)
		if (leave !== null && status === "CREATING_BACKUP") return
		if (status !== "" && status !== "CREATING_BACKUP")
			throw new Error(`the copy ended early as ${status}`)
		await pause(1)
		return copying(gate, id)
	}

	const insert = (n: number): void => {
		db.exec(
			`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, Body) SELECT 'local', now64(9), now(), 'writer', '${n}'`,
		)
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, SpanName, SpanKind, ServiceName, StatusCode)
			 SELECT 'local', now64(9), 'trace-${n}', 'span-${n}', 'work', 'Server', 'writer', 'Error'`,
		)
	}

	beforeAll(async () => {
		const configFile = join(root, "config.xml")
		writeBackupConfig(configFile)
		db = Chdb.open({ dataDir, schemaSql, configFile })
		db.exec(
			`CREATE TABLE filler (n UInt64, data String) ENGINE = MergeTree PARTITION BY n % ${FILLER_PARTS} ORDER BY n`,
		)
		db.exec(`SET max_backup_bandwidth = ${COPY_SPEED}`)
		control = await openStore(dataDir)
	}, 60_000)

	afterAll(async () => {
		await control?.close()
		db?.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("holds exactly the rows stored when the control database was captured", async () => {
		db.exec(FILLER)
		const gate = new RequestQuiescenceGate()
		const id = randomUUID()
		let written = 0
		let refused = 0
		let running = true
		/** Stores one export after another, as a client that never stops sending. */
		const write = async (): Promise<void> => {
			if (!running) return
			const leave = gate.enter()
			if (leave === null) refused = Num.increment(refused)
			else {
				insert(written)
				written = Num.increment(written)
				leave()
			}
			await pause(1)
			return write()
		}
		const writer = write()
		await pause(300)

		let atCapture: Record<string, number> = {}
		let writtenAtCapture = 0
		const store = {
			...control,
			captureSnapshot: Effect.tap(control.captureSnapshot, () =>
				Effect.sync(() => {
					atCapture = counts("default")
					writtenAtCapture = written
				}),
			),
		}
		const answer = checkpoint(gate, id, store)
		await copying(gate, id)

		// One copy at a time, and the refusal leaves the running one alone.
		const second = randomUUID()
		const refusal = await checkpoint(gate, second)
		expect(refusal.status).toBe(409)
		expect(statusOf(second)).toBe("")

		// The parts being copied go away under the copy: merged, and dropped.
		db.exec("OPTIMIZE TABLE logs FINAL")
		db.exec("ALTER TABLE filler DROP PARTITION 0")
		expect(statusOf(id)).toBe("CREATING_BACKUP")

		const response = await answer
		expect(await response.text()).toContain(id)
		expect(response.status).toBe(200)
		expect(statusOf(id)).toBe("BACKUP_CREATED")
		running = false
		await writer

		db.exec(
			`RESTORE DATABASE default AS restored FROM Disk('default', 'backups/snapshots/${id}/backup')
			 SETTINGS allow_different_database_def = true`,
		)
		const restored = counts("restored")
		expect(restored).toEqual(atCapture)
		expect(restored.filler).toBe(FILLER_ROWS)
		expect(restored.logs).toBe(writtenAtCapture)
		expect(restored.traces).toBe(writtenAtCapture)
		expect(restored.error_events).toBe(writtenAtCapture)
		// Without these the test would pass on a store nobody wrote to.
		expect(writtenAtCapture).toBeGreaterThan(0)
		expect(written).toBeGreaterThan(writtenAtCapture)
		expect(Number(scalar("SELECT count() FROM logs"))).toBe(written)
		console.log(
			`${written} exports, ${writtenAtCapture} before the capture, ${refused} refused while the gate was closed`,
		)
		db.exec("DROP DATABASE restored")
	}, 60_000)

	test("shutdown stops the copy, waits for it, and leaves the store clean", async () => {
		db.exec(FILLER)
		const gate = new RequestQuiescenceGate()
		const id = randomUUID()
		const answer = Promise.allSettled([checkpoint(gate, id)])
		await copying(gate, id)
		await gate.shutdown()
		expect(statusOf(id)).toMatch(/^BACKUP_(CANCELLED|FAILED)$/)
		expect(gate.leavesStoreClean()).toBe(true)
		const [outcome] = await answer
		expect(outcome?.status).toBe("rejected")
	}, 60_000)

	test("stops the copy once the client has left, and the next checkpoint succeeds", async () => {
		const gate = new RequestQuiescenceGate()
		const id = randomUUID()
		const client = new AbortController()
		const answer = checkpoint(gate, id, control, client.signal)
		await copying(gate, id)
		client.abort()
		expect((await answer).status).toBe(400)
		expect(statusOf(id)).toMatch(/^BACKUP_(CANCELLED|FAILED)$/)

		const next = randomUUID()
		expect((await checkpoint(gate, next)).status).toBe(200)
		expect(statusOf(next)).toBe("BACKUP_CREATED")
	}, 60_000)
})
