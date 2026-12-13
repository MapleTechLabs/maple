// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's reads: live from the `dashboards` shape, and the HTTP snapshot while it is down. */
import type { V2Dashboard } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Query } from "effect/ui"
import { Number as Num, Array as Arr, Duration, Effect, Option, Schema, Stream } from "effect"
import { liveQueryStream } from "../data/live-query"
import { COLLECTION_LOAD_TIMEOUT_MS } from "../pages/dashboards/model/kit/live-sync"
import { documentOf } from "../pages/dashboards/view/lib/command-history"
import { MapleApiV2Client } from "../platform/api-clients"
import { deriveDashboardsList, ListDashboard, toListDashboard } from "../pages/dashboards/list/data"
import { orgLiveQuery } from "./live"

/** The rows, or `Unavailable` when the sync sat loading past the timeout before it delivered any. */
export const LiveDashboards = Schema.Union([
	Schema.TaggedStruct("Rows", { rows: Schema.Array(ListDashboard) }),
	Schema.TaggedStruct("Unavailable", {}),
])
export type LiveDashboards = typeof LiveDashboards.Type

const UNAVAILABLE: LiveDashboards = { _tag: "Unavailable" }

/**
 * `dashboards`, newest-updated first. `Unavailable` once the bounded wait passes with no rows; the
 * first rows win from then on. `attempt` keys a fresh wait (Sync again after the snapshot failed).
 */
export class LiveDashboardRows extends Query.StreamService<LiveDashboardRows>()("maple/LiveDashboardRows", {
	args: { orgId: Schema.String, attempt: Schema.Number },
	success: LiveDashboards,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			orgLiveQuery((set) =>
				liveQueryStream(
					(q) => q.from({ d: set.dashboards }),
					(rows) => deriveDashboardsList(rows),
				),
			),
			(live) =>
				({ orgId }: { readonly orgId: string; readonly attempt: number }) =>
					Stream.merge(
						Stream.map(live({ orgId }), (rows): LiveDashboards => ({ _tag: "Rows", rows })),
						Stream.fromEffect(
							Effect.as(Effect.sleep(Duration.millis(COLLECTION_LOAD_TIMEOUT_MS)), UNAVAILABLE),
						),
					).pipe(
						Stream.mapAccum(
							() => false,
							(hasRows, item): readonly [boolean, ReadonlyArray<LiveDashboards>] =>
								item._tag === "Rows"
									? [true, [item]]
									: hasRows
										? [true, []]
										: [false, [item]],
						),
					),
		),
	)
}

/** The HTTP fallback's page size and ceiling (`LIST_LIMIT_MAX`, 20 pages). */
const FALLBACK_PAGE_SIZE = 100
const FALLBACK_MAX_PAGES = 20
const FALLBACK_TIMEOUT = "10 seconds"

/** The cursor-paginated list, newest-updated first, walked page by page. */
const listPages = (
	client: MapleApiV2Client["Service"],
	cursor: string | null,
	page: number,
	read: ReadonlyArray<V2Dashboard>,
): Effect.Effect<
	ReadonlyArray<V2Dashboard>,
	Effect.Error<ReturnType<MapleApiV2Client["Service"]["dashboards"]["list"]>>
> =>
	Effect.flatMap(
		client.dashboards.list({
			query: cursor === null ? { limit: FALLBACK_PAGE_SIZE } : { limit: FALLBACK_PAGE_SIZE, cursor },
		}),
		(response) => {
			const all = [...read, ...response.data]
			return !response.has_more ||
				response.next_cursor === null ||
				Num.increment(page) >= FALLBACK_MAX_PAGES
				? Effect.succeed(all)
				: listPages(client, response.next_cursor, Num.increment(page), all)
		},
	)

/** The list over plain HTTP while the shape stream is down; `attempt` reads it again after a failure. */
export class DashboardsSnapshot extends Query.Service<DashboardsSnapshot>()("maple/DashboardsSnapshot", {
	args: { orgId: Schema.String, attempt: Schema.Number },
	success: Schema.Array(ListDashboard),
	error: LoadFailure,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () =>
				Effect.gen(function* () {
					const dashboards = yield* listPages(client, null, 0, [])
					const documents = yield* Effect.forEach(dashboards, (dashboard) =>
						Effect.option(documentOf(dashboard)),
					)
					return Arr.flatMap(documents, (document) =>
						Option.toArray(Option.map(document, toListDashboard)),
					)
				}).pipe(
					// A hung snapshot read gives up too, so the list lands on its error state.
					Effect.timeout(FALLBACK_TIMEOUT),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}
