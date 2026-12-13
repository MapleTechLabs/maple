// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The root's pure steps: history tracking and what the open page reads from the root. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import {
	type PresenceState,
	type TelemetrySignalKind,
	UNKNOWN_PRESENCE,
} from "@maple/views/data/signal-presence"
import { Number as Num, Array as Arr, Option, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { PresenceResult } from "../data/signal-presence"
import type { NativeContext } from "../context"
import { parseLocation } from "../route"
import type { RootModel, RootProps } from "./model"

/**
 * A replace rewrites the last entry, a return to the previous hash pops it (Back), anything else
 * is a new entry.
 */
export const trackVisit = (
	visited: ReadonlyArray<string>,
	hash: string,
	isReplacing: boolean,
): ReadonlyArray<string> => {
	if (isReplacing) return [...visited.slice(0, -1), hash]
	if (visited.length > 1 && visited[Num.subtract(visited.length, 2)] === hash) return visited.slice(0, -1)
	return [...visited, hash]
}

/** The previous history entry is a page of this app. */
export const canGoBack = (visited: ReadonlyArray<string>): boolean => visited.length > 1

export const initialRootModel = (props: RootProps): RootModel => ({
	location: parseLocation(props.hash),
	visited: [props.hash],
	isReplacing: false,
	rememberedRange: props.rememberedRange,
	isSidebarOpen: props.isSidebarOpen,
	isSidebarOpenMobile: false,
	isMobile: props.isMobile,
	server: Option.none(),
	isProbing: true,
	probeVersion: 0,
	hasIngested: false,
	isConnectOpen: false,
	installMethod: "homebrew",
	isPresenceWanted: false,
	presenceVersion: 0,
})

const PRESENCE_SIGNALS: ReadonlyArray<Exclude<TelemetrySignalKind, "product_events">> = [
	"traces",
	"logs",
	"metrics",
	"sessions",
]

const LOADING: PresenceState = { status: "loading", lastSeenMs: null }

/** Presence as an empty state reads it: `loading` until the read settles, `unknown` if it failed. */
const presenceOf = (
	result: AsyncResult.AsyncResult<PresenceResult, LoadFailure>,
	signal: TelemetrySignalKind,
): PresenceState =>
	Option.match(AsyncResult.value(result), {
		onNone: () => (AsyncResult.isFailure(result) ? UNKNOWN_PRESENCE : LOADING),
		onSome: (presence) => presence.signals[signal] ?? UNKNOWN_PRESENCE,
	})

/** What the open page reads from the root, as its props carry it. */
export const pageContextOf = (
	props: RootProps,
	model: RootModel,
	presence: AsyncResult.AsyncResult<PresenceResult, LoadFailure>,
): NativeContext => ({
	env: props.env,
	location: model.location,
	rememberedRange: model.rememberedRange,
	timeFormat: props.timeFormat,
	canGoBack: canGoBack(model.visited),
	presence: Rec.fromEntries(
		Arr.map(PRESENCE_SIGNALS, (signal) => [signal, presenceOf(presence, signal)] as const),
	),
	presenceNowMs: Option.match(AsyncResult.value(presence), {
		onNone: () => 0,
		onSome: (result) => result.nowMs,
	}),
	clockMs: Option.match(model.server, { onNone: () => 0, onSome: (server) => server.checkedAtMs }),
	lastIngestAtMs: Option.getOrNull(
		Option.flatMap(model.server, (server) => Option.fromNullishOr(server.lastIngestAtMs)),
	),
})
