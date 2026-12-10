// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The metrics explorer on fixture data, for its tests and lab entries: no API, no writes. */
import { setupPromptFixture } from "../../kit/setup-prompt-fixtures"
import type { SavedView } from "../../kit/saved-views/model"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Effect, Layer, Result, Stream } from "effect"
import type { MetricsSearch } from "../../route/search"
import { appRequestsLayer, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	GetMetricSparklines,
	GetMetricsSummary,
	ListMetrics,
	type ListMetricsArgs,
	type MetricsCatalog,
	type MetricsSummaryRow,
	ResolveMetricsWindow,
	type SparklineSeries,
	type SparklinesArgs,
} from "../../queries/metrics"
import { ReadSignalPresence } from "../../queries/users"
import {
	CreateSavedView,
	DeleteSavedView,
	FetchSavedViews,
	RenameSavedView,
	SavedViewsMessage,
	SetSavedViewVisibility,
	UpdateSavedViewState,
} from "../../kit/SavedViews"
import { RefreshMetrics } from "./browse-messages"

/** One read's answer for its args; `Effect.never` is a read still out. */
type Answer<Args, A> = (args: Args) => Effect.Effect<A, LoadFailure>

/** The fixture clock and the window a URL without its own range resolves to. */
export const METRICS_NOW = Date.UTC(2026, 9, 1, 12)
export const METRICS_WINDOW = { startTime: "2026-09-30 12:00:00", endTime: "2026-10-01 12:00:00" }

/** The URL's own range when it names one, the fixture day otherwise. */
export const fixtureWindow = ResolveMetricsWindow.toLayer(({ startTime, endTime }) =>
	Effect.succeed({
		window: startTime !== undefined && endTime !== undefined ? { startTime, endTime } : METRICS_WINDOW,
		nowMs: METRICS_NOW,
	}),
)

export type MetricsBrowseAnswers = Readonly<{
	list: Answer<ListMetricsArgs, MetricsCatalog>
	summary: Answer<{ readonly orgId: string }, ReadonlyArray<MetricsSummaryRow>>
	sparklines: Answer<SparklinesArgs, SparklineSeries>
	presence: Answer<{ readonly orgId: string }, SignalPresences>
	/** The Views list; never answered when left out. */
	savedViews?: ReadonlyArray<SavedView> | undefined
}>

/** The Views control's list as given (or still out), its writes never answered. */
export const savedViewsFixtureLayer = (views: ReadonlyArray<SavedView> | undefined) =>
	Layer.mergeAll(
		FetchSavedViews.toLayer(({ revision }) =>
			views === undefined
				? Effect.never
				: Effect.succeed(
						SavedViewsMessage.CompletedFetchViews({ revision, result: Result.succeed(views) }),
					),
		),
		CreateSavedView.toLayer(() => Effect.never),
		RenameSavedView.toLayer(() => Effect.never),
		UpdateSavedViewState.toLayer(() => Effect.never),
		SetSavedViewVisibility.toLayer(() => Effect.never),
		DeleteSavedView.toLayer(() => Effect.never),
	)

/** The explorer's reads, the chart environment and the refresh. */
const browseData = (answers: MetricsBrowseAnswers) =>
	Layer.mergeAll(
		fixtureWindow,
		ListMetrics.toLayer(answers.list),
		GetMetricsSummary.toLayer(answers.summary),
		GetMetricSparklines.toLayer(answers.sparklines),
		ReadSignalPresence.toLayer(answers.presence),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.make({})),
		RefreshMetrics.toLayer(() => Effect.void),
		savedViewsFixtureLayer(answers.savedViews),
		setupPromptFixture(),
	)

/** Every app request dropped: no root to answer them. */
export const silentRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	Outbox.silent,
)

/** Every service the explorer needs, app requests dropped. */
export const metricsBrowseFixtureLayer = (answers: MetricsBrowseAnswers) =>
	Layer.mergeAll(browseData(answers), silentRequests)

/** The explorer's reads with the real app requests, for the shell lab's island. */
export const metricsBrowseIslandLayers = (answers: MetricsBrowseAnswers) =>
	[browseData(answers), ...appRequestsLayer] as const

/** The explorer's props on `search`, in `orgId` at UTC, on a desktop viewport. */
export const metricsBrowseFixtureProps = (orgId: string, search: typeof MetricsSearch.Type) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
