// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/metrics/<name>` in Maple Local: one metric's chart and its per-service breakdown. Its Model,
 * messages and reads are in `def.ts`; the header and body in `DetailBody.ts`.
 */
import { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Number as Num, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WIDEST_RANGE } from "../../lib/time"
import { hasNewDataSince, type NativePageProps, rangeOf } from "../../context"
import { EmptyNotice } from "../../kit/Placeholders"
import {
	GoBack,
	localRequestsLayer,
	onRefreshRequested,
	RefetchedInPlace,
	RememberRange,
} from "../../requests"
import {
	backFallbackHash,
	CompleteMetricDetailReloadSpin,
	entryOf,
	LocalMetricDetailDef,
	type LocalMetricDetailModel,
	LocalMetricDetailMessage,
	localMetricDetailDataLayers,
	metricNameOf,
	paramsHash,
	RefreshMetricDetail,
} from "./def"
import { awaitingFirst, DetailBody, DetailHeader, failureOf } from "./DetailBody"

type Queries = Parameters<Parameters<typeof LocalMetricDetailDef.view>[0]>[0]["queries"]
type H = Html.H<LocalMetricDetailMessage>

const Content = (h: H, model: LocalMetricDetailModel, props: NativePageProps, queries: Queries) => {
	if (awaitingFirst(queries.entry))
		return HStack(h, { justify: "center", className: "h-full" }).children(Spinner(h))
	const failure = failureOf(queries.entry)
	if (Option.isSome(failure))
		return ErrorState(h, {
			failure: failure.value,
			title: "Couldn't load metric",
			onRetry: LocalMetricDetailMessage.ClickedRefresh(),
		})
	const entry = entryOf(queries.entry)
	if (entry === null || !AsyncResult.isSuccess(queries.window))
		return VStack(h, { gap: "3", align: "center", justify: "center", className: "h-full" }).children(
			EmptyNotice(h, {
				title: "Metric not found",
				hint: "Nothing reported this metric in this window.",
			}),
			rangeOf(props.context) !== WIDEST_RANGE &&
				Button(h, { variant: "outline", size: "sm" }, ["Widen to 30 days"]).on(
					"click",
					LocalMetricDetailMessage.ClickedWidenRange(),
				),
		)
	return DetailBody(h, model, {
		entry,
		window: queries.window.value,
		timeseries: queries.timeseries,
		breakdown: queries.breakdown,
		theme:
			AsyncResult.isSuccess(queries.chartRuntime) && AsyncResult.isSuccess(queries.themeColors)
				? queries.themeColors.value
				: null,
		clockMs: props.context.clockMs,
		timeZone: props.context.timeFormat.timeZone,
	})
}

export const LocalMetricDetailView = (
	h: H,
	model: LocalMetricDetailModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const windowNowMs = AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0
	return VStack(h, { className: "h-full" }).children(
		DetailHeader(h, model, {
			metricName: metricNameOf(props),
			entry: entryOf(queries.entry),
			backLabel: props.context.canGoBack ? "Back" : "Metrics",
			range: rangeOf(props.context),
			hasNewData: hasNewDataSince(props.context, windowNowMs),
		}),
		ScrollRegion(h, { className: "overflow-auto" }).children(Content(h, model, props, queries)),
	)
}

export const initialLocalMetricDetailModel: LocalMetricDetailModel = {
	refreshVersion: 0,
	isReloading: false,
	chart: Chart.init(),
}

export const LocalMetricDetailPageNoDeps = LocalMetricDetailDef.make({
	init: ($) => $.set(initialLocalMetricDetailModel),
	update: {
		ClickedBack: ($) => $.run(GoBack.make({ fallbackHash: backFallbackHash($.props) })),
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshMetricDetail.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteMetricDetailReloadSpin.make({ version: refreshVersion }))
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
		GotChartMessage: ($, { message }) => $.evolve({ chart: Chart.update($.model.chart, message) }),
	},
	// The stale-data notice's Try again refetches as Refresh does.
	subscriptions: () => [onRefreshRequested(LocalMetricDetailMessage.ClickedRefresh())],
	view: (h, model) => LocalMetricDetailView(h, model, h.props, h.queries),
})

export const LocalMetricDetailPage = LocalMetricDetailPageNoDeps.pipe(
	Component.provide([...localMetricDetailDataLayers, ...localRequestsLayer]),
)
