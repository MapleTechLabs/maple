import { describe, expect, test } from "vitest"

import { inferDisplayUnitForQuery } from "./drafts"

const metric = (metricName: string, aggregation: string, metricType = "gauge") => ({
	dataSource: "metrics",
	aggregation,
	metricName,
	metricType,
})

describe("a metrics query's unit", () => {
	test("a unit the picker has no token for stays a plain number", () => {
		expect(
			inferDisplayUnitForQuery(metric("process.memory.usage", "avg"), {
				"process.memory.usage::gauge": "MiBy",
			}),
		).toBe("number")
	})
})
