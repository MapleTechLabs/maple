import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { costBreakdownQuery, costCurrenciesQuery, costTimeseriesQuery, costTotalsQuery } from "./cost"

// What the queries return is asserted against real rows in
// packages/backend/src/services/warehouse/cost-daily.clickhouse.e2e.test.ts.

const params = {
	orgId: OrgId.make("org_1"),
	previousStartDate: "2026-09-01 00:00:00",
	startDate: "2026-10-01 00:00:00",
	endDate: "2026-10-30 00:00:00",
}

const oneLine = (sql: string): string => Str.replace(/\s+/g, " ")(sql)

describe("cost queries", () => {
	it("reads one tenant on the managed route", () => {
		for (const [_, compiled] of [
			["totals", () => compileUnsafe(costTotalsQuery(), params)],
			["timeseries", () => compileUnsafe(costTimeseriesQuery({ dimension: "region" }), params)],
			["breakdown", () => compileUnsafe(costBreakdownQuery({ dimension: "cloud_service" }), params)],
			["currencies", () => compileUnsafe(costCurrenciesQuery(), params)],
		] as const) {
			const { tenantScope, route } = compiled()
			expect.soft(tenantScope, String(_)).toBe("single-tenant")
			expect.soft(route, String(_)).toBe("ingest")
		}
	})

	it("escapes a filter value that carries a quote", () => {
		const { sql } = compileUnsafe(
			costTotalsQuery({ values: { cloud_service: ["O'Brien' OR 1=1 --"] } }),
			params,
		)
		expect(oneLine(sql)).toContain("cost_daily.CloudService IN ('O\\'Brien\\' OR 1=1 --')")
	})

	it("keeps one currency, picked after each day's newest pull", () => {
		for (const [_, compiled] of [
			["totals", () => compileUnsafe(costTotalsQuery({ currency: "EUR" }), params)],
			[
				"timeseries",
				() => compileUnsafe(costTimeseriesQuery({ currency: "EUR", dimension: "region" }), params),
			],
			[
				"breakdown",
				() => compileUnsafe(costBreakdownQuery({ currency: "EUR", dimension: "region" }), params),
			],
		] as const) {
			const flat = oneLine(compiled().sql)
			const [, afterJoin = ""] = Str.split("INNER JOIN (SELECT")(flat)
			const [newest, collapsed = ""] = Str.split(") AS newest")(afterJoin)
			// A pull billed in another currency must still supersede the day's older one.
			expect.soft(newest, String(_)).not.toContain("Currency")
			expect.soft(collapsed, String(_)).toContain("cost_daily.Currency = 'EUR'")
		}
	})

	it("escapes a currency that carries a quote", () => {
		const { sql } = compileUnsafe(costTotalsQuery({ currency: "U' OR 1=1 --" }), params)
		expect.soft(oneLine(sql)).toContain("cost_daily.Currency = 'U\\' OR 1=1 --'")

		// marks the folded rows apart from a value that is named like their key
		const split = oneLine(
			compileUnsafe(costTimeseriesQuery({ dimension: "cloud_service", keys: ["__other__"] }), params)
				.sql,
		)
		expect.soft(split).toContain("if(latest.cloudService IN ('__other__'), 0, 1) AS other")
		expect.soft(split).toContain("GROUP BY date, key, other ORDER BY date ASC, key ASC, other ASC")
		// Nothing folds without keys to keep, or without a dimension to split by.
		const whole = [
			compileUnsafe(costTimeseriesQuery({ dimension: "cloud_service" }), params).sql,
			compileUnsafe(costTimeseriesQuery({ keys: ["__other__"] }), params).sql,
		]
		expect.soft(Arr.map(whole, (sql) => Str.includes("0 AS other")(oneLine(sql)))).toEqual([true, true])
	})
})
