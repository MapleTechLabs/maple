// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local service detail page's Model, messages and reads (`LocalServiceDetailPage.ts` draws
 * it): one service's stats, golden signals, operations, throughput by operation and profile.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { AREA_CHART_TOKENS } from "@maple/views/charts/area-chart"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { LoadChartRuntime, ReadThemeColors } from "@maple/views/kit/charts/ChartQueries"
import { FrameScope } from "@maple/views/kit/profiles/ProfileFlamegraph"
import { Array as Arr, Duration, Effect, Option, Record as Rec, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { type ChartWindow, chartWindow, type TimeBounds } from "../../../lib/time"
import { withParams } from "../../../page/contract"
import { hrefFor, parseRoute, queryOf } from "../../../route"
import { NativePageProps, rangeOf } from "../../context"
import { ResolveLocalWindow, type ResolvedWindow } from "../../data/window"
import {
	fetchGoldenSignals,
	fetchOperations,
	fetchOperationsTimeseries,
	fetchOverview,
	fetchProfile,
	GoldenSignalRow,
	OperationRow,
	Overview,
	SeriesPoint,
	ServiceProfile,
} from "./fetch"

export const Slot = Schema.Literals(["overview", "operations", "timeseries", "golden", "profile"])
export type Slot = typeof Slot.Type

export const LocalServiceDetailModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	charts: Schema.Record(Schema.String, Chart.Model),
	/** The flame graph's frames: all, or the service's own code. */
	profileScope: FrameScope,
})
export type LocalServiceDetailModel = typeof LocalServiceDetailModel.Type

export const LocalServiceDetailMessage = UiSchema.TaggedEnum({
	ClickedBack: {},
	ClickedRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedRange: { range: Schema.String },
	ClickedWidenRange: {},
	ClickedRetry: { slot: Slot },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	PickedProfileScope: { scope: FrameScope },
})
export type LocalServiceDetailMessage = typeof LocalServiceDetailMessage.Type

/** Each section's read; Refresh invalidates them all, a section's Retry its own. */
const TAGS = {
	overview: Query.Tag("local-service-overview"),
	operations: Query.Tag("local-service-operations"),
	timeseries: Query.Tag("local-service-timeseries"),
	golden: Query.Tag("local-service-golden"),
	profile: Query.Tag("local-service-profile"),
} as const

const Window = {
	serviceName: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	apiBase: Schema.String,
}
type Window = Schema.Struct.Type<typeof Window>
export const TimeseriesArgs = {
	...Window,
	spanNames: Schema.Array(Schema.String),
	bucketSeconds: Schema.Number,
}
export const GoldenArgs = { ...Window, bucketSeconds: Schema.Number }

const provideHttp =
	<A, B, E>(run: (args: A) => Effect.Effect<B, E, HttpClient.HttpClient>) =>
	(http: HttpClient.HttpClient) =>
	(args: A) =>
		Effect.provideService(run(args), HttpClient.HttpClient, http)

const bounds = (args: Window): TimeBounds => ({ startTime: args.startTime, endTime: args.endTime })

const reads = (slot: Slot) =>
	({ error: LoadFailure, staleTime: Duration.infinity, tags: [TAGS[slot]] }) as const

export class ReadServiceOverview extends Query.Service<ReadServiceOverview>()("local/ReadServiceOverview", {
	args: Window,
	success: Overview,
	...reads("overview"),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Window) => fetchOverview(args.serviceName, bounds(args), args.apiBase)),
		),
	)
}

export class ReadServiceOperations extends Query.Service<ReadServiceOperations>()(
	"local/ReadServiceOperations",
	{
		args: Window,
		success: Schema.Array(OperationRow),
		...reads("operations"),
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Window) => fetchOperations(args.serviceName, bounds(args), args.apiBase)),
		),
	)
}

export class ReadServiceTimeseries extends Query.Service<ReadServiceTimeseries>()(
	"local/ReadServiceTimeseries",
	{
		args: TimeseriesArgs,
		success: Schema.Array(SeriesPoint),
		...reads("timeseries"),
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Schema.Struct.Type<typeof TimeseriesArgs>) =>
				fetchOperationsTimeseries(
					args.serviceName,
					args.spanNames,
					args.bucketSeconds,
					bounds(args),
					args.apiBase,
				),
			),
		),
	)
}

export class ReadServiceGolden extends Query.Service<ReadServiceGolden>()("local/ReadServiceGolden", {
	args: GoldenArgs,
	success: Schema.Array(GoldenSignalRow),
	...reads("golden"),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Schema.Struct.Type<typeof GoldenArgs>) =>
				fetchGoldenSignals(args.serviceName, args.bucketSeconds, bounds(args), args.apiBase),
			),
		),
	)
}

export class ReadServiceProfile extends Query.Service<ReadServiceProfile>()("local/ReadServiceProfile", {
	args: Window,
	success: ServiceProfile,
	...reads("profile"),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			provideHttp((args: Window) => fetchProfile(args.serviceName, bounds(args), args.apiBase)),
		),
	)
}

export class RefreshServiceDetail extends Command.Service<RefreshServiceDetail>()(
	"local/RefreshServiceDetail",
	{
		invalidates: () => Rec.values(TAGS),
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** One section's Retry: its read again, in place. */
export class RetryServiceSection extends Command.Service<RetryServiceSection>()("local/RetryServiceSection", {
	args: { slot: Slot },
	invalidates: ({ slot }) => [TAGS[slot]],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteServiceDetailReloadSpin = Command.make(
	"local/CompleteServiceDetailReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalServiceDetailMessage.CompletedReloadSpin({ version })),
)

/** The tokens the golden charts and the operations chart read off the theme. */
export const GOLDEN_TOKENS = [
	"--chart-throughput",
	"--chart-error",
	"--chart-apdex",
	"--chart-p99",
	"--chart-p95",
	"--chart-p50",
]

const THEME_TOKENS = [...GOLDEN_TOKENS, ...AREA_CHART_TOKENS]

const CHART_SERIES_LIMIT = 8

/** The service name from `/services/<name>`. */
export const serviceNameOf = (props: NativePageProps): string => {
	const route = parseRoute(props.context.location.path)
	return route._tag === "ServiceDetail" ? route.serviceName : ""
}

type WindowResult = AsyncResult.AsyncResult<ResolvedWindow>
type OverviewResult = AsyncResult.AsyncResult<Overview, LoadFailure>
type OperationsResult = AsyncResult.AsyncResult<ReadonlyArray<OperationRow>, LoadFailure>

/** The overview on screen (a previous window's while the new one loads); null when quiet or none yet. */
export const overviewOf = (overview: OverviewResult): Overview =>
	Option.getOrNull(AsyncResult.value(overview))

/** `chartWindow(bounds, firstSeenMs)`: clipped to when the service first showed up, ending now. */
export const chartOf = (window: ResolvedWindow, overview: OverviewResult): ChartWindow =>
	chartWindow(window.window, overviewOf(overview)?.firstSeenMs ?? null, window.nowMs)

/** The chart's series: the first eight operations by volume. */
export const topSpanNames = (operations: OperationsResult): ReadonlyArray<string> =>
	Option.match(AsyncResult.value(operations), {
		onNone: () => [],
		onSome: (rows) => Arr.map(rows.slice(0, CHART_SERIES_LIMIT), (operation) => operation.spanName),
	})

const windowArgs = (props: NativePageProps, window: WindowResult): Window | undefined =>
	AsyncResult.isSuccess(window)
		? { serviceName: serviceNameOf(props), ...window.value.window, apiBase: props.context.env.apiBase }
		: undefined

export const LocalServiceDetailDef = Html.component({
	name: "LocalServiceDetailPage",
	props: NativePageProps,
	model: LocalServiceDetailModel,
	message: LocalServiceDetailMessage,
	queries: {
		window: {
			query: ResolveLocalWindow,
			args: ({ props, model }) => ({
				range: rangeOf(props.context),
				refreshVersion: model.refreshVersion,
			}),
		},
		overview: {
			query: ReadServiceOverview,
			args: ({ props, queries }) => windowArgs(props, queries.window),
		},
		operations: {
			query: ReadServiceOperations,
			args: ({ props, queries }) => windowArgs(props, queries.window),
		},
		timeseries: {
			query: ReadServiceTimeseries,
			args: ({ props, queries }) => {
				const base = windowArgs(props, queries.window)
				const spanNames = topSpanNames(queries.operations)
				// No operation known yet: nothing to chart.
				if (base === undefined || !AsyncResult.isSuccess(queries.window) || spanNames.length === 0)
					return undefined
				return {
					...base,
					spanNames,
					bucketSeconds: chartOf(queries.window.value, queries.overview).bucketSeconds,
				}
			},
		},
		golden: {
			query: ReadServiceGolden,
			args: ({ props, queries }) => {
				const base = windowArgs(props, queries.window)
				if (base === undefined || !AsyncResult.isSuccess(queries.window)) return undefined
				return {
					...base,
					bucketSeconds: chartOf(queries.window.value, queries.overview).bucketSeconds,
				}
			},
		},
		profile: {
			query: ReadServiceProfile,
			args: ({ props, queries }) => windowArgs(props, queries.window),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
	},
})

/** Detail-page params that must not leak back into a list's filters. */
const DETAIL_ONLY_PARAMS = ["spanId", "view"]

/** History back, else the list with the detail-only params dropped. */
export const backFallbackHash = (props: NativePageProps): string => {
	const fallback = queryOf(props.context.location)
	Arr.forEach(DETAIL_ONLY_PARAMS, (key) => fallback.delete(key))
	return hrefFor("/services", fallback)
}

/** Traces touching this service, in span scope: most services never own a trace's root span. */
export const tracesHref = (serviceName: string, range: string, spanName?: string): string => {
	const params = new URLSearchParams({ scope: "spans", service: serviceName, range })
	if (spanName) params.set("span", spanName)
	return hrefFor("/traces", params)
}

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localServiceDetailDataLayers = [
	ResolveLocalWindow.layer,
	ReadServiceOverview.layer,
	ReadServiceOperations.layer,
	ReadServiceTimeseries.layer,
	ReadServiceGolden.layer,
	ReadServiceProfile.layer,
	LoadChartRuntime.layer,
	ReadThemeColors.layer,
	RefreshServiceDetail.layer,
	RetryServiceSection.layer,
] as const
