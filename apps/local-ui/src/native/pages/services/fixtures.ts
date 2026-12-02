// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local services page on fixture data, for its tests: no server, no root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Effect, Layer } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { Inbox, Navigate, Outbox, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import { ReadServiceCatalog, RefreshServices } from "./def"
import type { Catalog } from "./fetch"
import { FIXTURE_CATALOG } from "./services-data"

export const servicesProps = (search = "", tracesPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/services",
		search,
		tracesPresence === undefined ? {} : { presence: { traces: tracesPresence } },
	),
})

/** A read's answer: a value, a failure, or never (still loading). */
export type ServicesAnswer<A> = Readonly<{ value: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(given: ServicesAnswer<A>): Effect.Effect<A, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

export type ServicesFixtureAnswers = Readonly<{
	/** The rows' slice (a filter set); with none, the facets' unfiltered read answers too. */
	catalog?: ServicesAnswer<Catalog>
	/** The unfiltered read, while a filter is set. */
	unfiltered?: ServicesAnswer<Catalog>
}>

/** Every read the page makes, answered from `answers` at the fixture clock. */
export const localServicesFixtureLayer = (answers: ServicesFixtureAnswers = {}) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadServiceCatalog.toLayer(
			Effect.succeed((args) =>
				answer(
					args.env === null && args.ns === null
						? (answers.unfiltered ?? answers.catalog ?? { value: FIXTURE_CATALOG })
						: (answers.catalog ?? { value: FIXTURE_CATALOG }),
				),
			),
		),
		RefreshServices.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
