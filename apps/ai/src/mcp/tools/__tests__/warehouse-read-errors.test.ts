import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Array as Arr, Effect, Logger, String as Str } from "effect"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import { McpToolExecutor } from "../../dispatcher"

let rt: EvalRuntime

const END = "2026-10-01 12:00:00"

beforeAll(() => {
	installFakeWarehouse([
		{
			// Every warehouse query fails as a lagging BYO ClickHouse cluster missing a Maple table.
			match: () => true,
			failure: {
				message: "Unknown table expression identifier 'traces'",
				type: "UNKNOWN_TABLE",
			},
		},
	])
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: unknown) => runToolDirect(rt, name, params)

describe("Maple-authored warehouse reads map missing tables to McpNotReadyError", () => {
	const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
		["search_logs", { end_time: END }],
		["list_services", { end_time: END }],
		["service_map", { end_time: END }],
		["diagnose_service", { service: "api", end_time: END }],
		["find_errors", { end_time: END }],
		["error_detail", { fingerprint: "1234567890", end_time: END }],
		["list_metrics", { end_time: END }],
		["mine_log_patterns", { end_time: END }],
		["compare_log_patterns", { current_end: END }],
		["explore_attributes", { source: "traces", end_time: END }],
		["explore_attributes", { source: "logs", end_time: END }],
		["explore_attributes", { source: "services", end_time: END }],
		["explore_attributes", { source: "product_events", end_time: END }],
		["explore_attributes", { source: "user_properties", end_time: END }],
		["get_service_top_operations", { service: "api", end_time: END }],
		[
			"preview_ingest_rule",
			{
				signals: ["logs"],
				conditions: [{ field: "severity", op: "lt", value: "info" }],
				rule_action: { type: "drop", keep_percent: 0 },
				end_time: END,
			},
		],
	]

	for (const [tool, params] of cases) {
		it(`${tool} (${JSON.stringify(params)}) returns not_ready with schema-apply guidance`, async () => {
			const result = await call(tool, params)
			expect(result.isError).toBe(true)
			const text = markdown(result)
			expect(text).toContain("Not ready yet:")
			expect(text).toContain("ClickHouse settings page")
			expect(text).not.toContain("send_maple_feedback")
		})
	}

	it("get_instrumentation_recommendations logs the missing-table warning while degrading coverage", async () => {
		const warnings: string[] = []
		const capture = Logger.make(({ message }) => {
			warnings.push(String(message))
		})
		const result = await rt.runtime.runPromise(
			McpToolExecutor.pipe(
				Effect.flatMap((executor) =>
					executor.execute(rt.tenant, "get_instrumentation_recommendations", {}, "mcp"),
				),
				Effect.provide(Logger.layer([capture])),
			),
		)
		expect(result.isError).toBeUndefined()
		expect(
			(result.structuredContent as { readonly coverage: { readonly available: boolean } }).coverage
				.available,
		).toBe(false)
		expect(Arr.some(warnings, Str.includes("Maple warehouse table missing for org"))).toBe(true)
	})

	it("keeps run_sql on caller-authored SQL errors (never not_ready)", async () => {
		const result = await call("run_sql", {
			sql: "SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			end_time: END,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).not.toContain("Not ready yet:")
	})
})
