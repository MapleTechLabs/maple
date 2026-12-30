// Server-side product events — the backend twin of the browser SDK's `track()`.
//
// Browser `track()` calls ride the session-events stream. A backend has no
// session, but it is the only place that knows about the events that matter
// most for a funnel — `signup_completed`, `plan_started` — so this posts them
// straight to the ingest gateway's `POST /v1/events` (NDJSON, one event per
// line), keyed to a person by `userId` / `groupId` / `visitorId`.
//
//   import { MapleEvents } from "@maple-dev/effect-sdk/server"
//
//   // Effect: provide `MapleEvents.layer(...)`, then
//   const events = yield* MapleEvents.MapleEvents
//   yield* events.track("plan_started", { userId, groupId, attributes: { plan } })
//
//   // Promise-land:
//   const events = MapleEvents.makeHandle({ serviceName: "billing" })
//   events.track("plan_started", { userId, attributes: { plan } })
//   await events.dispose()  // on shutdown: final flush
//
// User and account properties ride on any event (`set`, `setOnce`, `unset` and
// their `group*` forms), or on their own with `identify` / `groupIdentify`:
//
//   yield* events.identify(userId, { set: { plan: "pro" }, setOnce: { first_plan: "free" } })
//   yield* events.groupIdentify(orgId, { seats: 12 })
//
// Events are buffered and flushed on an interval, on batch size, and on scope
// close / `dispose()`. `track` never fails and never throws into the caller —
// a broken ingest endpoint drops the batch and warns (rate-limited).

import { coerceTrackProps, MAX_EVENT_NAME_LENGTH, type TrackProps } from "@maple/browser-session/props"
import type { MapleRegion } from "@maple/browser-session/region"
import {
	Array as Arr,
	Cause,
	Clock,
	Context,
	DateTime,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	ManagedRuntime,
	Number as Num,
	Option,
	Record as Rec,
	Redacted,
	Schedule,
	Schema,
	Semaphore,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { SDK_VERSION } from "../version.js"
import { resolveResource } from "./resource.js"

export type { TrackProps }

/** Default flush cadence, matching the OTLP exporters' 5s interval. */
const DEFAULT_FLUSH_INTERVAL = Duration.seconds(5)
/** Batch size that triggers an early flush. */
const DEFAULT_MAX_BATCH_SIZE = 100
/** Hard cap on buffered events; oldest are dropped past it. */
const MAX_BUFFERED_EVENTS = 1_000
/** A POST still unanswered after this is dropped, so it cannot hold up later flushes or shutdown. */
const POST_TIMEOUT = Duration.seconds(15)
/** How often a failing endpoint may warn. */
const WARN_INTERVAL_MS = 30_000

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The gateway's 200: how many of the posted events it stored. It drops the rest without an error. */
const AcceptedBody = Schema.Struct({ accepted: Schema.Number })

export interface MapleEventsConfig {
	/**
	 * Stamped as `service_name` on every event. Falls back to
	 * `OTEL_SERVICE_NAME`, then `"unknown"`.
	 */
	readonly serviceName?: string | undefined
	/**
	 * Ingest endpoint URL. Falls back to `MAPLE_ENDPOINT`, then
	 * `OTEL_EXPORTER_OTLP_ENDPOINT`, then the public Maple ingest.
	 */
	readonly endpoint?: string | undefined
	/**
	 * Region your Maple organization lives in: `"us"` (default) or `"eu"`.
	 * Falls back to `MAPLE_REGION`. Any endpoint, set here or in env, wins.
	 */
	readonly region?: MapleRegion | undefined
	/** Maple ingest key. Falls back to `MAPLE_INGEST_KEY`. Without one, events are dropped. */
	readonly ingestKey?: string | undefined
	/** Path appended to `endpoint`. Default `/v1/events`. */
	readonly eventsPath?: string | undefined
	/** Background flush cadence. Default 5 seconds. */
	readonly flushInterval?: Duration.Input | undefined
	/** Flush as soon as this many events are buffered. Default 100. */
	readonly maxBatchSize?: number | undefined
}

/** Who and where a server-side event belongs to. Every field is optional. */
export interface TrackOptions {
	/** The signed-in user (`identify()`'s id on the browser side). */
	readonly userId?: string | undefined
	/** Company / team / tenant the user acts within. */
	readonly groupId?: string | undefined
	/** Browser visitor id, when the backend has it (e.g. forwarded from a cookie). */
	readonly visitorId?: string | undefined
	/** Browser session id, when the event belongs to one. */
	readonly sessionId?: string | undefined
	/** When the event happened. Default: now. */
	readonly timestamp?: Date | number | undefined
	/** Page the event happened on, when known. */
	readonly url?: string | undefined
	readonly pagePath?: string | undefined
	/** Free-form properties; coerced to strings and capped like the browser `track()`. */
	readonly attributes?: TrackProps | undefined
	/** User properties to set on `userId`; a later `set` replaces each one. */
	readonly set?: TrackProps | undefined
	/** User properties to set on `userId` only where they have no value yet. */
	readonly setOnce?: TrackProps | undefined
	/** User properties to remove from `userId`. */
	readonly unset?: ReadonlyArray<string> | undefined
	/** Account properties to set on `groupId`. */
	readonly groupSet?: TrackProps | undefined
	/** Account properties to set on `groupId` only where they have no value yet. */
	readonly groupSetOnce?: TrackProps | undefined
	/** Account properties to remove from `groupId`. */
	readonly groupUnset?: ReadonlyArray<string> | undefined
}

/** `identify` options: the event's context plus the user's property writes. */
export type IdentifyOptions = Omit<TrackOptions, "userId" | "attributes">

/** `groupIdentify` options beyond the properties to set. */
export interface GroupIdentifyOptions {
	readonly setOnce?: TrackProps | undefined
	readonly unset?: ReadonlyArray<string> | undefined
	readonly timestamp?: Date | number | undefined
}

/** The event name `identify` sends, accepted by the gateway as a carrier of property writes. */
export const IDENTIFY_EVENT = "$identify"
/** The event name `groupIdentify` sends. */
export const GROUP_IDENTIFY_EVENT = "$groupidentify"

/** One NDJSON line for `POST /v1/events`. `org_id` comes from the ingest key. */
interface ProductEventLine {
	readonly name: string
	readonly timestamp: string
	readonly source: "server"
	readonly service_name: string
	readonly visitor_id: string
	readonly user_id: string
	readonly group_id: string
	readonly session_id: string
	readonly url: string
	readonly page_path: string
	readonly attributes: Record<string, string>
	readonly set?: Record<string, string>
	readonly set_once?: Record<string, string>
	readonly unset?: ReadonlyArray<string>
	readonly group_set?: Record<string, string>
	readonly group_set_once?: Record<string, string>
	readonly group_unset?: ReadonlyArray<string>
}

export interface MapleEventsApi {
	/** Buffer one event. Never fails; an invalid name or timestamp drops the event with a one-shot warning. */
	readonly track: (name: string, options?: TrackOptions) => Effect.Effect<void>
	/**
	 * Write a user's properties (an `$identify` event). With `visitorId`, also links
	 * the device to the user, so their anonymous events count as theirs.
	 */
	readonly identify: (userId: string, options?: IdentifyOptions) => Effect.Effect<void>
	/** Set an account's properties (a `$groupidentify` event). */
	readonly groupIdentify: (
		groupId: string,
		properties: TrackProps,
		options?: GroupIdentifyOptions,
	) => Effect.Effect<void>
	/**
	 * Post everything buffered now. Never fails; a failed POST drops the batch and warns.
	 * Interrupting it stops the wait, not the POST.
	 */
	readonly flush: Effect.Effect<void>
}

/**
 * The buffer while the owning scope is open. `Closed` once the scope's final flush has taken
 * the last events: `track` is refused from then on, since no flush would ever send it.
 */
type EventsState =
	| { readonly _tag: "Open"; readonly buffer: Array<ProductEventLine> }
	| { readonly _tag: "Closed" }

export class MapleEvents extends Context.Service<MapleEvents, MapleEventsApi>()(
	"@maple-dev/effect-sdk/MapleEvents",
) {}

/** The ingest gateway refused (or never answered) a batch. Logged, never surfaced to `track` callers. */
export class ProductEventsPostError extends Schema.TaggedError<ProductEventsPostError>()(
	"@maple-dev/effect-sdk/ProductEventsPostError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Number),
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

/** Coerced property writes, or nothing when there are none, so plain events stay small. */
const propertyWrites = (props: TrackProps | undefined): Record<string, string> | undefined => {
	const coerced = coerceTrackProps(props)
	return Rec.isEmptyRecord(coerced) ? undefined : coerced
}

const propertyNames = (names: ReadonlyArray<string> | undefined): ReadonlyArray<string> | undefined => {
	const kept = Arr.filter(names ?? [], (name) => typeof name === "string" && Str.trim(name).length > 0)
	return kept.length === 0 ? undefined : kept
}

/**
 * Build the client against whatever `HttpClient` is in context, so tests can
 * stub the transport and `layer` can supply `FetchHttpClient`. Scoped: the
 * background flush fiber and the final drain are tied to the scope.
 */
export const make = Effect.fn("MapleEvents.make")(function* (config: MapleEventsConfig = {}) {
	const resolved = yield* resolveResource({
		serviceName: config.serviceName,
		endpoint: config.endpoint,
		region: config.region,
		ingestKey: config.ingestKey,
		sdkType: "server",
	})
	const url = `${Str.replace(/\/$/, "")(resolved.endpoint)}${config.eventsPath ?? "/v1/events"}`
	const ingestKey = resolved.ingestKey ? Redacted.value(resolved.ingestKey) : undefined
	const serviceName = resolved.resource.serviceName
	const clock = yield* Clock.Clock
	const maxBatchSize = Num.max(1, config.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE)
	const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
	// One POST in flight at a time, so a size-triggered flush and the interval
	// never race the same buffer.
	const flushing = yield* Semaphore.make(1)

	let state: EventsState = { _tag: "Open", buffer: [] }
	/** Takes everything buffered; `then` decides whether the buffer stays open for more. */
	const take = (then: EventsState["_tag"]): ReadonlyArray<ProductEventLine> => {
		if (state._tag === "Closed") return []
		const batch = state.buffer
		state = then === "Open" ? { _tag: "Open", buffer: [] } : { _tag: "Closed" }
		return batch
	}
	let warnedAboutName = false
	let warnedAboutOverflow = false
	let warnedAboutTimestamp = false
	let warnedAboutClosed = false
	let warnedAboutKey = false
	let warnedAboutRefused = false
	let lastPostWarnAt: number | undefined

	const warnPost = (error: ProductEventsPostError): void => {
		const now = clock.currentTimeMillisUnsafe()
		if (lastPostWarnAt !== undefined && Num.subtract(now, lastPostWarnAt) < WARN_INTERVAL_MS) return
		lastPostWarnAt = now
		console.warn(`[MapleEvents] ${error.message} (dropping batch)`, error.cause ?? "")
	}
	const warnRefused = (sent: number, accepted: number): void => {
		if (accepted >= sent || warnedAboutRefused) return
		warnedAboutRefused = true
		console.warn(
			`[MapleEvents] Maple stored ${accepted} of ${sent} events. It drops names longer than 128 bytes, names that start with "$" other than $identify, $groupidentify and $screen, and timestamps more than 30 days old or 1 day ahead. A paused ingest key stores nothing.`,
		)
	}
	// Host-app-facing developer warnings, same posture as `warnIfDoomed` in
	// layer.ts: these go to the console, not to the Effect logger, because the
	// SDK's own logger may be exporting to the very endpoint that is misconfigured.
	const warnMissingKey = (): void => {
		if (warnedAboutKey) return
		warnedAboutKey = true
		console.warn(
			"[MapleEvents] no ingest key — set MAPLE_INGEST_KEY or pass `ingestKey`; dropping events",
		)
	}
	const warnClosed = (): void => {
		if (warnedAboutClosed) return
		warnedAboutClosed = true
		console.warn("[MapleEvents] track() after the MapleEvents scope closed; the event was dropped.")
	}
	const warnEmptyName = (): void => {
		if (warnedAboutName) return
		warnedAboutName = true
		console.warn("[MapleEvents] track() needs a non-empty event name; the call was ignored.")
	}
	const warnOverflow = (): void => {
		if (warnedAboutOverflow) return
		warnedAboutOverflow = true
		console.warn(
			`[MapleEvents] more than ${MAX_BUFFERED_EVENTS} events are waiting to be sent; the oldest are dropped. In a backfill, wait for a flush after every few hundred events.`,
		)
	}
	const warnTimestamp = (): void => {
		if (warnedAboutTimestamp) return
		warnedAboutTimestamp = true
		console.warn("[MapleEvents] track() got an invalid timestamp; the event was dropped.")
	}

	const post = (lines: ReadonlyArray<ProductEventLine>) =>
		HttpClientRequest.post(url).pipe(
			HttpClientRequest.setHeaders({
				Authorization: `Bearer ${ingestKey}`,
				"user-agent": `maple-effect-sdk-server/${SDK_VERSION}`,
			}),
			HttpClientRequest.bodyText(
				`${Arr.join(
					Arr.map(lines, (line) => encodeJson(line)),
					"\n",
				)}\n`,
				"application/x-ndjson",
			),
			client.execute,
			Effect.mapError((error) =>
				error.response !== undefined
					? new ProductEventsPostError({
							message: `POST ${url} → ${error.response.status}`,
							status: error.response.status,
						})
					: new ProductEventsPostError({
							message: `POST ${url} failed: ${error.message}`,
							cause: error,
						}),
			),
			Effect.timeoutOrElse({
				duration: POST_TIMEOUT,
				orElse: () =>
					Effect.fail(
						new ProductEventsPostError({
							message: `POST ${url} got no answer in ${Duration.format(POST_TIMEOUT)}`,
						}),
					),
			}),
			// The events are in by now, so a body that does not read, or never ends, says nothing about them.
			Effect.flatMap((response) =>
				HttpClientResponse.schemaBodyJson(AcceptedBody)(response).pipe(
					Effect.timeout(POST_TIMEOUT),
					Effect.option,
				),
			),
			Effect.map(
				Option.match({
					onNone: () => undefined,
					onSome: ({ accepted }) => warnRefused(lines.length, accepted),
				}),
			),
		)

	// One POST per flush: the buffer is capped at MAX_BUFFERED_EVENTS, and a round trip per
	// `maxBatchSize` would cap live throughput below the rate `track` accepts.
	const send = (batch: ReadonlyArray<ProductEventLine>): Effect.Effect<void> => {
		if (batch.length === 0) return Effect.void
		if (ingestKey === undefined) {
			warnMissingKey()
			return Effect.void
		}
		return post(batch).pipe(
			Effect.catchCause((cause) =>
				Effect.sync(() => {
					warnPost(
						Option.getOrElse(
							Cause.findErrorOption(cause),
							() =>
								new ProductEventsPostError({
									message: `POST ${url} failed`,
									cause: Cause.squash(cause),
								}),
						),
					)
				}),
			),
		)
	}

	// Waits for a flush in flight, then takes the rest and closes the buffer in one step.
	const finalFlush: Effect.Effect<void> = flushing.withPermits(1)(
		Effect.suspend(() => send(take("Closed"))),
	)
	const scope = yield* Effect.scope
	/** The flush waiting for the POST in flight. It takes whatever is buffered by then, so callers share it. */
	let queued: Fiber.Fiber<void> | undefined
	// Runs in the client's scope, uninterruptible: neither a caller that gives up nor closing the
	// scope drops the batch it took, and closing waits for its POST.
	const startFlush = Effect.suspend(() => {
		if (queued !== undefined) return Effect.succeed(queued)
		let started = false
		return Effect.forkIn(
			flushing.withPermits(1)(
				Effect.suspend(() => {
					started = true
					queued = undefined
					return send(take("Open"))
				}),
			),
			scope,
			{ uninterruptible: true },
		).pipe(
			Effect.tap((fiber) =>
				Effect.sync(() => {
					if (!started) queued = fiber
				}),
			),
		)
	})
	// A closing scope takes no new fibers and interrupts the fork unstarted. The flush then runs
	// outside it, so `flush` still returns only once what was buffered has been posted.
	const flushWhileClosing = Effect.forkDetach(
		flushing.withPermits(1)(Effect.suspend(() => send(take("Open")))),
		{ uninterruptible: true },
	).pipe(Effect.flatMap(Fiber.await), Effect.asVoid)
	const flush: Effect.Effect<void> = startFlush.pipe(
		Effect.flatMap(Fiber.await),
		Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.void : flushWhileClosing)),
	)

	const track = (name: string, options: TrackOptions = {}): Effect.Effect<void> =>
		Effect.sync(() => {
			const trimmed = typeof name === "string" ? Str.trim(name) : ""
			if (trimmed.length === 0) {
				warnEmptyName()
				return false
			}
			if (state._tag === "Closed") {
				warnClosed()
				return false
			}
			const timestamp = DateTime.make(options.timestamp ?? clock.currentTimeMillisUnsafe())
			if (Option.isNone(timestamp)) {
				warnTimestamp()
				return false
			}
			const buffer = state.buffer
			const set = propertyWrites(options.set)
			const setOnce = propertyWrites(options.setOnce)
			const unset = propertyNames(options.unset)
			const groupSet = propertyWrites(options.groupSet)
			const groupSetOnce = propertyWrites(options.groupSetOnce)
			const groupUnset = propertyNames(options.groupUnset)
			buffer.push({
				name: Str.slice(0, MAX_EVENT_NAME_LENGTH)(trimmed),
				timestamp: DateTime.formatIso(timestamp.value),
				source: "server",
				service_name: serviceName,
				visitor_id: options.visitorId ?? "",
				user_id: options.userId ?? "",
				group_id: options.groupId ?? "",
				session_id: options.sessionId ?? "",
				url: options.url ?? "",
				page_path: options.pagePath ?? "",
				attributes: coerceTrackProps(options.attributes),
				...Option.match(Option.fromUndefinedOr(set), {
					onNone: () => undefined,
					onSome: (set) => ({ set }),
				}),
				...Option.match(Option.fromUndefinedOr(setOnce), {
					onNone: () => undefined,
					onSome: (setOnce) => ({ set_once: setOnce }),
				}),
				...Option.match(Option.fromUndefinedOr(unset), {
					onNone: () => undefined,
					onSome: (unset) => ({ unset }),
				}),
				...Option.match(Option.fromUndefinedOr(groupSet), {
					onNone: () => undefined,
					onSome: (groupSet) => ({ group_set: groupSet }),
				}),
				...Option.match(Option.fromUndefinedOr(groupSetOnce), {
					onNone: () => undefined,
					onSome: (groupSetOnce) => ({ group_set_once: groupSetOnce }),
				}),
				...Option.match(Option.fromUndefinedOr(groupUnset), {
					onNone: () => undefined,
					onSome: (groupUnset) => ({ group_unset: groupUnset }),
				}),
			})
			if (buffer.length > MAX_BUFFERED_EVENTS) {
				buffer.splice(0, Num.subtract(buffer.length, MAX_BUFFERED_EVENTS))
				warnOverflow()
			}
			return buffer.length >= maxBatchSize
		}).pipe(
			// Not awaited, so `track` returns at once.
			Effect.flatMap((full) => (full ? startFlush : Effect.void)),
			Effect.asVoid,
		)

	const identify = (userId: string, options: IdentifyOptions = {}): Effect.Effect<void> =>
		track(IDENTIFY_EVENT, { ...options, userId })

	const groupIdentify = (
		groupId: string,
		properties: TrackProps,
		options: GroupIdentifyOptions = {},
	): Effect.Effect<void> =>
		track(GROUP_IDENTIFY_EVENT, {
			groupId,
			groupSet: properties,
			groupSetOnce: options.setOnce,
			groupUnset: options.unset,
			timestamp: options.timestamp,
		})

	const interval = config.flushInterval ?? DEFAULT_FLUSH_INTERVAL
	if (Duration.toMillis(interval) > 0) {
		yield* Effect.forkScoped(flush.pipe(Effect.schedule(Schedule.spaced(interval))))
	}
	// Scope close (layer teardown / `dispose()`) drains what is left and closes the buffer.
	yield* Effect.addFinalizer(() => finalFlush)

	return { track, identify, groupIdentify, flush } satisfies MapleEventsApi
})

/**
 * `MapleEvents` service backed by `FetchHttpClient`. Provide it alongside
 * `Maple.layer`; the scope that owns it flushes on close.
 */
export const layer = (config: MapleEventsConfig = {}): Layer.Layer<MapleEvents> =>
	Layer.effect(MapleEvents, make(config)).pipe(Layer.provide(FetchHttpClient.layer))

export interface MapleEventsHandle {
	/** Buffer one event. Fire-and-forget; never throws. */
	readonly track: (name: string, options?: TrackOptions) => void
	/** Write a user's properties. Fire-and-forget; never throws. */
	readonly identify: (userId: string, options?: IdentifyOptions) => void
	/** Set an account's properties. Fire-and-forget; never throws. */
	readonly groupIdentify: (groupId: string, properties: TrackProps, options?: GroupIdentifyOptions) => void
	/** Post everything buffered now. Never rejects. */
	readonly flush: () => Promise<void>
	/** Final flush, then release the runtime. Never rejects. */
	readonly dispose: () => Promise<void>
}

/**
 * Promise-land handle for apps that are not (yet) Effect end to end. Owns its
 * own runtime; call `dispose()` on shutdown so the last batch goes out.
 */
export const makeHandle = (config: MapleEventsConfig = {}): MapleEventsHandle => {
	const runtime = ManagedRuntime.make(layer(config))
	const swallow = (promise: Promise<unknown>): Promise<void> =>
		promise.then(
			() => undefined,
			() => undefined,
		)
	return {
		track: (name, options) => {
			void swallow(runtime.runPromise(MapleEvents.use((events) => events.track(name, options))))
		},
		identify: (userId, options) => {
			void swallow(runtime.runPromise(MapleEvents.use((events) => events.identify(userId, options))))
		},
		groupIdentify: (groupId, properties, options) => {
			void swallow(
				runtime.runPromise(
					MapleEvents.use((events) => events.groupIdentify(groupId, properties, options)),
				),
			)
		},
		flush: () => swallow(runtime.runPromise(MapleEvents.use((events) => events.flush))),
		dispose: () => swallow(runtime.dispose()),
	}
}
