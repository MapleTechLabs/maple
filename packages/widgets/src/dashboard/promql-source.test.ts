import { MAX_PROMQL_LEGEND_LENGTH, MAX_PROMQL_QUERY_LENGTH } from "@maple/primitives"
import { Result, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"

import { makePromqlDataSource } from "./construct"
import { variablesForWidget } from "./redact"
import { toWidgetRequest } from "./request"
import { WidgetDataSourceV3 } from "./v3/data-source"

const decode = Schema.decodeUnknownSync(WidgetDataSourceV3)

const full = {
	query: 'sum by (job) (rate(http_requests_total{job=~"$service"}[$__rate_interval]))',
	legendFormat: "{{job}}",
	minStepSeconds: 30,
	displayType: "line",
}

describe("makePromqlDataSource", () => {
	it("refuses a query or legend longer than the PromQL routes accept", () => {
		const tooLong = (overrides: Record<string, string>) =>
			Result.isFailure(
				Schema.decodeResult(WidgetDataSourceV3)({ kind: "promql", ...full, ...overrides }),
			)
		expect(tooLong({ query: Str.repeat(MAX_PROMQL_QUERY_LENGTH + 1)("u") })).toBe(true)
		expect(tooLong({ legendFormat: Str.repeat(MAX_PROMQL_LEGEND_LENGTH + 1)("l") })).toBe(true)
		expect(tooLong({})).toBe(false)
		const step = (minStepSeconds: number) =>
			Result.isFailure(
				Schema.decodeResult(WidgetDataSourceV3)({ kind: "promql", ...full, minStepSeconds }),
			)
		expect([step(0), step(-5), step(30)]).toEqual([true, true, false])
	})

	it("refuses a promql source with no query", () => {
		expect(() => decode({ kind: "promql" })).toThrow()
	})
})

describe("a promql source lowered for the fetch layer", () => {
	it("names the promql endpoint and puts the query under `promql`", () => {
		expect(toWidgetRequest(makePromqlDataSource(full))).toEqual({
			endpoint: "promql_chart",
			params: {
				promql: full.query,
				legendFormat: "{{job}}",
				minStepSeconds: 30,
				displayType: "line",
			},
		})
	})
})

describe("variablesForWidget", () => {
	it("keeps a variable a PromQL widget references only as [[name]]", () => {
		const service = { name: "service", type: "textbox" as const, defaultValue: "checkout" }
		const other = { name: "other", type: "textbox" as const }
		const widget = {
			id: "w1",
			visualization: "chart",
			layout: { x: 0, y: 0, w: 4, h: 4 },
			dataSource: makePromqlDataSource({ query: 'up{job="[[service]]"}' }),
		}
		expect(variablesForWidget([service, other], widget)).toEqual([service])
	})
})
