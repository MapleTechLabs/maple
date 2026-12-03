// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The replays pages on fixture data, for their tests and lab entries: no API, no writes. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, type Result } from "effect"
import type { ReplaysFacets, ReplaysPage } from "../../queries/replays-list"
import type { ReplaySearch, ReplaysSearch } from "../../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext, type MediaFlags } from "../../context"
import { Outbox } from "../../outbox"
import { GetReplaysFacets, ListReplays, ResolveReplaysWindow } from "../../queries/replays-list"
import { ReadSignalPresence } from "../../queries/users"
import { FACETS, LIST_NOW, LIST_WINDOW } from "./fixture-data"
import {
	FetchReplayDetail,
	FetchReplayManifest,
	FetchReplayRange,
	FetchReplayTraceSpans,
	FetchReplayTraceSummaries,
	FetchReplayTranscript,
} from "./detail/commands"
import { ReplayDetailMessage as DetailMsg } from "./detail/messages"
import { prepareParsedRange } from "./recording/replay-prepare"
import type { EventRow, Manifest, RangeRows, ReplayDetail, SpanRow, TraceSummary } from "./detail/model"
import { RefreshReplays } from "./list-messages"

export const FIXTURE_FAILURE = toLoadFailure(new Error("The warehouse is down"))

/** What a read answers: a value, a failure, or never (still loading). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ fail: LoadFailure }> | "never"

export const answer = <A>(value: Answer<A>): Effect.Effect<A, LoadFailure> =>
	value === "never" ? Effect.never : "ok" in value ? Effect.succeed(value.ok) : Effect.fail(value.fail)

/** What the list's reads answer: the first page (later pages from `pages`), the facets and presence. */
export type ReplaysListFixture = Readonly<{
	first?: Answer<ReplaysPage> | undefined
	/** Later pages by cursor; a cursor missing here fails. */
	pages?: Readonly<Record<string, ReplaysPage>> | undefined
	facets?: Answer<ReplaysFacets> | undefined
	presence?: "present" | "absent" | "never" | undefined
}>

const presenceOf = (presence: NonNullable<ReplaysListFixture["presence"]>) =>
	presence === "never" ? Effect.never : Effect.succeed({ sessions: { status: presence, lastSeenMs: null } })

const EMPTY_PAGE: ReplaysPage = { rows: [], hasMore: false, nextCursor: null }

const replaysListData = (fixture: ReplaysListFixture) =>
	Layer.mergeAll(
		ResolveReplaysWindow.toLayer(() => Effect.succeed({ window: LIST_WINDOW, nowMs: LIST_NOW })),
		ListReplays.toLayer((_args, cursor) =>
			cursor._tag === "None"
				? answer(fixture.first ?? { ok: EMPTY_PAGE })
				: Effect.fromNullishOr(fixture.pages?.[cursor.value]).pipe(
						Effect.mapError(() => FIXTURE_FAILURE),
					),
		),
		GetReplaysFacets.toLayer(() => answer(fixture.facets ?? { ok: FACETS })),
		ReadSignalPresence.toLayer(() => presenceOf(fixture.presence ?? "present")),
		RefreshReplays.toLayer(() => Effect.void),
	)

const silentAppRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	CloseRailSheet.toLayer(() => Effect.void),
	Outbox.silent,
)

/** Every service the list page needs, app requests dropped. */
export const replaysListFixtureLayer = (fixture: ReplaysListFixture = {}) =>
	Layer.mergeAll(replaysListData(fixture), silentAppRequests)

/** The data with the real app requests, for the shell lab's island. */
export const replaysListIslandLayers = (fixture: ReplaysListFixture = {}) =>
	[replaysListData(fixture), ...appRequestsLayer] as const

export const replaysListFixtureProps = (
	search: typeof ReplaysSearch.Type,
	media: MediaFlags = DESKTOP_MEDIA,
) => ({
	search,
	context: fixtureNativeContext({ orgId: "org_parity", timeZone: "UTC" }),
	media,
})

/** What the detail page's reads answer; a read left out never answers (still loading). */
export type ReplayDetailFixture = Readonly<{
	detail?: Answer<ReplayDetail | null> | undefined
	manifest?: Answer<Manifest> | undefined
	transcript?: Answer<ReadonlyArray<EventRow>> | undefined
	summaries?: Answer<ReadonlyArray<TraceSummary>> | undefined
	/** Every range answers with these rows. */
	range?: Answer<RangeRows> | undefined
	spans?: Answer<ReadonlyArray<SpanRow>> | undefined
}>

const settled = <A>(value: Answer<A> | undefined): Effect.Effect<Result.Result<A, LoadFailure>> =>
	Effect.result(answer(value ?? "never"))

/** The detail page's reads on fixtures, each answering into the page under the key it was asked with. */
export const replayDetailData = (fixture: ReplayDetailFixture) =>
	Layer.mergeAll(
		FetchReplayDetail.toLayer(({ key }) =>
			Effect.map(settled(fixture.detail), (result) => DetailMsg.CompletedFetchDetail({ key, result })),
		),
		FetchReplayManifest.toLayer(({ key }) =>
			Effect.map(settled(fixture.manifest), (result) =>
				DetailMsg.CompletedFetchManifest({ key, result }),
			),
		),
		FetchReplayTranscript.toLayer(({ key }) =>
			Effect.map(settled(fixture.transcript), (result) =>
				DetailMsg.CompletedFetchTranscript({ key, result }),
			),
		),
		FetchReplayTraceSummaries.toLayer(({ key }) =>
			Effect.map(settled(fixture.summaries), (result) =>
				DetailMsg.CompletedFetchTraceSummaries({ key, result }),
			),
		),
		FetchReplayRange.toLayer(({ key, fromChunkSeq, toChunkSeq }) =>
			settled(fixture.range).pipe(
				Effect.flatMap((result) =>
					Effect.result(
						Effect.flatMap(Effect.fromResult(result), (rows) =>
							prepareParsedRange({ fromChunkSeq, toChunkSeq }, rows),
						),
					),
				),
				Effect.map((result) => DetailMsg.CompletedFetchRange({ key, result })),
			),
		),
		FetchReplayTraceSpans.toLayer(({ traceId }) =>
			Effect.map(settled(fixture.spans), (result) =>
				DetailMsg.CompletedFetchSpans({ traceId, result }),
			),
		),
	)

/** The detail data with the real app requests, for the shell lab's island. */
export const replayDetailIslandLayers = (fixture: ReplayDetailFixture) =>
	[replayDetailData(fixture), ...appRequestsLayer] as const

export const replayDetailFixtureProps = (
	sessionId: string,
	search: typeof ReplaySearch.Type = {},
	media: MediaFlags = DESKTOP_MEDIA,
) => ({
	sessionId,
	search,
	context: fixtureNativeContext({ orgId: "org_parity", timeZone: "UTC" }),
	media,
})
