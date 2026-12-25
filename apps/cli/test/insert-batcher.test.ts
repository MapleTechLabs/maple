import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { DateTime, Effect, Result, Array as Arr, String as Str } from "effect"
import { Chdb } from "@maple/local-server/chdb"
import { type InsertBatch, InsertBatcher } from "@maple/local-server/insert-batcher"
import { buildInsertStatements, MAX_ESCAPED_PAYLOAD_BYTES } from "@maple/local-server/inserts"
import { encodeLogs } from "@maple/local-server/otlp/encode"
import { describeWithChdb } from "./libchdb-test-support"

const rows = (...bodies: string[]) =>
	Arr.join(
		Arr.map(bodies, (body) => JSON.stringify({ body })),
		"\n",
	)

const recording = (fails: (sql: string) => boolean = () => false) => {
	const statements: string[] = []
	const db = {
		exec: (sql: string) => {
			statements.push(sql)
			if (fails(sql)) throw new Error("insert refused")
		},
	}
	const batcher = new InsertBatcher(db)
	return { statements, insert: (batches: ReadonlyArray<InsertBatch>) => outcome(batcher.insert(batches)) }
}

/** `{ accepted }` on success, `{ accepted, failure: { datasource } }` on failure. */
const outcome = (effect: ReturnType<InsertBatcher["insert"]>) =>
	Effect.runPromise(Effect.result(effect)).then((result) =>
		Result.isSuccess(result)
			? { accepted: result.success }
			: { accepted: result.failure.accepted, failure: { datasource: result.failure.datasource } },
	)

test("InsertBatcher", async () => {
	{
		// exports queued together share one insert, and each counts only its own rows
		const { statements, insert } = recording()
		const outcomes = await Promise.all([
			insert([{ datasource: "logs", ndjson: rows("a1") }]),
			insert([{ datasource: "logs", ndjson: rows("b1", "b2") }]),
			insert([{ datasource: "logs", ndjson: rows("c1", "c2", "c3") }]),
		])
		expect(outcomes).toEqual([{ accepted: 1 }, { accepted: 2 }, { accepted: 3 }])
		expect(statements).toHaveLength(1)
		for (const body of ["a1", "b2", "c3"]) expect(statements[0]).toContain(body)
	}
	{
		// a failed insert fails the exports in it, and their later rows are not inserted
		const { statements, insert } = recording((sql) => Str.startsWith("INSERT INTO logs")(sql))
		const [a, b] = await Promise.all([
			insert([
				{ datasource: "logs", ndjson: rows("a-log") },
				{ datasource: "traces", ndjson: rows("a-span") },
			]),
			insert([{ datasource: "traces", ndjson: rows("b-span") }]),
		])
		expect(a).toMatchObject({ accepted: 0, failure: { datasource: "logs" } })
		expect(b).toEqual({ accepted: 1 })
		const traces = Arr.filter(statements, (sql) => Str.startsWith("INSERT INTO traces")(sql))
		expect(traces).toHaveLength(1)
		expect(traces[0]).toContain("b-span")
		expect(traces[0]).not.toContain("a-span")
	}
	{
		// an export meets its datasources in its own order, whatever the exports queued before it carry
		const { statements, insert } = recording((sql) => Str.startsWith("INSERT INTO metrics_gauge")(sql))
		const [a, b] = await Promise.all([
			insert([
				{ datasource: "metrics_histogram", ndjson: rows("a-histogram") },
				{ datasource: "metrics_sum", ndjson: rows("a-sum") },
			]),
			insert([
				{ datasource: "metrics_gauge", ndjson: rows("b-gauge") },
				{ datasource: "metrics_sum", ndjson: rows("b-sum") },
			]),
		])
		expect(a).toEqual({ accepted: 2 })
		expect(b).toMatchObject({ accepted: 0, failure: { datasource: "metrics_gauge" } })
		expect(Arr.some(statements, (sql) => Str.includes("b-sum")(sql))).toBe(false)
	}
	{
		// a row the engine refuses fails only its own export, not the others sharing its insert
		const { statements, insert } = recording((sql) => Str.includes("bad")(sql))
		const [a, b, c] = await Promise.all([
			insert([{ datasource: "logs", ndjson: rows("a1") }]),
			insert([
				{ datasource: "logs", ndjson: rows("bad") },
				{ datasource: "traces", ndjson: rows("b-span") },
			]),
			insert([{ datasource: "logs", ndjson: rows("c1", "c2") }]),
		])
		expect([a, b, c]).toEqual([
			{ accepted: 1 },
			{ accepted: 0, failure: { datasource: "logs" } },
			{ accepted: 2 },
		])
		expect(Arr.some(statements, (sql) => Str.includes("b-span")(sql))).toBe(false)
	}
	{
		// one refused export among many costs a few retries, not one per export
		const { statements, insert } = recording((sql) => Str.includes("bad")(sql))
		const outcomes = await Promise.all(
			Array.from({ length: 256 }, (_, i) =>
				insert([{ datasource: "logs", ndjson: rows(i === 100 ? "bad" : `row-${i}`) }]),
			),
		)
		expect(Arr.filter(outcomes, ({ accepted }) => accepted === 1)).toHaveLength(255)
		expect(outcomes[100]).toEqual({ accepted: 0, failure: { datasource: "logs" } })
		expect(statements).toHaveLength(17)
		const committed = Arr.filter(statements, (sql) => !Str.includes("bad")(sql))
		for (const i of [0, 99, 101, 255])
			expect(Arr.filter(committed, (sql) => Str.includes(`"row-${i}"`)(sql))).toHaveLength(1)
	}
	{
		// an insert failing for every export is halved only until two exports fail alone
		const { statements, insert } = recording(() => true)
		const outcomes = await Promise.all(
			Arr.map(["a", "b", "c", "d"], (body) => insert([{ datasource: "logs", ndjson: rows(body) }])),
		)
		for (const outcome of outcomes)
			expect(outcome).toEqual({ accepted: 0, failure: { datasource: "logs" } })
		expect(statements).toHaveLength(4)
	}
	{
		// an export naming a datasource with no insert mapping fails at once and holds up no other
		const { statements, insert } = recording()
		const [unknown, known] = await Promise.all([
			insert([
				{ datasource: "logs", ndjson: rows("u1") },
				{ datasource: "nope", ndjson: rows("u2") },
			]),
			insert([{ datasource: "logs", ndjson: rows("k1") }]),
		])
		expect(unknown).toEqual({ accepted: 0, failure: { datasource: "nope" } })
		expect(known).toEqual({ accepted: 1 })
		expect(Arr.some(statements, (sql) => Str.includes("u1")(sql))).toBe(false)
	}
	{
		// a statement's worth counted in UTF-8 bytes is inserted without waiting for the window
		const { statements, insert } = recording()
		// Three UTF-8 bytes per code unit: a third of the budget in string length.
		const pending = insert([
			{ datasource: "logs", ndjson: rows(Str.repeat(MAX_ESCAPED_PAYLOAD_BYTES / 3)("界")) },
		])
		expect(statements).toHaveLength(1)
		expect(await pending).toEqual({ accepted: 1 })
	}
	{
		// a statement's worth of rows is inserted without waiting for the window
		const { statements, insert } = recording()
		const pending = insert([
			{ datasource: "logs", ndjson: rows(Str.repeat(MAX_ESCAPED_PAYLOAD_BYTES)("x")) },
		])
		expect(statements).toHaveLength(1)
		expect(await pending).toEqual({ accepted: 1 })
	}
})

describeWithChdb("InsertBatcher against the engine", () => {
	let root = ""
	let db: Chdb
	let inserts: InsertBatcher

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-insert-batcher-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		inserts = InsertBatcher.attach(db)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	// Stamped now: a record without a time lands in 1970, and the raw-telemetry TTL drops it.
	const logExport = (body: string) =>
		encodeLogs({
			resourceLogs: [
				{
					scopeLogs: [
						{
							logRecords: [
								{
									timeUnixNano: String(
										BigInt(DateTime.nowUnsafe().epochMilliseconds) * 1_000_000n,
									),
									body: { stringValue: body },
								},
							],
						},
					],
				},
			],
		})

	test("a query reads the rows of exports still waiting for their insert", async () => {
		const outcomes = Arr.map(["one", "two", "three"], (body) => outcome(inserts.insert(logExport(body))))
		expect(Str.trim(db.query("SELECT count() FROM logs", "TSVRaw"))).toBe("3")
		expect(await Promise.all(outcomes)).toEqual([{ accepted: 1 }, { accepted: 1 }, { accepted: 1 }])
	})

	// JSON and then SQL escape these, so the payload grows well past its raw size.
	test("rows of quotes and backslashes past one statement's budget are stored unchanged", async () => {
		const body = Str.repeat(50_000)(`'"\\\n界`)
		const before = Number(Str.trim(db.query("SELECT count() FROM logs", "TSVRaw")))
		const batches = Arr.flatMap(Arr.makeBy(20, () => body), logExport)
		const ndjson = Arr.join(
			Arr.map(batches, (batch) => batch.ndjson),
			"\n",
		)
		expect(buildInsertStatements("logs", ndjson).length).toBeGreaterThan(1)
		expect(await outcome(inserts.insert(batches))).toEqual({ accepted: 20 })
		expect(Number(Str.trim(db.query("SELECT count() FROM logs", "TSVRaw")))).toBe(before + 20)
		const digest = createHash("md5").update(body).digest("hex")
		expect(
			Str.trim(db.query(`SELECT count() FROM logs WHERE lower(hex(MD5(Body))) = '${digest}'`, "TSVRaw")),
		).toBe("20")
	})
})
