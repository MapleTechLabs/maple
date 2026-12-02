/** Widget tiles in each state, for the tile's parity test: one widget and data state per case. */
import { toEpochMs } from "@maple/ui/lib/time-format"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { WidgetDataState } from "../../../../page/dashboards/kit/data-state"
import type { TileWidget } from "../../../../page/dashboards/kit/tiles"

export const TILE_NOW = toEpochMs("2026-10-01T12:30:00.000Z")

const widget = (
	id: string,
	visualization: string,
	display: TileWidget["display"],
	dataSource: unknown = { kind: "route", endpoint: "service_overview" },
): TileWidget => ({ id, visualization, dataSource, display })

const rows = (values: ReadonlyArray<Readonly<Record<string, unknown>>>): WidgetDataState => ({
	_tag: "Ready",
	data: { _tag: "Rows", rows: values },
})

const SERIES = rows([
	{ bucket: "2026-10-01 11:00:00", checkout: 3, search: 5 },
	{ bucket: "2026-10-01 12:00:00", checkout: 4, search: 2 },
])

export type TileCase = Readonly<{
	widget: TileWidget
	state: WidgetDataState
	isEdit?: boolean
	chartRuntime?: ChartRuntime
	/** Offer the range error's "Show last 7 days" and the config error's Configure. */
	hasActions?: boolean
}>

const LINE = widget("throughput", "chart", { title: "Throughput", chartId: "query-builder-line" })

export const TILE_CASES: ReadonlyArray<readonly [string, TileCase]> = [
	["loading", { widget: LINE, state: { _tag: "Loading" } }],
	["edit-grip", { widget: LINE, state: { _tag: "Loading" }, isEdit: true }],
	[
		"runtime-error",
		{
			widget: LINE,
			state: { _tag: "Error", title: null, message: "The warehouse timed out", kind: "runtime" },
		},
	],
	[
		"range-error",
		{
			widget: LINE,
			state: { _tag: "Error", title: "Range too wide for this list", message: null, kind: "range" },
			hasActions: true,
		},
	],
	[
		"config-error",
		{
			widget: LINE,
			state: {
				_tag: "Error",
				title: "Pick a metric",
				message: "This widget has no query.",
				kind: "config",
			},
			hasActions: true,
		},
	],
	["empty", { widget: LINE, state: { _tag: "Ready", data: { _tag: "Rows", rows: [] } } }],
	["line", { widget: LINE, state: SERIES }],
	["line-runtime-loading", { widget: LINE, state: SERIES, chartRuntime: { _tag: "Loading" } }],
	[
		"line-runtime-failed",
		{ widget: LINE, state: SERIES, chartRuntime: { _tag: "Failed", reason: "chunk" } },
	],
	[
		"area-stacked",
		{
			widget: widget("errors", "chart", {
				title: "Errors",
				chartId: "query-builder-area",
				stacked: true,
			}),
			state: SERIES,
		},
	],
	[
		"bar",
		{ widget: widget("calls", "chart", { title: "Calls", chartId: "query-builder-bar" }), state: SERIES },
	],
	[
		"stat",
		{
			widget: widget("p95", "stat", { title: "P95", unit: "duration_ms" }),
			state: { _tag: "Ready", data: { _tag: "Value", value: 182.4 } },
		},
	],
	[
		"stat-threshold",
		{
			widget: widget("errs", "stat", {
				title: "Error rate",
				unit: "percent",
				thresholds: [{ value: 5, color: "var(--severity-crit)" }],
			}),
			state: { _tag: "Ready", data: { _tag: "Value", value: 7.5 } },
		},
	],
	[
		"gauge",
		{
			widget: widget("cpu", "gauge", { title: "CPU", unit: "percent" }),
			state: { _tag: "Ready", data: { _tag: "Value", value: 64 } },
		},
	],
	[
		"table",
		{
			widget: widget("routes", "table", { title: "Slowest routes", unit: "duration_ms" }),
			state: rows([
				{ route: "/checkout", p95: 420.5, calls: 1200 },
				{ route: "/search", p95: 88, calls: 54000 },
			]),
		},
	],
	[
		"list",
		{
			widget: widget("traces", "list", { title: "Recent traces" }),
			state: rows([
				{ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanName: "GET /checkout", durationMs: 12 },
			]),
		},
	],
	[
		"markdown",
		{
			widget: widget("notes", "markdown", {
				title: "Notes",
				markdown: {
					content:
						"## Runbook\n\n- Check **checkout** first\n- See [the docs](https://maple.dev)\n\nUse `kubectl`.",
				},
			}),
			state: { _tag: "Ready", data: null },
		},
	],
	[
		"service-latency",
		{
			widget: widget("latency", "chart", { title: "Latency", chartId: "latency-line" }),
			state: rows([
				{ bucket: "2026-10-01 12:00:00", p50LatencyMs: 10, p95LatencyMs: 40, p99LatencyMs: 90 },
			]),
		},
	],
]
