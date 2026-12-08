// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The web analytics page on fixture data, for its tests and lab entry: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Effect, Layer, Schema, Stream } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext, type MediaFlags } from "../../context"
import { Outbox } from "../../outbox"
import {
	type AnalyticsSlot,
	type AnalyticsWindow,
	GetAnalyticsAiCrawlers,
	GetAnalyticsAiReferrals,
	GetAnalyticsBreakdowns,
	GetAnalyticsLive,
	GetAnalyticsMix,
	GetAnalyticsPageviews,
	GetAnalyticsPreviousAiReferrals,
	GetAnalyticsPreviousPageviews,
	GetAnalyticsPreviousSummary,
	GetAnalyticsSummary,
	GetAnalyticsTimeseries,
	GetSearchConsoleOverview,
	GetSearchConsoleStatus,
	GetSearchConsoleTimeseries,
	ListAnalyticsEvents,
	ListAnalyticsPages,
	ListAnalyticsTraceSamples,
	ListSearchConsoleLanding,
	ListSearchConsoleQueries,
	ResolveAnalyticsWindow,
} from "../../queries/analytics"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import { ReadSignalPresence } from "../../queries/users"
import { FIXTURE_NOW, FIXTURE_WINDOW } from "./fixture-data"
import { RefetchAnalytics, RefreshAnalytics } from "./messages"
import type { Search } from "./reads"

/** Each slot's answer as the API sent it (left raw, decoded by the read's schema), or `Effect.never`. */
export type AnalyticsAnswers = Readonly<{
	answer: (
		slot: AnalyticsSlot,
		args: Readonly<Record<string, unknown>>,
	) => Effect.Effect<unknown, LoadFailure>
	presence: Effect.Effect<SignalPresences, LoadFailure>
	/** The window every read is for; the fixture week by default. */
	window?: AnalyticsWindow | undefined
}>
type Answers = AnalyticsAnswers

/** A raw answer decoded with `schema`; a fixture that does not decode is a broken test. */
const decoded =
	<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
	(raw: Effect.Effect<unknown, LoadFailure>): Effect.Effect<S["Type"], LoadFailure> =>
		// oxlint-disable-next-line maple/no-effect-or-die -- a fixture that does not decode is a broken test, not a page state
		Effect.flatMap(raw, (value) => Effect.orDie(Schema.decodeUnknownEffect(schema)(value)))

/** The reads, the window (always the fixture week) and the refreshes. */
const data = ({ answer, presence, window }: Answers) =>
	Layer.mergeAll(
		ResolveAnalyticsWindow.toLayer(() =>
			Effect.succeed(window ?? { ...FIXTURE_WINDOW, nowMs: FIXTURE_NOW }),
		),
		ReadSignalPresence.toLayer(() => presence),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.make({})),
		GetAnalyticsBreakdowns.toLayer((args) =>
			decoded(GetAnalyticsBreakdowns.success)(answer("breakdowns", args)),
		),
		ListAnalyticsEvents.toLayer((args) => decoded(ListAnalyticsEvents.success)(answer("events", args))),
		GetAnalyticsLive.toLayer((args) => decoded(GetAnalyticsLive.success)(answer("live", args))),
		GetAnalyticsSummary.toLayer((args) => decoded(GetAnalyticsSummary.success)(answer("summary", args))),
		GetAnalyticsMix.toLayer((args) => decoded(GetAnalyticsMix.success)(answer("mix", args))),
		GetAnalyticsPreviousSummary.toLayer((args) =>
			decoded(GetAnalyticsPreviousSummary.success)(answer("previousSummary", args)),
		),
		GetAnalyticsTimeseries.toLayer((args) =>
			decoded(GetAnalyticsTimeseries.success)(answer("timeseries", args)),
		),
		GetAnalyticsPageviews.toLayer((args) =>
			decoded(GetAnalyticsPageviews.success)(answer("pageviews", args)),
		),
		GetAnalyticsPreviousPageviews.toLayer((args) =>
			decoded(GetAnalyticsPreviousPageviews.success)(answer("previousPageviews", args)),
		),
		ListAnalyticsPages.toLayer((args) => decoded(ListAnalyticsPages.success)(answer("pages", args))),
		GetAnalyticsAiReferrals.toLayer((args) =>
			decoded(GetAnalyticsAiReferrals.success)(answer("aiReferrals", args)),
		),
		GetAnalyticsPreviousAiReferrals.toLayer((args) =>
			decoded(GetAnalyticsPreviousAiReferrals.success)(answer("previousAiReferrals", args)),
		),
		GetAnalyticsAiCrawlers.toLayer((args) =>
			decoded(GetAnalyticsAiCrawlers.success)(answer("aiCrawlers", args)),
		),
		ListAnalyticsTraceSamples.toLayer((args) =>
			decoded(ListAnalyticsTraceSamples.success)(answer("traceSamples", args)),
		),
		GetSearchConsoleStatus.toLayer((args) =>
			decoded(GetSearchConsoleStatus.success)(answer("searchStatus", args)),
		),
		GetSearchConsoleOverview.toLayer((args) =>
			decoded(GetSearchConsoleOverview.success)(answer("searchOverview", args)),
		),
		GetSearchConsoleTimeseries.toLayer((args) =>
			decoded(GetSearchConsoleTimeseries.success)(answer("searchTimeseries", args)),
		),
		ListSearchConsoleQueries.toLayer((args) =>
			decoded(ListSearchConsoleQueries.success)(answer("searchQueries", args)),
		),
		ListSearchConsoleLanding.toLayer((args) =>
			decoded(ListSearchConsoleLanding.success)(answer("searchLanding", args)),
		),
		RefreshAnalytics.toLayer(() => Effect.void),
		RefetchAnalytics.toLayer(() => Effect.void),
	)

/** Every app request dropped: no root to answer them. */
const silent = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	CloseRailSheet.toLayer(() => Effect.void),
	Outbox.silent,
)

/** Every service the page needs, app requests dropped. */
export const analyticsFixtureLayer = (answers: Answers) => Layer.mergeAll(data(answers), silent)

/** The reads with the real app requests, for the shell lab's island. */
export const analyticsIslandLayers = (answers: Answers) => [data(answers), ...appRequestsLayer] as const

/** The page's props in an org, at `search`, on a desktop unless `media` says otherwise. */
export const analyticsFixtureProps = (orgId: string, search: Search, media: MediaFlags = DESKTOP_MEDIA) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media,
})
