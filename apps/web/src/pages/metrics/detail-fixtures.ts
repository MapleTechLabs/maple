// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A metric's page on fixture data, for its tests and lab entries: no API, no writes. */
import type { MetricExemplarRow } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Stream } from "effect"
import type { SavedView } from "../../kit/saved-views/model"
import type { MetricSearch } from "../../route/search"
import { appRequestsLayer } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	type AttributeKeyRow,
	type AttributeKeysArgs,
	type BreakdownRow,
	type DashboardChoice,
	type DraftArgs,
	type ExemplarArgs,
	GetMetricAttributeKeys,
	GetMetricBreakdown,
	GetMetricDistribution,
	GetMetricExemplars,
	GetMetricResourceKeys,
	GetMetricScopes,
	GetMetricTimeseries,
	type MetricDistribution,
	type MetricScopeRow,
	type TimeseriesArgs,
	ReadDashboardChoices,
	type MetricTimeseries,
} from "../../queries/metric-detail"
import {
	ListMetrics,
	type ListMetricsArgs,
	type MetricsCatalog,
	ResolveMetricsWindow,
} from "../../queries/metrics"
import { ReadWhereKeyValues } from "../../queries/where-values"
import { RefreshMetrics } from "./browse-messages"
import { AddMetricWidget, BuildMetricAlertLink, CreateMetricDashboard } from "./detail-messages"
import { fixtureWindow, savedViewsFixtureLayer, silentRequests } from "./fixtures"

/** One read's answer for its args; `Effect.never` is a read still out. */
type Answer<Args, A> = (args: Args) => Effect.Effect<A, LoadFailure>

const pending = () => Effect.never

export type MetricDetailAnswers = Readonly<{
	catalog: Answer<ListMetricsArgs, MetricsCatalog>
	attributeKeys?: Answer<AttributeKeysArgs, ReadonlyArray<AttributeKeyRow>> | undefined
	resourceKeys?: Answer<AttributeKeysArgs, ReadonlyArray<AttributeKeyRow>> | undefined
	scopes?: Answer<AttributeKeysArgs, ReadonlyArray<MetricScopeRow>> | undefined
	timeseries?: Answer<TimeseriesArgs, MetricTimeseries> | undefined
	breakdown?: Answer<DraftArgs, ReadonlyArray<BreakdownRow>> | undefined
	exemplars?: Answer<ExemplarArgs, ReadonlyArray<MetricExemplarRow>> | undefined
	distribution?: Answer<DraftArgs, MetricDistribution> | undefined
	dashboards?: ReadonlyArray<DashboardChoice> | undefined
	/** The chart library and the theme: in unless `false`. */
	charts?: boolean | undefined
	savedViews?: ReadonlyArray<SavedView> | undefined
	/** The window every range resolves to; the fixture day by default. */
	window?: Readonly<{ window: Readonly<{ startTime: string; endTime: string }>; nowMs: number }> | undefined
}>

/** The page's reads, the chart environment and its writes (never answered). */
const detailData = ({ window, ...answers }: MetricDetailAnswers) =>
	Layer.mergeAll(
		window === undefined ? fixtureWindow : ResolveMetricsWindow.toLayer(() => Effect.succeed(window)),
		ListMetrics.toLayer(answers.catalog),
		GetMetricAttributeKeys.toLayer(answers.attributeKeys ?? pending),
		GetMetricResourceKeys.toLayer(answers.resourceKeys ?? pending),
		GetMetricScopes.toLayer(answers.scopes ?? pending),
		GetMetricTimeseries.toLayer(answers.timeseries ?? pending),
		GetMetricBreakdown.toLayer(answers.breakdown ?? pending),
		GetMetricExemplars.toLayer(answers.exemplars ?? pending),
		GetMetricDistribution.toLayer(answers.distribution ?? pending),
		ReadDashboardChoices.toLayer(() =>
			answers.dashboards === undefined ? Stream.never : Stream.make(answers.dashboards),
		),
		ReadWhereKeyValues.toLayer(() => Effect.succeed([])),
		LoadChartRuntime.toLayer(() => (answers.charts === false ? Effect.never : Effect.succeed({}))),
		ReadThemeColors.toLayer(() => (answers.charts === false ? Stream.never : Stream.make({}))),
		RefreshMetrics.toLayer(() => Effect.void),
		AddMetricWidget.toLayer(() => Effect.never),
		CreateMetricDashboard.toLayer(() => Effect.never),
		BuildMetricAlertLink.toLayer(() => Effect.never),
		savedViewsFixtureLayer(answers.savedViews),
	)

/** Every service the page needs, app requests dropped. */
export const metricDetailFixtureLayer = (answers: MetricDetailAnswers) =>
	Layer.mergeAll(detailData(answers), silentRequests)

/** The page's reads with the real app requests, for the shell lab's island. */
export const metricDetailIslandLayers = (answers: MetricDetailAnswers) =>
	[detailData(answers), ...appRequestsLayer] as const

/** The page's props on `metricName` and `search`, in `orgId` at UTC, on a desktop viewport. */
export const metricDetailFixtureProps = (
	orgId: string,
	metricName: string,
	search: typeof MetricSearch.Type,
) => ({
	metricName,
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})
