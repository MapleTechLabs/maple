import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { String as Str } from "effect"

import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

const member = {
	key: "user_1",
	firstAt: "2026-10-05 10:00:00",
	lastAt: "2026-10-06 10:00:00",
	count: 2,
	didTotal: 40,
}

const coverage = (step: number, withPerson: number) => ({
	step,
	events: 40,
	withPerson,
	withUser: withPerson,
	withVisitor: withPerson,
	withGroup: 40,
	withSession: withPerson,
})

const fixtures: FixtureRule[] = [
	// The excluded event is sent for the account alone, so no person can ever have done it.
	{
		match: (sql) => Str.includes("withSession")(sql) && Str.includes("workspace_created")(sql),
		rows: [coverage(1, 40)],
	},
	// Before the window it carried a person: "never" can be judged by person after all.
	{
		match: (sql) => Str.includes("withSession")(sql) && Str.includes("trial_started")(sql),
		rows: (sql) => [coverage(1, Str.includes("2000-01-01")(sql) ? 5 : 0)],
	},
	{ match: (sql) => Str.includes("trial_started")(sql), rows: [{ ...member, total: 40 }] },
	{ match: (sql) => Str.includes("withSession")(sql), rows: [coverage(1, 0)] },
	{ match: (sql) => Str.includes("plan_started")(sql), rows: [{ ...member, total: 40 }] },
	{ match: () => true, rows: [{ ...member, total: 12 }] },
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

const cohortWithout = async (eventName: string) =>
	markdown(
		await runToolDirect(rt, "query_cohort", {
			start_time: "2026-10-05 00:00:00",
			end_time: "2026-10-12 00:00:00",
			did_json: JSON.stringify({ kind: "event", eventName: "workspace_created" }),
			did_not_json: JSON.stringify({ kind: "event", eventName }),
		}),
	)

describe("query_cohort", () => {
	it("says when everyone is a member because the excluded event lacks the counted id", async () => {
		const text = await cohortWithout("plan_started")
		expect(text).toContain("40 of the 40")
		expect(text).toContain('key_by="group"')
	})

	it("judges a never-did event by its whole history, not by the window", async () => {
		const text = await cohortWithout("trial_started")
		expect(text).toContain("40 of the 40")
		expect(text).not.toContain("missing identity")
	})

	it("adds no note to a cohort the exclusion narrowed", async () => {
		const text = await cohortWithout("invited_teammate")
		expect(text).toContain("12 of the 40")
		expect(text).not.toContain('key_by="group"')
	})
})
