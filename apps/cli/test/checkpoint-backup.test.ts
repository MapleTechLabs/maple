import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, Effect, Number as Num, Record as Rec, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { cancelCheckpointBackup } from "@maple/local-server/checkpoint-backup"
import {
	createCheckpoint,
	openRestoredBackup,
	readCheckpointState,
	writeBackupConfig,
} from "@maple/local-server/checkpoints"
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
	const counts = (): Record<string, number> =>
		Rec.fromEntries(
			Arr.map(
				lines(
					`SELECT name || ' ' || (engine = 'MergeTree' ? '' : 'FINAL') FROM system.tables
					 WHERE database = 'default' AND engine LIKE '%MergeTree' ORDER BY name`,
				),
				(row): [string, number] => {
					const table = Str.replace(/ .*/, "")(row)
					return [table, Number(scalar(`SELECT count() FROM ${row}`))]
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
		db.exec(FILLER)
		db.exec(`SET max_backup_bandwidth = ${COPY_SPEED}`)
		control = await openStore(dataDir)
	}, 60_000)

	afterAll(async () => {
		await control?.close()
		db?.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("shutdown stops the copy, waits for it, and leaves the store clean", async () => {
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

	test("the checkpoint command fails when the server is stopped during the copy", async () => {
		const gate = new RequestQuiescenceGate()
		// The command refuses to start beside copies of other tests that no state file names.
		rmSync(join(dataDir, "backups"), { recursive: true, force: true })
		writeFileSync(`${dataDir}.maintenance-token`, `${TOKEN}\n`)
		const started = Promise.withResolvers<string>()
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			development: false,
			fetch: async (req) => {
				started.resolve(JSON.parse(await req.clone().text()).checkpointId)
				return serveCheckpointWith(
					control,
					__testables.handleCheckpointBackup(db, dataDir, gate, TOKEN, req),
				)
			},
			error: () => new Response("stopped", { status: 500 }),
		})
		const command = Effect.runPromise(
			Effect.flip(
				createCheckpoint({ dataDir, host: "127.0.0.1", port: server.port ?? 0 }).pipe(
					Effect.provide(FetchHttpClient.layer),
				),
			),
		)
		try {
			// A command that fails before its request ends the wait with its error.
			const id = await Promise.race([started.promise, command.then((error) => Promise.reject(error))])
			await copying(gate, id)
			await gate.shutdown()
			expect(await command).toMatchObject({
				_tag: "@maple/cli/CheckpointCreateError",
				stage: "backup",
			})
			expect(statusOf(id)).toMatch(/^BACKUP_(CANCELLED|FAILED)$/)
			// No checkpoint was published.
			const published = await readCheckpointState(dataDir).then(() => "published", String)
			expect(published).toContain("checkpoint state missing")
		} finally {
			await server.stop(true)
		}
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
		// A cancel that comes after the copy ended changes nothing.
		await Effect.runPromise(cancelCheckpointBackup(db, next))
		expect(statusOf(next)).toBe("BACKUP_CREATED")
	}, 60_000)

	test("holds exactly the rows stored when the control database was captured", async () => {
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
		let atCapture: Record<string, number> = {}
		let writtenAtCapture = 0
		const store = {
			...control,
			captureSnapshot: Effect.tap(control.captureSnapshot, () =>
				Effect.sync(() => {
					atCapture = counts()
					writtenAtCapture = written
				}),
			),
		}
		const writer = write()
		try {
			await pause(300)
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
		} finally {
			// Also after a failed step, or the writer would go on into a closed database.
			running = false
			await writer
		}

		expect(Number(scalar("SELECT count() FROM logs"))).toBe(written)

		// Restored into a store of its own, by the code `maple restore` runs. One process has one connection.
		db.close()
		const restoreConfig = join(root, "restore.xml")
		writeBackupConfig(restoreConfig, dataDir)
		db = await Effect.runPromise(
			openRestoredBackup(restoreConfig, `backups/snapshots/${id}/backup`, join(root, "restored")),
		)
		const restored = counts()
		expect(restored).toEqual(atCapture)
		expect(restored.filler).toBe(FILLER_ROWS)
		expect(restored.logs).toBe(writtenAtCapture)
		expect(restored.traces).toBe(writtenAtCapture)
		expect(restored.error_events).toBe(writtenAtCapture)
		// Without these the test would pass on a store nobody wrote to.
		expect(writtenAtCapture).toBeGreaterThan(0)
		expect(written).toBeGreaterThan(writtenAtCapture)
		console.log(
			`${written} exports, ${writtenAtCapture} before the capture, ${refused} refused while the gate was closed`,
		)
	}, 60_000)
})
