import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Schema } from "effect"
import { ComparePeriodsOutput } from "@maple/domain/mcp-outputs"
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
	it("flags error_rate_up when a service jumps from 0% baseline above 1% errors", async () => {
		const result = await runToolDirect(rt, "compare_periods", {
			start_time: "2026-12-21 08:00:00",
			end_time: "2026-12-21 09:00:00",
			previous_start_time: "2026-12-21 07:00:00",
			previous_end_time: "2026-12-21 08:00:00",
		})
		const output = Schema.decodeSync(ComparePeriodsOutput)(result.structuredContent)
		const checkout = output.services.find((service) => service.name === "checkout")
		const noise = output.services.find((service) => service.name === "noise")

		expect(checkout?.flags).toContain("error_rate_up")
		expect(noise?.flags).not.toContain("error_rate_up")
		expect(markdown(result)).toContain('diagnose_service service="checkout"')
	})
})
