/**
 * What a native Local page reads from the root, as props: the page context and the root's reads
 * (signal presence, the server's clock and last ingest) as plain data, so they cross the island
 * as JSON. `PageViewInputs` holds the same facts as functions for Foldkit pages.
 */
import {
	SignalPresence,
	type PresenceState,
	type TelemetrySignalKind,
} from "@maple/views/data/signal-presence"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"
import { LocalEnv } from "../env"
import { rangeOf as contextRangeOf, type PageContext } from "../page/contract"
import type { PageViewInputs } from "../page/kit/inputs"
import { TimeFormat } from "../page/kit/local-time"
import { Location } from "../route"

const PresenceStateSchema = Schema.Union([
	SignalPresence,
	Schema.Struct({ status: Schema.Literal("loading"), lastSeenMs: Schema.Null }),
])

const PRESENCE_SIGNALS: ReadonlyArray<Exclude<TelemetrySignalKind, "product_events">> = [
	"traces",
	"logs",
	"metrics",
	"sessions",
]

export const NativeContext = Schema.Struct({
	env: LocalEnv,
	location: Location,
	rememberedRange: Schema.String,
	timeFormat: TimeFormat,
	canGoBack: Schema.Boolean,
	/** Presence by signal, as `PageViewInputs.presenceOf` answers it. */
	presence: Schema.Record(Schema.String, PresenceStateSchema),
	presenceNowMs: Schema.Number,
	/** The root's latest clock read (each server probe). */
	clockMs: Schema.Number,
	/** When the server last took telemetry, if it said. */
	lastIngestAtMs: Schema.NullOr(Schema.Number),
})
export type NativeContext = typeof NativeContext.Type

/** The props every native Local page takes. */
export const NativePageProps = Schema.Struct({ context: NativeContext })
export type NativePageProps = typeof NativePageProps.Type

/** The root's facts as the island carries them. */
export const toNativeContext = (inputs: PageViewInputs, lastIngestAtMs: number | null): NativeContext => ({
	env: inputs.context.env,
	location: inputs.context.location,
	rememberedRange: inputs.context.rememberedRange,
	timeFormat: inputs.context.timeFormat,
	canGoBack: inputs.context.canGoBack,
	presence: Rec.fromEntries(
		Arr.map(PRESENCE_SIGNALS, (signal) => [signal, inputs.presenceOf(signal)] as const),
	),
	presenceNowMs: inputs.presenceNowMs,
	clockMs: inputs.clockMs,
	lastIngestAtMs,
})

/** The `PageContext` a Foldkit helper reads (`rangeOf`, `withParams`). */
export const pageContextOf = (context: NativeContext): PageContext => ({
	env: context.env,
	location: context.location,
	rememberedRange: context.rememberedRange,
	timeFormat: context.timeFormat,
	canGoBack: context.canGoBack,
})

export const rangeOf = (context: NativeContext): string => contextRangeOf(pageContextOf(context))

const LOADING: PresenceState = { status: "loading", lastSeenMs: null }

export const presenceOf = (context: NativeContext, signal: TelemetrySignalKind): PresenceState =>
	Option.getOrElse(Rec.get(context.presence, signal), () => LOADING)

/** `useNewDataSince(sinceMs)`: telemetry arrived after a list loaded. */
export const hasNewDataSince = (context: NativeContext, sinceMs: number): boolean =>
	sinceMs > 0 && context.lastIngestAtMs !== null && context.lastIngestAtMs > sinceMs
