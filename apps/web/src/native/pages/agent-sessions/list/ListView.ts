// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions`' view: the rail, the tabs, the toolbar and the sessions table, from the page's reads. */
import type { Html } from "@effect/ui/html"
import type { AiEvaluatorSummary, AiSessionDetailsItem } from "@maple/domain/http"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { presenceOf, type SignalPresences } from "@maple/views/data/signal-presence"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Label } from "@maple/views/kit/Label"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import { AsyncResult } from "effect/reactivity"
import { type DetectedModel, detectLookup } from "../../../../page/agent-sessions/kit/detected-models"
import type { SessionRow } from "../../../../page/agent-sessions/list/model"
import {
	type DisplayRow,
	effectiveSearch,
	hasFilters,
	MAX_RETAINED_SESSIONS,
	sortOf,
} from "../../../../page/agent-sessions/list/derive"
import type { Distributions, Facets, SessionsPage } from "../../../../page/agent-sessions/list/model"
import { DashboardPage, railSheetsOf } from "../../../kit/DashboardPage"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { SignalEmptyState } from "../../../kit/SignalEmptyState"
import type { ListWindow } from "../../../queries/agent-sessions-list"
import type { Breakdowns, TotalsResult } from "../../../queries/agent-tools"
import { AgentSessionsTabs, matchRead } from "../Parts"
import { FiltersRail } from "./ListFilters"
import { ListSkeleton, SessionsTable } from "./ListTable"
import { ListMessage as Msg, type ListModel, type ListProps } from "./messages"
import { trigger } from "./ListCells"

type H = Html.H<Msg>
type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

export type SessionsResult = AsyncResult.AsyncResult<
	Readonly<{
		items: ReadonlyArray<SessionRow>
		pages: ReadonlyArray<SessionsPage>
		more:
			| Readonly<{ _tag: "End" | "Available" | "Loading" }>
			| Readonly<{ _tag: "Failed"; error: LoadFailure }>
	}>,
	LoadFailure
>

/** What the list reads, by query name. */
export type ListReads = Readonly<{
	window: AsyncResult.AsyncResult<ListWindow, unknown>
	list: SessionsResult
	details: AsyncResult.AsyncResult<ReadonlyArray<AiSessionDetailsItem>, unknown>
	facets: Read<Facets>
	distributions: Read<Distributions>
	evaluators: Read<ReadonlyArray<AiEvaluatorSummary>>
	tabTotals: Read<TotalsResult>
	tabBreakdowns: Read<Breakdowns>
	presence: Read<SignalPresences>
	railModels: AsyncResult.AsyncResult<ReadonlyArray<DetectedModel>, unknown>
	rowModels: AsyncResult.AsyncResult<ReadonlyArray<DetectedModel>, unknown>
}>

const valueOf = <A>(result: AsyncResult.AsyncResult<A, unknown>): A | undefined =>
	AsyncResult.isSuccess(result) ? result.value : undefined

/** The rows the pages returned, capped. */
export const pageRowsOf = (list: SessionsResult): ReadonlyArray<SessionRow> =>
	AsyncResult.isSuccess(list) ? Arr.take(list.value.items, MAX_RETAINED_SESSIONS) : []

/** Rows with their details merged in; the ranked measures stay the index's. */
export const displayedRows = (reads: ListReads): ReadonlyArray<DisplayRow> => {
	const details = new Map(Arr.map(valueOf(reads.details) ?? [], (item) => [item.sessionId, item] as const))
	return Arr.map(pageRowsOf(reads.list), (row) => {
		const detailed = details.get(row.sessionId)
		return detailed === undefined
			? { ...row, hasDetails: false }
			: {
					...row,
					...detailed,
					durationMs: row.durationMs,
					errorSpanCount: row.errorSpanCount,
					hasDetails: true,
				}
	})
}

/** A next page is there to load (or loading); a failed page stops the paging. */
export const hasNextPage = (list: SessionsResult): boolean =>
	AsyncResult.isSuccess(list) &&
	(list.value.more._tag === "Available" || list.value.more._tag === "Loading") &&
	pageRowsOf(list).length < MAX_RETAINED_SESSIONS

const isLoadingMore = (list: SessionsResult) =>
	AsyncResult.isSuccess(list) && list.value.more._tag === "Loading"

/** The sentinel's remount key: it re-observes when the paging state changes. */
const listEndKey = (list: SessionsResult): string =>
	AsyncResult.isSuccess(list) ? `${list.value.pages.length}|${list.value.more._tag}` : "waiting"

/** Every model answer so far, as one lookup. */
export const detectOf = (reads: ListReads) =>
	detectLookup({ rail: valueOf(reads.railModels) ?? null, rows: valueOf(reads.rowModels) ?? null })

const presenceState = (presence: Read<SignalPresences>) =>
	presenceOf(
		matchRead<SignalPresences, AsyncData.AsyncData<SignalPresences, LoadFailure>>(presence, {
			onEmpty: () => AsyncData.Loading(),
			onFailure: (error) => AsyncData.Failure({ error }),
			onData: (data) => AsyncData.Success({ data }),
		}),
		"traces",
	)

const ERRORS_LABEL_ID = "agent-sessions-errors-label"

/** "6 sessions", or "6 of 1.7K sessions" when the total is known and larger. */
const Count = (h: H, value: number, total: number | undefined) =>
	h.span
		.attrs({
			class: "hidden sm:block",
			// Only a partial count has more to load.
			...(total !== undefined && total > value
				? trigger("Loaded so far; more load as you scroll", "agent-sessions-count")
				: {}),
		})
		.children(
			ToolbarCount(h).children(
				total !== undefined && total > value
					? `${formatNumber(value)} of ${formatNumber(total)} sessions`
					: countLabel(value, "session"),
			),
		)

type ToolbarState = Readonly<{
	sessionCount: number | undefined
	totalCount: number | undefined
	isWaiting: boolean
	isFailed: boolean
}>

const Toolbar = (h: H, model: ListModel, search: ListProps["search"], state: ToolbarState) =>
	// The sticky area pads the page edge, so the toolbar adds no gap under itself.
	ListToolbar(h, {
		className: "pb-0",
		leading: SearchInput(h, {
			id: "agent-sessions-search",
			size: "sm",
			className: "w-full max-w-sm",
			placeholder: "Session or trace ID…",
			value: model.searchInput,
			onInput: (value) => Msg.ChangedSearchInput({ value }),
			onClear: Msg.ChangedSearchInput({ value: "" }),
		}),
		trailing: [
			h.div
				.attrs({
					"aria-busy": state.isWaiting ? "true" : undefined,
					class: cn("flex flex-wrap items-center gap-4", refreshingClass(state.isWaiting)),
				})
				.children(
					state.sessionCount !== undefined && Count(h, state.sessionCount, state.totalCount),
					Label(h, { className: "cursor-pointer text-xs sm:text-xs" })
						.attrs(
							trigger("Only sessions with a failed turn, tool call or span", ERRORS_LABEL_ID),
						)
						.children(
							...SwitchControl(h, {
								id: "agent-sessions-errors-switch",
								inputId: "agent-sessions-errors-input",
								isChecked: search.hasErrors === true,
								labelledBy: ERRORS_LABEL_ID,
								className:
									"[--thumb-size:--spacing(3.5)] data-checked:bg-severity-error sm:[--thumb-size:--spacing(3.5)]",
								onToggle: Msg.ToggledErrorsOnly(),
							}),
							"With errors",
						),
					// The failure card's Try again is the one retry while the list is failed.
					!state.isFailed &&
						RefreshButton(h, {
							onRefresh: Msg.ClickedReload(),
							isPending: model.isReloading,
							label: "Reload",
						}),
				),
		],
	})

const failureOf = (result: SessionsResult) =>
	AsyncResult.isFailure(result) ? Option.getOrUndefined(AsyncResult.error(result)) : undefined

const ListArea = (h: H, model: ListModel, props: ListProps, reads: ListReads, nowMs: number) =>
	matchRead(reads.list, {
		onEmpty: () => ListSkeleton(h),
		onFailure: (failure) =>
			ErrorState(h, { failure, title: "Couldn't load agent sessions", onRetry: Msg.ClickedReload() }),
		onData: () => {
			const rows = displayedRows(reads)
			const search = effectiveSearch(props.search, props.context.hasLlmEvals === true)
			if (rows.length === 0)
				return h.div.class("contents").children(
					SignalEmptyState(h, {
						signal: "traces",
						presence: presenceState(reads.presence),
						nowMs,
						timeZone: props.context.timeZone,
						noun: "agent sessions",
						purpose: "Replay each AI agent conversation, with its LLM and tool calls in order.",
						guideDocs: "agentSessions",
						setupDocs: "agentSessions",
						isFiltered: hasFilters(search),
						onClearFilters: Msg.ClickedClearFilters(),
					}),
				)
			return SessionsTable(h, {
				rows,
				sort: sortOf(search),
				context: { nowMs, timeZone: props.context.timeZone, detect: detectOf(reads) },
				hasMore: hasNextPage(reads.list),
				isLoadingMore: isLoadingMore(reads.list),
				isCapped: rows.length >= MAX_RETAINED_SESSIONS,
				window: model.listWindow,
				endKey: listEndKey(reads.list),
				onSort: (key) => Msg.ClickedSort({ key }),
				onPainted: Msg.PaintedTable(),
				onRowClick: (url) => Msg.ClickedSessionRow({ url }),
				onWindow: (window) => Msg.ChangedListWindow({ window }),
				onReachEnd: Msg.ReachedListEnd(),
			})
		},
	})

/** The page's view for its Model, props and reads: the probe and the page share it. */
export const ListView = (h: H, model: ListModel, props: ListProps, reads: ListReads) => {
	const hasEvals = props.context.hasLlmEvals === true
	const search = effectiveSearch(props.search, hasEvals)
	const window = valueOf(reads.window)
	const nowMs = window?.nowMs ?? 0
	const tabSessions = valueOf(reads.tabTotals)?.allSessions
	const isListed = AsyncResult.isSuccess(reads.list)
	return h.div.class("contents").children(
		DashboardPage(
			h,
			{
				title: "Agent sessions",
				description: "Conversations your AI agents ran, with their model calls, tools and cost.",
				filters: h.div.class("contents").children(
					FiltersRail(
						h,
						{
							search,
							hasEvals,
							sections: model.filterSections,
							rangeDrafts: model.rangeDrafts,
							histogramHover: model.histogramHover,
							histogramDrag: model.histogramDrag,
							detect: detectOf(reads),
							distributions: valueOf(reads.distributions),
							evaluators: valueOf(reads.evaluators) ?? [],
						},
						reads.facets,
						failureOf(reads.list),
					),
				),
				tabs: AgentSessionsTabs(h, {
					active: "sessions",
					hasEvals,
					counts: { sessions: tabSessions, tools: valueOf(reads.tabBreakdowns)?.tools.length },
				}),
				sticky: Toolbar(h, model, search, {
					sessionCount: isListed ? displayedRows(reads).length : undefined,
					totalCount: tabSessions,
					isWaiting: reads.list.waiting || AsyncResult.isInitial(reads.list),
					isFailed: AsyncResult.isFailure(reads.list),
				}),
				scrollClassName: "pt-0",
				rails: railSheetsOf(props, Msg.ClosedRailSheet()),
			},
			[ListArea(h, model, props, reads, nowMs)],
		),
	)
}
