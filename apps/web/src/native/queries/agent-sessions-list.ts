// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The `/agent-sessions` list's reads: its week, the sessions a page at a time, the rows' details, the
 * rail's distributions and the model catalog's answers. The first page, details and distributions go
 * through `ReadCache` under the Foldkit page's keys, so link intent warms them.
 */
import { Query } from "@effect/ui"
import { AiSessionDetailsItem, DetectAiModelsRequest } from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getAiSessionDetails,
	getAiSessionsDistributions,
	listAiSessions,
} from "@maple/web-data/warehouse/ai-sessions"
import { Array as Arr, Clock, Effect, Option, Order, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { DetectedModel } from "../../page/agent-sessions/kit/detected-models"
import {
	countedFilters,
	filterInputs,
	PAGE_SIZE,
	presentInputs,
	rankedOf,
} from "../../page/agent-sessions/list/derive"
import { Distributions, SessionsPage } from "../../page/agent-sessions/list/model"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { AgentSessionsSearch } from "../../route/search"
import { AgentSessionsTag } from "./agent-evals"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** The list's window: no picker, the last week. */
export const AGENT_SESSIONS_WINDOW = "7d"

export const ListWindow = Schema.Struct({ window: TimeWindow, tabWindow: TimeWindow, nowMs: Schema.Number })
export type ListWindow = typeof ListWindow.Type

/** The list's own week (unsnapped) and the tab counts' (the Tools tab's snapped default); Reload reads again. */
export class ResolveAgentSessionsWindow extends Query.Service<ResolveAgentSessionsWindow>()(
	"maple/ResolveAgentSessionsWindow",
	{
		args: { timeZone: Schema.String, refreshVersion: Schema.Number },
		success: ListWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ timeZone }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow({ preset: AGENT_SESSIONS_WINDOW, snap: false, timeZone }, nowMs),
			tabWindow: resolveWindow({ preset: AGENT_SESSIONS_WINDOW, snap: true, timeZone }, nowMs),
			nowMs,
		})),
	)
}

export const SessionsListArgs = Schema.Struct({
	orgId: Schema.String,
	search: AgentSessionsSearch,
	window: TimeWindow,
})
export type SessionsListArgs = typeof SessionsListArgs.Type

const pageOf = ({ search, window }: SessionsListArgs, offset: number) =>
	warehouseRead(
		Effect.map(
			listAiSessions({
				data: { ...presentInputs(filterInputs(search, window)), limit: PAGE_SIZE, offset },
			}),
			(response) => ({ data: response.data, ranked: rankedOf(response) }),
		),
	)

export const firstSessionsPageRead = cachedRead({
	operation: "listAiSessions",
	idleTtlMs: IdleTtl.agentSessions,
	schema: SessionsPage,
	orgId: (args: SessionsListArgs) => args.orgId,
	input: ({ search, window }: SessionsListArgs) => ({
		data: { ...filterInputs(search, window), limit: PAGE_SIZE, offset: 0 },
	}),
	load: (args: SessionsListArgs) => pageOf(args, 0),
})

/** The next offset: what the server ranked so far; none once a page ranked short. */
export const nextSessionsOffset = (
	lastPage: SessionsPage,
	allPages: ReadonlyArray<SessionsPage>,
): Option.Option<number> =>
	lastPage.ranked === PAGE_SIZE
		? Option.some(Arr.reduce(allPages, 0, (sum, page) => sum + page.ranked))
		: Option.none()

/** The window's sessions, `PAGE_SIZE` at a time on the server's ranked offset. */
export class ListAiSessions extends Query.InfiniteService<ListAiSessions>()("maple/ListAiSessions", {
	args: SessionsListArgs,
	page: SessionsPage,
	items: (page: SessionsPage) => page.data,
	key: (row) => row.sessionId,
	cursor: Schema.Number,
	next: nextSessionsOffset,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			firstSessionsPageRead.fetcher,
			(first) => (args: SessionsListArgs, offset: Option.Option<number>) =>
				Option.match(offset, { onNone: () => first(args), onSome: (at) => pageOf(args, at) }),
		),
	)
}

const DetailRow = Schema.Struct({
	sessionId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})

export const DetailsArgs = Schema.Struct({
	orgId: Schema.String,
	search: AgentSessionsSearch,
	window: TimeWindow,
	/** The painted rows, one chunk per list page. */
	pages: Schema.Array(Schema.Array(DetailRow)),
})
export type DetailsArgs = typeof DetailsArgs.Type

const ChunkArgs = Schema.Struct({
	orgId: Schema.String,
	search: AgentSessionsSearch,
	window: TimeWindow,
	rows: Schema.Array(DetailRow),
})
type ChunkArgs = typeof ChunkArgs.Type

const Details = Schema.Array(AiSessionDetailsItem)

/** One page's details, over the page's own extent (fixed-width literals, so string order is time order). */
const chunkInput = ({ search, window, rows }: ChunkArgs) => ({
	startTime: Arr.reduce(rows, rows[0]?.startTime ?? "", (min, row) =>
		Order.min(Order.String)(min, row.startTime),
	),
	endTime: Arr.reduce(rows, rows[0]?.endTime ?? "", (max, row) =>
		Order.max(Order.String)(max, row.endTime),
	),
	sessionIds: Arr.map(rows, (row) => row.sessionId),
	...countedFilters(filterInputs(search, window)),
})

export const detailsChunkRead = cachedRead({
	operation: "getAiSessionDetails",
	idleTtlMs: IdleTtl.agentSessions,
	schema: Details,
	orgId: (args: ChunkArgs) => args.orgId,
	input: (args: ChunkArgs) => ({ data: chunkInput(args) }),
	load: (args: ChunkArgs) =>
		warehouseRead(
			Effect.map(getAiSessionDetails({ data: chunkInput(args) }), (response) => response.data),
		),
})

/** The painted rows' details, a page at a time; a page that failed is left without them. */
export class GetAiSessionDetails extends Query.Service<GetAiSessionDetails>()("maple/GetAiSessionDetails", {
	args: DetailsArgs,
	success: Details,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			detailsChunkRead.fetcher,
			(chunk) =>
				({ pages, ...args }: DetailsArgs) =>
					Effect.map(
						Effect.forEach(
							pages,
							(rows) =>
								chunk({ ...args, rows }).pipe(
									Effect.orElseSucceed((): ReadonlyArray<AiSessionDetailsItem> => []),
								),
							{ concurrency: "unbounded" },
						),
						Arr.flatten,
					),
		),
	)
}

export const DistributionsArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type DistributionsArgs = typeof DistributionsArgs.Type

export const distributionsRead = cachedRead({
	operation: "getAiSessionsDistributions",
	idleTtlMs: IdleTtl.agentSessions,
	schema: Distributions,
	orgId: (args: DistributionsArgs) => args.orgId,
	input: ({ startTime, endTime }: DistributionsArgs) => ({ data: { startTime, endTime } }),
	load: ({ startTime, endTime }: DistributionsArgs) =>
		warehouseRead(getAiSessionsDistributions({ data: { startTime, endTime } })),
})

/** How the window's sessions spread over each range filter's measure. */
export class GetAiSessionsDistributions extends Query.Service<GetAiSessionsDistributions>()(
	"maple/GetAiSessionsDistributions",
	{
		args: DistributionsArgs,
		success: Distributions,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AgentSessionsTag],
	},
) {
	static readonly layer = this.toLayer(distributionsRead.fetcher)
}

const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/** The catalog's answer for one model set (`detectionKey`); a failure leaves the models unresolved. */
export class DetectAgentModels extends Query.Service<DetectAgentModels>()("maple/DetectAgentModels", {
	args: { key: Schema.String },
	success: Schema.Array(DetectedModel),
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ key }: { readonly key: string }) => detectWith(client, key)
		}),
	)
}

const detectWith = (client: MapleInternalApiClient["Service"], key: string) => {
	const models = Option.getOrElse(decodeModels(key), () => [])
	return models.length === 0
		? Effect.succeed([])
		: client.aiModelsInternal.detectMany({ payload: new DetectAiModelsRequest({ models }) }).pipe(
				Effect.map(
					Arr.map((entry): DetectedModel => ({
						model: entry.model,
						displayName: entry.displayName,
						vendorSlug: entry.vendorSlug,
						vendorName: entry.vendorName,
						brandColor: entry.brandColor,
						family: entry.family,
					})),
				),
				Effect.orElseSucceed((): ReadonlyArray<DetectedModel> => []),
			)
}
