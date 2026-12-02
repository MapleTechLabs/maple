// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local service map on fixture data, for its tests: no server, no root, no storage. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Effect, Layer, Option } from "effect"
import type { NativePageProps } from "../../context"
import { ResolveLocalWindow } from "../../data/window"
import { Inbox, Navigate, Outbox, RefetchedInPlace, RememberRange, RequestPresence } from "../../outbox"
import { TEST_NOW_MS, testContext } from "../../testing/context"
import type { LocalServiceMapData } from "./data"
import {
	type LocalServiceMapModel,
	ReadLocalServiceMap,
	ReadLocalServiceMapStored,
	RefreshServiceMap,
	SaveServiceMapLayout,
	SaveServiceMapPrefs,
	sourceGraphOf,
} from "./def"

export const STORED = { prefs: { minTrafficPct: 0, collapsedNamespaces: [] }, snapshots: [] }

export const mapProps = (search = "", tracesPresence?: PresenceState): NativePageProps => ({
	context: testContext(
		"/service-map",
		search,
		tracesPresence === undefined ? {} : { presence: { traces: tracesPresence } },
	),
})

export type MapAnswer = Readonly<{ value: LocalServiceMapData }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = (given: MapAnswer): Effect.Effect<LocalServiceMapData, LoadFailure> =>
	given === "never"
		? Effect.never
		: "value" in given
			? Effect.succeed(given.value)
			: Effect.fail(given.fail)

/** The map built from `data` as the page builds it (an hour's window). */
export const builtMap = (data: LocalServiceMapData): ServiceMap.Model =>
	ServiceMap.init(sourceGraphOf(data, 3600), {
		minTrafficPct: STORED.prefs.minTrafficPct,
		collapsedNamespaces: STORED.prefs.collapsedNamespaces,
		focus: Option.none(),
		snapshots: STORED.snapshots,
		isFirstBoxedFitKept: true,
	}).model

export const mapModel = (map: Option.Option<ServiceMap.Model>): LocalServiceMapModel => ({
	refreshVersion: 0,
	isReloading: false,
	map,
})

/** Every read the page makes, answered at the fixture clock; storage writes dropped. */
export const localServiceMapFixtureLayer = (data: MapAnswer) =>
	Layer.mergeAll(
		ResolveLocalWindow.fixedAt(TEST_NOW_MS),
		ReadLocalServiceMap.toLayer(Effect.succeed(() => answer(data))),
		ReadLocalServiceMapStored.toLayer(() => Effect.succeed(STORED)),
		SaveServiceMapPrefs.toLayer(() => Effect.void),
		SaveServiceMapLayout.toLayer(() => Effect.void),
		RefreshServiceMap.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		RememberRange.toLayer(() => Effect.void),
		RefetchedInPlace.toLayer(() => Effect.void),
		RequestPresence.toLayer(() => Effect.void),
		Outbox.silent,
		Inbox.empty,
	)
