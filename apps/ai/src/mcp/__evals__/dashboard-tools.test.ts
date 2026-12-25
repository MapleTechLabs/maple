/**
 * The dashboard tools through the executor: typed output on `structuredContent`, the rendered
 * text, and input problems reported against the parameter that caused them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Option, Schema, Array as Arr, String as Str } from "effect"
import {
	CreateDashboardOutput,
	DescribeDashboardSchemaOutput,
	GetDashboardOutput,
	ListDashboardsOutput,
	RemoveDashboardWidgetOutput,
	ReorderDashboardWidgetsOutput,
} from "@maple/mcp-outputs"
import { makeEvalRuntime, runToolDirect, markdown, type EvalRuntime } from "./eval-runtime"
import { installFakeWarehouse, restoreWarehouse } from "./fake-warehouse"
import type { McpToolResult } from "../tools/types"
import { DASHBOARD_TEMPLATES } from "@maple/dashboard-templates"
import { sharedExportDashboard } from "@maple/backend-observability/dashboards/grafana-dashboard-import.fixtures"

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse([])
	rt = makeEvalRuntime()
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: unknown): Promise<McpToolResult> => runToolDirect(rt, name, params)

const note = (id: string, x: number) => ({
	id,
	visualization: "markdown",
	dataSource: { kind: "static" },
	display: { title: `Note ${id}` },
	layout: { x, y: 0, w: 4, h: 4 },
})

const document = {
	name: "Eval board",
	timeRange: { type: "relative", value: "6h" },
	widgets: [note("w1", 0), note("w2", 4)],
}

describe("dashboard tools", () => {
	let dashboardId = ""

	it("creates from dashboard_json and reports the typed row", async () => {
		{
			const result = await call("create_dashboard", {
				name: "Eval board",
				dashboard_json: JSON.stringify({ ...document, name: "Name in the JSON" }),
				validate: "false",
			})
			expect(result.isError).toBeUndefined()
			const output = Schema.decodeUnknownSync(CreateDashboardOutput)(result.structuredContent)
			expect(output.dashboard.widgetCount).toBe(2)
			expect(output.source).toBe("dashboard_json")
			// the arguments sent beside the JSON win over its own
			expect(output.dashboard.name).toBe("Eval board")
			expect(output.validation).toBeUndefined()
			dashboardId = output.dashboard.id

			const text = markdown(result)
			expect(text).toContain(`ID: ${dashboardId}`)
			expect(text).not.toContain("__maple_ui")
		}
		{
			// imports a Grafana dashboard with its warnings and panel counts
			const result = await call("create_dashboard", {
				name: "Imported API",
				import_json: JSON.stringify({ dashboard: sharedExportDashboard, meta: {} }),
				validate: "false",
			})
			expect(result.isError).toBeUndefined()
			const output = Schema.decodeUnknownSync(CreateDashboardOutput)(result.structuredContent)
			expect(output.source).toBe("grafana_import")
			expect(output.dashboard.name).toBe("Imported API")
			expect(output.importStats).toEqual({ panels: 5, converted: 2, placeholders: 3 })
			expect(output.importWarnings).toContain(
				'Panel "Error logs" queries Loki, which Maple cannot run; it was imported as a placeholder.',
			)
			const text = markdown(result)
			expect(text).toContain("2 of 5 (3 kept as notes)")
			expect(text).toContain("Import warnings")
		}
		{
			// refuses import_json that is neither Grafana nor Perses
			const result = await call("create_dashboard", {
				name: "Nope",
				import_json: JSON.stringify({ name: "Maple", widgets: [] }),
			})
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain("import_json is neither a Grafana dashboard")
		}
		{
			// lists it with a next call that opens it
			const result = await call("list_dashboards", { search: "eval" })
			const output = Schema.decodeUnknownSync(ListDashboardsOutput)(result.structuredContent)
			expect(Arr.map(output.dashboards, (d) => d.id)).toContain(dashboardId)
			expect(markdown(result)).toContain(`\`get_dashboard dashboard_id="${dashboardId}"\``)
		}
		{
			// says what it searched when nothing matches
			const result = await call("list_dashboards", { search: "no-such-board" })
			expect(markdown(result)).toContain('No dashboards found with a name containing "no-such-board".')
		}
		{
			// returns the document as a JSON block that round-trips
			const result = await call("get_dashboard", { dashboard_id: dashboardId })
			const output = Schema.decodeUnknownSync(GetDashboardOutput)(result.structuredContent)
			expect(Arr.map(output.dashboard.widgets, (w) => w.id)).toEqual(["w1", "w2"])
			expect(output.dashboard.tags).toEqual([])

			const text = markdown(result)
			expect(text).toContain("```json\n")
		}
		{
			// reports an unknown dashboard against dashboard_id
			const result = await call("get_dashboard", { dashboard_id: "nope" })
			expect(result.isError).toBe(true)
			expect(markdown(result)).toMatch(/^Invalid input \(`dashboard_id`\): Dashboard not found: nope/)
		}
	})

	it("names the v3 replacement for a legacy data source", async () => {
		{
			const result = await call("add_dashboard_widget", {
				dashboard_id: dashboardId,
				panel_type: "line",
				data_source_json: '{"endpoint":"custom_query_builder_timeseries","params":{"queries":[]}}',
				display_json: "{}",
			})
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain("legacy v2 data-source shape")
			expect(markdown(result)).toContain('"resultShape":"timeseries"')
		}
		{
			// rejects a panel type outside the enum at decode
			const result = await call("add_dashboard_widget", {
				dashboard_id: dashboardId,
				panel_type: "chart",
				sql: "SELECT 1",
			})
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain("`panel_type`")
		}
		{
			// adds a markdown note with no data source, and points a taken id at update
			const added = await call("add_dashboard_widget", {
				dashboard_id: dashboardId,
				panel_type: "markdown",
				widget_id: "w3",
				display_json: '{"title":"Readme","markdown":{"content":"Hello"}}',
			})
			expect(added.isError).toBeUndefined()

			const taken = await call("add_dashboard_widget", {
				dashboard_id: dashboardId,
				panel_type: "markdown",
				widget_id: "w3",
				display_json: '{"markdown":{"content":"Again"}}',
			})
			expect(taken.isError).toBe(true)
			expect(markdown(taken)).toContain('update_dashboard_widget widget_id="w3"')
		}
		{
			// renames a widget with title alone
			const result = await call("update_dashboard_widget", {
				dashboard_id: dashboardId,
				widget_id: "w3",
				title: "Notes",
			})
			expect(result.isError).toBeUndefined()
			const board = await call("get_dashboard", { dashboard_id: dashboardId })
			const output = Schema.decodeUnknownSync(GetDashboardOutput)(board.structuredContent)
			const w3 = Option.getOrUndefined(Arr.findFirst(output.dashboard.widgets, (w) => w.id === "w3"))
			expect(w3?.display).toMatchObject({ title: "Notes", markdown: { content: "Hello" } })
		}
		{
			// reorders, and rejects geometry off the grid
			const bad = await call("reorder_dashboard_widgets", {
				dashboard_id: dashboardId,
				layouts_json: JSON.stringify([{ widget_id: "w1", x: 10, y: 0, w: 4, h: 4 }]),
			})
			expect(bad.isError).toBe(true)
			expect(markdown(bad)).toContain("x+w must not exceed 12")

			// The object form is accepted as well as JSON text.
			const ok = await call("reorder_dashboard_widgets", {
				dashboard_id: dashboardId,
				layouts_json: [{ widget_id: "w2", x: 0, y: 4, w: 6, h: 4 }],
			})
			const output = Schema.decodeUnknownSync(ReorderDashboardWidgetsOutput)(ok.structuredContent)
			expect(output.updatedWidgetIds).toEqual(["w2"])
		}
		{
			// removes a widget, and reports an unknown one against widget_id
			const missing = await call("remove_dashboard_widget", {
				dashboard_id: dashboardId,
				widget_id: "w9",
			})
			expect(missing.isError).toBe(true)
			expect(markdown(missing)).toMatch(/^Invalid input \(`widget_id`\): Widget not found: w9/)

			const result = await call("remove_dashboard_widget", {
				dashboard_id: dashboardId,
				widget_id: "w1",
			})
			const output = Schema.decodeUnknownSync(RemoveDashboardWidgetOutput)(result.structuredContent)
			// w2 and the note w3 remain.
			expect(output.dashboard.widgetCount).toBe(2)
			expect(markdown(result)).toContain("Removed Widget ID: w1")
		}
		{
			// rejects a time range the picker cannot express against time_range
			const result = await call("update_dashboard", {
				dashboard_id: dashboardId,
				time_range: "forever",
			})
			expect(result.isError).toBe(true)
			expect(markdown(result)).toMatch(/^Invalid input \(`time_range`\)/)
		}
	})

	it("serves a schema section under its own heading", async () => {
		{
			const result = await call("describe_dashboard_schema", { section: "units" })
			const output = Schema.decodeUnknownSync(DescribeDashboardSchemaOutput)(result.structuredContent)
			expect(output.section).toBe("units")
			expect(markdown(result)).toMatch(/^## Units/)
		}
		{
			// lists every create_dashboard template in the templates section
			const result = await call("describe_dashboard_schema", { section: "templates" })
			const output = Schema.decodeUnknownSync(DescribeDashboardSchemaOutput)(result.structuredContent)
			expect(output.section).toBe("templates")
			const missing = Arr.filter(
				DASHBOARD_TEMPLATES,
				(t) => !Str.includes(`\`${t.id}\``)(output.markdown),
			)
			expect(Arr.map(missing, (t) => t.id)).toEqual([])
		}
		{
			// says which metric names each runtime template reads, current and older
			const result = await call("describe_dashboard_schema", { section: "templates" })
			const text = markdown(result)
			expect(text).toContain("| `go-runtime` |")
			expect(text).toContain("`go.memory.used*` or `process.runtime.go.mem.heap_alloc*`")
			expect(text).toContain("`v8js.memory.heap.used*` or `process.runtime.nodejs.memory.heap.used*`")
			expect(text).toContain(
				"`dotnet.gc.collections*` or `process.runtime.dotnet.gc.collections.count*`",
			)
			// A family prefix would promise data for a metric no widget reads.
			expect(text).not.toContain("`process.runtime.nodejs.*`")
		}
		{
			// inspects an unsupported widget by showing its stored data source
			const result = await call("inspect_chart_data", { dashboard_id: dashboardId, widget_id: "w2" })
			expect(result.isError).toBeUndefined()
			expect(markdown(result)).toContain("not yet supported by inspect_chart_data")
			expect(markdown(result)).toContain('"kind": "static"')
		}
		{
			// rechecks the window it was asked to override, not the board's own
			const created = await call("create_dashboard", {
				name: "Empty query",
				dashboard_json: JSON.stringify({
					name: "Empty query",
					timeRange: { type: "relative", value: "6h" },
					widgets: [
						{
							...note("w-sql", 0),
							visualization: "stat",
							dataSource: {
								kind: "raw_sql",
								sql: "SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
								displayType: "stat",
							},
						},
					],
				}),
				validate: "false",
			})
			const board = Schema.decodeUnknownSync(CreateDashboardOutput)(created.structuredContent)
			const result = await call("inspect_chart_data", {
				dashboard_id: board.dashboard.id,
				widget_id: "w-sql",
				start_time: "2026-10-01 06:00:00",
				end_time: "2026-10-01 07:00:00",
			})
			expect(markdown(result)).toContain(
				'start_time="2026-10-01 06:00:00" end_time="2026-10-01 07:00:00"',
			)
		}
	})
})
