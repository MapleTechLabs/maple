// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The dashboards list's Story harness: entered with a clock and preferences, its reads answered by the test. */
import type * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { Navigate, ShowToast } from "../../../app-requests"
import { ENGINEER, LIST_NOW } from "../list-states"
import type { ListDashboard, Search } from "./data"
import { listFixtureProps } from "./fixtures"
import { ListPageNoDeps } from "./ListPage"
import { ListMessage, LoadListPreferences, ReadListClock } from "./messages"

export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const dashboard = (overrides: Partial<ListDashboard> = {}): ListDashboard => ({
	id: "dash_platform",
	name: "Platform overview",
	description: "Cross-service health.",
	tags: [],
	widgetCount: 8,
	readsShort: "Traces · Errors",
	readsFull: "Traces · Errors",
	glyph: "PulseIcon",
	createdAt: "2026-09-19T12:00:00.000Z",
	updatedAt: "2026-09-28T12:00:00.000Z",
	...overrides,
})

export const BOARDS: ReadonlyArray<ListDashboard> = [
	dashboard(),
	dashboard({ id: "dash_payment", name: "Payment service health", updatedAt: "2026-10-01T11:00:00.000Z" }),
	dashboard({
		id: "dash_empty",
		name: "Checkout health",
		widgetCount: 0,
		readsShort: "—",
		glyph: "GridIcon",
	}),
]

export type EnterOptions = Readonly<{
	search?: Search
	grants?: ReadonlyArray<Policy.Permission>
	favorites?: ReadonlyArray<string>
	/** The live rows; `null` leaves the live read pending. */
	rows?: ReadonlyArray<ListDashboard> | null
}>

/** The list entered: its clock and preferences read, the grants and (unless `rows: null`) the live rows answered. */
export const entered = (options: EnterOptions = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(
			ListPageNoDeps,
			listFixtureProps("org_story", { search: options.search ?? {} }),
		)
		s.expectExact(ReadListClock, LoadListPreferences)
		s.resolve(ReadListClock, ListMessage.ReadClock({ nowMs: LIST_NOW, locale: "en-US" }))
		s.resolve(
			LoadListPreferences,
			ListMessage.LoadedPreferences({ favorites: options.favorites ?? [], sort: "updated" }),
		)
		s.loaded("grants", options.grants ?? ENGINEER)
		if (options.rows === null) s.keepPending("live")
		else s.loaded("live", { _tag: "Rows", rows: options.rows ?? BOARDS })
		return s
	})

export type Scene = Effect.Success<ReturnType<typeof entered>>

/** The one navigation the page asked for, answered: its args. */
export const navigated = (s: Scene) => {
	s.expectExact(Navigate)
	const args = s.pending[0]?.command.args
	s.resolve(Navigate, Component.noop)
	return args
}

/** The one toast the page asked for, answered: its args. */
export const toasted = (s: Scene) => {
	s.expectExact(ShowToast)
	const args = s.pending[0]?.command.args
	s.resolve(ShowToast, Component.noop)
	return args
}
