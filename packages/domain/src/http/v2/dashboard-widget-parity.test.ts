import { Schema, Struct, Array as Arr, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { WIDGET_DATA_SOURCE_KINDS } from "@maple/widgets/dashboard"
import { DashboardWidgetSchema, WidgetDisplayConfigSchema } from "../dashboards"
import { V2DashboardWidget, V2WidgetDataSource, V2WidgetDisplay } from "./dashboards"
import { replaceWith } from "@maple/strings"

// The v2 public schema is a hand-maintained clone of the stored widget schema:
// the same fields again, differing only by `Schema.encodeKeys` for snake_case.
//
// Nothing else guards it. `routes/v2/dashboards.http.ts` assigns
// `widgets: dashboard.widgets` — INTERNAL widgets into the V2 type — which
// type-checks structurally, so a field added to the shared schema and forgotten
// in the clone is a silent omission from the public API, not a compile error.
//
// This file makes that a build failure both ways: the type assertion below fails
// `tsc` when the v2 display has a field storage lacks, and the encode tests fail
// when a stored field is dropped on the wire or spelled differently there.

const snakeCase = (key: string): string => replaceWith(key, /[A-Z]/g, (c) => `_${Str.toLowerCase(c)}`)

/** Fails to compile unless `A` is assignable to `B`. */
type AssertAssignable<A extends B, B> = [A, B]

// Whole-widget assignability is false on purpose since schema v3 (the data source
// differs between storage and wire); the kind-coverage test at the bottom makes a
// new stored arm a decision about the public API instead.
export type _DisplayFieldsCovered = AssertAssignable<
	keyof typeof V2WidgetDisplay.Type,
	keyof typeof WidgetDisplayConfigSchema.Type
>

/**
 * A display config with EVERY field populated.
 *
 * Not hand-curated: the first test asserts its key set equals the stored
 * schema's own field list, so a field added there fails here until this fixture
 * covers it — which is what keeps the encode assertion below honest. Values only
 * have to decode; the point is key coverage, not realism.
 */
const fullDisplay = {
	title: "Requests",
	description: "per second",
	chartId: "query-builder-line",
	chartPresentation: {
		legend: "visible",
		seriesStats: true,
		tooltip: "visible",
		showPoints: false,
		fillNulls: 0,
		compareToPreviousPeriod: true,
		exemplars: true,
	},
	xAxis: { label: "t", unit: "s", visible: true },
	yAxis: {
		label: "v",
		unit: "ms",
		min: 0,
		max: 10,
		softMin: 1,
		softMax: 9,
		logScale: false,
		fitYAxisToData: true,
		visible: true,
	},
	seriesMapping: { a: "b" },
	colorOverrides: { a: "#fff" },
	stacked: true,
	curveType: "monotone",
	unit: "ms",
	thresholds: [{ value: 1, color: "#f00", label: "warn" }],
	prefix: "~",
	suffix: "/s",
	sparkline: { enabled: true, dataSource: { kind: "route", endpoint: "list_traces" } },
	columns: [
		{
			field: "name",
			header: "Name",
			unit: "ms",
			width: 10,
			align: "left",
			hidden: false,
			thresholds: [{ value: 1, color: "#f00" }],
		},
	],
	listDataSource: "traces",
	listWhereClause: "service.name = $service",
	listLimit: 50,
	listRootOnly: true,
	pie: { donut: true, innerRadius: 2, showLabels: true, showPercent: true },
	funnel: {
		showStepPercent: true,
		steps: [
			{ kind: "session", dimension: "utmSource", value: "twitter" },
			{ kind: "page", pagePath: "/pricing", host: "example.com" },
			{ kind: "event", eventName: "signup_completed", attributeEquals: { plan: "pro" } },
		],
		keyBy: "person",
		windowSeconds: 86400,
		breakdownBy: "attribute:plan",
		filters: { country: "DE", utmSource: "twitter", visitorType: "new" },
		variant: "dropoff",
	},
	paths: {
		anchor: { kind: "event", eventName: "signup_completed" },
		direction: "after",
		depth: 3,
		branches: 4,
		keyBy: "person",
		windowSeconds: 86400,
		include: "all",
		exclude: ["heartbeat"],
		filters: { country: "DE" },
	},
	histogram: { bucketCount: 10, bucketWidth: 2, logScaleY: false },
	heatmap: { colorScale: "amber", scaleType: "linear" },
	gauge: { min: 0, max: 100, style: "radial" },
	markdown: { content: "# note" },
}

it("the v2 widget display mirrors the stored one", () => {
	// covers every field the stored display declares
	expect.soft(Rec.keys(fullDisplay).sort()).toEqual(Rec.keys(WidgetDisplayConfigSchema.fields).sort())

	// The failure this exists for: a field present in the stored schema that the
	// v2 clone never declared is silently dropped by `Schema.Struct` on encode, so
	// the public API just stops returning it.
	{
		// puts every stored field on the wire, in mechanical snake_case
		const encoded = Schema.encodeUnknownSync(V2WidgetDisplay)(fullDisplay)

		expect
			.soft(Struct.keys(encoded).sort())
			.toEqual(Arr.map(Rec.keys(WidgetDisplayConfigSchema.fields), snakeCase).sort())
	}

	// A nested object is just as easy to forget as a top-level one, and the
	// key-set check above only sees the top level.
	{
		// snake_cases nested keys too
		const encoded = Schema.encodeUnknownSync(V2WidgetDisplay)(fullDisplay)

		expect.soft(encoded).toMatchObject({
			chart_presentation: {
				series_stats: true,
				show_points: false,
				fill_nulls: 0,
				compare_to_previous_period: true,
			},
			y_axis: { soft_min: 1, soft_max: 9, log_scale: false, fit_y_axis_to_data: true },
			pie: { inner_radius: 2, show_labels: true, show_percent: true },
			histogram: { bucket_count: 10, bucket_width: 2, log_scale_y: false },
			heatmap: { color_scale: "amber", scale_type: "linear" },
			funnel: {
				show_step_percent: true,
				key_by: "person",
				window_seconds: 86400,
				breakdown_by: "attribute:plan",
				filters: { country: "DE", utm_source: "twitter", visitor_type: "new" },
				// Steps are the query-engine contract and stay camelCase inside.
				steps: [
					{ kind: "session", dimension: "utmSource", value: "twitter" },
					{ kind: "page", pagePath: "/pricing", host: "example.com" },
					{ kind: "event", eventName: "signup_completed", attributeEquals: { plan: "pro" } },
				],
			},
			sparkline: { data_source: { kind: "route", endpoint: "list_traces" } },
			list_where_clause: "service.name = $service",
			list_root_only: true,
		})
	}

	// LOAD-BEARING: dashboard variable interpolation matches any key ending in
	// "whereclause" (case-insensitive, any depth) — see
	// `packages/query-engine/src/dashboard-variables/interpolate.ts`. The stored
	// schema carries a comment saying so; the v2 clone does not, so pin it here.
	{
		// keeps the interpolation-sensitive listWhereClause name on both sides
		expect.soft(WidgetDisplayConfigSchema.fields).toHaveProperty("listWhereClause")
		const encoded = Schema.encodeUnknownSync(V2WidgetDisplay)(fullDisplay)
		expect.soft(Struct.keys(encoded)).toContain("list_where_clause")
	}
})

describe("the v2 widget mirrors the stored one", () => {
	const fullWidget = {
		id: "w1",
		visualization: "chart",
		dataSource: {
			kind: "query",
			resultShape: "timeseries",
			queries: [],
			transform: {
				fieldMap: { a: "b" },
				hideSeries: { baseNames: ["x"] },
				flattenSeries: { valueField: "value" },
				reduceToValue: { field: "value", aggregate: "first" },
				computeRatio: { numeratorName: "n", denominatorNames: ["d"] },
				limit: 10,
				sortBy: { field: "value", direction: "desc" },
			},
		},
		display: fullDisplay,
		layout: { x: 0, y: 0, w: 4, h: 6, minW: 2, minH: 2, maxW: 12, maxH: 12 },
		timeRange: { type: "relative", value: "12h" },
		sectionId: "sec-1",
		tabId: "tab-1",
	}

	it("covers every field the stored widget declares", () => {
		expect.soft(Rec.keys(fullWidget).sort()).toEqual(Rec.keys(DashboardWidgetSchema.fields).sort())

		{
			// puts every stored field on the wire, in mechanical snake_case
			const encoded = Schema.encodeUnknownSync(V2DashboardWidget)(fullWidget)

			expect
				.soft(Struct.keys(encoded).sort())
				.toEqual(Arr.map(Rec.keys(DashboardWidgetSchema.fields), snakeCase).sort())
		}
		{
			// mirrors the transform, which has its own set of renamed keys
			const encoded = Schema.encodeUnknownSync(V2DashboardWidget)(fullWidget)

			expect.soft(encoded).toMatchObject({
				data_source: {
					transform: {
						field_map: { a: "b" },
						hide_series: { base_names: ["x"] },
						flatten_series: { value_field: "value" },
						reduce_to_value: { field: "value", aggregate: "first" },
						compute_ratio: { numerator_name: "n", denominator_names: ["d"] },
						sort_by: { field: "value", direction: "desc" },
					},
				},
				layout: { min_w: 2, min_h: 2, max_w: 12, max_h: 12 },
			})
		}
	})
})

// A fifth arm added to the stored data-source union fails here until someone has
// decided what `/v2/dashboards` does with it.
describe("the v2 data source covers every stored kind", () => {
	const decode = Schema.decodeUnknownSync(V2WidgetDataSource)

	it("declares an arm for every widget data source", () => {
		for (const kind of WIDGET_DATA_SOURCE_KINDS) {
			const fixture: Record<string, unknown> = {
				query: { kind: "query", result_shape: "timeseries", queries: [] },
				// The arm validates its SQL now, so the fixture has to be a query the
				// engine would accept — this asserts arm coverage, not SQL leniency.
				raw_sql: { kind: "raw_sql", sql: "SELECT count() FROM logs WHERE $__orgFilter" },
				promql: {
					kind: "promql",
					query: "sum(rate(http_requests_total[5m]))",
					legend_format: "{{job}}",
				},
				route: { kind: "route", endpoint: "list_traces" },
				static: { kind: "static" },
			}[kind]

			expect.soft(() => decode(fixture), String(kind)).not.toThrow()
		}
	})

	// Raw SQL has one door. The route arm could carry it under the pre-v3
	// endpoint name, which was a second unvalidated way in; production held 193
	// raw-SQL widgets and none used this form, so it is refused rather than
	// validated.
	it("refuses raw SQL smuggled through the legacy route endpoint", () => {
		expect(() =>
			decode({
				kind: "route",
				endpoint: "raw_sql_chart",
				params: { sql: "SELECT count() FROM logs WHERE $__orgFilter" },
			}),
		).toThrow(/raw_sql/)

		// leaves every other route endpoint open
		expect(() => decode({ kind: "route", endpoint: "list_traces" })).not.toThrow()
		// Unknown route names must keep decoding: closing the set would lock a
		// dashboard naming a route this build does not know out of editing.
		expect(() => decode({ kind: "route", endpoint: "some_future_route" })).not.toThrow()

		// snake_cases the scalar fields the union added
		const wire = Schema.encodeUnknownSync(V2WidgetDataSource)({
			kind: "query",
			resultShape: "breakdown",
			queries: [],
			defaultLimit: 20,
		}) as Record<string, unknown>

		expect.soft(wire).toHaveProperty("result_shape", "breakdown")
		expect.soft(wire).toHaveProperty("default_limit", 20)
	})
})
