// TEST-SEAM: This focused test replaces process-global modules that have no instance-level injection seam.
import {
	context,
	diag,
	DiagLogLevel,
	INVALID_SPAN_CONTEXT,
	propagation,
	type Span as ApiSpan,
	trace,
	type Tracer,
	type TracerProvider,
} from "@opentelemetry/api"
import { StackContextManager } from "./sdk/context"
import { W3CTraceContextPropagator } from "./sdk/propagation"
import { InMemorySpanExporter, SimpleSpanProcessor } from "./sdk/testing"
import { TracerProvider as SdkTracerProvider } from "./sdk/tracer"
import { TraceState } from "./sdk/trace-state"
import type { ReadableSpan, Span } from "./sdk/span"
import { configurePrivacy } from "@maple/browser-session"
import { afterEach, describe, expect, it, vi } from "vitest"

// Capture what the batch processor actually hands to the exporter, so the
// unload flush can be asserted on exported spans rather than on a spy.
const exported: ReadableSpan[] = []
vi.mock("./otlp", async (original) => ({
	...(await original<typeof import("./otlp")>()),
	OtlpExporter: class {
		export(spans: ReadableSpan[], callback: (result: { code: number }) => void): void {
			exported.push(...spans)
			callback({ code: 0 })
		}
		forceFlush(): Promise<void> {
			return Promise.resolve()
		}
		shutdown(): Promise<void> {
			return Promise.resolve()
		}
	},
}))

const { isExcusedNetworkFailure, resourceAttributes, setupTracing, TraceIdCollector } =
	await import("./tracing")

const CONFIG = {
	ingestKey: "k",
	serviceName: "web",
	endpoint: "https://ingest.test",
	serviceNamespace: undefined,
	serviceVersion: undefined,
	environment: undefined,
	identity: undefined,
	tracingEnabled: true,
	tracingInstrumentFetch: false,
	tracingCaptureErrors: false,
	replayEnabled: false,
	replaySampleRate: 0,
	replayOnErrorSampleRate: 0,
	canvasFps: undefined,
	networkBodies: undefined,
	captureHeaders: { request: [], response: [] },
	longFrames: false,
	slowInteractions: false,
	maskAllInputs: true,
	maskAllText: false,
	persistVisitorId: true,
	persistence: "browser" as const,
	crossSubdomainCookie: true,
	cookieDomain: undefined,
	requireConsent: false,
	captureUserEmail: true,
	respectDoNotTrack: false,
	propagateTraceHeaderCorsUrls: [],
	ignoreNetworkFailuresFor: [],
	tracingSampleRate: 1,
	tracingInstrumentXhr: false,
	errorFilters: {},
	webVitals: false,
	breadcrumbs: false,
	captureConsole: [],
	reportCsp: false,
	reportBrowser: false,
	offlineQueue: false,
	sanitizeUrl: undefined,
}

function makeSpan() {
	const attributes = new Map<string, unknown>()
	const span = {
		spanContext: () => ({ traceId: "0123456789abcdef0123456789abcdef" }),
		get attributes() {
			return Object.fromEntries(attributes)
		},
		setAttribute: (key: string, value: unknown) => {
			attributes.set(key, value)
			return span
		},
	} as Span
	return { attributes, span }
}

describe("TraceIdCollector", () => {
	it("redacts credential-shaped parameters in URL attributes", () => {
		const { attributes, span } = makeSpan()
		span.setAttribute("url.full", "https://app.test/reset?token=secret&tab=2")
		new TraceIdCollector().onEnding(span)
		expect(attributes.get("url.full")).toBe("https://app.test/reset?token=REDACTED&tab=2")
	})

	it("redacts a URL set after the span started, and runs a host sanitizeUrl once", () => {
		const removeSanitizer = configurePrivacy({ sanitizeUrl: (url) => `${url}#seen` })
		const exporter = new InMemorySpanExporter()
		const tracer = new SdkTracerProvider({
			spanProcessors: [new TraceIdCollector(), new SimpleSpanProcessor({ exporter })],
		}).getTracer("app")
		try {
			tracer
				.startSpan("late", { attributes: { "url.full": "https://app.test/?code=start" } })
				.setAttribute("http.url", "https://app.test/?code=late")
				.end()
		} finally {
			removeSanitizer()
		}
		expect(exporter.getFinishedSpans()[0]?.attributes).toMatchObject({
			"url.full": "https://app.test/?code=REDACTED#seen",
			"http.url": "https://app.test/?code=REDACTED#seen",
		})
	})

	it("stamps future spans with the current identified user", () => {
		const state: { userId: string | undefined } = { userId: undefined } satisfies {
			userId: string | undefined
		}
		const collector = new TraceIdCollector(() => state.userId)

		const anonymous = makeSpan()
		collector.onStart(anonymous.span)
		expect(anonymous.attributes.get("user.id")).toBeUndefined()

		state.userId = "user_123"
		const identified = makeSpan()
		collector.onStart(identified.span)
		expect(identified.attributes.get("user.id")).toBe("user_123")

		state.userId = undefined
		const cleared = makeSpan()
		collector.onStart(cleared.span)
		expect(cleared.attributes.get("user.id")).toBeUndefined()
	})
})

describe("resourceAttributes", () => {
	it("states the SDK, as the resource conventions require", () => {
		expect(resourceAttributes(CONFIG)).toMatchObject({
			"telemetry.sdk.name": "@maple-dev/browser",
			"telemetry.sdk.language": "webjs",
			"telemetry.sdk.version": expect.stringMatching(/^\d+\.\d+\.\d+/),
		})
	})

	it("stamps only a commit-shaped serviceVersion as the head revision", () => {
		const revision = (serviceVersion: string) =>
			resourceAttributes({ ...CONFIG, serviceVersion })["vcs.ref.head.revision"]
		expect(revision("20261030")).toBeUndefined()
		expect(revision("1234567")).toBeUndefined()
		expect(revision("1.4.2")).toBeUndefined()
		expect(revision("3f9c2ab")).toBe("3f9c2ab")
		expect(revision("1".repeat(40))).toBe("1".repeat(40))
	})
})

describe("setupTracing unload flush", () => {
	let shutdown: (() => Promise<void>) | undefined

	afterEach(async () => {
		vi.useRealTimers()
		vi.restoreAllMocks()
		diag.disable()
		await shutdown?.()
		shutdown = undefined
		exported.length = 0
		trace.disable()
		vi.unstubAllGlobals()
	})

	const endOneSpan = (): void => {
		trace.getTracer("test").startSpan("click").end()
	}

	it("exports queued spans on pagehide instead of losing them with the tab", async () => {
		shutdown = setupTracing(CONFIG)
		endOneSpan()
		// The batch processor would otherwise sit on this span until its timer
		// fires — a timer the closing tab never reaches.
		expect(exported).toHaveLength(0)

		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1))
		expect(exported[0]?.name).toBe("click")
	})

	it("exports queued spans when the page is hidden, which is the mobile signal", async () => {
		shutdown = setupTracing(CONFIG)
		endOneSpan()

		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
		document.dispatchEvent(new Event("visibilitychange"))
		await vi.waitFor(() => expect(exported).toHaveLength(1))
	})

	it("ignores a visibilitychange back to visible", async () => {
		shutdown = setupTracing(CONFIG)
		endOneSpan()

		vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
		document.dispatchEvent(new Event("visibilitychange"))
		await Promise.resolve()
		expect(exported).toHaveLength(0)
	})

	it("registers W3C trace context and baggage propagation for the app's own requests", () => {
		shutdown = setupTracing(CONFIG)
		const span = trace.getTracer("test").startSpan("request")
		const active = propagation.setBaggage(
			trace.setSpan(context.active(), span),
			propagation.createBaggage({ tenant: { value: "acme" } }),
		)
		const headers: Record<string, string> = {}
		propagation.inject(active, headers)
		span.end()

		expect(headers.traceparent).toMatch(new RegExp(`^00-${span.spanContext().traceId}-[0-9a-f]{16}-01$`))
		expect(headers.baggage).toBe("tenant=acme")
	})

	it("keeps the sampling threshold off cross-origin requests only, so CORS allowing traceparent still passes", () => {
		shutdown = setupTracing(CONFIG)
		// A sampled parent as `tracing.sampleRate: 0.25` makes it, plus a vendor's own member.
		const parent = trace.setSpanContext(context.active(), {
			traceId: "0123456789abcdef0123456789abcdef",
			spanId: "0123456789abcdef",
			traceFlags: 1,
			traceState: new TraceState("vendor=abc,ot=th:c;rv:d5a8b2c1e3f405"),
		})
		const headersFor = (url: string) => {
			const request = trace
				.getTracer("test")
				.startSpan("GET", { attributes: { "url.full": url } }, parent)
			const headers: Record<string, string> = {}
			propagation.inject(trace.setSpan(context.active(), request), headers)
			request.end()
			return headers
		}

		// Same origin: no CORS, and the server span keeps its sampling weight.
		expect(headersFor(`${location.origin}/api/users`).tracestate).toBe(
			"vendor=abc,ot=th:c;rv:d5a8b2c1e3f405",
		)
		const crossOrigin = headersFor("https://api.example.com/v1/users")
		expect(crossOrigin.traceparent).toMatch(/^00-0123456789abcdef0123456789abcdef-[0-9a-f]{16}-01$/)
		expect(crossOrigin.tracestate).toBe("vendor=abc")
	})

	it("parents a span started inside an active span through the context manager", async () => {
		shutdown = setupTracing(CONFIG)
		const tracer = trace.getTracer("test")
		tracer.startActiveSpan("parent", (parent) => {
			tracer.startSpan("child").end()
			parent.end()
		})
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(2))

		const parent = exported.find((span) => span.name === "parent")
		const child = exported.find((span) => span.name === "child")
		expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId)
	})

	it("exports spans again after init → shutdown → init, without a manual trace.disable", async () => {
		// The global OTel registration is first-write-wins: unless shutdown
		// releases it, the proxy keeps delegating to the shut-down provider and a
		// second SDK session silently exports nothing.
		const first = setupTracing(CONFIG)
		endOneSpan()
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1))
		await first()

		shutdown = setupTracing(CONFIG)
		endOneSpan()
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(2))
	})

	it.each([0, 1, 2, 3, 4, 5, 6, 7])(
		"releases exactly the globals Maple installed (host mask %i)",
		async (mask) => {
			const registrations = [
				() => trace.setGlobalTracerProvider(new SdkTracerProvider()),
				() => context.setGlobalContextManager(new StackContextManager().enable()),
				() => propagation.setGlobalPropagator(new W3CTraceContextPropagator()),
			]
			const hostOwns = registrations.map((_, index) => (mask & (1 << index)) !== 0)
			try {
				for (const [index, register] of registrations.entries()) {
					if (hostOwns[index]) expect(register()).toBe(true)
				}
				const stop = setupTracing(CONFIG)
				await stop()
				// Registrations are first-write-wins. Only the slots Maple acquired are free again.
				expect(registrations.map((register) => register())).toEqual(hostOwns.map((owned) => !owned))
			} finally {
				trace.disable()
				context.disable()
				propagation.disable()
			}
		},
	)

	it("leaves a host app's earlier provider registration alone on shutdown", async () => {
		// A host that registered its own provider owns the globals; losing them
		// (trace.disable) would break the host's tracing, not just ours.
		const hostSpan: ApiSpan = trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
		const startSpan = vi.fn(() => hostSpan)
		const hostTracer: Tracer = {
			startSpan,
			startActiveSpan: vi.fn(),
		}
		const hostProvider: TracerProvider = { getTracer: () => hostTracer }
		trace.setGlobalTracerProvider(hostProvider)

		const teardown = setupTracing(CONFIG)
		await teardown()

		expect(trace.getTracer("host").startSpan("still-host")).toBeDefined()
		expect(startSpan).toHaveBeenCalledWith("still-host")
	})

	it("exports a fetch span that settled just before pagehide", async () => {
		// The fetch instrumentation ends its span 300ms after the response; a
		// navigation inside that window used to flush before the span existed.
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		// `vi.waitFor` advances fake timers by its interval on every poll; 0 keeps
		// the instrumentation's 300ms timer parked until this test runs it.
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		const url = URL.createObjectURL(new Blob(["ok"]))

		await (await fetch(url)).text()
		// The instrumentation has settled the response and parked the span's end.
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)

		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)
		expect(exported[0]?.attributes["url.full"]).toBe(url)
		URL.revokeObjectURL(url)
	})

	it("spans an XMLHttpRequest and ends it on pagehide like a fetch", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentXhr: true })
		const url = URL.createObjectURL(new Blob(["ok"]))

		const xhr = new XMLHttpRequest()
		xhr.open("GET", url)
		await new Promise<void>((resolve) => {
			xhr.addEventListener("loadend", () => resolve())
			xhr.send()
		})
		await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0), poll)

		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)
		expect(exported[0]?.attributes["url.full"] ?? exported[0]?.attributes["http.url"]).toBe(url)
		URL.revokeObjectURL(url)
	})

	it("records allowlisted headers as semconv attributes, never credentials", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({
			...CONFIG,
			tracingInstrumentFetch: true,
			captureHeaders: { request: ["x-request-id"], response: ["content-type"] },
		})
		const url = URL.createObjectURL(new Blob(["ok"], { type: "text/plain" }))

		await (
			await fetch(url, { headers: { "x-request-id": "req-1", authorization: "Bearer secret" } })
		).text()
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		const attributes = exported[0]?.attributes ?? {}
		expect(attributes["http.request.header.x-request-id"]).toEqual(["req-1"])
		expect(attributes["http.response.header.content-type"]).toEqual(["text/plain"])
		expect(Object.keys(attributes).some((key) => key.includes("authorization"))).toBe(false)
		URL.revokeObjectURL(url)
	})

	it("marks a fetch that never got a response as an error", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		const url = URL.createObjectURL(new Blob(["gone"]))
		URL.revokeObjectURL(url)

		await expect(fetch(url)).rejects.toThrow(TypeError)
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		// Past the instrumentation's deferred end: a page unloading inside it excuses the failure.
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(2)
		expect(exported[0]?.attributes["error.type"]).toBe("TypeError")
		// No response, so no status code: the instrumentation's 0 is not a status.
		expect(exported[0]?.attributes).not.toHaveProperty("http.response.status_code")
		// error.message is deprecated in the conventions; error.type carries the class of failure.
		expect(exported[0]?.attributes["error.message"]).toBeUndefined()
	})

	// A fetch whose rejection the test controls, installed before the instrumentation wraps it.
	const stubPendingFetch = () => {
		const rejections: Array<(cause: unknown) => void> = []
		vi.stubGlobal("fetch", () => new Promise<Response>((_, reject) => void rejections.push(reject)))
		return { reject: (cause: unknown) => rejections.forEach((reject) => reject(cause)) }
	}

	it("leaves a fetch the page unloaded under Unset, with the reason", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		const pending = stubPendingFetch()
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })

		const request = fetch("https://api.test/things")
		window.dispatchEvent(new Event("pagehide"))
		pending.reject(new TypeError("Failed to fetch"))
		await expect(request).rejects.toThrow(TypeError)
		// Past the instrumentation's deferred end, then flush.
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(0)
		expect(exported[0]?.attributes["maple.connection_lost"]).toBe("page_unload")
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
	})

	it("still marks a fetch an error when the connection dropped only before it started", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		const pending = stubPendingFetch()
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		window.dispatchEvent(new Event("offline"))

		const request = fetch("https://api.test/things")
		pending.reject(new TypeError("Failed to fetch"))
		await expect(request).rejects.toThrow(TypeError)
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		// Past the instrumentation's deferred end: a page unloading inside it excuses the failure.
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(2)
		expect(exported[0]?.attributes["maple.connection_lost"]).toBeUndefined()
	})

	it("marks a fetch an error when it failed in a tab that was already hidden", async () => {
		// A dashboard polling in a background tab: its DNS and CORS failures are real.
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
		const pending = stubPendingFetch()
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })

		const request = fetch("https://api.test/poll")
		pending.reject(new TypeError("Failed to fetch"))
		await expect(request).rejects.toThrow(TypeError)
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		// Past the instrumentation's deferred end: a page unloading inside it excuses the failure.
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(2)
		expect(exported[0]?.attributes["maple.connection_lost"]).toBeUndefined()
	})

	it("leaves a fetch a reload cancelled just before pagehide Unset, with the reason", async () => {
		// A reload rejects the page's requests a moment before `pagehide`, while each span
		// still waits for its deferred end.
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		const pending = stubPendingFetch()
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })

		const request = fetch("https://api.test/things")
		pending.reject(new TypeError("Failed to fetch"))
		await expect(request).rejects.toThrow(TypeError)
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status).toEqual({ code: 0 })
		expect(exported[0]?.attributes["maple.connection_lost"]).toBe("page_unload")
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
	})

	it("leaves a fetch to a URL the app ignores failures for Unset, and marks why", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		const pending = stubPendingFetch()
		shutdown = setupTracing({
			...CONFIG,
			tracingInstrumentFetch: true,
			// Global, as a host might write it: it must match every request, not every other one.
			ignoreNetworkFailuresFor: [/^https:\/\/beacon\.test\//g],
		})

		const requests = [
			fetch("https://beacon.test/collect"),
			fetch("https://beacon.test/collect"),
			fetch("https://api.test/things"),
		]
		pending.reject(new TypeError("Failed to fetch"))
		await Promise.allSettled(requests)
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(3), poll)

		const byUrl = exported.map((span) => ({
			url: span.attributes["url.full"],
			status: span.status.code,
			ignored: span.attributes["maple.network_failure_ignored"],
		}))
		expect(byUrl).toEqual([
			{ url: "https://beacon.test/collect", status: 0, ignored: true },
			{ url: "https://beacon.test/collect", status: 0, ignored: true },
			{ url: "https://api.test/things", status: 2, ignored: undefined },
		])
	})

	it("excuses a fetch rejection to an ignored URL in a session whose traces are sampled out", async () => {
		// Its span is never recorded, but an unhandled rejection is reported whatever the sampling.
		const failures = [new TypeError("Failed to fetch"), new TypeError("Failed to fetch")]
		const rejections = [...failures]
		vi.stubGlobal("fetch", () => Promise.reject(rejections.shift()))
		shutdown = setupTracing({
			...CONFIG,
			tracingInstrumentFetch: true,
			tracingSampleRate: 0,
			ignoreNetworkFailuresFor: [/^https:\/\/beacon\.test\//],
		})

		await Promise.allSettled([fetch("https://beacon.test/collect"), fetch("https://api.test/things")])

		expect(failures.map(isExcusedNetworkFailure)).toEqual([true, false])
	})

	it("matches ignoreNetworkFailuresFor against the original fetch URL even when redaction rewrites the query", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		const pending = stubPendingFetch()
		shutdown = setupTracing({
			...CONFIG,
			tracingInstrumentFetch: true,
			ignoreNetworkFailuresFor: [/campaign=summer%20sale/],
		})

		const request = fetch("https://beacon.test/collect?campaign=summer%20sale&token=secret")
		pending.reject(new TypeError("Failed to fetch"))
		await Promise.allSettled([request])
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status).toEqual({ code: 0 })
		expect(exported[0]?.attributes["maple.network_failure_ignored"]).toBe(true)
		expect(exported[0]?.attributes["url.full"]).toBe(
			"https://beacon.test/collect?campaign=summer+sale&token=REDACTED",
		)
	})

	it("leaves an XMLHttpRequest that failed just before pagehide Unset, with the reason", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentXhr: true })
		const url = URL.createObjectURL(new Blob(["gone"]))
		URL.revokeObjectURL(url)

		const xhr = new XMLHttpRequest()
		xhr.open("GET", url)
		await new Promise<void>((resolve) => {
			xhr.addEventListener("loadend", () => resolve())
			xhr.send()
		})
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status).toEqual({ code: 0 })
		expect(exported[0]?.attributes["maple.connection_lost"]).toBe("page_unload")
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
	})

	it("still marks an XMLHttpRequest that timed out just before pagehide as an error", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentXhr: true })

		const xhr = new XMLHttpRequest()
		xhr.open("GET", "https://api.test/slow")
		xhr.send()
		// What the browser fires once `xhr.timeout` passes.
		xhr.dispatchEvent(new ProgressEvent("timeout"))
		xhr.abort()
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(2)
		expect(exported[0]?.attributes["error.type"]).toBe("timeout")
		expect(exported[0]?.attributes["maple.connection_lost"]).toBeUndefined()
	})

	it("leaves a failed XMLHttpRequest to a URL the app ignores failures for Unset", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		const url = URL.createObjectURL(new Blob(["gone"]))
		URL.revokeObjectURL(url)
		shutdown = setupTracing({
			...CONFIG,
			tracingInstrumentXhr: true,
			ignoreNetworkFailuresFor: [/^blob:/],
		})

		const xhr = new XMLHttpRequest()
		xhr.open("GET", url)
		await new Promise<void>((resolve) => {
			xhr.addEventListener("loadend", () => resolve())
			xhr.send()
		})
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status).toEqual({ code: 0 })
		expect(exported[0]?.attributes["maple.network_failure_ignored"]).toBe(true)
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
	})

	it("matches ignoreNetworkFailuresFor against the original XHR URL even when redaction rewrites the query", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({
			...CONFIG,
			tracingInstrumentXhr: true,
			ignoreNetworkFailuresFor: [/campaign=summer%20sale/],
		})

		const xhr = new XMLHttpRequest()
		xhr.open("GET", "https://beacon.test/collect?campaign=summer%20sale&token=secret")
		xhr.send()
		xhr.dispatchEvent(new ProgressEvent("error"))
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status).toEqual({ code: 0 })
		expect(exported[0]?.attributes["maple.network_failure_ignored"]).toBe(true)
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
		expect(exported[0]?.attributes["url.full"]).toBe(
			"https://beacon.test/collect?campaign=summer+sale&token=REDACTED",
		)
	})

	it("leaves an XMLHttpRequest the page unloaded under Unset, with the reason", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentXhr: true })
		const url = URL.createObjectURL(new Blob(["gone"]))
		URL.revokeObjectURL(url)

		const xhr = new XMLHttpRequest()
		xhr.open("GET", url)
		const settled = new Promise<void>((resolve) => xhr.addEventListener("loadend", () => resolve()))
		xhr.send()
		window.dispatchEvent(new Event("pagehide"))
		await settled
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(0)
		expect(exported[0]?.attributes["maple.connection_lost"]).toBe("page_unload")
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
	})

	it("still marks an XMLHttpRequest that failed on a live page as an error", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentXhr: true })
		const url = URL.createObjectURL(new Blob(["gone"]))
		URL.revokeObjectURL(url)

		const xhr = new XMLHttpRequest()
		xhr.open("GET", url)
		await new Promise<void>((resolve) => {
			xhr.addEventListener("loadend", () => resolve())
			xhr.send()
		})
		await vi.advanceTimersByTimeAsync(400)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(2)
		expect(exported[0]?.attributes["error.type"]).toBe("error")
	})

	it("counts a fetch that timed out through AbortSignal.timeout() as an error", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		const url = URL.createObjectURL(new Blob(["slow"]))
		const signal = AbortSignal.abort(new DOMException("signal timed out", "TimeoutError"))

		await expect(fetch(url, { signal })).rejects.toThrow("signal timed out")
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(2)
		expect(exported[0]?.attributes["error.type"]).toBe("TimeoutError")
		URL.revokeObjectURL(url)
	})

	it("does not count a fetch aborted with a custom reason as a network failure", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		const url = URL.createObjectURL(new Blob(["ok"]))
		const controller = new AbortController()
		controller.abort(new Error("unmounted"))

		await expect(fetch(url, { signal: controller.signal })).rejects.toThrow("unmounted")
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)

		expect(exported[0]?.status.code).toBe(0)
		expect(exported[0]?.attributes["error.type"]).toBeUndefined()
		URL.revokeObjectURL(url)
	})

	it("does not end a fetch span the instrumentation already ended", async () => {
		const errors: string[] = []
		const noop = (): void => {}
		diag.setLogger(
			{ error: (message) => errors.push(message), warn: noop, info: noop, debug: noop, verbose: noop },
			DiagLogLevel.ERROR,
		)
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		const url = URL.createObjectURL(new Blob(["ok"]))

		await (await fetch(url)).text()
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)
		// The instrumentation's timer ends the span; no later fetch prunes it.
		vi.runAllTimers()

		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1), poll)
		expect(errors).toEqual([])
		URL.revokeObjectURL(url)
	})

	it("leaves a settled fetch span to the instrumentation when the page is only hidden", async () => {
		// A hidden page (tab switch) lives on: ending the span early would leave
		// the instrumentation's timer writing to an ended span.
		vi.useFakeTimers({ toFake: ["setTimeout"] })
		const poll = { interval: 0 }
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		const url = URL.createObjectURL(new Blob(["ok"]))

		await (await fetch(url)).text()
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), poll)

		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
		document.dispatchEvent(new Event("visibilitychange"))
		vi.useRealTimers()
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(exported).toHaveLength(0)
		URL.revokeObjectURL(url)
	})

	// A response body that never ends (a long poll, a chunked feed): the page leaving bounds its span.
	const stubEndlessBody = () =>
		vi.stubGlobal("fetch", () => Promise.resolve(new Response(new ReadableStream({ start: () => {} }))))

	it("ends and exports a fetch whose body is still streaming when the page goes away", async () => {
		stubEndlessBody()
		shutdown = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		await fetch("https://api.test/feed")

		window.dispatchEvent(new Event("pagehide"))
		await vi.waitFor(() => expect(exported).toHaveLength(1))
		expect(exported[0]?.attributes["maple.response_body_unfinished"]).toBe(true)
		expect(exported[0]?.attributes["http.response.status_code"]).toBe(200)
	})

	it("ends and exports a fetch whose body is still streaming on shutdown", async () => {
		stubEndlessBody()
		const stop = setupTracing({ ...CONFIG, tracingInstrumentFetch: true })
		await fetch("https://api.test/feed")

		await stop()
		expect(exported).toHaveLength(1)
		expect(exported[0]?.attributes["maple.response_body_unfinished"]).toBe(true)
	})

	it("removes its listeners on shutdown", async () => {
		const teardown = setupTracing(CONFIG)
		await teardown()

		// A torn-down provider must not still be reachable from a page event.
		expect(() => window.dispatchEvent(new Event("pagehide"))).not.toThrow()
		expect(exported).toHaveLength(0)
	})
})
