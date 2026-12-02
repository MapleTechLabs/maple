// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local service detail page on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LoadChartRuntime, ReadThemeColors } from "@maple/views/kit/charts/ChartQueries"
import { Effect, Layer, Stream } from "effect"
import type { NativeContext, NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { GoBack, Inbox, Outbox, RefetchedInPlace, RememberRange } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import {
	ReadServiceGolden,
	ReadServiceOperations,
	ReadServiceOverview,
	ReadServiceProfile,
	ReadServiceTimeseries,
	RefreshServiceDetail,
	RetryServiceSection,
} from "./def"
import type { Overview, ServiceProfile } from "./fetch"
import {
	FIXTURE_GOLDEN,
	FIXTURE_OPERATIONS,
	FIXTURE_OVERVIEW,
	FIXTURE_SERIES,
	SERVICE_NAME,
} from "./detail-data"

export const detailProps = (search = "", overrides: Partial<NativeContext> = {}): NativePageProps => ({
	context: testContext(`/services/${SERVICE_NAME}`, search, overrides),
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
	overview?: DetailAnswer<Overview>
	operations?: DetailAnswer<typeof FIXTURE_OPERATIONS>
	series?: DetailAnswer<typeof FIXTURE_SERIES>
	golden?: DetailAnswer<typeof FIXTURE_GOLDEN>
	profile?: DetailAnswer<ServiceProfile>
}>

/** Every read the page makes, answered from `answers` at the fixture clock, the charts ready. */
export const localServiceDetailFixtureLayer = (answers: DetailFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadServiceOverview.toLayer(
			Effect.succeed(() => answer(answers.overview ?? { value: FIXTURE_OVERVIEW })),
		),
		ReadServiceOperations.toLayer(
			Effect.succeed(() => answer(answers.operations ?? { value: FIXTURE_OPERATIONS })),
		),
		ReadServiceTimeseries.toLayer(
			Effect.succeed(() => answer(answers.series ?? { value: FIXTURE_SERIES })),
		),
		ReadServiceGolden.toLayer(Effect.succeed(() => answer(answers.golden ?? { value: FIXTURE_GOLDEN }))),
		ReadServiceProfile.toLayer(Effect.succeed(() => answer(answers.profile ?? { value: null }))),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
		ReadThemeColors.toLayer(() => Stream.succeed({})),
		RefreshServiceDetail.toLayer(() => Effect.void),
		RetryServiceSection.toLayer(() => Effect.void),
		GoBack.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
