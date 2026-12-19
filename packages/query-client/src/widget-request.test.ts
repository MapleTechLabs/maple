import { describe, expect, it } from "vitest"

import { type VariableValues } from "./dashboard-variables/interpolate"
import { snapRangeForCache } from "./datetime"

import { planWidgetRequest } from "./widget-request"

const single = (value: string): VariableValues[string] => ({ value, isAll: false, options: [] })

const NOW_MS = Date.parse("2026-03-10T12:00:00Z")
const DASHBOARD = { startTime: "2026-03-10 00:00:00", endTime: "2026-03-10 12:00:00" }

const timeseriesRequest = {
	endpoint: "custom_query_builder_timeseries",
	params: {
		queries: [{ id: "a", whereClause: "service.name = '$service' AND env = '$env'" }],
	},
}

describe("planWidgetRequest", () => {
	it("substitutes variables into raw SQL as escaped literals", () => {
		const plan = planWidgetRequest({
			request: {
				endpoint: "raw_sql_chart",
				params: { sql: "SELECT 1 WHERE service = $service", displayType: "line" },
			},
			dashboardWindow: DASHBOARD,
			variableValues: { service: single("o'neil") },
		})
		if (plan.kind !== "request") throw new Error("expected a request")
		expect(plan.params.sql).toBe("SELECT 1 WHERE service = 'o\\'neil'")
		expect(plan.params.displayType).toBe("line")
	})

	it("lets a widget's own time range beat the dashboard window, snapped like the browser", () => {
		const plan = planWidgetRequest({
			request: timeseriesRequest,
			dashboardWindow: DASHBOARD,
			widgetTimeRange: { type: "relative", value: "24h" },
			nowMs: NOW_MS,
		})
		if (plan.kind !== "request") throw new Error("expected a request")
		expect(plan.window).toEqual(
			snapRangeForCache({ startTime: "2026-03-09 12:00:00", endTime: "2026-03-10 12:00:00" }),
		)
		expect(plan.params.startTime).toBe(plan.window.startTime)
		expect(plan.params.endTime).toBe(plan.window.endTime)
	})

	it("judges the metric name after variable substitution", () => {
		const request = {
			endpoint: "custom_query_builder_timeseries",
			params: {
				queries: [{ id: "a", dataSource: "metrics", aggregation: "avg", metricName: "$metric" }],
			},
		}
		const resolved = planWidgetRequest({
			request,
			dashboardWindow: DASHBOARD,
			variableValues: { metric: single("http.server.duration") },
		})
		expect(resolved.kind).toBe("request")
		const empty = planWidgetRequest({
			request,
			dashboardWindow: DASHBOARD,
			variableValues: { metric: single("") },
		})
		expect(empty).toEqual({ kind: "disabled", reason: "metric_not_selected" })
	})
})
