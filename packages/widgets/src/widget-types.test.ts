import { describe, expect, it } from "vitest"
import {
	defaultWidgetLayout,
	isMcpVisualization,
	isWidgetVisualization,
	MCP_VISUALIZATIONS,
	PANEL_TYPES,
	rawSqlDisplayTypeFor,
	widgetTypeByGrafanaType,
	widgetTypeByPersesKind,
	widgetTypeByVisualization,
	WIDGET_VISUALIZATIONS,
} from "./widget-types"
import { Array as Arr } from "effect"

it("defaultWidgetLayout", () => {
	// falls back to the chart slot for anything unknown
	expect.soft(defaultWidgetLayout("chart")).toEqual({ w: 4, h: 6, minW: 2, minH: 2 })
	expect.soft(defaultWidgetLayout("not-a-widget")).toEqual({ w: 4, h: 6, minW: 2, minH: 2 })

	// returns a fresh object so callers can spread and mutate
	expect.soft(defaultWidgetLayout("stat")).not.toBe(defaultWidgetLayout("stat"))
})

it("owned display keys", () => {
	// gives every chart-mounting panel type ownership of chartId
	for (const meta of PANEL_TYPES) {
		expect.soft(meta.ownedDisplayKeys.includes("chartId"), meta.panelType).toBe(meta.chartId != null)
	}

	// keeps a canonical chartId and category in step
	for (const meta of PANEL_TYPES) {
		expect.soft(meta.chartId == null, meta.panelType).toBe(meta.chartCategory == null)
		if (meta.chartId) expect.soft(meta.chartId).toBe(`query-builder-${meta.chartCategory}`)
	}
})

it("widgetTypeByVisualization", () => {
	// resolves an ambiguous chart to line
	expect.soft(widgetTypeByVisualization("chart")?.panelType).toBe("line")

	// returns undefined for an unknown visualization
	expect.soft(widgetTypeByVisualization("sankey")).toBeUndefined()
})

it("rawSqlDisplayTypeFor", () => {
	// disambiguates the three chart panel types by chartId
	expect.soft(rawSqlDisplayTypeFor("chart", "query-builder-bar")).toBe("bar")
	expect.soft(rawSqlDisplayTypeFor("chart", "gradient-area")).toBe("area")
	expect.soft(rawSqlDisplayTypeFor("chart", undefined)).toBe("line")

	// There is no `gauge` member of RawSqlDisplayType — a gauge is a scalar on an
	// arc, the same single-row SQL shape as a stat.
	// renders a gauge as a stat
	expect.soft(rawSqlDisplayTypeFor("gauge")).toBe("stat")

	// Pinned: both are configured by their own panel, never by SQL, and the MCP
	// tools have always rendered them as `line`. Giving `list` a `"table"` display
	// type reads as an obvious improvement and is a silent behavior change.
	// falls back to line for types with no SQL rendering
	expect.soft(rawSqlDisplayTypeFor("markdown")).toBe("line")
	expect.soft(rawSqlDisplayTypeFor("list")).toBe("line")

	// falls back to line for a visualization it doesn't know
	expect.soft(rawSqlDisplayTypeFor("sankey")).toBe("line")
})

it("widgetTypeByPersesKind", () => {
	// maps the kinds the importer has always handled
	expect.soft(widgetTypeByPersesKind("StatChart").panelType).toBe("stat")
	expect.soft(widgetTypeByPersesKind("GaugeChart").panelType).toBe("gauge")
	expect.soft(widgetTypeByPersesKind("BarChart").visualization).toBe("chart")
	expect.soft(widgetTypeByPersesKind("BarChart").rawSqlDisplayType).toBe("bar")
	expect.soft(widgetTypeByPersesKind("LogsTable").panelType).toBe("table")
	expect.soft(widgetTypeByPersesKind("Heatmap").panelType).toBe("heatmap")

	// falls back to a line chart
	expect.soft(widgetTypeByPersesKind(undefined).panelType).toBe("line")
	expect.soft(widgetTypeByPersesKind("SomeFuturePlugin").panelType).toBe("line")
})

it("widgetTypeByGrafanaType", () => {
	// maps Grafana panel types to the Maple panel that draws them
	expect.soft(widgetTypeByGrafanaType("timeseries")?.panelType).toBe("line")
	expect.soft(widgetTypeByGrafanaType("singlestat")?.panelType).toBe("stat")
	expect.soft(widgetTypeByGrafanaType("bargauge")?.panelType).toBe("gauge")
	expect.soft(widgetTypeByGrafanaType("piechart")?.panelType).toBe("pie")
	expect.soft(widgetTypeByGrafanaType("text")?.panelType).toBe("markdown")

	// has no panel for a type Maple cannot draw
	expect.soft(widgetTypeByGrafanaType("nodeGraph")).toBeUndefined()
	expect.soft(widgetTypeByGrafanaType("logs")).toBeUndefined()
	expect.soft(widgetTypeByGrafanaType(undefined)).toBeUndefined()
})

describe("MCP_VISUALIZATIONS", () => {
	it("collapses line/bar/area into one chart entry", () => {
		expect(Arr.filter(MCP_VISUALIZATIONS, (viz) => viz === "chart")).toHaveLength(1)
	})
})

// `WIDGET_VISUALIZATIONS` is the const tuple schema v2 closes the stored
// `visualization` field against. `WIDGET_TYPES` is typed against it, so the
// compiler already stops the table naming a member that isn't here; this covers
// the direction the compiler can't — a member left behind after the panel type
// that claimed it was removed, which would keep a dead kind decodable forever.
it("WIDGET_VISUALIZATIONS", () => {
	// is exactly the set the widget type table claims
	expect
		.soft([...WIDGET_VISUALIZATIONS].sort())
		.toEqual([...new Set(Arr.map(PANEL_TYPES, (meta) => meta.visualization))].sort())

	// narrows only its own members
	for (const visualization of WIDGET_VISUALIZATIONS) {
		expect.soft(isWidgetVisualization(visualization)).toBe(true)
	}
	for (const notAVisualization of ["sankey", "Chart", "", "line", undefined, null, 7]) {
		expect.soft(isWidgetVisualization(notAVisualization)).toBe(false)
	}

	// `line` is a PanelType, not a visualization — it persists as `chart`. The
	// guard must not accept it, or a widget could be stored under a kind the
	// renderer registry has no entry for.
	// rejects panel types that are not themselves a visualization
	expect.soft(isWidgetVisualization("line")).toBe(false)
	expect.soft(isWidgetVisualization("bar")).toBe(false)
	expect.soft(isWidgetVisualization("area")).toBe(false)

	// scopes the MCP subset to the same set
	for (const visualization of MCP_VISUALIZATIONS) {
		expect.soft(isWidgetVisualization(visualization)).toBe(true)
		expect.soft(isMcpVisualization(visualization)).toBe(true)
	}
	expect.soft(isMcpVisualization("sankey")).toBe(false)
})
