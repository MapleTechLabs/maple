// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local metrics page on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { LoadChartRuntime, ReadThemeColors } from "@maple/views/kit/charts/ChartQueries"
import { Effect, Layer, Stream } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { Inbox, Navigate, Outbox, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import { ReadMetricsList, ReadMetricsSparklines, ReadMetricsSummary, RefreshMetrics } from "./def"
import {
	FIXTURE_METRICS_LIST,
	FIXTURE_METRICS_SUMMARY,
	FIXTURE_SPARKLINES,
	FIXTURE_THEME,
} from "./metrics-data"

export const metricsProps = (search = "", metricsPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/metrics",
		search,
		metricsPresence === undefined ? {} : { presence: { metrics: metricsPresence } },
	),
})

/** A read's answer: a value, a failure, or never (still loading). */
export type MetricsAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: MetricsAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type MetricsFixtureAnswers = Readonly<{
	list?: MetricsAnswer<typeof FIXTURE_METRICS_LIST>
	summary?: MetricsAnswer<typeof FIXTURE_METRICS_SUMMARY>
	sparklines?: MetricsAnswer<typeof FIXTURE_SPARKLINES>
}>

/** Every read the page makes, answered from `answers` at the fixture clock, the charts ready. */
export const localMetricsFixtureLayer = (answers: MetricsFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadMetricsList.toLayer(
			Effect.succeed(() => answer(answers.list ?? { value: FIXTURE_METRICS_LIST })),
		),
		ReadMetricsSummary.toLayer(
			Effect.succeed(() => answer(answers.summary ?? { value: FIXTURE_METRICS_SUMMARY })),
		),
		ReadMetricsSparklines.toLayer(
			Effect.succeed(() => answer(answers.sparklines ?? { value: FIXTURE_SPARKLINES })),
		),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.succeed(FIXTURE_THEME)),
		RefreshMetrics.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
