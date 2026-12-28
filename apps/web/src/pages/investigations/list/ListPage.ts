/** `/investigations`: the org's investigations, the investigate bar and the first-run hero. */
import * as Policy from "@maple/domain/policy"
import { Component, Mount, Subscription } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { isDialogOpen } from "@maple/ui/lib/keyboard"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Duration, Option, Schema, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { listKeyAction, listKeys } from "../../../kit/list-keys"
import { AppRoute, hrefOf } from "../../../route"
import { InvestigationsSearch } from "../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { nativePageProps } from "../../../context"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { DashboardPage } from "../../../kit/DashboardPage"
import {
	type InvestigationPage,
	ListInvestigationsPage,
	ReadTriageBudget,
} from "../../../queries/investigations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ReadSignalPresence } from "../../../queries/users"
import { clickStream, factsOf, rowClickId } from "../clicks"
import { allOf, asKind, isFilteredOf, type Search, sortSearchOf, viewOf, visibleOf } from "./derive"
import {
	CreateQuestion,
	DebounceInvestigationsSearch,
	ListMessage,
	ReadListClock,
	RefreshInvestigationsList,
	RetryInvestigationsPage,
} from "./messages"
import { InvestigationsFocusedRow, Row, TableSkeleton, Toolbar } from "./view-rows"
import { Bar, BudgetNotice, HubEmpty, HubHero } from "./view-states"

export const ListProps = nativePageProps({ search: InvestigationsSearch })
type ListProps = typeof ListProps.Type

export const ListModel = Schema.Struct({
	/** The URL's search as last read: a new one resyncs the search box and drops the focus. */
	routeHref: Schema.String,
	nowMs: Schema.Number,
	/** The investigate bar's text and whether its create is in flight. */
	subject: Schema.String,
	isCreating: Schema.Boolean,
	searchDraft: Schema.String,
	searchGeneration: Schema.Number,
	/** Later pages asked for by "Load more", by cursor; page one has none. */
	cursors: Schema.Array(Schema.String),
	/** The keyboard-focused row; none until J or K is pressed. */
	focusedIndex: Schema.NullOr(Schema.Number),
})
export type ListModel = typeof ListModel.Type

const searchHref = (search: Search) => hrefOf(AppRoute.Investigations({ search }))
const draftQuery = (draft: string): string | undefined => Str.trim(draft) || undefined

export const entryModel = (search: Search): ListModel => ({
	routeHref: searchHref(search),
	nowMs: 0,
	subject: "",
	isCreating: false,
	searchDraft: search.q ?? "",
	searchGeneration: 0,
	cursors: [],
	focusedIndex: null,
})

export const ListDef = Html.component({
	name: "InvestigationsListPage",
	props: ListProps,
	model: ListModel,
	message: ListMessage,
	queries: {
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		presence: { query: ReadSignalPresence, args: ({ props }) => ({ orgId: props.context.orgId }) },
		budget: { query: ReadTriageBudget, args: ({ props }) => ({ orgId: props.context.orgId }) },
		/** Page one, then each "Load more" cursor. */
		pages: {
			queryMany: ListInvestigationsPage,
			args: ({ props, model }) => [
				{ orgId: props.context.orgId, cursor: null },
				...Arr.map(model.cursors, (cursor) => ({ orgId: props.context.orgId, cursor })),
			],
		},
	},
})

type Queries = Parameters<Parameters<typeof ListDef.view>[0]>[0]["queries"]
type PagesRead = Queries["pages"]

/** The viewer's grants: every permission without a session, else the session's once it answers. */
const grantsOf = (props: ListProps, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(grants)
			? (grants.value ?? [])
			: []

const loadedPages = (pages: PagesRead): ReadonlyArray<InvestigationPage> =>
	Arr.flatMap(pages, (entry) => Option.toArray(AsyncResult.value(entry.result)))

type FirstState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Ready" }>

const LIST_FAILURE = toLoadFailure("The investigations list couldn't be loaded.")

const firstStateOf = (pages: PagesRead): FirstState => {
	const first = pages[0]
	if (first === undefined) return { _tag: "Loading" }
	// A failed poll keeps the rows it was refreshing.
	if (Option.isSome(AsyncResult.value(first.result))) return { _tag: "Ready" }
	if (AsyncResult.isFailure(first.result))
		return {
			_tag: "Failed",
			failure: AsyncResult.matchWithError(first.result, {
				onInitial: () => LIST_FAILURE,
				onError: (failure) => failure,
				onDefect: (defect) => toLoadFailure(defect),
				onSuccess: () => LIST_FAILURE,
			}),
		}
	return { _tag: "Loading" }
}

type Paging = Readonly<{
	cursor: string | null
	isLoadingMore: boolean
	/** The later page that failed, to read again. */
	failedCursor: string | null
}>

const NO_MORE: Paging = { cursor: null, isLoadingMore: false, failedCursor: null }

/** The last page's cursor while it says there is more, and whether a later page is loading or failed. */
const pagingOf = (pages: PagesRead): Paging => {
	const last = pages[Num.decrement(pages.length)]
	if (last === undefined) return NO_MORE
	const page = Option.getOrNull(AsyncResult.value(last.result))
	if (page !== null) return page.hasMore ? { ...NO_MORE, cursor: page.nextCursor } : NO_MORE
	if (pages.length === 1) return NO_MORE
	return AsyncResult.isFailure(last.result)
		? { ...NO_MORE, failedCursor: last.args.cursor }
		: { ...NO_MORE, isLoadingMore: true }
}

/** The rows the list keys step over: none until the first page answers. */
const focusableOf = (props: ListProps, queries: Pick<Queries, "pages">) =>
	firstStateOf(queries.pages)._tag === "Ready"
		? visibleOf(props.search, allOf(loadedPages(queries.pages)))
		: []

const navigate = (search: Search, patch: Partial<Search>, isReplace = false) =>
	Navigate.make({ url: searchHref({ ...search, ...patch }), isReplace })

const openRow = (id: string) =>
	Navigate.make({ url: hrefOf(AppRoute.Investigation({ id, search: {} })), isReplace: false })

/** `InvestigationRow`'s `openRow`, for every row of the list at once. */
export const MountInvestigationRows = Mount.makeStream("MountInvestigationRows", {}, (element: HTMLElement) =>
	clickStream<ListMessage>(element, false, (event, emit) => {
		const id = rowClickId(factsOf(event))
		if (id !== null) emit(ListMessage.ClickedRow({ id }))
	}),
)

/** How often a running investigation is polled. */
const RUNNING_POLL = Duration.seconds(15)

const KIND_LIST_ID = "investigations-kind-list"
const SORT_LIST_ID = "investigations-sort-list"

/** "Load more" while there is a next page; a page in flight shows its spinner, a failed one offers a retry. */
const LoadMore = (h: Html.H<ListMessage>, paging: Paging) => {
	if (paging.failedCursor !== null)
		return ListFooter(h, {
			isFailed: true,
			onLoadMore: ListMessage.ClickedRetry({ cursor: paging.failedCursor }),
			className: "py-0",
		})
	const button = Button(h, { variant: "outline", size: "sm", isLoading: paging.isLoadingMore }, [
		"Load more",
	])
	return paging.cursor === null
		? button
		: button.on("click", ListMessage.ClickedLoadMore({ cursor: paging.cursor }))
}

/** One create at a time, and never for an empty subject; the bar empties once it is created. */
const canCreate = (model: ListModel, title: string) => title !== "" && !model.isCreating

type ListImpl = Parameters<typeof ListDef.make>[0]

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const listPageImpl: ListImpl = {
	init: ($) => $.set(entryModel($.props.search)).run(ReadListClock.make({})),
	update: {
		TickedPoll: ($) => $.run(RefreshInvestigationsList.make({}), ReadListClock.make({})),
		ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
		ReadRoute: ($, { href, q }) => {
			if (href === $.model.routeHref) return $.model
			// The search box resyncs only for a change it did not send itself; a new row set drops the focus.
			const searchDraft =
				draftQuery($.model.searchDraft) === (q === "" ? undefined : q) ? $.model.searchDraft : q
			return $.evolve({ routeHref: href, searchDraft, focusedIndex: null })
		},
		ClickedRetry: ($, { cursor }) =>
			$.run(RetryInvestigationsPage.make({ orgId: $.props.context.orgId, cursor })),
		ClickedLoadMore: ($, { cursor }) =>
			$.model.cursors.includes(cursor) ? $.model : $.evolve({ cursors: [...$.model.cursors, cursor] }),
		ChangedSubject: ($, { value }) => $.evolve({ subject: value }),
		SubmittedSubject: ($) => {
			const title = Str.trim($.model.subject)
			return canCreate($.model, title)
				? $.evolve({ isCreating: true }).run(CreateQuestion.make({ title }))
				: $.model
		},
		ClickedSuggestion: ($, { title }) =>
			canCreate($.model, title)
				? $.evolve({ isCreating: true }).run(CreateQuestion.make({ title }))
				: $.model,
		SucceededCreate: ($, { id }) => $.evolve({ subject: "", isCreating: false }).run(openRow(id)),
		FailedCreate: ($, { failure }) =>
			$.evolve({ isCreating: false }).run(
				ShowToast.make({ type: "error", title: failure.title, description: failure.message }),
			),
		ChangedSearchDraft: ($, { value }) => {
			const searchGeneration = Num.increment($.model.searchGeneration)
			return $.evolve({ searchDraft: value, searchGeneration }).run(
				DebounceInvestigationsSearch.make({ generation: searchGeneration }),
			)
		},
		ElapsedSearchDebounce: ($, { generation }) =>
			generation === $.model.searchGeneration && draftQuery($.model.searchDraft) !== $.props.search.q
				? // Replaced, so Back leaves the list instead of stepping through half-typed searches.
					$.run(navigate($.props.search, { q: draftQuery($.model.searchDraft) }, true))
				: $.model,
		ClickedClearFilters: ($) => $.run(navigate($.props.search, { kind: undefined, q: undefined })),
		ClickedRow: ($, { id }) => $.run(openRow(id)),
		// Enter opens the focused row exactly as a click on it does.
		PressedListKey: ($, { key }) => {
			const rows = focusableOf($.props, $.queries)
			const action = listKeyAction(key, $.model.focusedIndex, rows.length)
			if (action._tag === "Focus") {
				const next = $.evolve({ focusedIndex: action.index })
				return action.index === null
					? next
					: next.run(
							HtmlCommand.scrollIntoView(
								InvestigationsFocusedRow,
								() => ListMessage.CompletedScrollFocusedRow(),
								{ block: "nearest" },
							),
						)
			}
			const row = action._tag === "Open" ? rows[action.index] : undefined
			return row === undefined ? $.model : $.run(openRow(row.id))
		},
		CompletedScrollFocusedRow: ($) => $.model,
		SelectedView: ($, { value }) =>
			value === viewOf($.props.search)
				? $.model
				: $.run(navigate($.props.search, { view: value === "history" ? "history" : undefined })),
		PickedKind: ($, { value }) =>
			$.run(navigate($.props.search, { kind: Option.getOrUndefined(asKind(value)) })),
		PickedSort: ($, { value }) => $.run(navigate($.props.search, sortSearchOf(value))),
	},
	subscriptions: ($) => [
		Subscription.make("investigations-route", searchHref($.props.search), (href) =>
			Stream.make(ListMessage.ReadRoute({ href, q: $.props.search.q ?? "" })),
		),
		Subscription.make(
			"investigations-poll",
			Arr.some(allOf(loadedPages($.queries.pages)), (row) => row.status === "investigating"),
			(isRunning) =>
				isRunning
					? pollTicks(RUNNING_POLL).pipe(Stream.map(() => ListMessage.TickedPoll()))
					: Stream.empty,
		),
		// The list's keys, from anywhere on the page, while it shows rows; an open select keeps its arrows.
		Subscription.make("investigations-list-keys", focusableOf($.props, $.queries).length > 0, (hasRows) =>
			hasRows
				? listKeys({
						toMessage: (key) => ListMessage.PressedListKey({ key }),
						isBlocked: () =>
							isDialogOpen() ||
							document.getElementById(KIND_LIST_ID) !== null ||
							document.getElementById(SORT_LIST_ID) !== null,
					})
				: Stream.empty,
		),
	],
	view: (h, model) => {
		const props = h.props
		const { search, context } = props
		const queries = h.queries
		const grants = grantsOf(props, queries.grants)
		const pages = loadedPages(queries.pages)
		const all = allOf(pages)
		const first = firstStateOf(queries.pages)
		const gate = context.aiCardGate
		const bar = { subject: model.subject, isCreating: model.isCreating }
		// The hero is the investigate bar and what to ask it: only for who may start one.
		const canRun = Policy.can(grants, "investigations:run")
		if (canRun && first._tag === "Ready" && all.length === 0) {
			const presence = queries.presence
			const hasNoTraces = AsyncResult.isSuccess(presence) && presence.value.traces?.status === "absent"
			return DashboardPage(h, {}, [HubHero(h, { bar, hasNoTraces, aiCardGate: gate })])
		}
		const visible = visibleOf(search, all)
		const paging = pagingOf(queries.pages)
		const hasMore = paging.cursor !== null || paging.isLoadingMore || paging.failedCursor !== null
		const budget = AsyncResult.isSuccess(queries.budget) ? queries.budget.value : null
		const notice = BudgetNotice(h, budget, grants, context.timeZone)
		const body =
			first._tag === "Loading"
				? TableSkeleton(h)
				: first._tag === "Failed"
					? ErrorState(h, {
							failure: first.failure,
							title: "Couldn't load investigations",
							onRetry: ListMessage.ClickedRetry({ cursor: null }),
						})
					: // While AI waits on a card, nothing on the page starts one: the copy drops that offer too.
						visible.length === 0
						? h.div.class("contents").children(
								HubEmpty(h, viewOf(search), isFilteredOf(search), canRun && gate === null),
								// The search and tabs cover the loaded pages only: an older one may match.
								hasMore
									? HStack(h, {
											align: "stretch",
											justify: "center",
											className: "border-t py-3",
										}).children(LoadMore(h, paging))
									: null,
							)
						: h.div.class("contents").children(
								DividedList(h, { as: "ul", bordered: false })
									.onMount(MountInvestigationRows())
									.children(
										Arr.map(visible, (investigation, index) =>
											Row(h, investigation, {
												nowMs: model.nowMs,
												timeZone: context.timeZone,
												isFocused: model.focusedIndex === index,
											}),
										),
									),
								hasMore
									? HStack(h, {
											align: "stretch",
											justify: "center",
											className: "border-t py-3",
										}).children(LoadMore(h, paging))
									: null,
							)
		return DashboardPage(
			h,
			{
				title: "Investigations",
				description: "AI runs that read your telemetry to find the cause of an alert or error.",
				// Only for who may start one: the card notice takes the bar's place, nothing more.
				sticky:
					notice === null && !canRun
						? undefined
						: h.div
								.class("contents")
								.children(
									notice,
									canRun
										? gate === null
											? Bar(h, bar)
											: AiCardNotice(h, gate, { className: "mb-4" })
										: null,
								),
			},
			[
				h.div.class("shrink-0").children(
					Toolbar(h, {
						search,
						draft: model.searchDraft,
						nowMs: model.nowMs,
						all,
						visible,
						hasMore,
						isKnown: first._tag === "Ready",
					}),
					// A failed load shows the error block bare: inside the box it would double the border.
					first._tag === "Failed" ? body : BorderedBox(h, { overflow: "hidden" }).children(body),
				),
			],
		)
	},
}

export const InvestigationsListNoDeps = ListDef.make(listPageImpl)

export const investigationsListLayers = [
	ReadSessionGrants.layer,
	ReadSignalPresence.layer,
	ReadTriageBudget.layer,
	ListInvestigationsPage.layer,
	RetryInvestigationsPage.layer,
	RefreshInvestigationsList.layer,
	CreateQuestion.layer,
] as const

export const InvestigationsListPage = InvestigationsListNoDeps.pipe(
	Component.provide([...investigationsListLayers, ...appRequestsLayer]),
)
