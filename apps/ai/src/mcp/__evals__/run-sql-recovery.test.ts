/**
 * `run_sql` failures an agent hit in production, replayed against the real tool: the column
 * names it fixes by itself and the internal SQL it keeps out of the error.
 */
import { afterAll, beforeAll, expect, it } from "vitest"
import { Schema, Array as Arr, String as Str } from "effect"
import { RunSqlOutput } from "@maple/mcp-outputs"
import { makeEvalRuntime, runToolDirect, markdown, type EvalRuntime } from "./eval-runtime"
import { installFakeWarehouse, restoreWarehouse } from "./fake-warehouse"

const unknown = (name: string) => ({
	message: `[Error] Unknown expression or function identifier \`${name}\` in scope SELECT ${name} FROM traces`,
	type: "UNKNOWN_IDENTIFIER",
})

const GATEWAY_WRAPPED = {
	message:
		"[Error] Unknown expression identifier `Level` in scope SELECT Level FROM (SELECT * FROM (SELECT * FROM " +
		"maple_us.alert_checks WHERE OrgId = 'org_x') AS maple_us.alert_checks WHERE OrgId = 'org_x') AS alert_checks " +
		"WHERE (OrgId = 'org_x') ) AS maple_raw_sql_limited LIMIT 1001 SETTINGS max_execution_time=10",
	type: "UNKNOWN_IDENTIFIER",
}

const SYNTAX = {
	message: "DB::Exception: Syntax error: failed at position 39 (FROM) (line 2, col 23): FROM logs",
	type: "SYNTAX_ERROR",
}

const ILLEGAL_PREWHERE = {
	message: "DB::Exception: Invalid column __table6.Timestamp in PREWHERE (ILLEGAL_PREWHERE)",
	type: "ILLEGAL_PREWHERE",
}

const CORRELATED = {
	message:
		"[Error] Correlated subqueries are not supported as IN function arguments yet, but found in expression: t.TraceId IN (SELECT TraceId FROM traces WHERE t.StatusCode = 'Error')",
	type: "NOT_IMPLEMENTED",
}

const FALLBACK_ID = "aaaaaaaaaaaaaaaabbbbbbbbbbbbbbbb"
const issued: Array<string> = []
let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse([
		// Records every statement and matches none of them.
		{
			match: (sql) => {
				issued.push(sql)
				return false
			},
			rows: [],
		},
		{
			match: (sql) => Str.includes(FALLBACK_ID)(sql) && Str.includes("FROM trace_index")(sql),
			failure: unknown("ServiceName"),
		},
		{ match: (sql) => Str.includes(FALLBACK_ID)(sql), rows: [{ n: 1 }] },
		// Sizes attribute scans: 900M spans over the six-day window, 10M over two hours.
		{
			match: (sql) => /\bFROM service_usage\b/.test(sql),
			rows: (sql) => [
				{
					serviceName: "big",
					spanCount: Str.includes("2026-09-18")(sql) ? 900_000_000 : 10_000_000,
					firstHourSpanCount: 0,
					lastHourSpanCount: 0,
				},
			],
		},
		{ match: (sql) => /(?<!\bAS\s)(?<!\bBY\s)\bPREWHERE\b/i.test(sql), failure: ILLEGAL_PREWHERE },
		{ match: (sql) => /\bany\(Body\) sample\b/.test(sql), failure: SYNTAX },
		{ match: (sql) => Str.includes("`sample`")(sql), rows: [{ n: 2, sample: "x" }] },
		{ match: (sql) => Str.includes("EXCEPT (DurationQuantiles)")(sql), rows: [{ SpanName: "op" }] },
		{ match: (sql) => /\(SeverityNumber >= 17 OR Body ILIKE/.test(sql), rows: [{ n: 3 }] },
		{ match: (sql) => Str.includes("SpanAttributes['k']")(sql), rows: [{ n: 4 }] },
		{ match: (sql) => Str.includes("AND (SeverityNumber >= 17)")(sql), rows: [{ n: 6 }] },
		{ match: (sql) => /FROM logs AS "l" WHERE \(OrgId = /.test(sql), rows: [{ n: 7 }] },
		{ match: (sql) => /ORDER BY prewhere DESC/.test(sql), rows: [{ prewhere: 17 }] },
		{ match: (sql) => /FROM logs WHERE \(OrgId = /.test(sql), rows: [{ n: 5 }] },
		{
			match: (sql) => Str.includes("FROM product_events")(sql),
			rows: Array.from({ length: 1000 }, (_, i) => ({ n: i })),
		},
		{ match: (sql) => Str.includes("service.name")(sql), failure: unknown("service.name") },
		{ match: (sql) => Str.includes("FROM alert_checks")(sql), failure: GATEWAY_WRAPPED },
		{ match: (sql) => Str.includes("traces.StatusCode")(sql), failure: CORRELATED },
		{ match: (sql) => /\bbogus\b/.test(sql), failure: unknown("bogus") },
		// Every pass fixes one name and the warehouse names the next one.
		{ match: (sql) => Str.includes("trace_id")(sql), failure: unknown("trace_id") },
		{ match: (sql) => Str.includes("span_id")(sql), failure: unknown("span_id") },
		{ match: (sql) => Str.includes("span_name")(sql), failure: unknown("span_name") },
		{ match: (sql) => Str.includes("status_code")(sql), failure: unknown("status_code") },
		{ match: (sql) => Str.includes("ServiceName")(sql), rows: [{ ServiceName: "checkout", c: 3 }] },
	])
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const WINDOW = { start_time: "2026-09-24 00:00:00", end_time: "2026-09-24 06:00:00" }

it("run_sql recovery", async () => {
	{
		// stops rewriting after three passes
		const result = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT trace_id, span_id, span_name, status_code FROM traces WHERE $__orgFilter",
		})
		expect(result.isError).toBe(true)
		const text = markdown(result)
		expect(text).toContain("`status_code`")
		expect(text).toContain("`TraceId` for `trace_id`, `SpanId` for `span_id`, `SpanName` for `span_name`")
	}

	// The seek names `ServiceName`/`Timestamp`, which an outer query over a subquery may lack.
	{
		// runs a trace-id lookup as written when the warehouse cannot analyse the seeked form
		const result = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: `SELECT count() AS n FROM (SELECT TraceId FROM traces WHERE $__orgFilter) WHERE TraceId = '${FALLBACK_ID}'`,
		})
		expect(result.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(result.structuredContent).rows).toEqual([{ n: 1 }])
		const lookups = Arr.filter(issued, (sql) => Str.includes(FALLBACK_ID)(sql))
		expect(lookups).toHaveLength(2)
		expect(lookups[0]).toContain("FROM trace_index")
		expect(lookups[1]).not.toContain("FROM trace_index")
	}
	{
		// parenthesises an OR beside the org filter and runs it
		const result = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT count() AS n FROM logs WHERE $__orgFilter AND SeverityNumber >= 17 OR Body ILIKE '%error%'",
		})
		expect(result.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(result.structuredContent).rows).toEqual([{ n: 3 }])
	}
	{
		// refuses an attribute scan too large for the time limit, naming a window that fits
		const before = issued.length
		const result = await runToolDirect(rt, "run_sql", {
			start_time: "2026-09-18 00:00:00",
			end_time: "2026-09-24 00:00:00",
			sql: "SELECT count() AS n FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND SpanAttributes['k'] LIKE '%x%'",
		})
		expect(result.isError).toBe(true)
		const text = markdown(result)
		expect(text).toContain("about 900M spans across every service")
		// A value search (LIKE '%x%') gets two thirds of the budget: 3 hours, not 4.
		expect(text).toContain("Narrow the window to 3 hours or less (start_time='2026-09-23 21:00:00'")
		expect(text).toContain(
			`Next:\n- \`run_sql sql="SELECT count() AS n FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND SpanAttributes['k'] LIKE '%x%'" start_time="2026-09-23 21:00:00" end_time="2026-09-24 00:00:00"\``,
		)
		// Only the estimate ran, never the scan.
		expect(Arr.some(issued.slice(before), (sql) => Str.includes("SpanAttributes['k']")(sql))).toBe(false)
	}
	{
		// adds a missing org filter to a one-table query, says so, and runs it
		const result = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT count() AS n FROM logs",
		})
		expect(result.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(result.structuredContent).rows).toEqual([{ n: 5 }])
		expect(markdown(result)).toContain("it was added for you")
	}
	{
		// shows each table's filter when it cannot add one
		const result = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT count() FROM traces a JOIN logs b ON b.TraceId = a.TraceId",
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("`$__orgFilter(a)` AND `$__orgFilter(b)`")
	}
	{
		// rewrites PREWHERE to WHERE before hitting the warehouse so Tinybird never returns ILLEGAL_PREWHERE
		const before = issued.length
		const merged = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT count() AS n FROM logs PREWHERE $__orgFilter AND $__timeFilter(Timestamp) WHERE SeverityNumber >= 17",
		})
		expect(merged.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(merged.structuredContent).rows).toEqual([{ n: 6 }])
		expect(markdown(merged)).toContain("Ran with `WHERE` for `PREWHERE`")

		const standalone = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT count() AS n FROM logs PREWHERE $__orgFilter",
		})
		expect(standalone.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(standalone.structuredContent).rows).toEqual([{ n: 5 }])

		const quotedAlias = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: 'SELECT count() AS n FROM logs AS "l" PREWHERE $__orgFilter',
		})
		expect(quotedAlias.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(quotedAlias.structuredContent).rows).toEqual([{ n: 7 }])

		const aliasRef = await runToolDirect(rt, "run_sql", {
			...WINDOW,
			sql: "SELECT SeverityNumber AS prewhere FROM logs WHERE $__orgFilter ORDER BY prewhere DESC LIMIT 5",
		})
		expect(aliasRef.isError).not.toBe(true)
		expect(Schema.decodeUnknownSync(RunSqlOutput)(aliasRef.structuredContent).rows).toEqual([
			{ prewhere: 17 },
		])
		expect(markdown(aliasRef)).not.toContain("Ran with `WHERE` for `PREWHERE`")

		expect(Arr.some(issued.slice(before), (sql) => /(?<!\bAS\s)(?<!\bBY\s)\bPREWHERE\b/i.test(sql))).toBe(
			false,
		)
	}
})

it("says how to alias a table that is read twice", async () => {
	const result = await runToolDirect(rt, "run_sql", {
		sql: "SELECT count() AS c FROM traces AS t WHERE $__orgFilter AND $__timeFilter(t.Timestamp) AND t.TraceId IN (SELECT TraceId FROM traces WHERE $__orgFilter AND traces.StatusCode = 'Error')",
	})
	expect(result.isError).toBe(true)
	expect(markdown(result)).toContain("give the inner read an alias of its own")
})
