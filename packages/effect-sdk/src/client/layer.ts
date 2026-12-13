import type { MapleRegion } from "@maple/browser-session"
import { Array as Arr, Duration, Effect, Layer, Number as Num } from "effect"
import { OtlpExporter } from "effect/observability"
import type { DropOptions } from "../shared/export-drop.js"
import type { MapleSpanOptions } from "../shared/span-options.js"
import { makeWith } from "./flushable.js"
import type { ClientReplayConfig } from "./replay-loader.js"
import { type IdentifyInput, type PrivacyOptions, type TrackProps, track as trackEvent } from "./track.js"
import { clearIdentity as clearIdentityUser, identify as identifyUser } from "./user.js"

export interface MapleClientConfig extends MapleSpanOptions, DropOptions {
	/** The service name reported in traces, logs, and metrics. */
	readonly serviceName: string
	/**
	 * Region your Maple organization lives in: `"us"` (default,
	 * `https://ingest.maple.dev`) or `"eu"` (`https://ingest.eu.maple.dev`).
	 * Ignored when `endpoint` is set.
	 */
	readonly region?: MapleRegion | undefined
	/** Maple ingest endpoint URL. Overrides `region`; use it for a proxy or self-hosted ingest. */
	readonly endpoint?: string | undefined
	/** Sent as `Authorization: Bearer …`, and nothing else; unset behind a proxy that adds it. */
	readonly ingestKey?: string | undefined
	/** Service version or commit SHA. */
	readonly serviceVersion?: string | undefined
	/**
	 * Logical group this service belongs to, emitted as the OTel
	 * `service.namespace` resource attribute. Optional — only stamped when set.
	 */
	readonly serviceNamespace?: string | undefined
	/** Deployment environment (e.g. "production", "staging"). */
	readonly environment?: string | undefined
	/** Additional resource attributes merged into the telemetry resource. */
	readonly attributes?: Record<string, unknown> | undefined
	/**
	 * Post session metadata rows for the standalone session so it appears in
	 * Maple's Sessions UI (list entry + linked traces, no replay recording).
	 * Default `true`; no-ops when `@maple-dev/browser` is on the page (it owns
	 * the session rows) or without a browser DOM.
	 */
	readonly emitSessionMeta?: boolean | undefined
	/**
	 * rrweb session replay for this app, recorded by the shared Maple replay
	 * engine (loaded lazily in a code-split chunk). Default enabled with
	 * sampleRate 1 and inputs masked — set `{ enabled: false }` to opt out.
	 */
	readonly replay?: ClientReplayConfig | undefined
	/**
	 * Consent gating, persistent-visitor-id storage, and whether `identify()`'s
	 * email reaches the warehouse. Defaults capture everything except where a
	 * browser signals otherwise: Global Privacy Control suppresses the
	 * persistent visitor id (capture itself continues, anonymously).
	 */
	readonly privacy?: PrivacyOptions | undefined
	/** Skip Effect log spans in OTLP log attributes. Default `false`. */
	readonly excludeLogSpans?: boolean | undefined
	/** @deprecated The browser engine sends at most 1000 items per request; this is ignored. */
	readonly maxBatchSize?: number | undefined
	/** @deprecated The browser engine buffers up to 10,000 items per signal; this is ignored. */
	readonly maxQueueSize?: number | undefined
	/**
	 * How often spans and logs are sent. With both set, the shorter one is used for
	 * both. Default 5 seconds. Pending telemetry is also sent when the page is hidden
	 * or unloads.
	 */
	readonly tracerExportInterval?: Duration.Input | undefined
	/** See `tracerExportInterval`. */
	readonly loggerExportInterval?: Duration.Input | undefined
	/** @deprecated Metrics go out with spans and logs, every `tracerExportInterval`. */
	readonly metricsExportInterval?: Duration.Input | undefined
	/** Longest the final flush may take when the layer is released. Default: 3 seconds. */
	readonly shutdownTimeout?: Duration.Input | undefined
}

const DEFAULT_EXPORT_INTERVAL_MS = 5_000
const DEFAULT_SHUTDOWN_TIMEOUT = Duration.seconds(3)

const exportIntervalMs = (config: MapleClientConfig): number => {
	const intervals = Arr.flatMap([config.tracerExportInterval, config.loggerExportInterval], (input) =>
		input === undefined ? [] : [Duration.toMillis(Duration.fromInputUnsafe(input))],
	)
	return Arr.isReadonlyArrayNonEmpty(intervals)
		? Num.max(1, Arr.min(intervals, Num.Order))
		: DEFAULT_EXPORT_INTERVAL_MS
}

/**
 * Create an Effect Layer that provides OpenTelemetry traces, logs, and metrics
 * configured for Maple in browser environments.
 *
 * Unlike the server layer, all configuration must be provided programmatically
 * since browsers don't have access to environment variables.
 *
 * It runs the same engine as `MapleFlush.make`, scoped to the layer: telemetry is
 * sent on an interval and when the page is hidden or unloads, and the rest is sent
 * when the layer is released. Unlike `MapleFlush.make` it leaves the page's global
 * error handlers and Web Vitals alone. `OtlpExporter.Flusher` sends what is pending.
 *
 * @example
 * ```typescript
 * import { Maple } from "@maple-dev/effect-sdk/client"
 * import { Effect } from "effect"
 *
 * const TracerLive = Maple.layer({
 *   serviceName: "my-frontend",
 *   ingestKey: "maple_pk_...",
 *   region: "eu", // omit for the US region
 * })
 *
 * const program = Effect.log("Hello!").pipe(Effect.withSpan("hello"))
 * Effect.runPromise(program.pipe(Effect.provide(TracerLive)))
 * ```
 */
export const layer = (config: MapleClientConfig): Layer.Layer<OtlpExporter.Flusher> =>
	Layer.unwrap(
		Effect.acquireRelease(
			Effect.sync(() =>
				makeWith(
					{
						...config,
						autoFlushInterval: exportIntervalMs(config),
						captureGlobalErrors: false,
						webVitals: false,
					},
					// Matches the stock `OtlpTracer` this layer used before, so existing stack
					// traces (and the error fingerprints hashed from them) don't move.
					{ includeCauseInStack: true },
				),
			),
			(telemetry) => {
				// Best-effort: teardown must not crash on a session transport, nor wait on a slow collector.
				const dispose = Effect.promise(() => telemetry.dispose().catch(() => undefined))
				// Effect's exporters capped teardown at 3s; keep that bound unless the caller raises it.
				return Effect.asVoid(
					Effect.timeoutOption(dispose, config.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT),
				)
			},
		).pipe(
			Effect.map((telemetry) =>
				Layer.merge(
					telemetry.layer,
					Layer.succeed(OtlpExporter.Flusher, {
						flush: Effect.promise(() => telemetry.flush()),
						register: () => Effect.void,
					}),
				),
			),
		),
	)

/**
 * Effect-idiomatic form of `identify` — attach (or replace) the end-user
 * identity on the active Maple browser session. From this point on it is
 * written to the session's next-posted metadata row and the id is stamped as
 * `user.id` on every span the client tracer creates. Idempotent; safe to run
 * repeatedly (e.g. once a login flow resolves the user).
 *
 * Pass a bare id, or the full identity to get grouping by company/team in the
 * Sessions UI.
 *
 * @example
 * ```typescript
 * import { Maple } from "@maple-dev/effect-sdk/client"
 * yield* Maple.identify(user.id)
 * yield* Maple.identify({ id: user.id, email: user.email, groupId: org.id, groupName: org.name })
 * ```
 */
export const identify = (input?: IdentifyInput): Effect.Effect<void> => Effect.sync(() => identifyUser(input))

/**
 * Effect-idiomatic form of `track` — record a custom product event against the
 * active session. It lands as a `session_events` row, so it shows up inline in
 * the session transcript next to the clicks and requests around it.
 *
 * Safe to run before the SDK finishes initializing: events are queued (capped)
 * and drained once the session starts.
 *
 * @example
 * ```typescript
 * import { Maple } from "@maple-dev/effect-sdk/client"
 * yield* Maple.track("checkout_completed", { plan: "pro", seats: 5 })
 * ```
 */
export const track = (name: string, props?: TrackProps): Effect.Effect<void> =>
	Effect.sync(() => trackEvent(name, props))

/**
 * Effect-idiomatic form of `clearIdentity` — drop the end-user id from the
 * active Maple browser session (the inverse of `identify`). From this point on
 * metadata rows and spans go back to anonymous (no `user.id` stamp). Call this
 * when a login flow signs the user out; the session itself continues.
 *
 * @example
 * ```typescript
 * import { Maple } from "@maple-dev/effect-sdk/client"
 * yield* Maple.clearIdentity
 * ```
 */
export const clearIdentity: Effect.Effect<void> = Effect.sync(() => clearIdentityUser())
