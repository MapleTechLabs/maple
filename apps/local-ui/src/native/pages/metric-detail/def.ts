// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local metric detail page's Model, messages and reads (`LocalMetricDetailPage.ts` draws it):
 * one metric's entry, then its series by service and its per-service breakdown.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { LoadChartRuntime, ReadThemeColors } from "@maple/views/kit/charts/ChartQueries"
import { Array as Arr, Duration, Effect, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { type ChartWindow, chartWindow, parseClickHouseDateTime } from "../../../lib/time"
import { isMetricType } from "../../../lib/units"
import { withParams } from "../../../page/contract"
import { hrefFor, parseRoute, queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow, type ResolvedWindow } from "../../data/window"
import { SERIES_CHART_TOKENS } from "../../kit/SeriesChart"
import { MetricEntry } from "../metrics/catalog"
import {
	BreakdownRow,
	fetchMetricBreakdown,
	fetchMetricEntry,
	fetchMetricTimeseries,
	SeriesPoint,
} from "./fetch"

export const LocalMetricDetailModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	chart: Chart.Model,
})
export type LocalMetricDetailModel = typeof LocalMetricDetailModel.Type

export const LocalMetricDetailMessage = UiSchema.TaggedEnum({
	ClickedBack: {},
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	GotChartMessage: { message: Chart.Message },
})
export type LocalMetricDetailMessage = typeof LocalMetricDetailMessage.Type

/** Every metric detail read; Refresh invalidates it. */
export const MetricDetailTag = Query.Tag("local-metric-detail")

const Window = { startTime: Schema.String, endTime: Schema.String, apiBase: Schema.String }
export const EntryArgs = { metricName: Schema.String, ...Window }
export const DependentArgs = { entry: MetricEntry, bucketSeconds: Schema.Number, ...Window }
type DependentArgs = Schema.Struct.Type<typeof DependentArgs>

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [MetricDetailTag] } as const

const provideHttp =
	<A, B, E>(run: (args: A) => Effect.Effect<B, E, HttpClient.HttpClient>) =>
	(http: HttpClient.HttpClient) =>
	(args: A) =>
		Effect.provideService(run(args), HttpClient.HttpClient, http)

const bounds = (args: Readonly<{ startTime: string; endTime: string }>) => ({
	startTime: args.startTime,
	endTime: args.endTime,
})

export class ReadMetricEntry extends Query.Service<ReadMetricEntry>()("local/ReadMetricEntry", {
	args: EntryArgs,
	success: Schema.NullOr(MetricEntry),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Schema.Struct.Type<typeof EntryArgs>) =>
				fetchMetricEntry(args.metricName, bounds(args), args.apiBase),
			),
		),
	)
}

export class ReadMetricTimeseries extends Query.Service<ReadMetricTimeseries>()(
	"local/ReadMetricTimeseries",
	{
		args: DependentArgs,
		success: Schema.Array(SeriesPoint),
		...common,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: DependentArgs) =>
				fetchMetricTimeseries(args.entry, bounds(args), args.bucketSeconds, args.apiBase),
			),
		),
	)
}

export class ReadMetricBreakdown extends Query.Service<ReadMetricBreakdown>()("local/ReadMetricBreakdown", {
	args: DependentArgs,
	success: Schema.Array(BreakdownRow),
	...common,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: DependentArgs) =>
				fetchMetricBreakdown(args.entry, bounds(args), args.bucketSeconds, args.apiBase),
			),
		),
	)
}

export class RefreshMetricDetail extends Command.Service<RefreshMetricDetail>()("local/RefreshMetricDetail", {
	invalidates: () => [MetricDetailTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteMetricDetailReloadSpin = Command.make(
	"local/CompleteMetricDetailReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalMetricDetailMessage.CompletedReloadSpin({ version })),
)

/** The metric name from `/metrics/<name>`. */
export const metricNameOf = (props: NativePageProps): string => {
	const route = parseRoute(props.context.location.path)
	return route._tag === "MetricDetail" ? route.metricName : ""
}

type WindowResult = AsyncResult.AsyncResult<ResolvedWindow>
type EntryResult = AsyncResult.AsyncResult<MetricEntry | null, LoadFailure>

/** The entry on screen (a previous window's while the new one loads), or null. */
export const entryOf = (entry: EntryResult): MetricEntry | null =>
	Option.getOrNull(Option.flatMap(AsyncResult.value(entry), Option.fromNullishOr))

/** `chartWindow(bounds, firstSeenMs)`: the range clipped to when the metric first reported. */
export const chartOf = (window: ResolvedWindow, entry: MetricEntry | null): ChartWindow =>
	chartWindow(window.window, parseClickHouseDateTime(entry?.firstSeen), window.nowMs)

const entryArgsOf = (props: NativePageProps, window: WindowResult) =>
	AsyncResult.isSuccess(window)
		? { metricName: metricNameOf(props), ...window.value.window, apiBase: props.context.env.apiBase }
		: undefined

/** The series and the breakdown read the entry: nothing to ask for until one exists. */
export const dependentArgsOf = (
	props: NativePageProps,
	window: WindowResult,
	entryResult: EntryResult,
): DependentArgs | undefined => {
	const entry = entryOf(entryResult)
	if (entry === null || !AsyncResult.isSuccess(window)) return undefined
	return {
		entry,
		bucketSeconds: chartOf(window.value, entry).bucketSeconds,
		...window.value.window,
		apiBase: props.context.env.apiBase,
	}
}

export const LocalMetricDetailDef = Html.component({
	name: "LocalMetricDetailPage",
	props: NativePageProps,
	model: LocalMetricDetailModel,
	message: LocalMetricDetailMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		entry: { query: ReadMetricEntry, args: ({ props, queries }) => entryArgsOf(props, queries.window) },
		timeseries: {
			query: ReadMetricTimeseries,
			args: ({ props, queries }) => dependentArgsOf(props, queries.window, queries.entry),
		},
		breakdown: {
			query: ReadMetricBreakdown,
			args: ({ props, queries }) => {
				const args = dependentArgsOf(props, queries.window, queries.entry)
				return args !== undefined && isMetricType(args.entry.metricType) ? args : undefined
			},
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: SERIES_CHART_TOKENS }) },
	},
})

/** Detail-page params that must not leak back into the list's filters. */
const DETAIL_ONLY_PARAMS = ["spanId", "view"]

/** History back within the app, else the list with the filters intact. */
export const backFallbackHash = (props: NativePageProps): string => {
	const fallback = queryOf(props.context.location)
	Arr.forEach(DETAIL_ONLY_PARAMS, (key) => fallback.delete(key))
	return hrefFor("/metrics", fallback)
}

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localMetricDetailDataLayers = [
	ResolveLocalWindow.layer,
	ReadMetricEntry.layer,
	ReadMetricTimeseries.layer,
	ReadMetricBreakdown.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshMetricDetail.layer,
] as const
