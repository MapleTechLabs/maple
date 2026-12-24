import type { QueryEngineResult } from "@maple/domain/query-engine"
import { describe, expect, it } from "vitest"
import { applyReduceToValue } from "./inspect-widget"

const routes: QueryEngineResult = {
	kind: "breakdown",
	source: "traces",
	data: [
		{ name: "api", value: 5 },
		{ name: "web", value: 7 },
	],
}
const lines: QueryEngineResult = {
	kind: "timeseries",
	source: "traces",
	data: [
		{ bucket: "2026-12-19T12:00:00.000Z", series: { a: 1, b: 2 } },
		{ bucket: "2026-12-19T13:00:00.000Z", series: { b: 3 } },
		{ bucket: "2026-12-19T14:00:00.000Z", series: { b: 4 } },
	],
}

describe("applyReduceToValue", () => {
	it("reads the values of every group, as the dashboard does, also when a group has the field's name", () => {
		expect(applyReduceToValue(routes, "api", "sum")).toEqual({ value: 12 })
	})

	it("counts rows, also the ones without the field", () => {
		expect(applyReduceToValue(lines, "a", "count")).toEqual({ value: 3 })
		expect(applyReduceToValue(lines, "a", "sum")).toEqual({ value: 1 })
	})
})
