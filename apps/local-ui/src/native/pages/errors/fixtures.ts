// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local errors page on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Effect, Layer } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { Inbox, Navigate, Outbox, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import { ReadErrorsByType, ReadErrorsFacets, ReadErrorsSummary, ReadErrorTraces, RefreshErrors } from "./def"
import {
	FIXTURE_ERROR_FACETS,
	FIXTURE_ERROR_TRACES,
	FIXTURE_ERROR_TYPES,
	FIXTURE_SUMMARY,
} from "./errors-data"

export const errorsProps = (search = "", tracesPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/errors",
		search,
		tracesPresence === undefined ? {} : { presence: { traces: tracesPresence } },
	),
})

/** A read's answer: a value, a failure, or never (still loading). */
export type ErrorsAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: ErrorsAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type ErrorsFixtureAnswers = Readonly<{
	summary?: ErrorsAnswer<typeof FIXTURE_SUMMARY>
	types?: ErrorsAnswer<typeof FIXTURE_ERROR_TYPES>
	facets?: ErrorsAnswer<typeof FIXTURE_ERROR_FACETS>
	traces?: ErrorsAnswer<typeof FIXTURE_ERROR_TRACES>
}>

/** Every read the page and its cards make, answered from `answers` at the fixture clock. */
export const localErrorsFixtureLayer = (answers: ErrorsFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadErrorsSummary.toLayer(
			Effect.succeed(() => answer(answers.summary ?? { value: FIXTURE_SUMMARY })),
		),
		ReadErrorsByType.toLayer(
			Effect.succeed(() => answer(answers.types ?? { value: FIXTURE_ERROR_TYPES })),
		),
		ReadErrorsFacets.toLayer(
			Effect.succeed(() => answer(answers.facets ?? { value: FIXTURE_ERROR_FACETS })),
		),
		ReadErrorTraces.toLayer(
			Effect.succeed(() => answer(answers.traces ?? { value: FIXTURE_ERROR_TRACES })),
		),
		RefreshErrors.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
