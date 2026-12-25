import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { DateTime, Effect, Number as Num, Result, Array as Arr, String as Str } from "effect"
import { Chdb } from "@maple/local-server/chdb"
import {
	insertErrorDetail,
	type InsertBatch,
	InsertBatcher,
	MAX_ROW_CHECKS,
} from "@maple/local-server/insert-batcher"
import {
	buildBatchedInsertStatements,
	buildInsertStatements,
	MAX_ESCAPED_PAYLOAD_BYTES,
} from "@maple/local-server/inserts"
import { encodeLogs, encodeTraces } from "@maple/local-server/otlp/encode"
import { describeWithChdb, recentChdbDay } from "./libchdb-test-support"

const rows = (...bodies: string[]) =>
	Arr.join(
		Arr.map(bodies, (body) => JSON.stringify({ body })),
		"\n",
	)

const isInsert = Str.startsWith("INSERT")

const badRow = "Code: 27. DB::Exception: Cannot parse input (CANNOT_PARSE_INPUT_ASSERTION_FAILED)"

const recording = (fails: (sql: string) => boolean = () => false) => {
	const statements: string[] = []
	const db = {
		exec: (sql: string) => {
			statements.push(sql)
			if (fails(sql)) throw new Error(badRow)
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
		// exports with unreadable rows are found by reading alone, and the others go in with one insert
		const send = async (isBad: (i: number) => boolean) => {
			const { statements, insert } = recording((sql) => Str.includes("bad")(sql))
			const outcomes = await Promise.all(
				Array.from({ length: 256 }, (_, i) =>
					insert([{ datasource: "logs", ndjson: rows(isBad(i) ? "bad" : `row-${i}`) }]),
				),
			)
			const inserts = Arr.filter(statements, isInsert)
			const goodFailed = Arr.filter(outcomes, ({ accepted }, i) => accepted === 0 && !isBad(i)).length
			return { inserts, checks: statements.length - inserts.length, goodFailed }
		}
		const one = await send((i) => i === 100)
		expect([one.inserts.length, one.checks, one.goodFailed]).toEqual([2, 17, 0])
		for (const i of [0, 99, 101, 255]) expect(one.inserts[1]).toContain(`"row-${i}"`)
		const neighbours = await send((i) => i === 100 || i === 101)
		expect([neighbours.inserts.length, neighbours.checks, neighbours.goodFailed]).toEqual([2, 17, 0])
		const scattered = await send((i) => i % 80 === 7)
		expect([scattered.inserts.length, scattered.checks, scattered.goodFailed]).toEqual([2, 55, 0])
		const all = await send(() => true)
		expect([all.inserts.length, all.checks, all.goodFailed]).toEqual([3, MAX_ROW_CHECKS, 0])
	}
	{
		// when every insert fails, two exports are tried alone and the rest fail untried
		const { statements, insert } = recording(isInsert)
		const outcomes = await Promise.all(
			Arr.map(["a", "b", "c", "d"], (body) => insert([{ datasource: "logs", ndjson: rows(body) }])),
		)
		for (const outcome of outcomes)
			expect(outcome).toEqual({ accepted: 0, failure: { datasource: "logs" } })
		expect(Arr.filter(statements, isInsert)).toHaveLength(3)
	}
	{
		// a shared insert that fails for another reason than a bad row: each export goes in alone, once
		const send = async (insertError: string, checkError: string) => {
			const statements: string[] = []
			const batcher = new InsertBatcher({
				exec: (sql) => {
					statements.push(sql)
					if (isInsert(sql) && Str.includes("a1")(sql) && Str.includes("b1")(sql))
						throw new Error(insertError)
					if (!isInsert(sql) && Str.includes("b1")(sql)) throw new Error(checkError)
				},
			})
			const outcomes = await Promise.all(
				Arr.map(["a1", "b1", "c1"], (body) =>
					outcome(batcher.insert([{ datasource: "logs", ndjson: rows(body) }])),
				),
			)
			expect(outcomes).toEqual([{ accepted: 1 }, { accepted: 1 }, { accepted: 1 }])
			const [, ...retries] = Arr.filter(statements, isInsert)
			return Arr.map(["a1", "b1", "c1"], (body) => Arr.filter(retries, Str.includes(body)).length)
		}
		const viewFailed =
			"Code: 395. DB::Exception: while pushing to view (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)"
		// A view that parses a value fails with the code of a bad row.
		for (const insertError of [viewFailed, badRow])
			for (const checkError of [
				"Code: 173. DB::Exception: Cannot allocate memory (CANNOT_ALLOCATE_MEMORY)",
				"Code: 241. DB::Exception: Memory limit exceeded (MEMORY_LIMIT_EXCEEDED)",
				"Code: 99999. DB::Exception: a code this list has never seen",
				// Text of a row that names a bad row's code is not the engine's own code.
				"Code: 173. DB::Exception: near 'Code: 27. DB::Exception'",
				"the connection broke",
			])
				expect(await send(insertError, checkError)).toEqual([1, 1, 1])
	}
	{
		// an engine error quoting shared rows reaches no sender, one about its own rows does
		const batcher = new InsertBatcher({
			exec: (sql) => {
				if (Str.includes("secret")(sql)) throw new Error(`${badRow} ${sql}`)
				if (Str.startsWith("INSERT INTO traces")(sql)) throw new Error(`view failed for ${sql}`)
			},
		})
		const seen = (datasource: string, body: string) =>
			Effect.runPromise(Effect.flip(batcher.insert([{ datasource, ndjson: rows(body) }]))).then(
				(error) => insertErrorDetail(error, String),
			)
		const [own, a, b, untried] = await Promise.all([
			seen("logs", "secret-log"),
			seen("traces", "span-a"),
			seen("traces", "span-b"),
			seen("traces", "span-c"),
			outcome(batcher.insert([{ datasource: "logs", ndjson: rows("fine") }])),
		])
		expect(own).toContain("secret-log")
		expect(a).toContain("span-a")
		expect(a).not.toContain("span-b")
		expect(b).toContain("span-b")
		expect(b).not.toContain("span-a")
		expect(untried).toMatch(/^an insert it shared with other exports failed/)
	}
	{
		// the one readable export left is inserted alone, so its sender gets the engine's error
		const batcher = new InsertBatcher({
			exec: (sql) => {
				if (Str.includes("unreadable")(sql)) throw new Error(badRow)
				if (isInsert(sql)) throw new Error("too many parts")
			},
		})
		const [, alone] = await Promise.all([
			outcome(batcher.insert([{ datasource: "logs", ndjson: rows("unreadable") }])),
			Effect.runPromise(Effect.flip(batcher.insert([{ datasource: "logs", ndjson: rows("fine") }]))),
		])
		expect(insertErrorDetail(alone, String)).toContain("too many parts")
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

	/** One span per name, stamped now, or with `firstDay` each a day later than the one before. */
	const spanExport = (names: ReadonlyArray<string>, firstDay?: number) => {
		const now = DateTime.nowUnsafe()
		const time = (i: number) => {
			const at = firstDay === undefined ? now : DateTime.add(now, { days: Num.sum(firstDay, i) })
			return String(BigInt(at.epochMilliseconds) * 1_000_000n)
		}
		return encodeTraces({
			resourceSpans: [
				{
					resource: { attributes: [{ key: "service.name", value: { stringValue: "batcher" } }] },
					scopeSpans: [
						{
							spans: Arr.map(names, (name, i) => ({
								traceId: Str.repeat(32)("a"),
								spanId: Str.padStart(16, "b")(String(i)),
								name,
								kind: 2,
								startTimeUnixNano: time(i),
								endTimeUnixNano: time(i),
								status: { code: 2 },
							})),
						},
					],
				},
			],
		})
	}
	const count = (table: string) => Number(Str.trim(db.query(`SELECT count() FROM ${table}`, "TSVRaw")))

	// More rows than one engine block (65,409), the unreadable one last: an engine that stored a
	// first block before it read the rest would leave rows behind, and the second insert repeat them.
	test("an export the engine cannot read fails alone, and the others are stored once", async () => {
		const before = count("logs")
		const { startTime } = recentChdbDay()
		const good = Arr.map(["a", "b"], (name) => [
			{
				datasource: "logs",
				ndjson: Arr.join(
					Arr.makeBy(35_000, (i) => `{"timestamp":"${startTime}","body":"${name}${i}"}`),
					"\n",
				),
			},
		])
		const bad = [{ datasource: "logs", ndjson: `{"timestamp":"never"}` }]
		const statements = buildBatchedInsertStatements(
			"logs",
			Arr.map(Arr.flatten([...good, bad]), ({ ndjson }) => ({ owner: undefined, ndjson })),
		)
		expect(statements).toHaveLength(1)
		const outcomes = await Promise.all(
			Arr.map([...good, bad], (batches) => outcome(inserts.insert(batches))),
		)
		expect(outcomes).toEqual([
			{ accepted: 35_000 },
			{ accepted: 35_000 },
			{ accepted: 0, failure: { datasource: "logs" } },
		])
		expect(count("logs")).toBe(before + 70_000)
	})

	// The engine may or may not keep the rows of an insert that fails in a view, so the shared insert
	// can leave one copy behind before the export goes in alone.
	test("a view that fails for one export fails no other", async () => {
		db.exec("CREATE TABLE refusing (x String) ENGINE = MergeTree ORDER BY x")
		db.exec(
			`CREATE MATERIALIZED VIEW refusing_mv TO refusing AS
			 SELECT toString(throwIf(SpanName = 'refused')) AS x FROM traces`,
		)
		const outcomes = await Promise.all(
			Arr.map(["a", "b", "refused", "c"], (name) => outcome(inserts.insert(spanExport([name])))),
		)
		db.exec("DROP VIEW refusing_mv")
		expect(outcomes).toEqual([
			{ accepted: 1 },
			{ accepted: 1 },
			{ accepted: 0, failure: { datasource: "traces" } },
			{ accepted: 1 },
		])
		for (const name of ["a", "b", "c"])
			expect([1, 2]).toContain(count(`traces WHERE SpanName = '${name}'`))
	})

	// The engine refuses an insert that touches more than 100 partitions, and there is one per day.
	test("exports that only together cover too many days are all stored", async () => {
		const days = (first: number) =>
			spanExport(
				Arr.makeBy(60, () => "days"),
				first,
			)
		const outcomes = await Promise.all(Arr.map([0, 60], (first) => outcome(inserts.insert(days(first)))))
		expect(outcomes).toEqual([{ accepted: 60 }, { accepted: 60 }])
		expect(count("traces WHERE SpanName = 'days'")).toBe(120)
	})

	test("each kind of row the engine cannot read is recognised, and the rows around it are stored once", async () => {
		const { startTime } = recentChdbDay()
		const outcomes = await Effect.runPromise(
			Effect.forEach(
				[
					["logs", "timestamp", `{"timestamp":"never"}`],
					["logs", "timestamp", `{"timestamp":true}`],
					["logs", "timestamp", `{"timestamp":"${startTime}","body":"\\ud800"}`],
					["logs", "timestamp", `{"timestamp":"${startTime}","body":"open`],
					["logs", "timestamp", `{"timestamp":"${startTime}","body":[}`],
					["logs", "timestamp", `{"timestamp":"${startTime}","flags":-1}`],
					["traces", "start_time", `{"start_time":"${startTime}","events_name":"text"}`],
					["metrics_sum", "timestamp", `{"timestamp":"${startTime}","is_monotonic":"text"}`],
				] as const,
				([datasource, time, bad]) =>
					Effect.promise(async () => {
						const before = count(datasource)
						const good = `{"${time}":"${startTime}"}`
						const answers = await Promise.all(
							Arr.map([good, bad, good], (ndjson) =>
								outcome(inserts.insert([{ datasource, ndjson }])),
							),
						)
						const accepted = Arr.map(answers, (answer) => answer.accepted)
						return { bad, accepted, stored: count(datasource) - before }
					}),
			),
		)
		for (const { bad, accepted, stored } of outcomes)
			expect({ bad, accepted, stored }).toEqual({ bad, accepted: [1, 0, 1], stored: 2 })
	})

	// JSON and then SQL escape these, so the payload grows well past its raw size.
	test("rows of quotes and backslashes past one statement's budget are stored unchanged", async () => {
		const body = Str.repeat(50_000)(`'"\\\n界`)
		const before = Number(Str.trim(db.query("SELECT count() FROM logs", "TSVRaw")))
		const batches = Arr.flatMap(
			Arr.makeBy(20, () => body),
			logExport,
		)
		const ndjson = Arr.join(
			Arr.map(batches, (batch) => batch.ndjson),
			"\n",
		)
		expect(buildInsertStatements("logs", ndjson).length).toBeGreaterThan(1)
		expect(await outcome(inserts.insert(batches))).toEqual({ accepted: 20 })
		expect(Number(Str.trim(db.query("SELECT count() FROM logs", "TSVRaw")))).toBe(before + 20)
		const digest = createHash("md5").update(body).digest("hex")
		expect(
			Str.trim(
				db.query(`SELECT count() FROM logs WHERE lower(hex(MD5(Body))) = '${digest}'`, "TSVRaw"),
			),
		).toBe("20")
	})
})
