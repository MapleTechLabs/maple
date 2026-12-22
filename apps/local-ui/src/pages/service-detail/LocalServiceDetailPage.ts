/**
 * `/services/<name>` in Maple Local: one service's stats, golden signals, operations and profile.
 * Its Model, messages and reads are in `def.ts`; the sections in `Sections.ts` and `GoldenSignals.ts`.
 */
import { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Heading } from "@maple/views/kit/Heading"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Number as Num, Option, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../lib/time"
import { hasNewDataSince, type NativePageProps, rangeOf } from "../../context"
import type { ResolvedWindow } from "../../data/window"
import { EmptyNotice } from "../../kit/Placeholders"
import { SeriesChart } from "../../kit/SeriesChart"
import {
	GoBack,
	localRequestsLayer,
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
} from "../../requests"
import {
	backFallbackHash,
	chartOf,
	CompleteServiceDetailReloadSpin,
	LocalServiceDetailDef,
	type LocalServiceDetailModel,
	LocalServiceDetailMessage,
	localServiceDetailDataLayers,
	overviewOf,
	paramsHash,
	RefreshServiceDetail,
	RetryServiceSection,
	serviceNameOf,
	topSpanNames,
} from "./def"
import type { ServiceCatalogEntry } from "../services/fetch"
import { type ChartContext, GoldenSignals } from "./GoldenSignals"
import {
	awaitingFirst,
	DetailHeader,
	failureOf,
	ServiceProfileSection,
	StatCards,
	TopOperations,
} from "./Sections"

type Queries = Parameters<Parameters<typeof LocalServiceDetailDef.view>[0]>[0]["queries"]
type H = Html.H<LocalServiceDetailMessage>

const Quiet = (h: H, range: string, fill = true) =>
	VStack(h, { gap: "3", align: "center", justify: "center", className: fill ? "h-full" : "py-6" }).children(
		EmptyNotice(h, {
			title: "No spans from this service in this window",
			hint: "Widen the time range, or send some traffic to this service.",
		}),
		range !== WIDEST_RANGE &&
			Button(h, { variant: "outline", size: "sm" }, ["Widen to 30 days"]).on(
				"click",
				LocalServiceDetailMessage.ClickedWidenRange(),
			),
	)

/** The flame graph opens on its whole profile for another window or service. */
export const profileKeyOf = (props: NativePageProps, window: ResolvedWindow | null) =>
	`${serviceNameOf(props)}|${window?.window.startTime ?? ""}/${window?.window.endTime ?? ""}`

const Loaded = (
	h: H,
	model: LocalServiceDetailModel,
	props: NativePageProps,
	queries: Queries,
	stats: ServiceCatalogEntry,
) => {
	const range = rangeOf(props.context)
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
	const context: ChartContext | null =
		window !== null &&
		AsyncResult.isSuccess(queries.themeColors) &&
		AsyncResult.isSuccess(queries.chartRuntime)
			? { theme: queries.themeColors.value, nowMs: window.nowMs }
			: null
	const goldenFailure = failureOf(queries.golden)
	const timeseriesFailure = failureOf(queries.timeseries)
	const charts =
		window === null
			? []
			: [
					Option.isSome(goldenFailure)
						? ErrorState(h, {
								failure: goldenFailure.value,
								title: "Couldn't load service charts",
								onRetry: LocalServiceDetailMessage.ClickedRetry({ slot: "golden" }),
							})
						: GoldenSignals(
								h,
								model,
								Option.getOrElse(AsyncResult.value(queries.golden), () => []),
								chartOf(window, queries.overview),
								awaitingFirst(queries.golden),
								context,
							),
					h.section.class("space-y-2").children(
						Heading(h, { level: 3, variant: "subsection" }).children("Throughput by operation"),
						Option.isSome(timeseriesFailure)
							? ErrorState(h, {
									failure: timeseriesFailure.value,
									title: "Couldn't load throughput by operation",
									variant: "inline",
									onRetry: LocalServiceDetailMessage.ClickedRetry({ slot: "timeseries" }),
								})
							: SeriesChart(h, {
									ariaLabel: "Throughput by operation",
									chartId: "operations-throughput",
									points: Option.getOrElse(AsyncResult.value(queries.timeseries), () => []),
									window: chartOf(window, queries.overview),
									fill: "zero",
									unit: "requests_per_sec",
									isPending:
										awaitingFirst(queries.timeseries) &&
										topSpanNames(queries.operations).length > 0,
									chart: model.charts["operations-throughput"] ?? Chart.init(),
									onChartMessage: (message) =>
										LocalServiceDetailMessage.GotChartMessage({
											chartId: "operations-throughput",
											message,
										}),
									theme: context === null ? null : context.theme,
									nowMs: window.nowMs,
								}),
					),
				]
	return h.div
		.class("space-y-6 p-4")
		.children(
			StatCards(h, stats),
			...charts,
			TopOperations(h, queries.operations, serviceNameOf(props), range),
			...ServiceProfileSection(h, model, queries.profile, profileKeyOf(props, window)),
		)
}

const Content = (h: H, model: LocalServiceDetailModel, props: NativePageProps, queries: Queries) => {
	if (awaitingFirst(queries.overview))
		return HStack(h, { justify: "center", className: "h-full" }).children(Spinner(h))
	const failure = failureOf(queries.overview)
	if (Option.isSome(failure))
		return ErrorState(h, {
			failure: failure.value,
			title: "Couldn't load service",
			onRetry: LocalServiceDetailMessage.ClickedRetry({ slot: "overview" }),
		})
	const overview = overviewOf(queries.overview)
	if (overview !== null) return Loaded(h, model, props, queries, overview.stats)
	// Profiles are read apart from spans: a window with samples and no spans still shows them.
	const window = AsyncResult.isSuccess(queries.window) ? queries.window.value : null
	const profile = ServiceProfileSection(h, model, queries.profile, profileKeyOf(props, window))
	return profile.length === 0
		? Quiet(h, rangeOf(props.context))
		: h.div.class("space-y-6 p-4").children(Quiet(h, rangeOf(props.context), false), ...profile)
}

export const LocalServiceDetailView = (
	h: H,
	model: LocalServiceDetailModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const overview = overviewOf(queries.overview)
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	return VStack(h, { className: "h-full" }).children(
		DetailHeader(h, {
			serviceName: serviceNameOf(props),
			backLabel: props.context.canGoBack ? "Back" : "Services",
			environments: overview?.stats.deploymentEnvironments ?? [],
			range: rangeOf(props.context),
			isRefreshing: model.isReloading,
			hasNewData: hasNewDataSince(props.context, windowNowMs),
		}),
		ScrollRegion(h, { className: "overflow-auto" }).children(Content(h, model, props, queries)),
	)
}

export const initialLocalServiceDetailModel: LocalServiceDetailModel = {
	refreshVersion: 0,
	isReloading: false,
	charts: {},
	profileScope: "all",
}

export const LocalServiceDetailPageNoDeps = LocalServiceDetailDef.make({
	init: ($) => $.set(initialLocalServiceDetailModel),
	update: {
		ClickedBack: ($) => $.run(GoBack.make({ fallbackHash: backFallbackHash($.props) })),
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshServiceDetail.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteServiceDetailReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ChangedRange: ($, { range }) =>
			$.run(RememberRange.make({ range, hash: paramsHash($.props, { range }) })),
		ClickedWidenRange: ($) =>
			$.run(
				RememberRange.make({
					range: WIDEST_RANGE,
					hash: paramsHash($.props, { range: WIDEST_RANGE }),
				}),
			),
		ClickedRetry: ($, { slot }) => $.run(RetryServiceSection.make({ slot })),
		GotChartMessage: ($, { chartId, message }) =>
			$.evolve({
				charts: Rec.set(
					$.model.charts,
					chartId,
					Chart.update($.model.charts[chartId] ?? Chart.init(), message),
				),
			}),
		PickedProfileScope: ($, { scope }) => $.evolve({ profileScope: scope }),
	},
	// The stale-data notice's Try again refetches as Refresh does.
	subscriptions: () => [onRefreshRequested(LocalServiceDetailMessage.ClickedRefresh())],
	view: (h, model) => LocalServiceDetailView(h, model, h.props, h.queries),
})

export const LocalServiceDetailPage = LocalServiceDetailPageNoDeps.pipe(
	Component.provide([...localServiceDetailDataLayers, ...localRequestsLayer]),
)
