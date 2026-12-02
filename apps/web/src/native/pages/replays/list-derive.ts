// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the `/replays` list draws from its reads: the rows it keeps, paging and the toolbar counts. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	sessionListItems,
	type SessionListItem,
	type SessionRow,
} from "../../../page/replays/kit/session-row"
import type { ReplaysFacets, ReplaysPage } from "../../../page/replays/list/model"
import type { ResolvedReplaysWindow } from "../../queries/replays-list"
import { collapsesLowSignal, MAX_RETAINED_REPLAYS, type Search, selectedTags } from "./list-search"

export type ListResult = AsyncResult.AsyncResult<
	Readonly<{
		items: ReadonlyArray<SessionRow>
		pages: ReadonlyArray<ReplaysPage>
		more:
			| Readonly<{ _tag: "End" | "Available" | "Loading" }>
			| Readonly<{ _tag: "Failed"; error: LoadFailure }>
	}>,
	LoadFailure
>

/** What the list reads, by query name. */
export type ReplaysListQueries = Readonly<{
	window: AsyncResult.AsyncResult<ResolvedReplaysWindow>
	list: ListResult
	facets: AsyncResult.AsyncResult<ReplaysFacets, LoadFailure>
	presence: AsyncResult.AsyncResult<SignalPresences, LoadFailure>
}>

/** Pages in a row that add no visible session before auto-loading hands over to Load more. */
export const STALLED_PAGE_LIMIT = 2

/** Every loaded session, capped. */
export const rowsOf = (list: ListResult): ReadonlyArray<SessionRow> =>
	AsyncResult.isSuccess(list) ? Arr.take(list.value.items, MAX_RETAINED_REPLAYS) : []

export const isCapped = (list: ListResult): boolean => rowsOf(list).length >= MAX_RETAINED_REPLAYS

/** A next page is there to load (or loading, or failed and waiting for its retry). */
export const hasMoreOf = (list: ListResult): boolean =>
	AsyncResult.isSuccess(list) && list.value.more._tag !== "End" && !isCapped(list)

export const isFetchingMore = (list: ListResult): boolean =>
	AsyncResult.isSuccess(list) && list.value.more._tag === "Loading"

export const isMoreFailed = (list: ListResult): boolean =>
	AsyncResult.isSuccess(list) && list.value.more._tag === "Failed"

export const nowMsOf = (queries: ReplaysListQueries): number =>
	AsyncResult.isSuccess(queries.window) ? queries.window.value.nowMs : 0

export const facetsOf = (queries: ReplaysListQueries): ReplaysFacets | undefined =>
	AsyncResult.isSuccess(queries.facets) ? queries.facets.value : undefined

export const itemsOf = (
	search: Search,
	list: ListResult,
	expanded: ReadonlyArray<string>,
	nowMs: number,
): ReadonlyArray<SessionListItem> =>
	sessionListItems(rowsOf(list), { collapse: collapsesLowSignal(search), expanded, nowMs })

/** The latest loaded pages, in a row, none of whose sessions shows as its own row (all folded). */
export const stalledPages = (list: ListResult, items: ReadonlyArray<SessionListItem>): number => {
	if (!AsyncResult.isSuccess(list)) return 0
	const shown = new Set(
		Arr.flatMap(items, (item) => (item.kind === "session" ? [item.session.sessionId] : [])),
	)
	// The first page is never counted: it is what the list opened with.
	return Arr.takeWhile(
		Arr.reverse(Arr.drop(list.value.pages, 1)),
		(page) => !Arr.some(page.rows, (row) => shown.has(row.sessionId)),
	).length
}

/** The list-end watcher's remount key: it re-observes when the paging state changes. */
export const listEndKey = (list: ListResult): string =>
	AsyncResult.isSuccess(list)
		? Arr.join(
				[String(list.value.pages.length), list.value.more._tag, list.waiting ? "waiting" : "settled"],
				"|",
			)
		: "waiting"

/** "engaged" chip count: the list itself once engaged is selected, else the tag facet. */
export const engagedCount = (search: Search, facets: ReplaysFacets | undefined): number | undefined => {
	if (selectedTags(search).includes("engaged")) return facets?.totalSessions
	if (facets === undefined) return undefined
	return Option.match(
		Arr.findFirst(facets.tags, (tag) => tag.name === "engaged"),
		{ onNone: () => 0, onSome: (tag) => tag.count },
	)
}
