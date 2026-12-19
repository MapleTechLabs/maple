import { describe, expect, it } from "vitest"
import {
	attributeIndexMode,
	baselineWarehouseCapabilities,
	deriveWarehouseCapabilities,
	hasWarehouseTable,
	logBodySearchMode,
} from "./capabilities"
import { Array as Arr } from "effect"
import * as Datasources from "@maple/domain/tinybird/datasources"

const logsTextIndexes = [
	{ table: "logs", name: "idx_lower_body_text", type: "text", expression: "lower(Body)" },
	{ table: "logs", name: "idx_resource_attr_items_text", type: "text", expression: "" },
	{ table: "logs", name: "idx_scope_attr_items_text", type: "text", expression: "" },
	{ table: "logs", name: "idx_log_attr_items_text", type: "text", expression: "" },
] as const

const logsTextColumns = [
	{ table: "logs", name: "ResourceAttributeItems" },
	{ table: "logs", name: "ScopeAttributeItems" },
	{ table: "logs", name: "LogAttributeItems" },
] as const

describe("warehouse capabilities", () => {
	it("marks an optional rollup absent only when the columns probe saw traces", () => {
		const probe = (columns: ReadonlyArray<{ table: string; name: string }>) =>
			deriveWarehouseCapabilities({
				indexes: [],
				columns,
				optionalTables: [Datasources.traceFacetsHourly.name],
			})

		expect(
			hasWarehouseTable(probe([{ table: "traces", name: "TraceId" }]), Datasources.traceFacetsHourly),
		).toBe(false)
		expect(
			hasWarehouseTable(
				probe([
					{ table: "traces", name: "TraceId" },
					{ table: "trace_facets_hourly", name: "TraceCount" },
				]),
				Datasources.traceFacetsHourly,
			),
		).toBe(true)
		// A denied or failed probe returns no rows and proves nothing.
		expect(hasWarehouseTable(probe([]), Datasources.traceFacetsHourly)).toBe(true)
		expect(hasWarehouseTable(baselineWarehouseCapabilities(), Datasources.traceFacetsHourly)).toBe(true)
	})

	it("selects text plans when the setting is enabled or safely overridable", () => {
		for (const input of [
			{ value: "1", allowSettingOverrides: false },
			{ value: "0", allowSettingOverrides: true },
		] as const) {
			const capabilities = deriveWarehouseCapabilities({
				indexes: logsTextIndexes,
				columns: logsTextColumns,
				settings: [{ name: "enable_full_text_index", value: input.value }],
				allowSettingOverrides: input.allowSettingOverrides,
			})
			expect(logBodySearchMode(capabilities)).toBe("text")
			expect(attributeIndexMode(capabilities, "logs")).toBe("text")
		}
	})

	it("falls back from text to portable bloom and token indexes", () => {
		const capabilities = deriveWarehouseCapabilities({
			indexes: [
				{ table: "logs", name: "idx_lower_body", type: "tokenbf_v1(32768, 3, 0)" },
				...Arr.map(
					[
						"idx_resource_attr_keys",
						"idx_resource_attr_vals",
						"idx_scope_attr_keys",
						"idx_scope_attr_vals",
						"idx_log_attr_keys",
						"idx_log_attr_vals",
					],
					(name) => ({ table: "logs", name, type: "bloom_filter(0.01)" }),
				),
			],
			columns: [],
		})

		expect(logBodySearchMode(capabilities)).toBe("tokenbf")
		expect(attributeIndexMode(capabilities, "logs")).toBe("bloom")
	})
})
