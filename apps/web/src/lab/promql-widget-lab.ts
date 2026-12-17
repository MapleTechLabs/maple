// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { DashboardDocument, RawSqlDisplayType } from "@maple/domain/http"
import { parseWarehouseDateTime, promqlRowsForDisplay } from "@maple/query-client"
import { Component } from "effect/ui"
import {
	Number as Num,
	Array as Arr,
	Effect,
	Layer,
	Option,
	Record as Rec,
	Result,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { appRequestsLayer } from "../app-requests"
import { seededFrom } from "../pages/dashboards/widget/data"
import { ENTRY_MODEL, type WidgetEditorModel } from "../pages/dashboards/widget/def"
import {
	FetchPromqlDiscovery,
	GenerateEditorId,
	GenerateListQueryId,
	SaveDashboardWidget,
	WidgetEditorMessage,
} from "../pages/dashboards/widget/messages"
import { type PromqlState, promqlContextOf } from "../pages/dashboards/widget/promql"
import { promqlParseError } from "../pages/dashboards/widget/promql-complete"
import { discoveryKey, discoveryRequestsFor } from "../pages/dashboards/widget/promql-suggest"
import { seededWidgetEditorPage } from "../pages/dashboards/widget/WidgetEditorPage"
import { LoadChartRuntime, ReadThemeColors } from "../queries/chart-env"
import {
	LiveWidgetBoard,
	ReadWidgetMetricKeys,
	ReadWidgetMetricUnits,
	ReadWidgetPreview,
	ReadWidgetSuggestions,
	ReadWidgetVariableOptions,
} from "../queries/dashboard-widget"
import { ListMetricOptions, ReadAutocompleteLookups } from "../queries/rule-editor"
import { ReadSessionGrants } from "../queries/session-grants"
import { ReadWhereKeyValues } from "../queries/where-values"
import { promqlLabDiscovery, promqlLabResult } from "./promql-widget-fixture"

// The widget editor (Effect UI) over a PromQL line chart. Its preview and the autocomplete's reads are
// answered here, with rows from the real `promqlRowsForDisplay`, so the lab needs no API and no session.

const NOW = parseWarehouseDateTime("2026-11-15 12:00:00")

export const PROMQL_LAB_BOARD = Schema.decodeSync(DashboardDocument)({
	id: "dash_platform",
	name: "Prometheus",
	timeRange: { type: "relative", value: "1h" },
	widgets: [
		{
			id: "rate",
			visualization: "chart",
			dataSource: {
				kind: "promql",
				query: "sum by (job) (rate(http_server_request_duration_seconds_count[$__rate_interval]))",
				legendFormat: "{{job}}",
				displayType: "line",
			},
			display: { title: "Request rate by service", chartId: "query-builder-line" },
			layout: { x: 0, y: 0, w: 6, h: 4 },
		},
	],
	createdAt: "2026-11-01T12:00:00.000Z",
	updatedAt: "2026-11-15T12:00:00.000Z",
	schemaVersion: 3,
})

/** `?item=`: the opened chart, a parse error, completing a metric name, or a label's values. */
export const PROMQL_LAB_ITEMS = ["chart", "error", "metrics", "values"] as const
export type PromqlLabItem = (typeof PROMQL_LAB_ITEMS)[number]

const TYPED = {
	error: "sum by (job) (rate(http_server_request_duration_seconds_count[$__rate_interval])",
	metrics: "sum by (job) (rate(http_server",
	values: 'sum by (job) (rate(http_server_request_duration_seconds_count{job="',
} satisfies Readonly<Record<Exclude<PromqlLabItem, "chart">, string>>

const PreviewParams = Schema.Struct({
	promql: Schema.String,
	legendFormat: Schema.optional(Schema.String),
	displayType: Schema.optional(RawSqlDisplayType),
})

/** A query whose parentheses do not balance reads as the parser's refusal. */
const isBalanced = (query: string): boolean =>
	Arr.reduce(Str.split(query, ""), 0, (depth, char) =>
		depth < 0 ? depth : char === "(" ? Num.increment(depth) : char === ")" ? Num.decrement(depth) : depth,
	) === 0

const REFUSED = {
	title: null,
	message: "Invalid PromQL: 1:72: parse error: unclosed left parenthesis",
	kind: "decode",
} as const

const previewOf = (params: unknown) =>
	Option.match(
		Option.filter(Schema.decodeUnknownOption(PreviewParams)(params), ({ promql }) => isBalanced(promql)),
		{
			onNone: () => Effect.fail(REFUSED),
			onSome: ({ legendFormat, displayType }) =>
				Effect.succeed({
					data: promqlRowsForDisplay(promqlLabResult(NOW), {
						...Option.match(Option.fromUndefinedOr(legendFormat), {
							onNone: () => undefined,
							onSome: (legendFormat) => ({ legendFormat }),
						}),
						...Option.match(Option.fromUndefinedOr(displayType), {
							onNone: () => undefined,
							onSome: (displayType) => ({ displayType }),
						}),
					}),
				}),
		},
	)

/** The PromQL state typed to `query`: parsed, the caret at its end, the list open where it completes. */
const typedPromql = (promql: PromqlState, query: string, isOpen: boolean): PromqlState => {
	const typed: PromqlState = {
		...promql,
		draft: { ...promql.draft, query },
		parseSeq: 1,
		isSettled: true,
		parseError: promqlParseError(query),
		caret: query.length,
		completion: isOpen ? { activeIndex: 0 } : null,
	}
	const context = promqlContextOf(typed)
	const requests = context === null ? [] : discoveryRequestsFor(context, typed.discovery, true)
	return {
		...typed,
		discovery: {
			requested: Arr.map(requests, discoveryKey),
			entries: Rec.fromEntries(
				Arr.map(
					requests,
					(request) => [discoveryKey(request), promqlLabDiscovery(request.label)] as const,
				),
			),
		},
	}
}

/** The editor opened on the chart, then typed as `item`. */
export const promqlLabSeed = (item: PromqlLabItem): WidgetEditorModel => {
	const widget = Option.getOrThrow(Arr.head(PROMQL_LAB_BOARD.widgets))
	const opened = { ...seededFrom(ENTRY_MODEL, PROMQL_LAB_BOARD, widget), nowMs: NOW }
	return item === "chart" || opened.promql === null
		? opened
		: { ...opened, promql: typedPromql(opened.promql, TYPED[item], item !== "error") }
}

/** The page's reads and writes on the lab's board; writes and lookups the lab has no data for never answer. */
export const promqlLabLayer = Layer.mergeAll(
	LiveWidgetBoard.toLayer(() => Stream.make(PROMQL_LAB_BOARD)),
	ReadWidgetPreview.toLayer(({ params }) => previewOf(params)),
	ReadThemeColors.layer,
	LoadChartRuntime.layer,
	ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
	ReadWidgetMetricKeys.toLayer(() => Effect.never),
	ReadWidgetMetricUnits.toLayer(() => Effect.never),
	ReadWidgetVariableOptions.toLayer(() => Effect.never),
	ReadWidgetSuggestions.toLayer(() => Effect.never),
	ListMetricOptions.toLayer(() => Effect.never),
	ReadAutocompleteLookups.toLayer(() => Effect.never),
	ReadWhereKeyValues.toLayer(() => Effect.never),
	FetchPromqlDiscovery.toLayer(({ key, label }) =>
		Effect.succeed(
			WidgetEditorMessage.CompletedFetchPromqlDiscovery({
				key,
				result: Result.succeed(promqlLabDiscovery(label)),
			}),
		),
	),
	SaveDashboardWidget.toLayer(() => Effect.never),
	GenerateListQueryId.toLayer(() => Effect.never),
	GenerateEditorId.toLayer(() => Effect.never),
)

/** The page seeded as `item`, with the real app requests, for the shell lab's island. */
export const promqlLabPage = (item: PromqlLabItem) =>
	seededWidgetEditorPage(promqlLabSeed(item)).pipe(Component.provide([promqlLabLayer, ...appRequestsLayer]))
