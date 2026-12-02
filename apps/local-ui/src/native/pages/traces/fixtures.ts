// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local traces list on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Effect, Layer } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { Inbox, Navigate, Outbox, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import { ListLocalTraces, ReadLocalTraceFacets, RefreshTraces } from "./def"
import type { TraceFacets, TraceRow } from "./rows"
import { FIXTURE_FACETS, FIXTURE_PAGE } from "./traces-data"

export const tracesProps = (search = "", tracesPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/traces",
		search,
		tracesPresence === undefined ? {} : { presence: { traces: tracesPresence } },
	),
})

/** A read's answer: a value, a failure, or never (still loading). */
export type TracesAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: TracesAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type TracesFixtureAnswers = Readonly<{
	/** The first page. */
	page?: TracesAnswer<ReadonlyArray<TraceRow>>
	facets?: TracesAnswer<TraceFacets>
}>

/** Every read the page makes, answered from `answers` at the fixture clock. */
export const localTracesFixtureLayer = (answers: TracesFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ListLocalTraces.toLayer(Effect.succeed(() => answer(answers.page ?? { value: FIXTURE_PAGE }))),
		ReadLocalTraceFacets.toLayer(
			Effect.succeed(() => answer(answers.facets ?? { value: FIXTURE_FACETS })),
		),
		RefreshTraces.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
