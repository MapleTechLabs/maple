// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The `/replays` list's reads: the window, its sessions a page at a time and the rail's facets. The
 * first page and the facets go through `ReadCache` under the Foldkit page's keys, so link intent warms them.
 */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getReplaysFacets, listReplays } from "@maple/web-data/warehouse/replays"
import { Array as Arr, Clock, Effect, Option, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { SessionRow } from "../pages/replays/session-row"
import { ReplaysSearch } from "../../route/search"
import { filterInputs, MAX_RETAINED_REPLAYS, PAGE_SIZE } from "../pages/replays/list-search"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** One `listReplays` page. */
export const ReplaysPage = Schema.Struct({
	rows: Schema.Array(SessionRow),
	hasMore: Schema.Boolean,
	nextCursor: Schema.NullOr(Schema.String),
})
export type ReplaysPage = typeof ReplaysPage.Type

const FacetItem = Schema.Struct({ name: Schema.String, count: Schema.Number })

/** `getReplaysFacets`: option counts, header totals and the session-length distribution. */
export const ReplaysFacets = Schema.Struct({
	services: Schema.Array(FacetItem),
	browsers: Schema.Array(FacetItem),
	countries: Schema.Array(FacetItem),
	devices: Schema.Array(FacetItem),
	groups: Schema.Array(FacetItem),
	pages: Schema.Array(FacetItem),
	tags: Schema.Array(FacetItem),
	errorCount: Schema.Number,
	totalSessions: Schema.Number,
	liveSessions: Schema.Number,
	durationBuckets: Schema.Array(FacetItem),
	durationP50: Schema.Number,
	durationP95: Schema.Number,
})
export type ReplaysFacets = typeof ReplaysFacets.Type

/** Every list read; Try again and Reload invalidate it. */
export const ReplaysTag = Query.Tag("replays")

/** The window the URL's range names, and the clock it was read at. */
export const ResolvedReplaysWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type ResolvedReplaysWindow = typeof ResolvedReplaysWindow.Type

/** A clock read: a new range, zone or Reload reads it again. Reload (`refreshVersion` > 0) reads up to now. */
export class ResolveReplaysWindow extends Query.Service<ResolveReplaysWindow>()(
	"maple/ResolveReplaysWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: ResolvedReplaysWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

export const ReplaysListArgs = Schema.Struct({
	orgId: Schema.String,
	search: ReplaysSearch,
	window: TimeWindow,
})
export type ReplaysListArgs = typeof ReplaysListArgs.Type

const toPage = (response: Effect.Success<ReturnType<typeof listReplays>>): ReplaysPage => ({
	rows: response.data,
	hasMore: response.hasMore,
	nextCursor: response.nextCursor,
})

const pageOf = (args: ReplaysListArgs, cursor: string | undefined) =>
	warehouseRead(
		Effect.map(
			listReplays({ data: { ...filterInputs(args.search, args.window), limit: PAGE_SIZE, cursor } }),
			toPage,
		),
	)

export const firstPageRead = cachedRead({
	operation: "listReplays",
	idleTtlMs: IdleTtl.listReplays,
	schema: ReplaysPage,
	orgId: (args: ReplaysListArgs) => args.orgId,
	input: (args: ReplaysListArgs) => ({
		data: { ...filterInputs(args.search, args.window), limit: PAGE_SIZE },
	}),
	load: (args: ReplaysListArgs) => pageOf(args, undefined),
})

/**
 * The cursor after `lastPage`: none at the end, at the rows the list keeps, or when the server
 * repeats an earlier cursor (paging would loop).
 */
export const nextReplaysCursor = (
	lastPage: ReplaysPage,
	allPages: ReadonlyArray<ReplaysPage>,
): Option.Option<string> => {
	const rows = Arr.reduce(allPages, 0, (sum, page) => sum + page.rows.length)
	const cursor = lastPage.nextCursor
	if (!lastPage.hasMore || cursor === null || rows >= MAX_RETAINED_REPLAYS) return Option.none()
	const earlier = Arr.dropRight(allPages, 1)
	return Arr.some(earlier, (page) => page.nextCursor === cursor) ? Option.none() : Option.some(cursor)
}

/** The sessions, newest first, `PAGE_SIZE` at a time on the server's cursor. */
export class ListReplays extends Query.InfiniteService<ListReplays>()("maple/ListReplays", {
	args: ReplaysListArgs,
	page: ReplaysPage,
	items: (page: ReplaysPage) => page.rows,
	key: (row) => row.sessionId,
	cursor: Schema.String,
	next: nextReplaysCursor,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ReplaysTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			firstPageRead.fetcher,
			(first) => (args: ReplaysListArgs, cursor: Option.Option<string>) =>
				Option.match(cursor, {
					onNone: () => first(args),
					onSome: (next) => pageOf(args, next),
				}),
		),
	)
}

export const facetsRead = cachedRead({
	operation: "getReplaysFacets",
	idleTtlMs: IdleTtl.replaysFacets,
	schema: ReplaysFacets,
	orgId: (args: ReplaysListArgs) => args.orgId,
	input: (args: ReplaysListArgs) => ({ data: filterInputs(args.search, args.window) }),
	load: (args: ReplaysListArgs) =>
		warehouseRead(getReplaysFacets({ data: filterInputs(args.search, args.window) })),
})

/** The rail's option counts, the header totals and the session-length distribution. */
export class GetReplaysFacets extends Query.Service<GetReplaysFacets>()("maple/GetReplaysFacets", {
	args: ReplaysListArgs,
	success: ReplaysFacets,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ReplaysTag],
}) {
	static readonly layer = this.toLayer(facetsRead.fetcher)
}
