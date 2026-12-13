// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The analyst Overview on fixture data, for its tests and lab entry: no API, no writes. */
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, Layer, Stream } from "effect"
import { NOW, ORG, ruleRow } from "../../kit/alert-test-rows"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Inbox, Outbox } from "../../outbox"
import {
	ListAnalystMonitors,
	ListAnalystSlos,
	ListTopErrors,
	ReadAnalystClock,
} from "../../queries/analyst-home"
import { AlertIncidentRows, AlertRuleRows, ReadOverviewPresence } from "../../queries/overview"
import {
	type AnalystHomeData,
	type AnalystHomeState,
	analystHomeData,
	presences,
} from "./analyst-fixture-data"
import { AnalystOverviewNoDeps, RefreshAnalystHome, RetryAnalystRead } from "./AnalystOverview"

/** One read answered otherwise than `state` does; `presence: null` never answers. */
export type AnalystPatch = Partial<Omit<AnalystHomeData, "traces">> &
	Readonly<{ traces?: AnalystHomeData["traces"] | null }>

/** The page's reads answered as `state` leaves them (with `patch` over it), on the fixtures' fixed clock. */
const fixtureData = (state: AnalystHomeState, patch: AnalystPatch = {}) => {
	const base = analystHomeData(state)
	const data = base === null ? null : { ...base, ...patch }
	return Layer.mergeAll(
		ReadAnalystClock.toLayer(() => Effect.succeed(NOW)),
		AlertIncidentRows.toLayer(() =>
			data === null ? Stream.never : Stream.make({ _tag: "Rows", rows: data.incidents } as const),
		),
		AlertRuleRows.toLayer(() =>
			data === null
				? Stream.never
				: Stream.make({
						_tag: "Rows",
						rows:
							data.rules === 0
								? []
								: Arr.makeBy(data.rules, (index) => ruleRow(Num.increment(index))),
					} as const),
		),
		ListAnalystMonitors.toLayer(() =>
			data === null
				? Effect.never
				: data.monitors === null
					? Effect.fail(toLoadFailure("The request timed out"))
					: Effect.succeed(data.monitors),
		),
		ListAnalystSlos.toLayer(() => (data === null ? Effect.never : Effect.succeed(data.slos))),
		ListTopErrors.toLayer(() => (data === null ? Effect.never : Effect.succeed(data.errors))),
		ReadOverviewPresence.toLayer(() =>
			data === null || data.traces === null ? Effect.never : Effect.succeed(presences(data.traces)),
		),
		RefreshAnalystHome.toLayer(() => Effect.void),
		RetryAnalystRead.toLayer(() => Effect.void),
	)
}

/** Every service the page needs, the island channels silent. */
export const analystFixtureLayer = (state: AnalystHomeState, patch: AnalystPatch = {}) =>
	Layer.mergeAll(fixtureData(state, patch), Outbox.silent, Inbox.empty)

/** The analyst's page props, in the fixtures' org at UTC on a desktop viewport. */
export const analystFixtureProps = () => ({
	search: {},
	context: { ...fixtureNativeContext({ orgId: ORG, timeZone: "UTC" }), audience: "analyst" as const },
	media: DESKTOP_MEDIA,
})

/** The page on fixture data, for the shell lab's island. */
export const analystIslandFixturePage = (state: AnalystHomeState) =>
	AnalystOverviewNoDeps.pipe(Component.provide(fixtureData(state)))
