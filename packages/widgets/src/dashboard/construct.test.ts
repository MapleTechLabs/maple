import { describe, expect, it } from "vitest"
import { dataSourceEndpoint, dataSourceQuerySet, dataSourceRawSql, dataSourceRouteParams } from "./access"
import {
	makeProductEventsFunnelDataSource,
	makeQueryDataSource,
	makeRawSqlDataSource,
	PRODUCT_EVENTS_FUNNEL_ENDPOINT,
} from "./construct"

describe("makeQueryDataSource", () => {
	it("carries a transform through untouched", () => {
		const transform = { reduceToValue: { field: "value", aggregate: "first" } } as const
		expect(makeQueryDataSource({ resultShape: "timeseries", queries: [], transform }).transform).toEqual(
			transform,
		)
	})
})

describe("makeRawSqlDataSource", () => {
	it("round-trips a bare SQL string", () => {
		expect(dataSourceRawSql(makeRawSqlDataSource({ sql: "SELECT 1" }))).toEqual({
			sql: "SELECT 1",
			displayType: undefined,
			granularitySeconds: undefined,
		})
	})
})

describe("makeProductEventsFunnelDataSource", () => {
	const steps = [
		{ kind: "page" as const, pagePath: "/pricing" },
		{ kind: "event" as const, eventName: "signup_completed" },
	]

	it("is a route the accessors read back, with the definition as its params", () => {
		{
			const source = makeProductEventsFunnelDataSource({ steps, keyBy: "person", windowSeconds: 3600 })
			expect.soft(dataSourceEndpoint(source)).toBe(PRODUCT_EVENTS_FUNNEL_ENDPOINT)
			expect
				.soft(dataSourceRouteParams(source))
				.toEqual({ steps, keyBy: "person", windowSeconds: 3600 })
			expect.soft(dataSourceQuerySet(source)).toBeNull()
			expect.soft(dataSourceRawSql(source)).toBeNull()
		}
		{
			// spreads the population filters flat and forwards the breakdown
			const source = makeProductEventsFunnelDataSource({
				steps,
				breakdownBy: "referrerHost",
				filters: { country: "DE", utmSource: "twitter", host: undefined, pagePath: "" },
			})
			expect.soft(dataSourceRouteParams(source)).toEqual({
				steps,
				breakdownBy: "referrerHost",
				country: "DE",
				utmSource: "twitter",
			})
		}
	})
})
