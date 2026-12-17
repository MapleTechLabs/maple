// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { scrubUrl } from "@maple/browser-session"
import { Array as Arr, Duration, Effect, Layer, String as Str, Tracer } from "effect"
import { MessageLog, Renderer } from "effect/ui"
import { withIntegration } from "../client/flushable-integration.js"
import {
	type FlushableTelemetry,
	type MapleClientFlushableConfig,
	make as makeFlushable,
} from "../client/flushable.js"
import { bootTiming, documentStartNanos } from "../client/navigation-timing.js"
import { type CommandArgsPolicy, makeArgsScrubber } from "../foldkit/args.js"
import type { CaptureExceptionOptions } from "../shared/flushable-tracer.js"
import { nowNanos } from "../shared/time.js"
import { makeNavigations, type Navigations } from "./navigation.js"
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
	/** Navigation spans root Command and query spans are parented under (`make` sets these up). */
	readonly navigations?: Navigations | undefined
}

export interface MapleEffectUiConfig extends MapleClientFlushableConfig, MapleEffectUiOptions {
	/**
	 * Span name suffix for a navigation, from the URL path: a route name like `ServiceDetail`, never
	 * the raw path (it can hold ids). With it, `make` opens a `pageload <route>` span from the
	 * document's navigation start, which web vitals link to, and `navigated` opens `navigate <route>`.
	 */
	readonly routeName?: ((pathname: string) => string) | undefined
}

export interface MapleEffectUi extends FlushableTelemetry {
	/** The telemetry and the runtime observation: provide it to `BrowserHost.mount`. */
	readonly layer: Layer.Layer<never>
	/** The app moved to `pathname` (a link, Back or Forward): a `navigate <route>` span starts. */
	readonly navigated: (pathname: string) => void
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
		onMessage: options.navigations?.event,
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
	const navigations = options.navigations
	return Layer.mergeAll(
		Layer.effect(
			Tracer.Tracer,
			Effect.map(Effect.tracer, (tracer) =>
				tracing.wrap(navigations === undefined ? tracer : navigations.wrap(tracer)),
			),
		),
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
/**
 * Whether a pending child's name may go on a capped navigation. A `dropSpan` predicate needs the
 * finished span, so with one set no names are copied.
 */
const exportableName = (config: MapleEffectUiConfig): ((name: string) => boolean) => {
	// Snapshot the rules at startup, as the exporter does (Array.from always copies).
	const hasPredicate = config.dropSpan !== undefined
	const prefixes = Array.from(config.dropSpanNames ?? [])
	return (name) => !hasPredicate && !Arr.some(prefixes, (prefix) => Str.startsWith(prefix)(name))
}

export const make = (config: MapleEffectUiConfig): MapleEffectUi => {
	const routeName = config.routeName
	const navigations =
		routeName === undefined ? undefined : makeNavigations({ isNameExportable: exportableName(config) })
	const telemetry = makeFlushable(
		withIntegration(
			{ ...config },
			navigations === undefined ? {} : { pageloadLink: navigations.pageloadLink },
		),
	)
	if (navigations !== undefined && routeName !== undefined && typeof window !== "undefined")
		navigations.start({
			kind: "pageload",
			route: routeName(window.location.pathname),
			path: scrubUrl(window.location.pathname),
			// The page load began at navigation start, not when the app's JS got here.
			startTime: documentStartNanos(),
			attributes: bootTiming(),
		})
	const observed = observe({
		...config,
		navigations,
		captureException: (cause, options) => {
			telemetry.captureException(cause, options)
			// A root that failed stops sending anything that would trigger a flush.
			void telemetry.flush()
		},
	})
	// A hidden page paints no frame: the open navigation stops waiting on children that wait for one.
	const onVisibilityChange = navigations?.visibilityChanged
	if (onVisibilityChange !== undefined && typeof document !== "undefined")
		document.addEventListener("visibilitychange", onVisibilityChange)
	return {
		...telemetry,
		dispose: () => {
			if (onVisibilityChange !== undefined && typeof document !== "undefined")
				document.removeEventListener("visibilitychange", onVisibilityChange)
			return telemetry.dispose()
		},
		layer: observed.pipe(Layer.provideMerge(telemetry.layer)),
		navigated: (pathname) => {
			if (navigations === undefined || routeName === undefined) return
			navigations.start({
				kind: "navigate",
				route: routeName(pathname),
				path: scrubUrl(pathname),
				startTime: nowNanos(),
			})
		},
	}
}
