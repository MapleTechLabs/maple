// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/security/audit-log` (Effect UI): every platform's audit events in one list, for org admins. */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema, Stream, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { SecurityAuditLogSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import { ListAuditSources, ListAuditTrail, ReadAuditTrailClock } from "../../../queries/security-audit-log"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { PlaceholderRows } from "../Parts"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf, securityRailFlags } from "../sources"
import { auditAccessOf, isFiltered, isForbidden, type Search, withFilter } from "./derive"
import { AuditLogMessage as Msg, RetryAuditLog } from "./messages"
import { EventsTable } from "./view-events"
import { type Clock, sourcesPanel } from "./view-sources"
import { AdminsOnly, Footnote, NoEvents } from "./view-states"
import { AlertControl, Toolbar } from "./view-toolbar"

export const AuditLogProps = nativePageProps({ search: SecurityAuditLogSearch })
type AuditLogProps = typeof AuditLogProps.Type

export const AuditLogModel = Schema.Struct({
	/** The events whose detail is open, by id. */
	expanded: Schema.Array(Schema.String),
	/** The actor field as typed and not yet applied; null follows the URL's actor. */
	actorDraft: Schema.NullOr(Schema.String),
	/** The URL the open details belong to: another one closes them. */
	searchHref: Schema.String,
})
export type AuditLogModel = typeof AuditLogModel.Type

const searchHrefOf = (search: Search) => hrefOf(AppRoute.SecurityAuditLog({ search }))

const AuditLogDef = Html.component({
	name: "SecurityAuditLogPage",
	props: AuditLogProps,
	model: AuditLogModel,
	message: Msg,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		clock: { query: ReadAuditTrailClock, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Nothing is asked before the session says the viewer may read it.
		events: {
			query: ListAuditTrail,
			args: ({ props, queries }) =>
				auditAccessOf(props.context.requiresSession, queries.grants) === "ask"
					? { orgId: props.context.orgId, search: props.search }
					: undefined,
		},
		sources: {
			query: ListAuditSources,
			args: ({ props, queries }) =>
				auditAccessOf(props.context.requiresSession, queries.grants) === "ask"
					? { orgId: props.context.orgId }
					: undefined,
		},
	},
})

type Impl = Parameters<typeof AuditLogDef.make>[0]
type Queries = Parameters<Parameters<typeof AuditLogDef.view>[0]>[0]["queries"]

const navigate = (search: Search) => Navigate.make({ url: searchHrefOf(search), isReplace: false })

/** A Load more may start: the list has a next page and is neither loading it nor reading page 1 again. */
const canLoadMore = (events: Queries["events"]): boolean =>
	AsyncResult.isSuccess(events) &&
	!events.waiting &&
	(events.value.more._tag === "Available" || events.value.more._tag === "Failed")

/** The session, or the API when the session could not say, refused the viewer. */
const isRefused = (props: AuditLogProps, queries: Queries): boolean =>
	auditAccessOf(props.context.requiresSession, queries.grants) === "denied" ||
	(AsyncResult.isFailure(queries.events) &&
		AsyncResult.matchWithError(queries.events, {
			onInitial: () => false,
			onSuccess: () => false,
			onError: isForbidden,
			onDefect: () => false,
		}))

const update: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryAuditLog.make({})),
	ClickedLoadMore: ($) => (canLoadMore($.queries.events) ? $.loadMore("events") : $.model),
	ChangedFilter: ($, { filter, value }) => $.run(navigate(withFilter($.props.search, filter, value))),
	ChangedActorText: ($, { value }) => $.evolve({ actorDraft: value }),
	SubmittedActor: ($) =>
		$.evolve({ actorDraft: null }).run(
			navigate(
				withFilter(
					$.props.search,
					"actor",
					Str.trim($.model.actorDraft ?? $.props.search.actor ?? ""),
				),
			),
		),
	ClearedActor: ($) =>
		$.props.search.actor === undefined
			? $.evolve({ actorDraft: null })
			: $.evolve({ actorDraft: null }).run(navigate(withFilter($.props.search, "actor", ""))),
	ClickedClearFilters: ($) => $.evolve({ actorDraft: null }).run(navigate({})),
	ToggledEvent: ($, { id }) =>
		$.evolve({
			expanded: Arr.contains($.model.expanded, id)
				? Arr.filter($.model.expanded, (open) => open !== id)
				: [...$.model.expanded, id],
		}),
	ChangedSearch: ($) => {
		const href = searchHrefOf($.props.search)
		return href === $.model.searchHref ? $.model : $.evolve({ expanded: [], searchHref: href })
	},
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs(breadcrumbsOf("auditLog")),
	reportRails(SECURITY_RAIL),
	Subscription.make("search", searchHrefOf($.props.search), () => Stream.make(Msg.ChangedSearch())),
]

const ListBody = (h: Html.H<Msg>, model: AuditLogModel, queries: Queries, search: Search, clock: Clock) => {
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load the audit log",
			onRetry: Msg.ClickedRetry(),
			className: "border-0",
		})
	return AsyncResult.matchWithError(queries.events, {
		onInitial: () => PlaceholderRows(h, 6),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) => {
			const events = value.items
			// An empty answer to the previous filters says nothing about the ones now loading.
			if (events.length === 0 && waiting) return PlaceholderRows(h, 6)
			if (events.length === 0 && isFiltered(search))
				return FilteredEmpty(h, {
					noun: "events",
					description: "Try another platform, category or outcome, or another actor.",
					onClear: Msg.ClickedClearFilters(),
					className: "py-8",
				})
			if (events.length === 0) return NoEvents(h)
			// While other filters load, the rows on screen are the old answer and cannot be extended.
			const footer = ListFooter(h, {
				shown: events.length,
				noun: "events",
				hasMore: !waiting && value.more._tag !== "End",
				isLoading: value.more._tag === "Loading",
				isFailed: !waiting && value.more._tag === "Failed",
				onLoadMore: Msg.ClickedLoadMore(),
				className: "border-t",
			})
			return VStack(h, { className: refreshingClass(waiting) })
				.attr("aria-busy", waiting ? "true" : "false")
				.children(EventsTable(h, events, model.expanded, clock), ...(footer === null ? [] : [footer]))
		},
	})
}

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	const clock: Clock = {
		nowMs: AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0,
		timeZone: props.context.timeZone,
	}
	const frame = {
		...securityRailFlags(props.context),
		source: "auditLog",
		rails: railSheetsOf(props, Msg.ClosedRailSheet()),
	} as const
	if (auditAccessOf(props.context.requiresSession, queries.grants) === "unknown")
		return SecurityLayout(h, frame, [PlaceholderRows(h, 6)])
	if (isRefused(props, queries)) return SecurityLayout(h, frame, [AdminsOnly(h)])
	const actions = AlertControl(h, props.search)
	return SecurityLayout(
		h,
		// In the header, beside the title: the toolbar is full at laptop width and would wrap it.
		{
			...frame,
			...Option.match(Option.fromUndefinedOr(actions), {
				onNone: () => undefined,
				onSome: (actions) => ({ actions }),
			}),
		},
		[
			...sourcesPanel(h, queries.sources, props.search, clock),
			Panel(h, { className: "overflow-hidden" }).children(
				Toolbar(h, props.search, model.actorDraft ?? props.search.actor ?? "", queries.sources),
				ListBody(h, model, queries, props.search, clock),
			),
			Footnote(h),
		],
	)
}

/** The page entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededAuditLogPage = (seed: Partial<AuditLogModel> = {}) =>
	AuditLogDef.make({
		init: ($) =>
			$.set({ expanded: [], actorDraft: null, searchHref: searchHrefOf($.props.search), ...seed }),
		update,
		subscriptions,
		view,
	})

export const AuditLogPageNoDeps = seededAuditLogPage()

/** The page with its reads. */
export const AuditLogPage = AuditLogPageNoDeps.pipe(
	Component.provide([
		ReadSessionGrants.layer,
		ReadAuditTrailClock.layer,
		ListAuditTrail.layer,
		ListAuditSources.layer,
		RetryAuditLog.layer,
		...appRequestsLayer,
	]),
)
