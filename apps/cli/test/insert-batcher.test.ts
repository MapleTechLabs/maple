import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { DateTime, Effect, Result, Array as Arr, String as Str } from "effect"
import { Chdb } from "@maple/local-server/chdb"
import { type InsertBatch, InsertBatcher } from "@maple/local-server/insert-batcher"
import { buildBatchedInsertStatements, MAX_ESCAPED_PAYLOAD_BYTES } from "@maple/local-server/inserts"
import { encodeLogs, encodeTraces } from "@maple/local-server/otlp/encode"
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
		// an insert failing for every export is retried alone only until two retries fail
		const { statements, insert } = recording(() => true)
		const outcomes = await Promise.all(
			Arr.map(["a", "b", "c", "d"], (body) => insert([{ datasource: "logs", ndjson: rows(body) }])),
		)
		for (const outcome of outcomes)
			expect(outcome).toEqual({ accepted: 0, failure: { datasource: "logs" } })
		expect(statements).toHaveLength(3)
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
		// a large statement that stored nothing goes in again as small ones, up to the one that fails
		const large = Arr.join(
			Arr.makeBy(50, (i) => rows(`row-${i}-${Str.repeat(10_000)("x")}`)),
			"\n",
		)
		const send = async (error: string, failsAt: (sql: string) => boolean) => {
			const statements: string[] = []
			const batcher = new InsertBatcher({
				exec: (sql) => {
					statements.push(sql)
					if (failsAt(sql)) throw new Error(error)
				},
			})
			const { accepted, failure } = await outcome(
				batcher.insert([{ datasource: "logs", ndjson: large }]),
			)
			return { accepted, failed: failure !== undefined, statements: statements.length }
		}
		const isLarge = (sql: string) => sql.length > 2 * MAX_ESCAPED_PAYLOAD_BYTES
		const partitions =
			"Code: 252. DB::Exception: Too many partitions for single INSERT block (TOO_MANY_PARTS)"
		const badRow = "Code: 41. DB::Exception: Cannot parse datetime (CANNOT_PARSE_DATETIME)"
		expect(await send(partitions, isLarge)).toEqual({ accepted: 50, failed: false, statements: 4 })
		const stopped = await send(badRow, Str.includes("row-30-"))
		expect(stopped.failed).toBe(true)
		expect(stopped.statements).toBe(3)
		expect(stopped.accepted).toBeGreaterThan(0)
		expect(stopped.accepted).toBeLessThan(30)
		// any other error may have stored rows, so there is no second insert
		for (const error of [
			`${partitions}: while pushing to view default.v (uuid)`,
			`${badRow}: while pushing to view default.v (uuid)`,
			"Code: 252. DB::Exception: Too many parts (3000 with average size of 1 KiB) (TOO_MANY_PARTS)",
			"Code: 241. DB::Exception: Memory limit exceeded (MEMORY_LIMIT_EXCEEDED)",
			"Code: 395. DB::Exception: near 'Code: 41. DB::Exception'",
			"the connection broke",
		])
			expect(await send(error, isLarge)).toEqual({ accepted: 0, failed: true, statements: 1 })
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

	const DAY_MS = 86_400_000
	/** Spans of about 500 bytes, `perDay` a day, sorted by time from now on. */
	const spans = (days: number, perDay: number, nameOf: (i: number) => string) => {
		const now = DateTime.nowUnsafe().epochMilliseconds
		return encodeTraces({
			resourceSpans: [
				{
					resource: { attributes: [{ key: "service.name", value: { stringValue: "batcher" } }] },
					scopeSpans: [
						{
							spans: Arr.makeBy(days * perDay, (i) => {
								const at = now + Math.floor(i / perDay) * DAY_MS
								const time = String(BigInt(at) * 1_000_000n)
								return {
									traceId: Str.repeat(32)("a"),
									spanId: Str.padStart(16, "b")(String(i)),
									name: nameOf(i),
									kind: 2,
									startTimeUnixNano: time,
									endTimeUnixNano: time,
									status: { code: 2 },
								}
							}),
						},
					],
				},
			],
		})
	}
	const count = (from: string) => Number(Str.trim(db.query(`SELECT count() FROM ${from}`, "TSVRaw")))
	const spanStatements = (batches: ReadonlyArray<InsertBatch>) =>
		Arr.flatMap(batches, ({ datasource, ndjson }) =>
			buildBatchedInsertStatements(datasource, [{ owner: undefined, ndjson }]),
		)

	// The engine refuses an insert that touches more than 100 partitions, and there is one per day.
	test("a large export over more days than one insert may touch is stored once", async () => {
		const batches = spans(120, 15, () => "days")
		const [statement, ...rest] = spanStatements(batches)
		expect(rest).toHaveLength(0)
		expect(() => db.exec(statement?.sql ?? "")).toThrow("Too many partitions")
		expect(count("traces")).toBe(0)
		expect(await outcome(inserts.insert(batches))).toEqual({ accepted: 1_800 })
		expect(count("traces WHERE SpanName = 'days'")).toBe(1_800)
	})

	test("a large export with a bad row stores the small statements before it", async () => {
		const [batch] = spans(1, 1_800, () => "before-bad")
		const lines = Str.split("\n")(batch?.ndjson ?? "")
		const ndjson = Arr.join(
			Arr.map(lines, (line, i) =>
				i === 1_000 ? Str.replace(/"start_time":"[^"]*"/, '"start_time":"never"')(line) : line,
			),
			"\n",
		)
		const [statement] = spanStatements([{ datasource: "traces", ndjson }])
		const before = Arr.takeWhile(statement?.smaller?.() ?? [], ({ sql }) => !Str.includes('"never"')(sql))
		const accepted = Arr.reduce(before, 0, (n, { rowCount }) => n + rowCount)
		expect(accepted).toBeGreaterThan(0)
		expect(await outcome(inserts.insert([{ datasource: "traces", ndjson }]))).toEqual({
			accepted,
			failure: { datasource: "traces" },
		})
		expect(count("traces WHERE SpanName = 'before-bad'")).toBe(accepted)
	})

	// The view fails with the code of a bad row, but the engine may have stored the spans already.
	test("a large export that fails in a view is not inserted again", async () => {
		db.exec("CREATE TABLE refusing (x DateTime) ENGINE = MergeTree ORDER BY x")
		for (const [name, select] of [
			[
				"row",
				"toDateTime(if(SpanName = 'refused-row', 'never', '2026-01-01 00:00:00')) AS x FROM traces",
			],
			[
				"total",
				"toDateTime(if(max(SpanName = 'refused-total') = 1, 'never', '2026-01-01 00:00:00')) AS x FROM traces GROUP BY ServiceName",
			],
		] as const) {
			db.exec(`CREATE MATERIALIZED VIEW refusing_mv TO refusing AS SELECT ${select}`)
			const batches = spans(1, 1_800, (i) => (i === 900 ? `refused-${name}` : `beside-${name}`))
			expect(await outcome(inserts.insert(batches))).toEqual({
				accepted: 0,
				failure: { datasource: "traces" },
			})
			db.exec("DROP VIEW refusing_mv")
			expect([0, 1_799]).toContain(count(`traces WHERE SpanName = 'beside-${name}'`))
		}
	})
})
