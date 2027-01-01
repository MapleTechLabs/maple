// A CLIENT span per `fetch()`, as OTel JS instrumentation-fetch 0.301 made it:
// named after the method, `traceparent` to allowed URLs, ended 300ms after the
// body is read so its resource timing can be attached.
import { redactUrl } from "@maple/browser-session"
import { context, diag, type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import { hrTime, millisToHrTime } from "./time"
import {
	addResourceTiming,
	isUrlIgnored,
	methodAttributes,
	OBSERVER_WAIT_TIME_MS,
	observeResources,
	parseUrl,
	type RequestInstrumentationConfig,
	safely,
	serverPort,
	traceHeaders,
	tryReplace,
} from "./web"

export interface FetchInstrumentationConfig extends RequestInstrumentationConfig {
	/** Runs as the response settles or the request rejects, before the span's deferred end. */
	readonly applyCustomAttributesOnSpan: (
		span: Span,
		request: Request | RequestInit,
		result: Response | Error | undefined,
	) => void
}

interface Settled {
	readonly status: number
	readonly url: string
}

type Observed = ReturnType<typeof observeResources> & { readonly url: string }

/** Marks a span ended before its response body finished (the page left, or the SDK shut down). */
const BODY_UNFINISHED = "maple.response_body_unfinished"

export interface FetchInstrumentation {
	/** Unpatch `fetch`. */
	readonly stop: () => void
	/**
	 * End the spans of responses whose body is still streaming, at once, with their
	 * headers-time data, and stop reading their clones. For page exit and shutdown.
	 */
	readonly endUnfinishedBodies: () => void
}

/** Patch `globalThis.fetch`. */
export function instrumentFetch(config: FetchInstrumentationConfig): FetchInstrumentation {
	const original = globalThis.fetch
	if (typeof PerformanceObserver === "undefined" || typeof original !== "function") return INACTIVE
	let enabled = true
	const used = new WeakSet<PerformanceResourceTiming>()
	/** Responses whose body is still being read, and how to end each one now. */
	const unfinished = new Map<Span, () => void>()

	const endSpan = (span: Span, request: Observed, settled: Settled): void => {
		const endTime = millisToHrTime(Date.now())
		const performanceEndTime = hrTime()
		span.setAttribute("http.response.status_code", settled.status)
		const responseUrl = parseUrl(settled.url)
		span.setAttribute("server.address", responseUrl.hostname)
		const port = serverPort(responseUrl)
		if (port !== undefined) span.setAttribute("server.port", port)
		if (settled.status >= 400) {
			span.setStatus({ code: SpanStatusCode.ERROR })
			span.setAttribute("error.type", String(settled.status))
		}
		setTimeout(() => {
			request.disconnect()
			// Ended early (the page went away) or never recorded: nothing left to add.
			if (!span.isRecording()) return
			addResourceTiming(config.tracer, span, request, performanceEndTime, used, "fetch")
			span.end(endTime)
		}, OBSERVER_WAIT_TIME_MS)
	}

	const patched = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
		const [input, init] = args
		if (!enabled) return original.apply(this, args)
		const read = readRequest(input, init, config.ignoreUrls)
		if (read === undefined) return original.apply(this, args)
		const { url } = read
		let options = read.options
		const method = methodAttributes(options.method || "GET")
		const span = config.tracer.startSpan(method["http.request.method"] ?? "GET", {
			kind: SpanKind.CLIENT,
			attributes: { ...method, "url.full": redactUrl(url) },
		})
		config.onRequestStart?.(span, url)
		const request: Observed = { ...observeResources(url, "fetch"), url }
		const settle = (result: Response | Error | undefined, settled: Settled): void => {
			safely("applyCustomAttributesOnSpan", () =>
				config.applyCustomAttributesOnSpan(span, options, result),
			)
			endSpan(span, request, settled)
		}
		// A non-Error rejection reaches the hook as undefined.
		const fail = (error: Error | undefined): void => settle(error, { status: statusOf(error), url })
		const onSuccess = (response: Response): Response => {
			const ok = response.status >= 200 && response.status < 400
			const settleResponse = (): void =>
				settle(response, ok ? response : { status: response.status, url })
			// A stream may never end: its span ends at the headers. A clone would also keep downloading
			// after the app cancels its own copy, and leave that cancel pending until the stream ends.
			// A sampled-out span records nothing, so its body is not read either.
			if (!span.isRecording() || isStream(response)) {
				settleResponse()
				return response
			}
			// Each outcome runs once: the body ending, failing, or being cut off by `endUnfinishedBodies`.
			const first = (): boolean => unfinished.delete(span)
			let cancelRead = (): void => {}
			unfinished.set(span, () => {
				cancelRead()
				span.setAttribute(BODY_UNFINISHED, true)
				settleResponse()
				span.end()
			})
			cancelRead = readToEnd(
				response,
				() => {
					if (first()) settleResponse()
				},
				(error) => {
					if (first()) fail(error)
				},
				() => {
					if (first()) endSpan(span, request, { status: 0, url })
				},
			)
			return response
		}
		const onError = (error: unknown): never => {
			// A fetch wrapper earlier in the chain may reject with the Response itself: keep its status.
			if (error instanceof Response) settle(error, { status: error.status, url })
			else fail(error instanceof Error ? error : undefined)
			throw error
		}
		return context.with(trace.setSpan(context.active(), span), () => {
			options = addTraceHeaders(options, url, config.propagateTraceHeaderCorsUrls)
			const call: Parameters<typeof fetch> = options instanceof Request ? [options] : [url, options]
			const pending: Promise<Response> = original.apply(this, call)
			return pending.then(onSuccess, onError)
		})
	}

	if (!tryReplace(globalThis, "fetch", patched)) {
		diag.warn("globalThis.fetch is read-only; fetch() calls will not be traced")
		return INACTIVE
	}
	return {
		stop: () => {
			enabled = false
			// Guarded: a script that locked `fetch` since must not stop the rest of shutdown.
			if (globalThis.fetch === patched) tryReplace(globalThis, "fetch", original)
		},
		endUnfinishedBodies: () => {
			for (const cut of unfinished.values()) cut()
			unfinished.clear()
		},
	}
}

const INACTIVE: FetchInstrumentation = { stop: () => {}, endUnfinishedBodies: () => {} }

/**
 * The request's URL and options, or undefined for one `fetch` gets untouched: an ignored URL, a
 * Request made in another frame (it would read as the URL "[object Request]"), and input `fetch`
 * itself refuses, so the caller sees that rejection and not a throw from here.
 */
function readRequest(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	ignoreUrls: FetchInstrumentationConfig["ignoreUrls"],
): { readonly url: string; readonly options: Request | RequestInit } | undefined {
	const isRequest = input instanceof Request
	try {
		if (!isRequest && Object.prototype.toString.call(input) === "[object Request]") return undefined
		const url = parseUrl(isRequest ? input.url : String(input)).href
		if (isUrlIgnored(url, ignoreUrls)) return undefined
		if (isRequest) return { url, options: init != null ? new Request(input, init) : input }
		// A Request passed as the options names another URL: `fetch` sends it to the first argument.
		return { url, options: init instanceof Request ? new Request(url, init) : (init ?? {}) }
	} catch {
		return undefined
	}
}

const STREAM_TYPES: ReadonlySet<string | undefined> = new Set([
	"text/event-stream",
	"application/x-ndjson",
	"application/ndjson",
	"application/jsonl",
	"application/x-jsonlines",
	"application/json-seq",
	"application/stream+json",
	"multipart/x-mixed-replace",
])

/** A streaming media type, whatever its case, spacing or parameters. */
function isStream(response: Response): boolean {
	return STREAM_TYPES.has(response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase())
}

/** Onto the Request itself, or a wrapper over `init` carrying them without mutating or flattening `init`. */
function addTraceHeaders(
	options: Request | RequestInit,
	url: string,
	corsUrls: ReadonlyArray<RegExp>,
): Request | RequestInit {
	const headers = traceHeaders(url, corsUrls)
	if (!headers) return options
	const target = options instanceof Request ? options.headers : new Headers(options.headers)
	// A Request with immutable headers throws on set: send it as it is rather than fail the app's fetch.
	safely("inject trace headers", () => {
		for (const [name, value] of Object.entries(headers)) target.set(name, value)
	})
	if (options instanceof Request) return options
	return withHeaders(options, target)
}

const isInitObject = (value: unknown): value is Record<PropertyKey, unknown> =>
	(typeof value === "object" && value !== null) || typeof value === "function"

/** Override `headers` on `init` while preserving prototype lookup, non-enumerable properties, and immutability. */
function withHeaders(init: RequestInit, headers: Headers): RequestInit {
	if (!isInitObject(init)) return { headers }
	const overrides: RequestInit = { headers }
	return new Proxy(overrides, {
		get: (target, prop) => (prop === "headers" ? target.headers : init[prop]),
		has: (_target, prop) => prop === "headers" || prop in init,
		ownKeys: () => Array.from(new Set([...Reflect.ownKeys(init), "headers"])),
		getOwnPropertyDescriptor: (target, prop) => {
			if (prop === "headers") return Object.getOwnPropertyDescriptor(target, prop)
			const desc = Object.getOwnPropertyDescriptor(init, prop)
			if (!desc) return undefined
			return {
				value: init[prop],
				writable: true,
				enumerable: desc.enumerable ?? false,
				configurable: true,
			}
		},
	})
}

/** A rejection's own `status`, if it carries one; 0 otherwise. */
function statusOf(error: Error | undefined): number {
	const status = error !== undefined && "status" in error ? error.status : 0
	return typeof status === "number" && !Number.isNaN(status) ? status : 0
}

/**
 * Read a clone of the body to its end, so the span covers the download. Returns a
 * cancel for the clone only: the app's own body is untouched.
 */
function readToEnd(
	response: Response,
	done: () => void,
	fail: (error: Error | undefined) => void,
	broken: () => void,
): () => void {
	try {
		const body = response.clone().body
		if (!body) {
			done()
			return () => {}
		}
		const reader = body.getReader()
		const read = (): void => {
			reader.read().then(
				({ done: finished }) => (finished ? done() : read()),
				(error: unknown) => fail(error instanceof Error ? error : undefined),
			)
		}
		read()
		return () => {
			reader.cancel().catch(() => {})
		}
	} catch (error) {
		diag.error("Failed to read fetch response body", error)
		broken()
		return () => {}
	}
}
