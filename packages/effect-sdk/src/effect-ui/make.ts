// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { MessageLog, Renderer } from "@effect/ui"
import { Duration, Effect, Layer, Tracer } from "effect"
import {
	type FlushableTelemetry,
	type MapleClientFlushableConfig,
	make as makeFlushable,
} from "../client/flushable.js"
import { withIntegration } from "../client/flushable-integration.js"
import { type CommandArgsPolicy, makeArgsScrubber } from "../foldkit/args.js"
import type { CaptureExceptionOptions } from "../shared/flushable-tracer.js"
import { makeEffectUiTracing } from "./tracing.js"

type SlowPhase = "Update" | "View" | "Flush"

export interface MapleEffectUiOptions {
	/**
	 * Which Command args become span attributes, as `maple.effect_ui.arg.<key>`. Default
	 * `"ids"`: args whose key ends in `Id`/`Ids`, booleans and nulls export, every other
	 * value exports as `[redacted]`. `{ allow: ["provider"] }` adds keys by name.
	 */
	readonly commandArgs?: CommandArgsPolicy | undefined
	/**
	 * Commands exported even when they finish without starting a child span. By default
	 * such a Command is UI work (focus, scroll, a timer) and is dropped. Failed Commands
	 * always export.
	 */
	readonly keepCommands?: ReadonlyArray<string> | undefined
	/**
	 * Report slow `update`, view and render flush phases as spans. Default thresholds:
	 * update 16ms, view 50ms, flush 50ms. `false` turns it off.
	 */
	readonly slowPhases?: false | Partial<Record<SlowPhase, number>> | undefined
}

export interface MapleEffectUiObserveOptions extends MapleEffectUiOptions {
	/** Where a failed instance is reported, e.g. the app's `MapleFlush` telemetry. */
	readonly captureException: (cause: unknown, options?: CaptureExceptionOptions) => void
}

export interface MapleEffectUiConfig extends MapleClientFlushableConfig, MapleEffectUiOptions {}

export interface MapleEffectUi extends FlushableTelemetry {
	/** The telemetry and the runtime observation: provide it to `BrowserHost.mount`. */
	readonly layer: Layer.Layer<never>
}

const DEFAULT_SLOW = { Update: 16, View: 50, Flush: 50 } satisfies Record<SlowPhase, number>

/**
 * Observes the Effect UI trees mounted with this Layer, on the tracer already in context:
 * Command and query spans with `maple.effect_ui.*` attributes, failed instances through
 * `captureException`, and slow phases as spans. It provides the runtime's `MessageLog`, fanned
 * out with the one already in context.
 *
 * @example
 * ```ts
 * import { MapleEffectUi } from "@maple-dev/effect-sdk/effect-ui"
 *
 * const observed = MapleEffectUi.observe({ captureException: telemetry.captureException })
 * BrowserHost.mountEffect(App, props, element).pipe(Effect.provide(observed))
 * ```
 */
export const observe = (options: MapleEffectUiObserveOptions): Layer.Layer<never> => {
	const tracing = makeEffectUiTracing({
		keepCommands: new Set(options.keepCommands ?? []),
		scrubArgs: makeArgsScrubber(options.commandArgs),
		captureException: options.captureException,
	})
	const thresholds = options.slowPhases === false ? undefined : { ...DEFAULT_SLOW, ...options.slowPhases }
	const slow =
		thresholds === undefined
			? Layer.empty
			: Renderer.slowPhases({
					update: Duration.millis(thresholds.Update),
					view: Duration.millis(thresholds.View),
					flush: Duration.millis(thresholds.Flush),
					onSlow: tracing.recordSlow,
				})
	return Layer.mergeAll(
		Layer.effect(Tracer.Tracer, Effect.map(Effect.tracer, tracing.wrap)),
		// Beside any log already provided (DevTools, a test host), not in its place.
		Layer.effect(
			MessageLog.MessageLog,
			Effect.map(Effect.service(MessageLog.MessageLog), (outer) =>
				MessageLog.fanoutAll([outer, tracing.messageLog]),
			),
		),
		slow,
	)
}

/**
 * Maple telemetry for an Effect UI app: the buffered client tracer (`MapleFlush.make`) with
 * session replay, plus `observe` on top of it.
 *
 * @example
 * ```ts
 * import { MapleEffectUi } from "@maple-dev/effect-sdk/effect-ui"
 *
 * const maple = MapleEffectUi.make({ serviceName: "acme-web", ingestKey: "maple_pk_..." })
 *
 * Effect.runFork(Layer.launch(BrowserHost.mount(App, {}, root).pipe(Layer.provide(maple.layer))))
 * ```
 */
export const make = (config: MapleEffectUiConfig): MapleEffectUi => {
	const telemetry = makeFlushable(withIntegration({ ...config }, {}))
	const observed = observe({
		...config,
		captureException: (cause, options) => {
			telemetry.captureException(cause, options)
			// A root that failed stops sending anything that would trigger a flush.
			void telemetry.flush()
		},
	})
	return { ...telemetry, layer: observed.pipe(Layer.provideMerge(telemetry.layer)) }
}
