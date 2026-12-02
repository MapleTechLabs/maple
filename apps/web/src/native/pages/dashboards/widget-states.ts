/** The widget editor's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { toEpochMs } from "@maple/ui/lib/time-format"
import { DashboardDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	funnelPresets,
	hbarPresets,
	heatmapPresets,
	histogramPresets,
	listPresets,
	markdownPresets,
	pathsPresets,
	piePresets,
	statPresets,
	tablePresets,
	type WidgetPresetDefinition,
} from "@maple/web-data/dashboards/widget-presets"
import { Array as Arr, Schema } from "effect"

export const WIDGET_NOW = toEpochMs("2026-10-01T12:00:00Z")
export const WIDGET_ORG = "org_parity"
export const EDITOR = Policy.grantsOf(["org:engineer"])
export const READER: ReadonlyArray<Policy.Permission> = ["telemetry:read"]

const layout = { x: 0, y: 0, w: 6, h: 4 }

const THROUGHPUT = {
	id: "throughput",
	visualization: "chart",
	dataSource: {
		kind: "query",
		resultShape: "timeseries",
		queries: [
			{
				id: "q-throughput",
				name: "Throughput",
				dataSource: "traces",
				aggregation: "count",
				whereClause: "",
				addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
				groupBy: ["service.name"],
			},
		],
	},
	display: {
		title: "Throughput by Service",
		chartId: "query-builder-area",
		stacked: true,
		curveType: "monotone",
		unit: "number",
		chartPresentation: { legend: "visible", showPoints: false },
	},
	layout,
}

const RAW_SQL = {
	id: "log-volume",
	visualization: "chart",
	dataSource: {
		kind: "raw_sql",
		sql: "SELECT toStartOfInterval(Timestamp, INTERVAL $__interval_s SECOND) AS bucket,\n       count() AS logs\nFROM logs\nWHERE $__orgFilter AND $__timeFilter(Timestamp)\nGROUP BY bucket\nORDER BY bucket",
		displayType: "line",
	},
	display: { title: "Log volume", chartId: "query-builder-line" },
	layout,
}

const PROMQL = {
	id: "request-rate",
	visualization: "chart",
	dataSource: {
		kind: "promql",
		query: "sum(rate(http_requests_total[5m])) by (job)",
		legendFormat: "{{job}}",
		displayType: "line",
	},
	display: { title: "Request rate", chartId: "query-builder-line" },
	layout,
}

const preset = (presets: ReadonlyArray<WidgetPresetDefinition>, id: string, widgetId: string) => {
	const found = Arr.findFirst(presets, (p) => p.id === id)
	if (found._tag === "None") return []
	const { visualization, dataSource, display } = found.value
	// Preset query ids are random per module load: pin them so the baselines are stable.
	const pinned =
		typeof dataSource === "object" &&
		dataSource !== null &&
		"queries" in dataSource &&
		Arr.isArray(dataSource.queries)
			? {
					...dataSource,
					queries: Arr.map(dataSource.queries, (query: unknown, index) =>
						Object.assign({}, query, { id: `q-${widgetId}-${index}` }),
					),
				}
			: dataSource
	return [{ id: widgetId, visualization, dataSource: pinned, display, layout }]
}

export const EDITOR_BOARD = Schema.decodeUnknownSync(DashboardDocument)({
	id: "dash_platform",
	name: "Platform overview",
	timeRange: { type: "relative", value: "6h" },
	widgets: [
		THROUGHPUT,
		RAW_SQL,
		PROMQL,
		...preset(statPresets, "stat-total-traces", "stat"),
		...preset(tablePresets, "table-traces", "table"),
		...preset(listPresets, "list-traces", "list"),
		...preset(piePresets, "pie-errors-by-service", "pie"),
		...preset(funnelPresets, "funnel-product-events", "funnel"),
		...preset(pathsPresets, "paths-after-event", "paths"),
		...preset(hbarPresets, "hbar-top-operations", "hbar"),
		...preset(histogramPresets, "histogram-trace-duration", "histogram"),
		...preset(heatmapPresets, "heatmap-errors-by-service", "heatmap"),
		...Arr.take(
			Arr.map(markdownPresets, (p) => ({ ...p, id: "notes", layout })),
			1,
		),
	],
	createdAt: "2026-09-19T12:00:00.000Z",
	updatedAt: "2026-09-28T12:00:00.000Z",
	schemaVersion: 3,
})

/** What a preview request answers: a two-bucket series. */
export const PREVIEW_RESPONSE = {
	data: [
		{ bucket: "2026-10-01 11:00:00", checkout: 3, search: 5 },
		{ bucket: "2026-10-01 12:00:00", checkout: 4, search: 2 },
	],
}

export type WidgetCase = Readonly<{
	widgetId: string
	/** The board never arrived (still loading). */
	isPending?: boolean
	grants?: ReadonlyArray<Policy.Permission>
	/** The preview is measured and its request answered (or failed). */
	preview?: "answered" | "failed"
	/** A title typed: the editor is dirty. */
	title?: string
	isLeaveOpen?: boolean
	isSaving?: boolean
}>

export const WIDGET_STATES: ReadonlyArray<readonly [string, WidgetCase]> = [
	["loading", { widgetId: "throughput", isPending: true }],
	["missing", { widgetId: "gone" }],
	["chart", { widgetId: "throughput" }],
	["chart-reader", { widgetId: "throughput", grants: READER }],
	["chart-preview", { widgetId: "throughput", preview: "answered" }],
	["chart-preview-failed", { widgetId: "throughput", preview: "failed" }],
	["chart-dirty", { widgetId: "throughput", title: "Throughput" }],
	["chart-leave", { widgetId: "throughput", title: "Throughput", isLeaveOpen: true }],
	["chart-saving", { widgetId: "throughput", title: "Throughput", isSaving: true }],
	["raw-sql", { widgetId: "log-volume" }],
	["promql", { widgetId: "request-rate" }],
	["stat", { widgetId: "stat" }],
	["table", { widgetId: "table" }],
	["list", { widgetId: "list" }],
	["pie", { widgetId: "pie" }],
	["funnel", { widgetId: "funnel" }],
	["paths", { widgetId: "paths" }],
	["hbar", { widgetId: "hbar" }],
	["histogram", { widgetId: "histogram" }],
	["heatmap", { widgetId: "heatmap" }],
	["markdown", { widgetId: "notes" }],
]
