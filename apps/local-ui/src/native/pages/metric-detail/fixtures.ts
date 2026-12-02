// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local metric detail page on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LoadChartRuntime, ReadThemeColors } from "@maple/views/kit/charts/ChartQueries"
import { Effect, Layer, Stream } from "effect"
import type { NativeContext, NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { GoBack, Inbox, Outbox, RefetchedInPlace, RememberRange } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import type { MetricEntry } from "../metrics/catalog"
import { ReadMetricBreakdown, ReadMetricEntry, ReadMetricTimeseries, RefreshMetricDetail } from "./def"
import { FIXTURE_BREAKDOWN, FIXTURE_GAUGE, FIXTURE_SERIES } from "./detail-data"

export const detailProps = (
	metricName: string,
	search = "",
	overrides: Partial<NativeContext> = {},
): NativePageProps => ({
	context: testContext(`/metrics/${encodeURIComponent(metricName)}`, search, overrides),
})

/** A read's answer: a value, a failure, or never (still loading). */
export type DetailAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: DetailAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type DetailFixtureAnswers = Readonly<{
	entry?: DetailAnswer<MetricEntry | null>
	series?: DetailAnswer<typeof FIXTURE_SERIES>
	breakdown?: DetailAnswer<typeof FIXTURE_BREAKDOWN>
}>

/** Every read the page makes, answered from `answers` at the fixture clock, the charts ready. */
export const localMetricDetailFixtureLayer = (answers: DetailFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadMetricEntry.toLayer(Effect.succeed(() => answer(answers.entry ?? { value: FIXTURE_GAUGE }))),
		ReadMetricTimeseries.toLayer(
			Effect.succeed(() => answer(answers.series ?? { value: FIXTURE_SERIES })),
		),
		ReadMetricBreakdown.toLayer(
			Effect.succeed(() => answer(answers.breakdown ?? { value: FIXTURE_BREAKDOWN })),
		),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.succeed({})),
		RefreshMetricDetail.toLayer(() => Effect.void),
		GoBack.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
