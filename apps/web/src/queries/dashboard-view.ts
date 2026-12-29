/**
 * The dashboard view's reads: the live board (with the bounded wait), its HTTP snapshot while live
 * sync is down, the org's tags, a query variable's options, the board's share links and its history.
 */
import { DashboardDocument, DashboardId, DashboardVersionId } from "@maple/domain/http"
import { DashboardVariableSchema } from "@maple/widgets/dashboard"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Command, Query } from "effect/ui"
import { Array as Arr, Clock, Duration, Effect, Option, Schema, Stream } from "effect"
import { rowToDocument } from "../data/collections/dashboards"
import { documentStream } from "../data/collections/document-stream"
import type { OrgCollections } from "../data/collections/org-collections"
import { liveQueryStream } from "../data/live-query"
import { COLLECTION_LOAD_TIMEOUT_MS } from "../pages/dashboards/model/kit/live-sync"
import { fetchVariableOptions } from "../pages/dashboards/model/kit/variables"
import { toWidgetFailure, WidgetFailure } from "../pages/dashboards/model/kit/widget-data"
import { documentOf } from "../pages/dashboards/view/lib/command-history"
import { VersionRow } from "../pages/dashboards/view/lib/history"
import { ShareRow } from "../pages/dashboards/view/lib/share"
import { MapleApiV2Client } from "../platform/api-clients"
import { orgLiveQuery, untilAnswered } from "./live"

/** The board's row: the document, no row (`Missing`), or nothing within the bounded wait. */
export const LiveBoard = Schema.Union([
	Schema.TaggedStruct("Document", { document: DashboardDocument }),
	Schema.TaggedStruct("Missing", {}),
	Schema.TaggedStruct("Unavailable", {}),
])
export type LiveBoard = typeof LiveBoard.Type

const UNAVAILABLE: LiveBoard = { _tag: "Unavailable" }

/**
 * One board from the `dashboards` shape. `Unavailable` once the bounded wait passes with no answer;
 * the first answer wins from then on. `attempt` keys a fresh wait (Sync again).
 */
export class LiveDashboardBoard extends Query.StreamService<LiveDashboardBoard>()(
	"maple/LiveDashboardBoard",
	{
		args: { orgId: Schema.String, dashboardId: Schema.String, attempt: Schema.Number },
		success: LiveBoard,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<OrgCollections>(),
			(context) =>
				({ orgId, dashboardId }: { readonly orgId: string; readonly dashboardId: string }) =>
					untilAnswered(
						documentStream(orgId, dashboardId, (found) =>
							Option.match(found, {
								onNone: (): LiveBoard => ({ _tag: "Missing" }),
								onSome: (document): LiveBoard => ({ _tag: "Document", document }),
							}),
						).pipe(Stream.provideContext(context)),
						Stream.fromEffect(
							Effect.as(Effect.sleep(Duration.millis(COLLECTION_LOAD_TIMEOUT_MS)), UNAVAILABLE),
						),
					),
		),
	)
}

/** Every tag on the org's boards, sorted: the tag editor's suggestions. */
export class LiveOrgDashboardTags extends Query.StreamService<LiveOrgDashboardTags>()(
	"maple/LiveOrgDashboardTags",
	{ args: { orgId: Schema.String }, success: Schema.Array(Schema.String) },
) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			liveQueryStream(
				(q) => q.from({ d: set.dashboards }),
				(rows) =>
					Array.from(
						new Set(
							Arr.flatMap(rows, (row) =>
								Option.match(rowToDocument(row), {
									onNone: () => [],
									onSome: (document) => document.tags ?? [],
								}),
							),
						),
					).sort(),
			),
		),
	)
}

const decodeDashboardId = Schema.decodeUnknownEffect(DashboardId)
const FALLBACK_TIMEOUT = "10 seconds"

/**
 * The board over plain HTTP: raced with the live one on entry, and its stand-in while sync is down;
 * `attempt` reads it again. Not kept once unwatched, so a return never opens on an old answer.
 */
export class DashboardBoardSnapshot extends Query.Service<DashboardBoardSnapshot>()(
	"maple/DashboardBoardSnapshot",
	{
		args: { dashboardId: Schema.String, attempt: Schema.Number },
		success: DashboardDocument,
		error: LoadFailure,
		staleTime: "Infinity",
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ dashboardId }) =>
					Effect.gen(function* () {
						const id = yield* decodeDashboardId(dashboardId)
						const dashboard = yield* client.dashboards.retrieve({ params: { id } })
						return yield* documentOf(dashboard)
					}).pipe(
						// A hung read gives up too, so the board lands on its error state.
						Effect.timeout(FALLBACK_TIMEOUT),
						Effect.mapError(toLoadFailure),
						Effect.withSpan("dashboard.board.fetchFallback"),
					),
		),
	)
}

const VariableWindow = Schema.Struct({ startTime: Schema.String, endTime: Schema.String })

/** A query variable's options over the board's window. */
export class ReadVariableOptions extends Query.Service<ReadVariableOptions>()("maple/ReadVariableOptions", {
	args: { key: Schema.String, variable: DashboardVariableSchema, window: VariableWindow },
	success: Schema.Array(Schema.String),
	error: WidgetFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<WarehouseServices>(),
			(context) =>
				({ variable, window }) =>
					fetchVariableOptions(variable, window).pipe(
						Effect.mapError(toWidgetFailure),
						Effect.provideContext(context),
					),
		),
	)
}

/** The board's share links; a share write reads them again, and so does a later visit. */
export class ReadDashboardShares extends Query.Service<ReadDashboardShares>()("maple/ReadDashboardShares", {
	args: { dashboardId: Schema.String },
	success: Schema.Array(ShareRow),
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ dashboardId }) =>
					Effect.gen(function* () {
						const id = yield* decodeDashboardId(dashboardId)
						// The client's own limit ends at the headers; a share write waits for the whole list.
						const shares = yield* client.dashboards
							.listShares({ params: { id } })
							.pipe(Effect.timeout("60 seconds"))
						// A session always reads the token; a share without one cannot be linked to.
						return Arr.flatMap(shares, (share) =>
							share.token === undefined
								? []
								: [
										{
											widgetId: share.widgetId ?? null,
											mode: share.mode,
											token: share.token,
											...Option.match(Option.fromUndefinedOr(share.expiresAt), {
												onNone: () => undefined,
												onSome: (expiresAt) => ({ expiresAt }),
											}),
										},
									],
						)
					}).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** A board's versions, and when the list was read: a row saved after page load never reads as future. */
export const VersionList = Schema.Struct({
	rows: Schema.Array(VersionRow),
	/** Older versions exist past the page read. */
	hasMore: Schema.Boolean,
	listedAtMs: Schema.Number,
})
export type VersionList = typeof VersionList.Type

/** The board's versions, newest first. Not kept once unwatched, so the panel opens on a new read. */
export class ReadDashboardVersions extends Query.Service<ReadDashboardVersions>()(
	"maple/ReadDashboardVersions",
	{
		args: { dashboardId: Schema.String },
		success: VersionList,
		error: LoadFailure,
		staleTime: "Infinity",
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ dashboardId }) =>
					Effect.gen(function* () {
						const id = yield* decodeDashboardId(dashboardId)
						const page = yield* client.dashboards.listVersions({
							params: { id },
							query: { limit: 100 },
						})
						const rows = Arr.map(page.data, (version) => ({
							id: version.id,
							versionNumber: version.versionNumber,
							changeKind: version.changeKind,
							changeSummary: version.changeSummary,
							isRestore: version.sourceVersionId !== null,
							createdAt: version.createdAt,
							createdBy: version.createdBy,
						}))
						return { rows, hasMore: page.has_more, listedAtMs: yield* Clock.currentTimeMillis }
					}).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Reads the share links again (Try again). */
export class RefreshDashboardShares extends Command.Service<RefreshDashboardShares>()(
	"dashboard-view/RefreshShares",
	{ invalidates: () => [ReadDashboardShares] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the version list again (Try again, or a panel reopened over a preview). */
export class RefreshDashboardVersions extends Command.Service<RefreshDashboardVersions>()(
	"dashboard-view/RefreshVersions",
	{ invalidates: () => [ReadDashboardVersions] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const decodeVersionId = Schema.decodeUnknownEffect(DashboardVersionId)

/** One version's stored board, for the history preview. */
export class ReadDashboardVersionSnapshot extends Query.Service<ReadDashboardVersionSnapshot>()(
	"maple/ReadDashboardVersionSnapshot",
	{
		args: { dashboardId: Schema.String, versionId: Schema.String },
		success: DashboardDocument,
		error: LoadFailure,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ dashboardId, versionId }) =>
					Effect.gen(function* () {
						const id = yield* decodeDashboardId(dashboardId)
						const version_id = yield* decodeVersionId(versionId)
						const detail = yield* client.dashboards.retrieveVersion({
							params: { id, version_id },
						})
						return yield* documentOf(detail.snapshot)
					}).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}
