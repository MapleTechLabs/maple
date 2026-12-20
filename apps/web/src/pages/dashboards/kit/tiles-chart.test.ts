import { rawSqlRowsForDisplay } from "@maple/query-client"
import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml } from "@maple/views/testing/render"
import { normaliseRows, seriesDefinitionsOf } from "@maple/views/charts/timeseries"
import { hbarBars } from "@maple/views/charts/hbar-chart"
import { funnelStages } from "@maple/views/charts/funnel-stages"
import { toSteps } from "@maple/views/charts/funnel-dropoff-steps"
import { pickValueField } from "@maple/views/charts/series/breakdown-rows"
import { describe, expect, it } from "vitest"
import { dataSourceTransform, toReadyData } from "../model/kit/widget-data"
import { breakdownRowKindOf, chartWidgetTile, CHART_WIDGETS, primitiveRows } from "./tiles-chart"

const query = { kind: "query", resultShape: "timeseries" }

it("keeps missing readings distinct from zero when raw SQL returns a nullable time column", () => {
	// The first row has no timestamp, so raw SQL passes these rows through unchanged.
	const rows = rawSqlRowsForDisplay(
		[
			{ bucket: null, value: 1 },
			{ bucket: "2026-01-01 00:01:00", value: null },
			{ bucket: "2026-01-01 00:02:00", value: Number.NaN },
			{ bucket: "2026-01-01 00:03:00", value: 0 },
		],
		"line",
	)
	const result = toReadyData(rows, undefined)
	if (result._tag !== "Rows") return expect.fail("expected chart rows")
	const chart = primitiveRows(result.rows)
	const normalized = normaliseRows(chart, seriesDefinitionsOf(chart).definitions)
	expect(normalized).toHaveLength(3)
	expect(normalized[0]).not.toHaveProperty("s1")
	expect(normalized[1]).not.toHaveProperty("s1")
	expect(normalized[2]).toHaveProperty("s1", 0)
})

const renderTile = (chartId: string, rows: ReadonlyArray<Record<string, unknown>>) =>
	effectUiHtml((h) =>
		chartWidgetTile(
			h,
			{
				h,
				state: { _tag: "Ready", data: { _tag: "Rows", rows } },
				isEdit: false,
				menu: null,
				isMenuOpen: false,
				hasGrip: false,
				configure: null,
				chart: Chart.init(),
				themeColors: {},
				chartRuntime: { _tag: "Ready" },
				nowMs: 1767229200000,
				timeZone: "UTC",
				tableSort: { key: null, dir: "desc" },
				onChart: (message) => message,
				onSort: () => Chart.Message.LeftChart(),
			},
			{ id: "requests", visualization: "chart", dataSource: query, display: { chartId } },
			CHART_WIDGETS.chart,
		),
	)

describe("timeseries dashboard headers", () => {
	it.each(["query-builder-line", "query-builder-area", "query-builder-bar"])(
		"keeps the %s legend and plot identical when an all-null series shares a color slot",
		async (chartId) => {
			// cache and worker compete for the same identity hue when resolved together.
			const rows = [
				{ bucket: "2026-01-01 00:00:00", cache: null, worker: 1, frontend: 2 },
				{ bucket: "2026-01-01 00:01:00", cache: null, worker: 2, frontend: 3 },
			]
			const html = await renderTile(chartId, rows)
			expect(html).toContain('title="worker"')
			expect(html).toContain('title="frontend"')
			expect(html).not.toContain('title="cache"')
			expect(html).toBe(await renderTile(chartId, primitiveRows(rows)))
		},
	)

	it("omits a latest-reading badge for a missing bucket and keeps a measured zero", async () => {
		const latest = (value: number | null) =>
			renderTile("query-builder-line", [
				{ bucket: "2026-01-01 00:00:00", F: 7 },
				{ bucket: "2026-01-01 00:01:00", F: value },
			])
		expect(await latest(0)).toContain(">0<")
		expect(await latest(null)).not.toContain('data-slot="badge"')
	})
})

describe("categorical dashboard charts", () => {
	it("reads category fields mapped from timeseries rows in bars and both funnels", () => {
		const source = { ...query, transform: { fieldMap: { name: "bucket", value: "A" } } }
		const result = toReadyData(
			[
				{ bucket: "t1", B: 12, A: 8 },
				{ bucket: "t2", B: 5, A: 3 },
			],
			dataSourceTransform(source),
		)
		if (result._tag !== "Rows") return expect.fail("expected chart rows")
		const kind = breakdownRowKindOf(source)
		const expected = [
			{ name: "t1", value: 8 },
			{ name: "t2", value: 3 },
		]
		expect(hbarBars(result.rows, kind)).toMatchObject(expected)
		expect(funnelStages(result.rows, kind).stages).toMatchObject(expected)
		expect(toSteps(result.rows, pickValueField(result.rows), kind).steps).toMatchObject(expected)
	})

	it("recognizes flattened series as categories and unrelated transforms as timeseries", () => {
		expect(breakdownRowKindOf({ ...query, transform: { flattenSeries: { valueField: "value" } } })).toBe(
			"breakdown",
		)
		expect(breakdownRowKindOf({ ...query, transform: { limit: 3 } })).toBe("timeseries")
	})

	it("separates grouped timeseries named name and value from identical SQL rows", () => {
		const rows = [
			{ bucket: "t1", name: 1, value: 3 },
			{ bucket: "t2", name: 2, value: 4 },
		]
		expect(hbarBars(rows, breakdownRowKindOf(query))).toMatchObject([
			{ name: "value", value: 7 },
			{ name: "name", value: 3 },
		])
		expect(hbarBars(rows, breakdownRowKindOf({ kind: "raw_sql" }))).toMatchObject([
			{ name: "2", value: 4 },
			{ name: "1", value: 3 },
		])
	})
})
