// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/smart`: what Smart Alerts shadow mode decided for the org. Nothing here was sent. */
import type { V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Clock, Duration, Effect, Number as Num, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { pollTicks } from "../../../data/poll"
import { DashboardPage } from "../../../kit/DashboardPage"
import {
	GetSmartAlertsShadow,
	ListSmartAlertsDecisionsPage,
	RefreshSmartAlerts,
} from "../../../queries/smart-alerts"
import { SmartAlertsSearch } from "../../../route/search"
import { smartAlertsHref } from "../model/smart/data"
import { uniqueDecisions } from "../model/smart/decisions"
import { ReadSmartAlertsClock, SmartAlertsMessage } from "./messages"
import {
	DecisionFilter,
	DecisionsEmpty,
	DecisionsSkeleton,
	DecisionsTable,
	kindOfFilter,
	Legend,
	LoadMore,
	type Paging,
	StatusLine,
	StatusLineSkeleton,
} from "./view"

export const SmartAlertsProps = nativePageProps({ search: SmartAlertsSearch })
export type SmartAlertsProps = typeof SmartAlertsProps.Type

export const SMART_ALERTS_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Smart Alerts" },
]

export const SmartAlertsModel = Schema.Struct({
	/** `Date.now()`, read on entry and on each live tick; 0 until then. */
	nowMs: Schema.Number,
	/** Later pages asked for by "Load more", and the filter they were asked under. */
	more: Schema.Struct({
		decision: Schema.NullOr(SmartAlertsShadowDecisionKind),
		cursors: Schema.Array(Schema.String),
	}),
})
export type SmartAlertsModel = typeof SmartAlertsModel.Type

export const ENTRY_MODEL: SmartAlertsModel = { nowMs: 0, more: { decision: null, cursors: [] } }

const selectedOf = (props: SmartAlertsProps) => props.search.decision ?? null

/** The cursors that belong to the filter shown: another filter starts again from page one. */
const cursorsOf = (props: SmartAlertsProps, model: SmartAlertsModel): ReadonlyArray<string> =>
	model.more.decision === selectedOf(props) ? model.more.cursors : []

export const SmartAlertsDef = Html.component({
	name: "SmartAlertsPage",
	props: SmartAlertsProps,
	model: SmartAlertsModel,
	message: SmartAlertsMessage,
	queries: {
		status: { query: GetSmartAlertsShadow, args: ({ props }) => ({ orgId: props.context.orgId }) },
		/** Page one of the filter shown, then each "Load more" cursor. */
		pages: {
			queryMany: ListSmartAlertsDecisionsPage,
			args: ({ props, model }) => {
				const page = { orgId: props.context.orgId, decision: selectedOf(props) }
				return [
					{ ...page, cursor: null },
					...Arr.map(cursorsOf(props, model), (cursor) => ({ ...page, cursor })),
				]
			},
		},
	},
})

type Queries = Parameters<Parameters<typeof SmartAlertsDef.view>[0]>[0]["queries"]
type PagesRead = Queries["pages"]

const READ_FAILURE = toLoadFailure("Smart Alerts couldn't be loaded.")

/** A read's failure, whether it failed or died. */
const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure =>
	AsyncResult.matchWithError(result, {
		onInitial: () => READ_FAILURE,
		onError: (failure) => failure,
		onDefect: (defect) => toLoadFailure(defect),
		onSuccess: () => READ_FAILURE,
	})

type FirstPage =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Ready" }>

const firstPageOf = (pages: PagesRead): FirstPage => {
	const first = pages[0]
	if (first === undefined) return { _tag: "Loading" }
	if (AsyncResult.isFailure(first.result)) return { _tag: "Failed", failure: failureOf(first.result) }
	return AsyncResult.isSuccess(first.result) ? { _tag: "Ready" } : { _tag: "Loading" }
}

/** The pages read in a row from the first: rows past one that failed or is loading would hide a gap. */
const readOf = (pages: PagesRead): ReadonlyArray<PagesRead[number]> =>
	Arr.takeWhile(pages, (entry) => AsyncResult.isSuccess(entry.result))

const rowsOf = (pages: PagesRead): ReadonlyArray<V2SmartAlertsShadowDecision> =>
	uniqueDecisions(
		Arr.flatMap(readOf(pages), (entry) =>
			AsyncResult.isSuccess(entry.result) ? entry.result.value.data : [],
		),
	)

/** The first later page that is not read yet, whichever page that is: it failed or is loading. */
const stoppedAtOf = (pages: PagesRead): PagesRead[number] | undefined => {
	const index = readOf(pages).length
	return index > 0 ? pages[index] : undefined
}

/** The last page's cursor while every page is read and it says there is more. */
const pagingOf = (pages: PagesRead): Paging => {
	const stopped = stoppedAtOf(pages)
	if (stopped !== undefined) return { cursor: null, isLoadingMore: !AsyncResult.isFailure(stopped.result) }
	const last = pages[Num.decrement(pages.length)]
	return last !== undefined && AsyncResult.isSuccess(last.result) && last.result.value.hasMore
		? { cursor: last.result.value.nextCursor, isLoadingMore: false }
		: { cursor: null, isLoadingMore: false }
}

/** A later page that failed, so the rows above it stay and the read can be tried again. */
const failedMoreOf = (pages: PagesRead): LoadFailure | null => {
	const stopped = stoppedAtOf(pages)
	return stopped !== undefined && AsyncResult.isFailure(stopped.result) ? failureOf(stopped.result) : null
}

const HEADER = {
	title: "Smart Alerts",
	description:
		"Shadow mode. Maple scores your services every minute and records what it would have done. Nothing is sent.",
	gap: "lg",
} as const

/** The worker reports every minute: a tick each minute reads the clock and both reads again. */
const liveRefresh = Subscription.make("smart-alerts-live", true, () =>
	pollTicks(Duration.minutes(1)).pipe(
		Stream.mapEffect(() =>
			Effect.map(Clock.currentTimeMillis, (nowMs) => SmartAlertsMessage.TickedLive({ nowMs })),
		),
	),
)

type SmartAlertsImpl = Parameters<typeof SmartAlertsDef.make>[0]

/** The page's init, update, subscriptions and view; tests and the lab make it again over a seeded Model. */
export const smartAlertsPageImpl: SmartAlertsImpl = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadSmartAlertsClock.make({})),
	update: {
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		TickedLive: ($, { nowMs }) => $.evolve({ nowMs }).run(RefreshSmartAlerts.make({})),
		ClickedRetry: ($) => $.run(RefreshSmartAlerts.make({})),
		ClickedLoadMore: ($, { cursor }) => {
			const cursors = cursorsOf($.props, $.model)
			return cursors.includes(cursor)
				? $.model
				: $.evolve({ more: { decision: selectedOf($.props), cursors: [...cursors, cursor] } })
		},
		SelectedDecision: ($, { value }) => {
			const decision = kindOfFilter(value)
			return decision === selectedOf($.props)
				? $.model
				: $.run(Navigate.make({ url: smartAlertsHref(decision), isReplace: false }))
		},
		ClickedClearFilter: ($) => $.run(Navigate.make({ url: smartAlertsHref(), isReplace: false })),
	},
	subscriptions: () => [reportBreadcrumbs(SMART_ALERTS_BREADCRUMBS), liveRefresh],
	view: (h, model) => {
		const selected = selectedOf(h.props)
		const clock = { nowMs: model.nowMs, timeZone: h.props.context.timeZone }
		const { status, pages } = h.queries
		const retry = SmartAlertsMessage.ClickedRetry()
		if (AsyncResult.isFailure(status))
			return DashboardPage(h, HEADER, [
				ErrorState(h, {
					failure: failureOf(status),
					title: "Couldn't load Smart Alerts",
					onRetry: retry,
				}),
			])
		const shadow = AsyncResult.isSuccess(status) ? status.value : null
		const first = firstPageOf(pages)
		const filter = VStack(h, { gap: "2" }).children(
			DecisionFilter(h, selected, shadow?.decision_counts ?? null),
			Legend(h, selected),
		)
		const head = [shadow === null ? StatusLineSkeleton(h) : StatusLine(h, shadow, clock), filter]
		if (first._tag === "Failed")
			return DashboardPage(h, HEADER, [
				...head,
				ErrorState(h, {
					failure: first.failure,
					title: "Couldn't load decisions",
					onRetry: retry,
				}),
			])
		if (shadow === null || first._tag === "Loading")
			return DashboardPage(h, HEADER, [...head, DecisionsSkeleton(h)])
		const rows = rowsOf(pages)
		const paging = pagingOf(pages)
		const failedMore = failedMoreOf(pages)
		return DashboardPage(h, HEADER, [
			...head,
			BorderedBox(h, { overflow: "hidden" }).children(
				rows.length === 0
					? DecisionsEmpty(h, shadow, selected)
					: DecisionsTable(h, rows, clock.timeZone),
				(paging.cursor !== null || paging.isLoadingMore) && LoadMore(h, paging),
				failedMore !== null &&
					ErrorState(h, {
						failure: failedMore,
						title: "Couldn't load more decisions",
						variant: "row",
						onRetry: retry,
					}),
			),
		])
	},
}

/** The page's subscriptions and view; tests and the lab make it again over fixture layers. */
export const SmartAlertsPageNoDeps = SmartAlertsDef.make(smartAlertsPageImpl)

export const SmartAlertsPage = SmartAlertsPageNoDeps.pipe(
	Component.provide([
		GetSmartAlertsShadow.layer,
		ListSmartAlertsDecisionsPage.layer,
		RefreshSmartAlerts.layer,
		...appRequestsLayer,
	]),
)
