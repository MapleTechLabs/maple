// `homeOf` keeps one answer: the same object while nothing it reads changed, a new one when any did.
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { AUTO, homeKey } from "../../data/overview-layout"
import { LAB_SOURCES } from "../../lab/cost-fixture"
import { GITHUB } from "../code-review/fixture-data"
import { OVERVIEW_NOW, PRESENT } from "./fixture-data"
import { overviewFixtureProps } from "./fixtures"
import { homeOf, initHome } from "./home"

type Inputs = Parameters<typeof homeOf>[0]

const state = { layout: AUTO, visits: [] }
const { context } = overviewFixtureProps("org_memo", {}, { home: state })
const key = homeKey("org_memo", "user_fixture")
const BASE: Inputs = {
	props: { context },
	model: { home: initHome, refreshVersion: 0 },
	queries: {
		home: AsyncResult.success({ key, state }),
		costSources: AsyncResult.success(LAB_SOURCES.synced),
		github: AsyncResult.success(GITHUB),
		presence: AsyncResult.success(PRESENT),
		entry: AsyncResult.success({ nowMs: OVERVIEW_NOW }),
		reloadClock: AsyncResult.initial(),
	},
}
const withQueries = (queries: Partial<Inputs["queries"]>): Inputs => ({
	...BASE,
	queries: { ...BASE.queries, ...queries },
})

describe("homeOf", () => {
	it("returns the same object for the same inputs, and for a new idle read", () => {
		expect(homeOf({ ...BASE })).toBe(homeOf(BASE))
		const idle = homeOf(withQueries({ github: AsyncResult.initial() }))
		expect(homeOf(withQueries({ github: AsyncResult.initial() }))).toBe(idle)
	})

	it.each<readonly [string, Inputs]>([
		["the viewer's context", { ...BASE, props: { context: { ...context } } }],
		[
			"the page's own state",
			{ ...BASE, model: { ...BASE.model, home: { ...initHome, shown: ["web"] } } },
		],
		["the stored layout", withQueries({ home: AsyncResult.initial() })],
		["the cost sources", withQueries({ costSources: AsyncResult.success(LAB_SOURCES.none) })],
		["the GitHub status", withQueries({ github: AsyncResult.initial() })],
		["presence", withQueries({ presence: AsyncResult.initial() })],
	])("derives again when %s changes", (_name, changed) => {
		const before = homeOf(BASE)
		expect(homeOf(changed)).not.toBe(before)
	})
})
