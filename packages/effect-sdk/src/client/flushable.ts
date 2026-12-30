// Browser telemetry preset with explicit and unload-triggered flushes for
// buffered traces, logs, and metric snapshots. Transport uses keepalive fetch:
// unlike sendBeacon it can carry the ingest key's Authorization header. The
// browser caps a document's in-flight keepalive bodies at 64 KiB combined, so
// every POST reserves from the budget shared with the session writes, within
// OTLP's share of it, and goes out as a plain request past that.

import {
	hasConsent,
	type MapleRegion,
	onConsentChange,
	OTLP_UNLOAD_TAIL_BYTES,
	otlpKeepaliveRoom,
	postToIngest,
	resolveIngestEndpoint,
	scrubUrl,
	warnIfKeylessMapleIngest,
} from "@maple/browser-session"
import { isCommitSha } from "@maple/browser-session/commit-sha"
import {
	claimPageSignal,
	type ErrorSource,
	markReported,
	notifyErrorRecorded,
	wasReported,
} from "@maple/sdk-core"
import { Duration, Layer, Number as Num, Redacted, String as Str, Option } from "effect"
import {
	buildResolved,
	finalFlush,
	type FlushMode,
	type FlushTransport,
	guardFlush,
	makeSerializedFlush,
	type Resolved,
	type ResourceInput,
	regularFlush,
	runFlush,
	makeSignalState,
	encodeOtlpJson,
	ExportRejected,
	parseRetryAfter,
} from "../shared/flush-core.js"
import { type DropOptions, makeDropReporter } from "../shared/export-drop.js"
import { type LogBuffer, makeLogBuffer } from "../shared/flushable-logger.js"
import { makeMetricBuffer } from "../shared/flushable-metrics.js"
import { type CaptureExceptionOptions, makeSpanBuffer, type SpanBuffer } from "../shared/flushable-tracer.js"
import { randomDouble } from "../shared/random.js"
import type { MapleSpanOptions, SpanFilterInput } from "../shared/span-options.js"
import { nowMillis } from "../shared/time.js"
import { SDK_VERSION } from "../version.js"
import { browserDocument, browserNavigator, browserResourceAttributes } from "./browser-globals.js"
import { type ClientErrorOptions, makeNoiseFilter } from "./error-noise.js"
import { integrationOf } from "./flushable-integration.js"
import { type ClientReplayConfig, startClientSession } from "./replay-loader.js"
import { withSessionLink } from "./session-link.js"
import type { PrivacyOptions } from "./track.js"

/** Default auto-flush cadence (ms), matching `Otlp.layerJson`'s 5s export interval. */
const DEFAULT_AUTO_FLUSH_MS = 5_000

/** Abort a POST after this long, plus an allowance per KiB of body, so it cannot block the flush queue. */
const POST_TIMEOUT_MS = 30_000
const POST_TIMEOUT_MS_PER_KIB = 10

const browserInstanceId =
	globalThis.crypto?.randomUUID?.() ??
	`browser-${nowMillis().toString(36)}-${Str.slice(2)(randomDouble().toString(36))}`

export interface MapleClientFlushableConfig extends MapleSpanOptions, DropOptions {
	/** Service name reported in traces, logs, and metrics. */
	readonly serviceName: string
	/**
	 * Region your Maple organization lives in: `"us"` (default,
	 * `https://ingest.maple.dev`) or `"eu"` (`https://ingest.eu.maple.dev`).
	 * Ignored when `endpoint` is set.
	 */
	readonly region?: MapleRegion | undefined
	/** Maple ingest endpoint URL. Overrides `region`; use it for a proxy or self-hosted ingest. */
	readonly endpoint?: string | undefined
	/**
	 * Sent as `Authorization: Bearer …`, and nothing else. When unset, telemetry,
	 * replay and session rows still send, headerless, for a proxy in front of
	 * `endpoint` to authenticate.
	 */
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
	/** Additional resource attributes (highest precedence). */
	readonly attributes?: Record<string, unknown> | undefined
	/** Skip Effect log spans in OTLP log attributes. Default `false`. */
	readonly excludeLogSpans?: boolean | undefined
	/** OTLP traces path appended to `endpoint`. Default `/v1/traces`. */
	readonly tracesPath?: string | undefined
	/** OTLP logs path appended to `endpoint`. Default `/v1/logs`. */
	readonly logsPath?: string | undefined
	/** OTLP metrics path appended to `endpoint`. Default `/v1/metrics`. */
	readonly metricsPath?: string | undefined
	/**
	 * Background auto-flush cadence in milliseconds. Default `5000`. Set to `0`
	 * or `false` to disable and flush purely on demand (note: the in-memory
	 * buffer caps at 10k items, so a long-lived tab that never flushes will
	 * eventually drop new spans).
	 */
	readonly autoFlushInterval?: number | false | undefined
	/**
	 * Register `pagehide` + `visibilitychange→hidden` listeners that flush the
	 * buffer before the tab goes away. Default `true`. No-ops when there's no
	 * `addEventListener` (SSR / non-DOM runtime).
	 */
	readonly flushOnUnload?: boolean | undefined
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
	 * Capture uncaught errors and unhandled promise rejections from the page and
	 * record them as error spans. Default `true`.
	 *
	 * Without this the SDK only ever sees failures that happened *inside* an
	 * Effect span, which in a browser is the minority of them — a React render
	 * crash, a throw in an event handler and a floating rejected promise all
	 * bypass Effect entirely and would otherwise never reach Maple.
	 */
	readonly captureGlobalErrors?: boolean | undefined
	/**
	 * Which captured errors to drop, from the page's global handlers and from
	 * `captureException`. Errors that fail an Effect span are not filtered here;
	 * see `isAnticipatedError`.
	 */
	readonly errors?: ClientErrorOptions | undefined
	/**
	 * Consent gating, persistent-visitor-id storage, and whether `identify()`'s
	 * email reaches the warehouse. Defaults capture everything except where a
	 * browser signals otherwise: Global Privacy Control suppresses the
	 * persistent visitor id (capture itself continues, anonymously).
	 */
	readonly privacy?: PrivacyOptions | undefined
	/**
	 * Report LCP, CLS, INP, FCP and TTFB as `browser.web_vital` log events (the
	 * `web-vitals` library, loaded in a code-split chunk). Default `false`.
	 */
	readonly webVitals?: boolean | undefined
}

export interface FlushableTelemetry {
	/**
	 * Effect Layer installing the buffer-backed OTLP tracer (with replay-session
	 * linking) + Effect logger. Must live in the same runtime as your
	 * instrumented code.
	 */
	readonly layer: Layer.Layer<never>
	/**
	 * Record an error that never passed through an Effect span — the escape
	 * hatch for the places a browser throws outside Effect. The canonical caller
	 * is a React error boundary, which catches the error and, unless it reports
	 * it here, is the reason nobody ever hears about the crash.
	 *
	 * BOUNDARY: a thrown value is unparsed by definition — JavaScript can throw
	 * anything. It is narrowed on the way into the exception event.
	 */
	readonly captureException: (error: unknown, options?: CaptureExceptionOptions) => void
	/** Drain the buffers and POST them now (keepalive while the body fits the budget). Never rejects. */
	readonly flush: () => Promise<void>
	/**
	 * Remove unload listeners, stop the auto-flush timer, then do one final flush.
	 * Afterwards `flush` and `layer` do nothing, and a second call returns the first.
	 */
	readonly dispose: () => Promise<void>
}

/** Keepalive-budgeted POST (see file header), aborted when it takes too long. */
const postOtlp = (url: string, headers: Record<string, string>, body: unknown) => {
	const json = encodeOtlpJson(body)
	const timeoutMs = Num.sum(
		POST_TIMEOUT_MS,
		Num.multiply(Num.divideUnsafe(json.length, 1024), POST_TIMEOUT_MS_PER_KIB),
	)
	const controller = new AbortController()
	const timer = setTimeout(
		() =>
			controller.abort(
				new Error(`OTLP POST timed out after ${Num.round(Duration.toSeconds(timeoutMs), 0)}s`),
			),
		timeoutMs,
	)
	return postToIngest(url, headers, json, true, { signal: controller.signal, otlp: true }).finally(() =>
		clearTimeout(timer),
	)
}

const buildBrowserAttributes = (config: MapleClientFlushableConfig): Record<string, unknown> => {
	const attributes: Record<string, unknown> = {
		...browserResourceAttributes(),
		"maple.sdk.type": "client",
		"service.instance.id": browserInstanceId,
	} satisfies Record<string, unknown>
	if (config.environment) {
		// Dual-emit: legacy key (pre-extracted by Tinybird MVs) + the canonical
		// resource attribute. Keep both until the MVs coalesce them.
		attributes["deployment.environment"] = config.environment
		attributes["deployment.environment.name"] = config.environment
	}
	// `serviceVersion` may be a semver release string, which belongs in
	// `service.version` but not in `vcs.*` — only a SHA-shaped value is stamped.
	if (isCommitSha(config.serviceVersion)) {
		attributes["vcs.ref.head.revision"] = config.serviceVersion
	}
	if (config.serviceNamespace) attributes["service.namespace"] = config.serviceNamespace
	if (config.attributes) Object.assign(attributes, config.attributes)
	return attributes
}

export const make = (config: MapleClientFlushableConfig): FlushableTelemetry => makeWith(config, {})

/**
 * The browser engine behind both client presets. `spanDefaults` carries what a preset
 * fixes for its spans and does not expose, such as `Maple.layer`'s stack format.
 */
export const makeWith = (
	config: MapleClientFlushableConfig,
	spanDefaults: Pick<SpanFilterInput, "includeCauseInStack">,
): FlushableTelemetry => {
	const integration = integrationOf(config)
	const endpoint = resolveIngestEndpoint({ endpoints: [config.endpoint], regions: [config.region] })
	warnIfKeylessMapleIngest({
		logPrefix: "[MapleClientSDK]",
		endpoint,
		hasIngestKey: Boolean(config.ingestKey),
		hint: "Pass `ingestKey`, or point `endpoint` at a proxy that adds it.",
	})
	const clientSession = startClientSession({
		endpoint,
		ingestKey: config.ingestKey,
		serviceName: config.serviceName,
		environment: config.environment,
		serviceVersion: config.serviceVersion,
		replay: config.replay,
		emitSessionMeta: config.emitSessionMeta,
		errors: config.errors,
		privacy: config.privacy,
	})

	// Each time the page goes away or offline. A request in flight across one was cancelled
	// by the browser, so its transport failure is not the app's.
	let connectionLosses = 0
	let lastLossReason = ""
	const noteLost = (reason: string): void => {
		connectionLosses = Num.increment(connectionLosses)
		lastLossReason = reason
	}
	const watchConnection = () => {
		const lossesAtStart = connectionLosses
		return (): string | undefined => {
			if (browserNavigator()?.onLine === false) return "offline"
			if (browserDocument()?.visibilityState === "hidden") return "page_hidden"
			return connectionLosses !== lossesAtStart ? lastLossReason : undefined
		}
	}

	const reportDrop = makeDropReporter({
		onDrop: config.onDrop,
		logPrefix: "[MapleClientSDK]",
		hasFixedQueue: true,
	})
	const spans: SpanBuffer = makeSpanBuffer({
		...config,
		...spanDefaults,
		onFull: reportDrop("traces", "queue_full"),
		watchConnection,
	})
	const logs: LogBuffer = makeLogBuffer({
		onFull: reportDrop("logs", "queue_full"),
		excludeLogSpans: config.excludeLogSpans,
	})
	const metrics = makeMetricBuffer()
	const setCaptureAllowed = (allowed: boolean): void => {
		spans.setDisabled(!allowed)
		logs.setDisabled(!allowed)
		metrics.setDisabled(!allowed)
	}
	setCaptureAllowed(hasConsent())
	// Consent is page-wide: another SDK copy can turn the gate on after this one started.
	const stopConsentListener = onConsentChange(setCaptureAllowed)
	let stopWebVitals: (() => void) | undefined
	let disposed = false
	// Leased page-wide: with `@maple-dev/browser` also on the page, one of the two reports them.
	const releaseWebVitals =
		config.webVitals === true && browserDocument() !== undefined
			? claimPageSignal("webVitals")
			: undefined
	if (releaseWebVitals !== undefined) {
		void (integration.loadWebVitals ?? (() => import("@maple/sdk-core/browser/web-vitals")))()
			.then(({ startWebVitals }) => {
				if (disposed) return
				stopWebVitals = startWebVitals(logs.push, () => integration.pageloadLink?.())
			})
			.catch((cause: unknown) => console.warn("[MapleClientSDK] web vitals failed to load", cause))
	}
	// `withSessionLink` overrides only the Tracer reference, keeping the logger.
	const layer = withSessionLink(Layer.mergeAll(spans.tracerLayer, logs.loggerLayer, metrics.layer))

	// Config is fully programmatic in the browser — resolve eagerly. No
	// `process.env`, no server `resolveResource` (keeps this out of the client
	// bundle).
	const resource: ResourceInput = {
		endpoint,
		ingestKey: config.ingestKey ? Redacted.make(config.ingestKey) : undefined,
		resource: {
			serviceName: config.serviceName,
			serviceVersion: config.serviceVersion,
			attributes: buildBrowserAttributes(config),
		},
	}
	const resolved: Resolved = buildResolved(resource, {
		tracesPath: config.tracesPath,
		logsPath: config.logsPath,
		metricsPath: config.metricsPath,
		userAgent: `maple-effect-sdk-client/${SDK_VERSION}`,
		keyless: "send",
	})

	const tracesState = makeSignalState()
	const logsState = makeSignalState()
	const metricsState = makeSignalState()

	// A request rejected around `pagehide` is not restored, cooled down or
	// logged: an unloading document rejects keepalive fetches that ingest still
	// receives. It also terminates its plain requests, and those are not sent
	// again after a back/forward-cache restore either. "Around" means sent
	// between `pagehide` and `pageshow`, or in flight when a `pagehide` fired.
	let unloading = false
	let pageHides = 0
	const transport: FlushTransport = {
		post: async (url, headers, body) => {
			const sentUnloading = unloading
			const sentPageHides = pageHides
			const res = await postOtlp(url, headers, body).catch(async (cause: unknown) => {
				// The browser can reject between two listeners of one `pagehide`,
				// before ours has run. A task later they all have, and a document
				// that is gone never gets that far.
				await new Promise((resolve) => setTimeout(resolve, 0))
				if (sentUnloading || pageHides !== sentPageHides) return undefined
				throw cause
			})
			// A non-2xx is ingest's answer: the flush retries, splits or drops the batch by status.
			if (res && !res.ok)
				throw new ExportRejected({
					status: res.status,
					retryAfterMs: parseRetryAfter(res.retryAfter),
				})
		},
	}

	// Never rejects: fired as `void` from the auto-flush timer and the unload handlers.
	const drain = guardFlush("[MapleClientSDK]", async (mode: FlushMode): Promise<void> => {
		if (!hasConsent()) {
			spans.drain()
			logs.drain()
			metrics.drain()
			return
		}
		await runFlush({
			resolved,
			spans,
			logs,
			metrics,
			tracesState,
			logsState,
			metricsState,
			transport,
			logPrefix: "[MapleClientSDK]",
			reportDrop,
			mode,
			// Consent can be withdrawn while the first final POST is in flight.
			canSend: hasConsent,
		})
	})
	// One queue for every drain, so none races another over the buffers and
	// cooldowns. Unload drains start at once (`now`): the document may not live to
	// see a queued one start. A hidden tab usually comes back, so only `pagehide`
	// ignores the cooldown.
	const serialized = makeSerializedFlush(drain)
	// The newest items get the keepalive room that is left at that moment.
	const unloadTailBytes = (): number => Num.min(OTLP_UNLOAD_TAIL_BYTES, otlpKeepaliveRoom())
	/** Set by the first `dispose()`: later flushes and disposes do nothing more. */
	let disposal: Promise<void> | undefined
	const flush = (): Promise<void> => (disposal === undefined ? serialized(regularFlush) : Promise.resolve())

	const intervalMs =
		config.autoFlushInterval === undefined
			? DEFAULT_AUTO_FLUSH_MS
			: config.autoFlushInterval === false
				? 0
				: config.autoFlushInterval
	let timer: ReturnType<typeof setInterval> | undefined
	if (intervalMs > 0) {
		timer = setInterval(() => {
			void flush()
		}, intervalMs)
		;(timer as { unref?: () => void }).unref?.()
	}

	const isNoise = makeNoiseFilter(config.errors)

	/**
	 * One error reaching two paths must still be one issue. React rethrows a
	 * boundary-caught error in development, so a boundary that reports it *and*
	 * `window.onerror` would otherwise fingerprint the same crash twice. The
	 * claim is page-wide, so `@maple-dev/browser` on the same page skips it too.
	 */
	const record = (
		error: unknown,
		options: CaptureExceptionOptions,
		source: ErrorSource,
		filename?: string,
	): void => {
		if (wasReported(error) || isNoise(error, source, filename)) return
		const page = globalThis.location?.href
		const span = spans.captureException(error, {
			...options,
			attributes: {
				...Option.match(Option.fromUndefinedOr(page), {
					onNone: () => undefined,
					onSome: (page) => ({ "url.full": scrubUrl(page) }),
				}),
				...options.attributes,
			},
		})
		// Claimed only once a span carries it: with capture off, the other SDK may still record it.
		// The claim outlives the span if consent is withdrawn before the drain clears the buffer.
		if (span === undefined) return
		markReported(error)
		notifyErrorRecorded({ ...span, traceFlags: 1 })
	}

	const captureException = (error: unknown, options: CaptureExceptionOptions = {}): void =>
		record(error, options, "captureException")

	const onWindowError = (event: ErrorEvent): void => {
		// A cross-origin script reports as a bare "Script error." with no error
		// object, no usable frames and no filename. It fingerprints to a single
		// meaningless issue that buries the real ones, so it is dropped rather
		// than recorded — the fix for those is CORS on the script tag, not a
		// louder error tracker.
		const error: unknown =
			event.error ?? (event.message && event.filename ? new Error(event.message) : undefined)
		if (error === undefined) return
		record(
			error,
			{
				name: "browser.uncaught_error",
				attributes: {
					"maple.exception.source": "window.onerror",
					// `code.file.path` / `code.line.number` since semconv v1.34.0. Nothing
					// reads the names they replaced, so they are dropped rather than
					// dual-emitted — carrying both would put four near-identical rows on
					// every uncaught error in the attribute list.
					...(event.filename ? { "code.file.path": scrubUrl(event.filename) } : undefined),
					...(event.lineno > 0 ? { "code.line.number": event.lineno } : undefined),
				},
			},
			"window.onerror",
			event.filename,
		)
	}

	const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
		record(
			event.reason,
			{
				name: "browser.unhandled_rejection",
				attributes: { "maple.exception.source": "unhandledrejection" },
			},
			"unhandledrejection",
		)
	}

	const canCaptureGlobals =
		(config.captureGlobalErrors ?? true) && typeof globalThis.addEventListener === "function"
	if (canCaptureGlobals) {
		globalThis.addEventListener("error", onWindowError)
		globalThis.addEventListener("unhandledrejection", onUnhandledRejection)
	}

	// Connection-loss tracking needs these events even when unload flushing is off.
	const flushOnUnload = config.flushOnUnload ?? true
	const onPageHide = (): void => {
		unloading = true
		pageHides = Num.increment(pageHides)
		noteLost("page_unload")
		if (flushOnUnload) void serialized.now({ _tag: "Unload", tailBytes: unloadTailBytes })
	}
	const onPageShow = (): void => {
		unloading = false
	}
	const onVisibilityChange = (): void => {
		if (browserDocument()?.visibilityState !== "hidden") return
		noteLost("page_hidden")
		if (flushOnUnload) void serialized.now({ _tag: "Hidden", tailBytes: unloadTailBytes })
	}
	const onOffline = (): void => noteLost("offline")
	const canListen = typeof globalThis.addEventListener === "function"
	if (canListen) {
		globalThis.addEventListener("pagehide", onPageHide)
		globalThis.addEventListener("pageshow", onPageShow)
		globalThis.addEventListener("visibilitychange", onVisibilityChange)
		globalThis.addEventListener("offline", onOffline)
	}

	const finalize = async (): Promise<void> => {
		disposed = true
		stopWebVitals?.()
		releaseWebVitals?.()
		if (timer !== undefined) {
			clearInterval(timer)
			timer = undefined
		}
		if (canListen) {
			globalThis.removeEventListener("pagehide", onPageHide)
			globalThis.removeEventListener("pageshow", onPageShow)
			globalThis.removeEventListener("visibilitychange", onVisibilityChange)
			globalThis.removeEventListener("offline", onOffline)
		}
		if (canCaptureGlobals) {
			globalThis.removeEventListener("error", onWindowError)
			globalThis.removeEventListener("unhandledrejection", onUnhandledRejection)
		}
		// Sends past a cooldown (a collector that failed a minute ago may be back), then sends
		// what ended during that POST once the buffers are sealed. Consent stays connected
		// until then, so a withdrawal mid-drain purges the buffers.
		await serialized(finalFlush)
		stopConsentListener()
		// Closes the buffers, so spans ended through `layer` from here on are refused.
		setCaptureAllowed(false)
		await clientSession.stop()
	}
	const dispose = (): Promise<void> => (disposal ??= finalize())

	return { layer, captureException, flush, dispose }
}
