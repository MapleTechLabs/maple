// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/traces/$traceId`: one trace (`TraceView`). One instance per trace; `spanId`, `view` and `t`
 * arrive as props, and a span or tab picked on the page is written back to the URL in place.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { SpanQueriesLayer } from "@maple/views/kit/traces/SpanQueries"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { TraceSearch } from "../../../route/search"
import type { BreadcrumbEntry } from "../../breadcrumb"
import { appRequestsLayer, Navigate } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { nativePageProps } from "../../context"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../../queries/infra-correlation"
import { ReadSpanHierarchy, RefreshTraces, traceDataLayers } from "../../queries/traces"
import { selectTrace } from "./trace-parts"
import { backToTracesHref, decodeTraceId, listQueryOf, withListQuery } from "./trace-route"
import { TraceViewComponent, TraceViewEvents } from "./TraceView"

export const TracePageProps = nativePageProps({ traceId: Schema.String, search: TraceSearch })
export type TracePageProps = typeof TracePageProps.Type

export const TracePageModel = Schema.Struct({
	/** The list filters on the URL (its search schema drops them), kept on every navigation. */
	listQuery: Schema.String,
})
export type TracePageModel = typeof TracePageModel.Type

export const TracePageMessage = UiSchema.TaggedEnum({
	CompletedReadListQuery: { listQuery: Schema.String },
	SelectedSpan: { spanId: Schema.NullOr(Schema.String) },
	ChangedView: { view: Schema.Literals(["waterfall", "timeline", "flow"]) },
})
export type TracePageMessage = typeof TracePageMessage.Type

/** The list filters on the page's URL, which its search schema does not decode. */
export const ReadListQuery = Command.make("ReadTraceListQuery", {}, () =>
	Effect.sync(() =>
		TracePageMessage.CompletedReadListQuery({ listQuery: listQueryOf(window.location.search) }),
	),
)

type Hierarchy = AsyncResult.AsyncResult<typeof ReadSpanHierarchy.success.Type, unknown>

/** The crumb: the short id once loaded or failed, else the state it is in. */
export const traceBreadcrumbs = (
	traceId: string,
	listQuery: string,
	hierarchy: Hierarchy,
): ReadonlyArray<BreadcrumbEntry> => {
	const crumb = Option.isNone(decodeTraceId(traceId))
		? "Not found"
		: AsyncResult.isFailure(hierarchy)
			? shortId(traceId, "trace")
			: AsyncResult.isSuccess(hierarchy)
				? Option.isSome(selectTrace(hierarchy.value))
					? shortId(traceId, "trace")
					: "Not found"
				: "Loading…"
	return [{ label: "Traces", href: backToTracesHref(listQuery) }, { label: crumb }]
}

const TracePageDef = Html.component({
	name: "TracePage",
	props: TracePageProps,
	model: TracePageModel,
	message: TracePageMessage,
	queries: {
		hierarchy: {
			query: ReadSpanHierarchy,
			args: ({ props }) =>
				Option.getOrUndefined(
					Option.map(decodeTraceId(props.traceId), (traceId) => ({
						orgId: props.context.orgId,
						traceId,
						timestamp: props.search.t,
					})),
				),
		},
	},
})

const navigate = (props: TracePageProps, model: TracePageModel, search: TracePageProps["search"]) =>
	Navigate.make({
		url: withListQuery(hrefOf(AppRoute.Trace({ traceId: props.traceId, search })), model.listQuery),
		isReplace: true,
	})

export const TracePageNoDeps = TracePageDef.make({
	init: ($) => $.set({ listQuery: "" }).run(ReadListQuery.make({})),
	update: {
		CompletedReadListQuery: ($, { listQuery }) => $.evolve({ listQuery }),
		SelectedSpan: ($, { spanId }) =>
			$.run(navigate($.props, $.model, { ...$.props.search, spanId: spanId ?? undefined })),
		ChangedView: ($, { view }) => $.run(navigate($.props, $.model, { ...$.props.search, view })),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(traceBreadcrumbs($.props.traceId, $.model.listQuery, $.queries.hierarchy)),
	],
	view: (h, model) =>
		TraceViewComponent(h, {
			key: `trace-${h.props.traceId}`,
			props: {
				traceId: h.props.traceId,
				t: h.props.search.t,
				spanId: h.props.search.spanId,
				view: h.props.search.view ?? "timeline",
				isPeek: false,
				dialogId: "trace-page",
				listQuery: model.listQuery,
				orgId: h.props.context.orgId,
				timeZone: h.props.context.timeZone,
				isMobile: h.props.media.isMobile,
			},
			onEmit: (event) =>
				TraceViewEvents.match(event, {
					SelectedSpan: ({ spanId }) => TracePageMessage.SelectedSpan({ spanId }),
					ChangedView: ({ view }) => TracePageMessage.ChangedView({ view }),
				}),
		}),
})

/** The trace's reads and its children's, each replaceable by a fixture. */
export const traceDataLayer = [
	...traceDataLayers,
	RefreshTraces.layer,
	SpanQueriesLayer,
	ResolveCorrelationWindow.layer,
	ReadCorrelationSeries.layer,
] as const

export const TracePage = TracePageNoDeps.pipe(Component.provide([...traceDataLayer, ...appRequestsLayer]))
