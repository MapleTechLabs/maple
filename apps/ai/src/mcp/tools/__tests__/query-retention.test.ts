import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { String as Str } from "effect"

import type { McpToolResult } from "../types"

import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

const issued: Array<string> = []
const fixtures: FixtureRule[] = [
	{
		match: (sql) => {
			issued.push(sql)
			return false
		},
		rows: [],
	},
	{ match: (sql) => Str.includes("nobody_does_this")(sql), rows: [] },
	{
		match: (sql) => Str.includes("account_only")(sql) && Str.includes("withSession")(sql),
		rows: [
			{
				step: 1,
				events: 15,
				withPerson: 0,
				withUser: 0,
				withVisitor: 0,
				withGroup: 15,
				withSession: 0,
			},
		],
	},
	{ match: (sql) => Str.includes("account_only")(sql), rows: [] },
	{
		match: (sql) => Str.includes("retention_events")(sql),
		rows: [
			{ cohort: "2026-10-05", period: 0, count: 40 },
			{ cohort: "2026-10-05", period: 1, count: 20 },
			{ cohort: "2026-10-05", period: 2, count: 10 },
		],
	},
	{ match: () => true, rows: [] },
]

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures)
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (params: Record<string, unknown>) =>
	runToolDirect(rt, "query_retention", params) as Promise<McpToolResult>

const window = { start_time: "2026-10-05 00:00:00", end_time: "2026-10-12 00:00:00" }

describe("query_retention", () => {
	it("reads the identity of the return event too before offering another key", async () => {
		await call({
			...window,
			start_json: JSON.stringify({ kind: "event", eventName: "account_only" }),
			return_json: JSON.stringify({ kind: "event", eventName: "report_exported" }),
		})
		const coverage = issued.findLast((sql) => Str.includes("withSession")(sql)) ?? ""
		expect(coverage).toContain("account_only")
		expect(coverage).toContain("report_exported")
	})
})
