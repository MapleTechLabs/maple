// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DashboardDocument, DashboardId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { parseWarehouseDateTime } from "@maple/query-client"
import { createQueryDraft, resetQueryForDataSource } from "@maple/query-client/query-builder"
import { makeQueryDataSource } from "@maple/widgets/dashboard"
import { Component } from "effect/ui"
import { DateTime, Number as Num, Array as Arr, Effect, Layer, Option, Schema, Stream } from "effect"
import { appRequestsLayer } from "../../app-requests"
import { defineNativePage } from "../../island"
import { dashboardWidgetSpec } from "../../pages/dashboards/widget"
import { seededFrom } from "../../pages/dashboards/widget/data"
import { ENTRY_MODEL } from "../../pages/dashboards/widget/def"
import {
	FetchPromqlDiscovery,
	GenerateEditorId,
	GenerateListQueryId,
	SaveDashboardWidget,
} from "../../pages/dashboards/widget/messages"
import { seededWidgetEditorPage } from "../../pages/dashboards/widget/WidgetEditorPage"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	LiveWidgetBoard,
	ReadWidgetMetricKeys,
	ReadWidgetMetricUnits,
	ReadWidgetPreview,
	ReadWidgetSuggestions,
	ReadWidgetVariableOptions,
} from "../../queries/dashboard-widget"
import { ListMetricOptions, ReadAutocompleteLookups } from "../../queries/rule-editor"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ReadWhereKeyValues } from "../../queries/where-values"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/dashboard-widget-units?item=<state>`: the widget editor on a chart saved with no unit. The
// metric is the OTel HTTP duration histogram, in seconds; its name alone reads as milliseconds.
// `declared`: the metric reports `s`. `undeclared`: it reports no unit, so the name is all there is.
// `counter-sum`: a chart saved with `sum` on a counter that reports running totals.

const ITEMS = ["declared", "undeclared", "counter-sum"] as const
type Item = (typeof ITEMS)[number]

const METRIC = "http.server.request.duration"
const COUNTER = "messaging.client.sent.messages"
const NOW = parseWarehouseDateTime("2026-12-01 12:00:00")

const p95 = () => {
	const draft = resetQueryForDataSource(createQueryDraft(0), "metrics")
	return draft.dataSource === "metrics"
		? { ...draft, id: "q-a", metricName: METRIC, metricType: "histogram" as const, aggregation: "p95" }
		: draft
}

const summed = () => {
	const draft = resetQueryForDataSource(createQueryDraft(0), "metrics")
	return draft.dataSource === "metrics"
		? {
				...draft,
				id: "q-a",
				metricName: COUNTER,
				metricType: "sum" as const,
				isMonotonic: true,
				aggregation: "sum",
			}
		: draft
}

const boardOf = (item: Item) =>
	Schema.decodeSync(DashboardDocument)({
		id: "dash_platform",
		name: "HTTP",
		timeRange: { type: "relative", value: "1h" },
		widgets: [
			{
				id: "latency",
				visualization: "chart",
				dataSource: makeQueryDataSource({
					resultShape: "timeseries",
					queries: [item === "counter-sum" ? summed() : p95()],
				}),
				display: {
					title: item === "counter-sum" ? "Messages sent" : "Request duration p95",
					chartId: "query-builder-line",
				},
				layout: { x: 0, y: 0, w: 6, h: 4 },
			},
		],
		createdAt: "2026-11-01T12:00:00.000Z",
		updatedAt: "2026-12-01T12:00:00.000Z",
		schemaVersion: 3,
	})

const SECONDS = [0.182, 0.204, 0.191, 0.236, 0.412, 0.874, 0.655, 0.298, 0.221, 0.209, 0.197, 0.188]

/** One hour of p95 in seconds, a point every five minutes. */
const PREVIEW = {
	data: Arr.map(SECONDS, (value, index) => ({
		bucket: DateTime.formatIso(
			DateTime.makeUnsafe(
				Num.subtract(NOW, Num.multiply(Num.subtract(SECONDS.length, index), 300_000)),
			),
		),
		A: value,
	})),
}

const layerOf = (item: Item) =>
	Layer.mergeAll(
		LiveWidgetBoard.toLayer(() => Stream.make(boardOf(item))),
		ReadWidgetPreview.toLayer(() => Effect.succeed(PREVIEW)),
		ReadThemeColors.layer,
		LoadChartRuntime.layer,
		ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
		ReadWidgetMetricUnits.toLayer(() =>
			Effect.succeed(item === "declared" ? { [`${METRIC}::histogram`]: "s" } : {}),
		),
		ListMetricOptions.toLayer(() =>
			Effect.succeed({
				options: [
					{
						value: `${METRIC}::histogram`,
						label: `${METRIC} (histogram)`,
						isMonotonic: false,
						temporalities: ["cumulative"],
						unit: item === "declared" ? "s" : "",
					},
					{
						value: `${COUNTER}::sum`,
						label: `${COUNTER} (sum)`,
						isMonotonic: true,
						temporalities: ["cumulative"],
						unit: "{message}",
					},
				],
				services: ["checkout"],
			}),
		),
		ReadWidgetMetricKeys.toLayer(() => Effect.never),
		ReadWidgetVariableOptions.toLayer(() => Effect.never),
		ReadWidgetSuggestions.toLayer(() => Effect.never),
		ReadAutocompleteLookups.toLayer(() => Effect.never),
		ReadWhereKeyValues.toLayer(() => Effect.never),
		FetchPromqlDiscovery.toLayer(() => Effect.never),
		SaveDashboardWidget.toLayer(() => Effect.never),
		GenerateListQueryId.toLayer(() => Effect.never),
		GenerateEditorId.toLayer(() => Effect.never),
	)

const labPage = (item: Item) => {
	const board = boardOf(item)
	const widget = Option.getOrThrow(Arr.head(board.widgets))
	const seed = { ...seededFrom(ENTRY_MODEL, board, widget), nowMs: NOW }
	return defineNativePage(
		"DashboardWidget",
		seededWidgetEditorPage(seed).pipe(Component.provide([layerOf(item), ...appRequestsLayer])),
		{
			...dashboardWidgetSpec,
			props: (_route, envelope) => ({
				...envelope,
				dashboardId: DashboardId.make("dash_platform"),
				widgetId: "latency",
				search: {},
				context: { ...envelope.context, requiresSession: true },
			}),
		},
	)
}

export const lab = nativeShellLab("Dashboard widget units", {
	path: "/lab/dashboard-widget-units",
	items: ITEMS,
	route: AppRoute.DashboardWidget({
		dashboardId: DashboardId.make("dash_platform"),
		widgetId: "latency",
		search: {},
	}),
	orgId: "org_lab_dashboard_widget_units",
	page: (item) =>
		labPage(
			Option.getOrElse(
				Arr.findFirst(ITEMS, (name) => name === item),
				() => "declared",
			),
		),
})
