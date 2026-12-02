/**
 * What a Local page reads from the root, as props: the page context and the root's reads (signal
 * presence, the server's clock and last ingest) as plain data.
 */
import {
	SignalPresence,
	type PresenceState,
	type TelemetrySignalKind,
} from "@maple/views/data/signal-presence"
import { Option, Record as Rec, Schema } from "effect"
import { LocalEnv } from "../env"
import { rangeOf as contextRangeOf, type PageContext } from "../page/contract"
import { TimeFormat } from "../page/kit/local-time"
import { Location } from "../route"

const PresenceStateSchema = Schema.Union([
	SignalPresence,
	Schema.Struct({ status: Schema.Literal("loading"), lastSeenMs: Schema.Null }),
])

export const NativeContext = Schema.Struct({
	env: LocalEnv,
	location: Location,
	rememberedRange: Schema.String,
	timeFormat: TimeFormat,
	canGoBack: Schema.Boolean,
	/** Presence by signal: `loading` until the shared read settles, `unknown` if it failed. */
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

/** The `PageContext` the hash helpers read (`rangeOf`, `withParams`). */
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
