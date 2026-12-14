// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/traces/<id>` in Maple Local: the trace's anatomy, its Waterfall / Timeline / Flow tabs and the
 * span panel. Its Model, messages and reads are in `def.ts`; the loaded body in `TraceDetailBody.ts`.
 */
import { Command, Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { SpanId, TraceId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { LOG_LIMIT } from "@maple/views/kit/traces/SpanQueries"
import { hasLoadedSpan } from "@maple/views/traces/trace-coverage"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { hrefFor, queryOf } from "../../route"
import { hasNewDataSince, type NativePageProps } from "../../context"
import { RefreshButton } from "../../kit/Toolbar"
import { GoBack, localRequestsLayer, Navigate, onRefreshRequested, RefetchedInPlace } from "../../requests"
import {
	CompleteTraceDetailReloadSpin,
	loadedTrace,
	LocalTraceDetailDef,
	type LocalTraceDetailModel,
	LocalTraceDetailMessage,
	localTraceDetailDataLayers,
	hashOf,
	paramsHash,
	ReadSpanLog,
	RefreshTraceDetail,
	selectedSpanOf,
	TAB_VALUES,
	traceIdOf,
	viewOf,
} from "./def"
import { LoadedBody } from "./TraceDetailBody"
import { Title, TraceDetailLoading, TraceNotFound } from "./TraceDetailParts"

type Queries = Parameters<Parameters<typeof LocalTraceDetailDef.view>[0]>[0]["queries"]
type H = Html.H<LocalTraceDetailMessage>

const Body = (h: H, model: LocalTraceDetailModel, props: NativePageProps, queries: Queries) => {
	const result = queries.trace
	if (AsyncResult.isInitial(result) || (result.waiting && Option.isNone(AsyncResult.value(result))))
		return TraceDetailLoading(h)
	if (AsyncResult.isFailure(result) && Option.isNone(AsyncResult.value(result)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause)),
			title: "Couldn't load trace",
			onRetry: LocalTraceDetailMessage.ClickedRefresh(),
		})
	return Option.match(loadedTrace(result), {
		onNone: () => TraceNotFound(h, traceIdOf(props)),
		onSome: (trace) =>
			LoadedBody(
				h,
				{ ...model, isSheetOpen: model.isSheetOpen && model.sheetHash === hashOf(props) },
				{
					trace,
					view: viewOf(props),
					selected: selectedSpanOf(props, trace),
					spanId: queryOf(props.context.location).get("spanId") || undefined,
					timeFormat: props.context.timeFormat,
				},
				String(model.refreshVersion),
			),
	})
}

export const LocalTraceDetailView = (
	h: H,
	model: LocalTraceDetailModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const trace = Option.getOrUndefined(loadedTrace(queries.trace))
	const isPanelOpen = trace !== undefined && selectedSpanOf(props, trace) !== undefined
	return VStack(h, { className: "h-full" })
		.on(
			"keydown",
			({ key }) =>
				key === "Escape" && isPanelOpen ? LocalTraceDetailMessage.PressedEscape() : undefined,
			{
				preventDefault: true,
			},
		)
		.children(
			HStack(h, { gap: "3", align: "center", className: stripClass("head", "shrink-0") }).children(
				Button(h, { variant: "ghost", size: "sm", className: "shrink-0 gap-1.5" }, [
					Icon(h, "ArrowLeftIcon"),
					props.context.canGoBack ? "Back" : "Traces",
				]).on("click", LocalTraceDetailMessage.ClickedBack()),
				Typography(h, {
					as: "div",
					size: "sm",
					weight: "semibold",
					className: "min-w-0 flex-1",
				}).children(...Title(h, trace)),
				RefreshButton(h, {
					isSpinning: model.isReloading,
					hasNewData: hasNewDataSince(props.context, model.loadedAtMs),
					onRefresh: LocalTraceDetailMessage.ClickedRefresh(),
					className: "shrink-0",
				}),
			),
			h.div.class("min-h-0 flex-1").children(Body(h, model, props, queries)),
		)
}

const replace = (props: NativePageProps, updates: Readonly<Record<string, string | null>>) =>
	Navigate.make({ hash: paramsHash(props, updates), isReplace: true })

/** History back, else the list with the detail-only params dropped. */
const backFallbackHash = (props: NativePageProps): string => {
	const query = queryOf(props.context.location)
	query.delete("spanId")
	query.delete("view")
	const search = query.toString()
	return `#/traces${search ? `?${search}` : ""}`
}

/** Another trace's page at one span, in the view this page is on. */
const linkedSpanHash = (props: NativePageProps, traceId: string, spanId: string): string => {
	const view = viewOf(props)
	return hrefFor(
		`/traces/${encodeURIComponent(traceId)}`,
		new URLSearchParams(view === "timeline" ? { spanId } : { spanId, view }),
	)
}

export const initialLocalTraceDetailModel: LocalTraceDetailModel = {
	refreshVersion: 0,
	isReloading: false,
	loadedAtMs: 0,
	colorBy: "service",
	sheetLog: null,
	isSheetOpen: false,
	sheetSession: 0,
	sheetHash: "",
}

const decodeTraceId = Schema.decodeUnknownOption(TraceId)
const decodeSpanId = Schema.decodeUnknownOption(SpanId)

export const LocalTraceDetailPageNoDeps = LocalTraceDetailDef.make({
	init: ($) => $.set(initialLocalTraceDetailModel),
	update: {
		ClickedBack: ($) => $.run(GoBack.make({ fallbackHash: backFallbackHash($.props) })),
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshTraceDetail.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteTraceDetailReloadSpin.make({ version: refreshVersion }))
		},
		SettledTrace: ($) => $.evolve({ loadedAtMs: $.props.context.clockMs }),
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		// Escape closes the span panel.
		PressedEscape: ($) => $.run(replace($.props, { spanId: null })),
		SelectedTab: ($, { value }) =>
			value === viewOf($.props) || !Arr.some(TAB_VALUES, (view) => view === value)
				? $.model
				: $.run(replace($.props, { view: value === "timeline" ? null : value })),
		// The span goes in the hash; re-selecting the selected span changes nothing.
		PickedSpan: ($, { spanId }) =>
			(queryOf($.props.context.location).get("spanId") || null) === spanId
				? $.model
				: $.run(replace($.props, { spanId })),
		ChangedColorBy: ($, { colorBy }) => $.evolve({ colorBy }),
		// A link inside this trace selects its span; any other opens that trace at the span.
		RequestedLinkedSpan: ($, { traceId, spanId }) => {
			if (traceId !== traceIdOf($.props))
				return $.run(
					Navigate.make({ hash: linkedSpanHash($.props, traceId, spanId), isReplace: false }),
				)
			// A span past the cap, or never stored, is not in the tree: selecting it would close the panel.
			const isLoaded = Option.exists(loadedTrace($.queries.trace), (trace) =>
				hasLoadedSpan(trace.rootSpans, spanId),
			)
			return isLoaded ? $.run(replace($.props, { spanId })) : $.model
		},
		RequestedLog: ($, { key }) => {
			const trace = Option.getOrUndefined(loadedTrace($.queries.trace))
			const span = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(trace), (trace) => selectedSpanOf($.props, trace)),
			)
			const traceId = span === undefined ? Option.none() : decodeTraceId(span.traceId)
			const spanId = span === undefined ? Option.none() : decodeSpanId(span.spanId)
			if (span === undefined || Option.isNone(traceId) || Option.isNone(spanId)) return $.model
			return $.run(
				ReadSpanLog.make({
					traceId: traceId.value,
					spanId: spanId.value,
					startTime: span.startTime,
					durationMs: span.durationMs,
					limit: LOG_LIMIT,
					key,
					apiBase: $.props.context.env.apiBase,
				}).pipe(Command.map((log) => LocalTraceDetailMessage.ReadSpanLog({ log }))),
			)
		},
		// A log the source no longer has: the panel reads again (its `refreshKey`).
		ReadSpanLog: ($, { log }) =>
			log === null
				? $.evolve({ refreshVersion: Num.increment($.model.refreshVersion) })
				: $.evolve({
						sheetLog: log,
						isSheetOpen: true,
						sheetSession: $.model.isSheetOpen
							? $.model.sheetSession
							: Num.increment($.model.sheetSession),
						sheetHash: hashOf($.props),
					}),
		RequestedCloseSheet: ($) => $.evolve({ isSheetOpen: false }),
		SelectedSheetLog: ($, { log }) => $.evolve({ sheetLog: log }),
	},
	// The stale-data notice's Try again refetches as Refresh does.
	subscriptions: () => [onRefreshRequested(LocalTraceDetailMessage.ClickedRefresh())],
	view: (h, model) => LocalTraceDetailView(h, model, h.props, h.queries),
})

export const LocalTraceDetailPage = LocalTraceDetailPageNoDeps.pipe(
	Component.provide([...localTraceDetailDataLayers, ...localRequestsLayer]),
)
