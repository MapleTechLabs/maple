import { hbarBars } from "@maple/views/charts/hbar-chart"
import { funnelStages } from "@maple/views/charts/funnel-stages"
import { toSteps } from "@maple/views/charts/funnel-dropoff-steps"
import { pickValueField } from "@maple/views/charts/series/breakdown-rows"
import { describe, expect, it } from "vitest"
import { dataSourceTransform, toReadyData } from "../model/kit/widget-data"
import { breakdownRowKindOf } from "./tiles-chart"

const query = { kind: "query", resultShape: "timeseries" }

describe("categorical dashboard charts", () => {
	it("reads category fields mapped from timeseries rows in bars and both funnels", () => {
		const source = { ...query, transform: { fieldMap: { name: "bucket", value: "A" } } }
		const result = toReadyData(
			[
				{ bucket: "t1", B: 12, A: 8 },
				{ bucket: "t2", B: 5, A: 3 },
			],
			dataSourceTransform(source),
		)
		if (result._tag !== "Rows") return expect.fail("expected chart rows")
		const kind = breakdownRowKindOf(source)
		const expected = [
			{ name: "t1", value: 8 },
			{ name: "t2", value: 3 },
		]
		expect(hbarBars(result.rows, kind)).toMatchObject(expected)
		expect(funnelStages(result.rows, kind).stages).toMatchObject(expected)
		expect(toSteps(result.rows, pickValueField(result.rows), kind).steps).toMatchObject(expected)
	})

	it("recognizes flattened series as categories and unrelated transforms as timeseries", () => {
		expect(breakdownRowKindOf({ ...query, transform: { flattenSeries: { valueField: "value" } } })).toBe(
			"breakdown",
		)
		expect(breakdownRowKindOf({ ...query, transform: { limit: 3 } })).toBe("timeseries")
	})

	it("separates grouped timeseries named name and value from identical SQL rows", () => {
		const rows = [
			{ bucket: "t1", name: 1, value: 3 },
			{ bucket: "t2", name: 2, value: 4 },
		]
		expect(hbarBars(rows, breakdownRowKindOf(query))).toMatchObject([
			{ name: "value", value: 7 },
			{ name: "name", value: 3 },
		])
		expect(hbarBars(rows, breakdownRowKindOf({ kind: "raw_sql" }))).toMatchObject([
			{ name: "2", value: 4 },
			{ name: "1", value: 3 },
		])
	})
})
