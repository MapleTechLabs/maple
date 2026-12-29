import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema } from "effect"
import { ComparePeriodsOutput } from "@maple/mcp-outputs"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

const fixtures: FixtureRule[] = [
	{
		match: () => true,
		rows: [
			{
				period: "previous",
				serviceName: "checkout",
				spanCount: 1000,
				estimatedSpanCount: 1000,
				httpRequests: 1000,
				errorCount: 0,
				p95LatencyMs: 50,
			},
			{
				period: "current",
				serviceName: "checkout",
				spanCount: 1000,
				estimatedSpanCount: 1000,
				httpRequests: 1000,
				errorCount: 50,
				p95LatencyMs: 55,
			},
			{
				period: "previous",
				serviceName: "noise",
				spanCount: 1000,
				estimatedSpanCount: 1000,
				httpRequests: 1000,
				errorCount: 0,
				p95LatencyMs: 40,
			},
			{
				period: "current",
				serviceName: "noise",
				spanCount: 1000,
				estimatedSpanCount: 1000,
				httpRequests: 1000,
				errorCount: 2,
				p95LatencyMs: 42,
			},
			{
				period: "current",
				serviceName: "brand-new",
				spanCount: 100,
				estimatedSpanCount: 100,
				httpRequests: 100,
				errorCount: 10,
				p95LatencyMs: 60,
			},
		],
	},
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

describe("compare_periods", () => {
	it("flags error_rate_up when a service jumps from a measured 0% baseline above 1% errors, but not without a previous baseline", async () => {
		const result = await runToolDirect(rt, "compare_periods", {
			start_time: "2026-12-21 08:00:00",
			end_time: "2026-12-21 09:00:00",
			previous_start_time: "2026-12-21 07:00:00",
			previous_end_time: "2026-12-21 08:00:00",
			environment: "production",
		})
		const output = Schema.decodeSync(ComparePeriodsOutput)(result.structuredContent)
		const checkout = output.services.find((service) => service.name === "checkout")
		const noise = output.services.find((service) => service.name === "noise")
		const brandNew = output.services.find((service) => service.name === "brand-new")

		expect(checkout).toBeDefined()
		expect(noise).toBeDefined()
		expect(brandNew).toBeDefined()
		expect(checkout?.flags).toContain("error_rate_up")
		expect(noise?.flags).not.toContain("error_rate_up")
		expect(brandNew?.flags).not.toContain("error_rate_up")
		expect(markdown(result)).toContain('diagnose_service service="checkout" environment="production"')
	})

	it("stops both periods at now when around_time was under half an hour ago", async () => {
		const seconds = (period: { readonly start: string; readonly end: string }) =>
			(Date.parse(`${period.end}Z`) - Date.parse(`${period.start}Z`)) / 1000
		const compare = async (params: Record<string, unknown>) =>
			Schema.decodeSync(ComparePeriodsOutput)(
				(await runToolDirect(rt, "compare_periods", params)).structuredContent,
			)

		const recent = await compare({ around_time: "-10m" })
		expect(seconds(recent.currentPeriod)).toBeLessThanOrEqual(601)
		expect(seconds(recent.previousPeriod)).toBe(seconds(recent.currentPeriod))

		const old = await compare({ around_time: "-3h" })
		expect(seconds(old.currentPeriod)).toBe(1800)

		const ahead = await compare({
			previous_start: "-2h",
			previous_end: "2099-01-01 00:00:00",
		})
		expect(seconds(ahead.previousPeriod)).toBeGreaterThan(7000)
		expect(ahead.previousPeriod.end).not.toContain("2099")
	})
})
