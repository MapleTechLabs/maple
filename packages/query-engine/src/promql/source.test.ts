import type { LabelMatcher, PushdownRequest, SelectorRequest } from "@maple/promql"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { OrgId } from "@maple/primitives"
import type { CatalogMetric } from "./names"
import { buildPushdownQuery, buildSelectorQueries, selectsTargetInfo } from "./source"

const name = (op: LabelMatcher["op"], value: string): LabelMatcher => ({ name: "__name__", op, value })

const options = { orgId: OrgId.make("org_source"), maxSeries: 100 }

const selector = (matchers: ReadonlyArray<LabelMatcher>): SelectorRequest => ({
	metricName: undefined,
	matchers,
	startMs: 0,
	endMs: 300_000,
	originMs: 0,
	widthMs: 60_000,
	needsValues: false,
})

const tables = (matchers: ReadonlyArray<LabelMatcher>, catalog: ReadonlyArray<CatalogMetric>) =>
	Arr.map(buildSelectorQueries(selector(matchers), catalog, options), (plan) => plan.table)

/** A target that exposes its own `target_info`, stored like any gauge. */
const stored: CatalogMetric = { metricName: "target_info", metricType: "gauge", isMonotonic: false, unit: "" }

describe("target_info", () => {
	it("is read only when a selector names it exactly", () => {
		expect(selectsTargetInfo([name("=", "target_info")])).toBe(true)
		expect(selectsTargetInfo([name("=", "target_info"), name("!=", "up")])).toBe(true)
		expect(selectsTargetInfo([name("=", "target_info"), name("!~", "target_.*")])).toBe(false)
		// A regex or no name selects the metrics it selected before the series existed.
		expect(selectsTargetInfo([name("=~", "target_info")])).toBe(false)
		expect(selectsTargetInfo([name("=~", ".+")])).toBe(false)
		expect(selectsTargetInfo([{ name: "job", op: "=", value: "api" }])).toBe(false)
		expect(selectsTargetInfo([name("=", "up")])).toBe(false)
	})

	it("needs no catalog entry, and is read beside a stored metric of that name", () => {
		expect(tables([name("=", "target_info")], [])).toEqual(["target_info"])
		expect(tables([name("=", "target_info")], [stored])).toEqual(["metrics_gauge", "target_info"])
		expect(tables([name("=~", "target_.+")], [stored])).toEqual(["metrics_gauge"])
		expect(tables([name("=", "up")], [stored])).toEqual([])
	})

	it("is never pushed down, which would read the stored metric alone", () => {
		const request: PushdownRequest = {
			metricName: "target_info",
			matchers: [name("=", "target_info")],
			offsetMs: 0,
			func: "last",
			rangeMs: 300_000,
			startMs: 0,
			stepMs: 60_000,
			steps: 5,
			widthMs: 60_000,
			aggregation: { op: "count", by: ["job"] },
		}
		expect(buildPushdownQuery(request, [stored], options)).toBeUndefined()
		const other = { ...request, metricName: "up", matchers: [name("=", "up")] }
		expect(buildPushdownQuery(other, [{ ...stored, metricName: "up" }], options)).toBeDefined()
	})
})
