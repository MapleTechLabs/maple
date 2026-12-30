// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
import { assert, describe, it } from "@effect/vitest"
import { configurePrivacy, resetConsentForTests, setConsent } from "@maple/browser-session"
import { markReported, onErrorRecorded, resetPageForTests, type SpanLink, wasReported } from "@maple/sdk-core"
import { Effect, Metric, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"

import { afterEach, expect, vi } from "vitest"
import { make } from "./flushable.js"

interface FetchCall {
	readonly url: string
	readonly headers: Record<string, string>
	readonly body: unknown
	readonly keepalive: boolean | undefined
	readonly bytes: number
}

const setupFetch = (
	responder: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
		new Response(null, { status: 200 }),
) => {
	const calls: Array<FetchCall> = []
	const original = globalThis.fetch
	globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		const headers: Record<string, string> = {}
		const initHeaders = init?.headers
		if (initHeaders instanceof Headers) {
			initHeaders.forEach((v, k) => (headers[k] = v))
		} else if (Arr.isArray(initHeaders)) {
			for (const [k, v] of initHeaders) headers[k] = v
		} else if (initHeaders) {
			Object.assign(headers, initHeaders)
		}
		const text = typeof init?.body === "string" ? init.body : ""
		calls.push({
			url,
			headers,
			body: text ? JSON.parse(text) : undefined,
			keepalive: init?.keepalive,
			bytes: new TextEncoder().encode(text).byteLength,
		})
		return responder(url, init)
	}
	return { calls, restore: () => void (globalThis.fetch = original) }
}

/** A responder whose requests stay in flight until the test settles them. */
const pendingResponses = () => {
	const pending: Array<{ resolve: (response: Response) => void; reject: (cause: unknown) => void }> = []
	return {
		responder: () => new Promise<Response>((resolve, reject) => pending.push({ resolve, reject })),
		resolveNext: () => pending.shift()?.resolve(new Response(null, { status: 200 })),
		resolveAll: () =>
			Arr.forEach(pending.splice(0), (p) => p.resolve(new Response(null, { status: 200 }))),
		rejectAll: () => Arr.forEach(pending.splice(0), (p) => p.reject(new TypeError("Failed to fetch"))),
	}
}

const recordSpans = (telemetry: ReturnType<typeof make>, names: ReadonlyArray<string>) =>
	Effect.runPromise(
		Effect.forEach(names, (name) => Effect.undefined.pipe(Effect.withSpan(name)), {
			discard: true,
		}).pipe(Effect.provide(telemetry.layer)),
	)

const traceCalls = (calls: ReadonlyArray<FetchCall>) =>
	Arr.filter(calls, (c) => Str.endsWith("/v1/traces")(c.url))

const spanNames = (calls: ReadonlyArray<FetchCall>): Array<string> =>
	Arr.flatMap(traceCalls(calls), (c) =>
		Arr.map(
			Arr.getUnsafe(
				Arr.getUnsafe(
					(
						c.body as {
							resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>
						}
					).resourceSpans,
					0,
				).scopeSpans,
				0,
			).spans,
			(span) => span.name,
		),
	)

const LogsBody = Schema.Struct({
	resourceLogs: Schema.Array(
		Schema.Struct({
			scopeLogs: Schema.Array(
				Schema.Struct({
					logRecords: Schema.Array(
						Schema.Struct({
							body: Schema.optionalKey(Schema.Struct({ stringValue: Schema.String })),
						}),
					),
				}),
			),
		}),
	),
})

const logMessages = (calls: ReadonlyArray<FetchCall>): Array<string> =>
	Arr.flatMap(
		Arr.filter(calls, (c: FetchCall) => Str.endsWith("/v1/logs")(c.url)),
		(c: FetchCall) =>
			Arr.flatMap(Schema.decodeUnknownSync(LogsBody)(c.body).resourceLogs, (r) =>
				Arr.flatMap(r.scopeLogs, (s) =>
					Arr.flatMap(s.logRecords, (l) => (l.body === undefined ? [] : [l.body.stringValue])),
				),
			),
	)

/** The `ErrorEvent` / `PromiseRejectionEvent` fields the global error handlers read. */
type ShimEvent = Readonly<{ error?: Error | null; message?: string; filename?: string; reason?: Error }>

// Minimal DOM event shim — vitest runs in node, where globalThis isn't an
// EventTarget. Lets us drive `pagehide` / `visibilitychange` without jsdom.
const setupDom = () => {
	const listeners: Record<string, Set<EventListenerOrEventListenerObject>> = {}
	const g = globalThis as Record<string, unknown>
	const orig = {
		add: g.addEventListener,
		remove: g.removeEventListener,
		document: g.document,
	}
	g.addEventListener = (type: string, fn: EventListenerOrEventListenerObject) => {
		;(listeners[type] ??= new Set()).add(fn)
	}
	g.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject) => {
		listeners[type]?.delete(fn)
	}
	const doc = { visibilityState: "visible" as "visible" | "hidden" }
	g.document = doc
	return {
		fire: (type: string) => {
			for (const fn of listeners[type] ?? []) (fn as () => void)()
		},
		dispatch: (type: string, event: ShimEvent) => {
			for (const fn of listeners[type] ?? []) (fn as (event: ShimEvent) => void)(event)
		},
		// A browser runs a microtask checkpoint after each listener; `fire` does not.
		fireWithCheckpoints: async (type: string) => {
			for (const fn of listeners[type] ?? []) {
				;(fn as () => void)()
				for (let turn = 0; turn < 50; turn++) await Promise.resolve()
			}
		},
		listen: (type: string, fn: () => void) => void (listeners[type] ??= new Set()).add(fn),
		setHidden: () => {
			doc.visibilityState = "hidden"
		},
		setVisible: () => {
			doc.visibilityState = "visible"
		},
		listenerCount: (type: string) => listeners[type]?.size ?? 0,
		restore: () => {
			g.addEventListener = orig.add
			g.removeEventListener = orig.remove
			g.document = orig.document
		},
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const baseConfig = {
	serviceName: "unit-test",
	endpoint: "https://collector.test",
	ingestKey: "secret",
	environment: "test",
	autoFlushInterval: false as const,
	flushOnUnload: false as const,
}

describe("MapleFlush.make (client)", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
		delete (globalThis as Record<string, unknown>)["__MAPLE_BROWSER_SESSION__"]
		// Tests that leave requests in flight would otherwise leak their reservation.
		delete (globalThis as Record<string, unknown>)["__MAPLE_KEEPALIVE_INFLIGHT__"]
		vi.restoreAllMocks()
		setConsent(false)
		resetConsentForTests()
		resetPageForTests()
		vi.useRealTimers()
	})

	it("POSTs to /v1/traces with keepalive + client resource attrs", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(baseConfig)

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-1"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()

		const traceCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		expect(traceCall.url).toBe("https://collector.test/v1/traces")
		expect(traceCall.headers.authorization).toBe("Bearer secret")
		// Must use fetch(keepalive), not sendBeacon — see flushable.ts header.
		expect(traceCall.keepalive).toBe(true)
		const body = traceCall.body as {
			resourceSpans: Array<{
				resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }
				scopeSpans: Array<{ spans: Array<{ name: string }> }>
			}>
		}
		expect(
			Arr.map(Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0).scopeSpans, 0).spans, (s) => s.name),
		).toEqual(["op-1"])
		const attrs = Arr.getUnsafe(body.resourceSpans, 0).resource.attributes
		const attrMap = Rec.fromEntries(Arr.map(attrs, (a) => [a.key, a.value.stringValue]))
		expect(attrMap["service.name"]).toBe("unit-test")
		expect(attrMap["maple.sdk.type"]).toBe("client")
		expect(attrMap["deployment.environment"]).toBe("test")
		expect(attrMap["deployment.environment.name"]).toBe("test")
	})

	it("captures and exports only after explicit consent is granted", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const recordTraceId = vi.fn()
		;(globalThis as Record<string, unknown>)["__MAPLE_BROWSER_SESSION__"] = {
			sessionId: "consented-session",
			recordTraceId,
		}
		const telemetry = make({ ...baseConfig, privacy: { requireConsent: true } })
		const counter = Metric.counter("consent_counter")

		await Effect.runPromise(
			Effect.all([
				Effect.undefined.pipe(Effect.withSpan("before-consent")),
				Metric.update(counter, 5),
			]).pipe(Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()
		expect(Arr.some(calls, (call) => Str.endsWith("/v1/traces")(call.url))).toBe(false)
		expect(recordTraceId).not.toHaveBeenCalled()

		setConsent(true)
		await Effect.runPromise(
			Effect.all([
				Effect.undefined.pipe(Effect.withSpan("after-consent")),
				Metric.update(counter, 2),
			]).pipe(Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()
		const traceCall = Option.getOrThrow(
			Arr.findFirst(calls, (call) => Str.endsWith("/v1/traces")(call.url)),
		)
		const tracePayload = Schema.decodeUnknownSync(
			Schema.Struct({
				resourceSpans: Schema.Array(
					Schema.Struct({
						scopeSpans: Schema.Array(
							Schema.Struct({
								spans: Schema.Array(Schema.Struct({ name: Schema.String })),
							}),
						),
					}),
				),
			}),
		)(traceCall.body)
		const spans = tracePayload.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
		expect(Arr.map(spans, (span) => span.name)).toEqual(["after-consent"])
		expect(recordTraceId).toHaveBeenCalledTimes(1)
		const metricCall = Option.getOrThrow(
			Arr.findFirst(calls, (call) => Str.endsWith("/v1/metrics")(call.url)),
		)
		const metricPayload = Schema.decodeUnknownSync(
			Schema.Struct({
				resourceMetrics: Schema.Array(
					Schema.Struct({
						scopeMetrics: Schema.Array(
							Schema.Struct({
								metrics: Schema.Array(
									Schema.Struct({
										name: Schema.String,
										sum: Schema.optional(
											Schema.Struct({
												dataPoints: Schema.Array(
													Schema.Struct({
														asDouble: Schema.optional(Schema.Number),
													}),
												),
											}),
										),
									}),
								),
							}),
						),
					}),
				),
			}),
		)(metricCall.body)
		const metrics = metricPayload.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? []
		expect(
			Option.getOrUndefined(Arr.findFirst(metrics, (metric) => metric.name === "consent_counter"))?.sum
				?.dataPoints[0]?.asDouble,
		).toBe(2)
		await telemetry.dispose()
	})

	it("stops exporting metrics after a revoke, because cumulative state cannot be un-accumulated", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, privacy: { requireConsent: true } })
		const counter = Metric.counter("revoked_counter")

		setConsent(true)
		await Effect.runPromise(Metric.update(counter, 5).pipe(Effect.provide(telemetry.layer)))
		await telemetry.flush()
		expect(Arr.some(calls, (call) => Str.endsWith("/v1/metrics")(call.url))).toBe(true)
		calls.length = 0

		setConsent(false)
		setConsent(true)
		await Effect.runPromise(Metric.update(counter, 2).pipe(Effect.provide(telemetry.layer)))
		await telemetry.flush()

		// A counter that reached 5 under the first grant still reads 5, so the
		// post-re-grant snapshot would carry the revoked-era total. Spans and logs
		// resume (their buffers are droppable); metrics stay off for the page.
		expect(Arr.some(calls, (call) => Str.endsWith("/v1/metrics")(call.url))).toBe(false)
		await telemetry.dispose()
	})

	it("drops what is captured after another Maple SDK on the page turns the consent gate on", async () => {
		const { calls, restore: rf } = setupFetch()
		restore = rf
		const telemetry = make(baseConfig)

		// `@maple-dev/browser`, initialized later with `privacy.requireConsent`.
		configurePrivacy({ requireConsent: true })
		telemetry.captureException(new Error("while denied"))
		setConsent(true)
		await telemetry.flush()

		expect(spanNames(calls)).toEqual([])
		await telemetry.dispose()
	})

	it("still exports metrics when consent simply arrives late", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, privacy: { requireConsent: true } })
		const counter = Metric.counter("late_grant_counter")

		// Nothing was recorded before the grant, so there is nothing to forget —
		// the buffer starting out disabled must not read as a revoke.
		setConsent(true)
		await Effect.runPromise(Metric.update(counter, 3).pipe(Effect.provide(telemetry.layer)))
		await telemetry.flush()

		const metricCall = Option.getOrThrow(
			Arr.findFirst(calls, (call) => Str.endsWith("/v1/metrics")(call.url)),
		)
		expect(metricCall.body).toMatchObject({
			resourceMetrics: [
				{
					scopeMetrics: [
						{ metrics: [{ name: "late_grant_counter", sum: { dataPoints: [{ asDouble: 3 }] } }] },
					],
				},
			],
		})
		await telemetry.dispose()
	})

	it("links the active replay session: records the trace id + stamps session.id", async () => {
		const { calls, restore: rf } = setupFetch()
		const g = globalThis as Record<string, unknown>
		const recordTraceId = vi.fn()
		g.__MAPLE_BROWSER_SESSION__ = { sessionId: "sess-123", recordTraceId }
		restore = () => {
			rf()
			delete g.__MAPLE_BROWSER_SESSION__
		}
		const telemetry = make(baseConfig)

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush()

		expect(recordTraceId).toHaveBeenCalledTimes(1)
		expect(Arr.getUnsafe(Arr.getUnsafe(recordTraceId.mock.calls, 0), 0)).toMatch(/^[0-9a-f]{32}$/i)

		const traceCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		const span = Arr.getUnsafe(
			Arr.getUnsafe(
				Arr.getUnsafe(
					(
						traceCall.body as {
							resourceSpans: Array<{
								scopeSpans: Array<{
									spans: Array<{
										attributes: Array<{ key: string; value: { stringValue?: string } }>
									}>
								}>
							}>
						}
					).resourceSpans,
					0,
				).scopeSpans,
				0,
			).spans,
			0,
		)
		assert.isDefined(span)
		const sessionAttr = Option.getOrThrow(Arr.findFirst(span.attributes, (a) => a.key === "session.id"))
		expect(sessionAttr.value.stringValue).toBe("sess-123")
	})

	it("stamps session.id from the self-managed session when no sink is published", async () => {
		const { calls, restore: rf } = setupFetch()
		// Standalone: no @maple-dev/browser sink, just a browser DOM with
		// sessionStorage. The bundled @maple/browser-session core must mint a
		// session and stamp its id on every span.
		const store = new Map<string, string>()
		vi.stubGlobal(
			"window",
			Object.assign(new EventTarget(), {
				sessionStorage: {
					getItem: (k: string) => store.get(k) ?? null,
					setItem: (k: string, v: string) => void store.set(k, v),
				},
			}),
		)
		vi.stubGlobal(
			"document",
			Object.assign(new EventTarget(), { cookie: "", visibilityState: "visible" }),
		)
		restore = () => {
			rf()
			vi.unstubAllGlobals()
		}
		const telemetry = make({ ...baseConfig, replay: { enabled: false } })

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-a"), Effect.provide(telemetry.layer)),
		)
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-b"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()

		const stored = JSON.parse(store.get("maple.session")!) as { id: string }
		const traceCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		const spans = Arr.flatMap(
			(
				traceCall.body as {
					resourceSpans: Array<{
						scopeSpans: Array<{
							spans: Array<{
								attributes: Array<{ key: string; value: { stringValue?: string } }>
							}>
						}>
					}>
				}
			).resourceSpans,
			(r) => Arr.flatMap(r.scopeSpans, (s) => s.spans),
		)
		expect(spans.length).toBeGreaterThanOrEqual(2)
		for (const span of spans) {
			const sessionAttr = Option.getOrThrow(
				Arr.findFirst(span.attributes, (a) => a.key === "session.id"),
			)
			expect(sessionAttr.value.stringValue).toBe(stored.id)
		}
		await telemetry.dispose()
	})

	it("reports the app's uncaught errors and drops extension and ResizeObserver noise", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		restore = () => {
			rf()
			dom.restore()
		}
		const telemetry = make(baseConfig)
		const extensionFrame = new Error("Failed to connect to MetaMask")
		extensionFrame.stack =
			"i: Failed to connect to MetaMask\n    at Object.connect (chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js:12:4822)"

		dom.dispatch("error", {
			error: null,
			message: "ResizeObserver loop completed with undelivered notifications.",
			filename: "https://app.test/",
		})
		dom.dispatch("error", { error: new Error("boom"), filename: "chrome-extension://abc/content.js" })
		dom.dispatch("unhandledrejection", { reason: extensionFrame })
		dom.dispatch("error", { error: new TypeError("app bug"), filename: "https://app.test/assets/app.js" })
		dom.dispatch("unhandledrejection", { reason: new Error("app rejection") })
		await telemetry.flush()

		expect(spanNames(calls)).toEqual(["browser.uncaught_error", "browser.unhandled_rejection"])
		await telemetry.dispose()
	})

	it("skips an error another Maple SDK on the page already recorded", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		restore = () => {
			rf()
			dom.restore()
		}
		const telemetry = make(baseConfig)
		const crash = new TypeError("app bug")
		// What `@maple-dev/browser` does when its own handler records the error first.
		markReported(crash)

		dom.dispatch("error", { error: crash, filename: "https://app.test/assets/app.js" })
		telemetry.captureException(crash)
		await telemetry.flush()

		expect(spanNames(calls)).toEqual([])
		await telemetry.dispose()
	})

	it("drops the errors its filters name, from the page and from captureException", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		restore = () => {
			rf()
			dom.restore()
		}
		const sources: Array<string> = []
		const telemetry = make({
			...baseConfig,
			errors: {
				ignore: [/^AbortError/],
				denyUrls: ["https://widget.test"],
				beforeCapture: (error, hint) => {
					sources.push(hint.source)
					return error.message !== "handled elsewhere"
				},
			},
		})
		const abort = new Error("the user left")
		abort.name = "AbortError"

		dom.dispatch("unhandledrejection", { reason: abort })
		dom.dispatch("error", { error: new Error("third party"), filename: "https://widget.test/w.js" })
		telemetry.captureException(new Error("handled elsewhere"))
		dom.dispatch("error", { error: new Error("app bug"), filename: "https://app.test/app.js" })
		await telemetry.flush()

		expect(spanNames(calls)).toEqual(["browser.uncaught_error"])
		expect(sources).toEqual(["captureException", "window.onerror"])
		await telemetry.dispose()
	})

	it("reports what the default filters drop once they are off", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		restore = () => {
			rf()
			dom.restore()
		}
		const telemetry = make({ ...baseConfig, errors: { defaultFilters: false } })

		dom.dispatch("error", { error: new Error("inpage"), filename: "chrome-extension://abc/inpage.js" })
		await telemetry.flush()

		expect(spanNames(calls)).toEqual(["browser.uncaught_error"])
		await telemetry.dispose()
	})

	it("claims an error it records page-wide and tells the page's error listeners", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		const links: Array<SpanLink> = []
		const stopListening = onErrorRecorded((link) => links.push(link))
		restore = () => {
			rf()
			dom.restore()
			stopListening()
		}
		const telemetry = make(baseConfig)
		const crash = new TypeError("app bug")

		dom.dispatch("error", { error: crash, filename: "https://app.test/assets/app.js" })
		await telemetry.flush()

		expect(wasReported(crash)).toBe(true)
		const body = Arr.getUnsafe(traceCalls(calls), 0).body as {
			resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string }> }> }>
		}
		const span = Arr.getUnsafe(Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0).scopeSpans, 0).spans, 0)
		expect(links).toEqual([{ traceId: span.traceId, spanId: span.spanId, traceFlags: 1 }])
		await telemetry.dispose()
	})

	it("leaves an error unclaimed while capture is off, for the other SDK to record", async () => {
		const { restore: rf } = setupFetch()
		restore = rf
		const telemetry = make({ ...baseConfig, privacy: { requireConsent: true } })
		const crash = new TypeError("app bug")

		telemetry.captureException(crash)

		expect(wasReported(crash)).toBe(false)
		await telemetry.dispose()
	})

	it("redacts credentials from the page URL and script path on uncaught errors", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		vi.stubGlobal("location", { href: "https://app.test/reset?token=s3cr3t&tab=1" })
		restore = () => {
			rf()
			dom.restore()
			vi.unstubAllGlobals()
		}
		const telemetry = make(baseConfig)

		dom.dispatch("error", {
			error: new TypeError("app bug"),
			filename: "https://app.test/assets/app.js?api_key=k3y",
		})
		await telemetry.flush()

		const body = Arr.getUnsafe(traceCalls(calls), 0).body as {
			resourceSpans: Array<{
				scopeSpans: Array<{
					spans: Array<{ attributes: Array<{ key: string; value: { stringValue?: string } }> }>
				}>
			}>
		}
		const span = Arr.getUnsafe(Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0).scopeSpans, 0).spans, 0)
		const attr = (key: string) =>
			Option.getOrThrow(Arr.findFirst(span.attributes, (a) => a.key === key)).value.stringValue
		expect(attr("url.full")).not.toContain("s3cr3t")
		expect(attr("url.full")).toContain("tab=1")
		expect(attr("code.file.path")).not.toContain("k3y")
		await telemetry.dispose()
	})

	it("still exports without Authorization when no ingest key is set, for a proxy to add", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
		const { calls, restore: rf } = setupFetch()
		restore = () => {
			rf()
			warnSpy.mockRestore()
		}
		const telemetry = make({
			serviceName: "unit-test",
			endpoint: "https://collector.test",
			autoFlushInterval: false,
			flushOnUnload: false,
		})

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush()

		const traces = Option.getOrThrow(Arr.findFirst(calls, (call) => Str.endsWith("/v1/traces")(call.url)))
		expect(traces.headers).not.toHaveProperty("authorization")
		// A custom endpoint is a proxy or collector: keyless is legitimate there.
		expect(warnSpy).not.toHaveBeenCalled()
	})

	it("dispose sends nothing recorded after consent is withdrawn during its POST", async () => {
		let telemetry: ReturnType<typeof make> | undefined
		let first = true
		const { calls, restore: rf } = setupFetch(async (url) => {
			if (first && Str.endsWith("/v1/traces")(url) && telemetry !== undefined) {
				first = false
				setConsent(false)
				await recordSpans(telemetry, ["after-withdrawal"])
				await Effect.runPromise(
					Effect.logInfo("after-withdrawal").pipe(Effect.provide(telemetry.layer)),
				)
			}
			return new Response(null, { status: 200 })
		})
		restore = rf
		setConsent(true)
		telemetry = make({ ...baseConfig, privacy: { requireConsent: true } })

		await recordSpans(telemetry, ["before"])
		await telemetry.dispose()
		expect(spanNames(calls)).toEqual(["before"])
		expect(Arr.some(calls, (call) => Str.endsWith("/v1/logs")(call.url))).toBe(false)
	})

	it("never sends a batch whose POST failed after consent was withdrawn and granted again", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		const held = pendingResponses()
		let holding = true
		const { calls, restore: rf } = setupFetch(() =>
			holding ? held.responder() : new Response(null, { status: 200 }),
		)
		restore = rf
		setConsent(true)
		const telemetry = make({ ...baseConfig, privacy: { requireConsent: true } })
		const record = (name: string) =>
			Effect.runPromise(
				Effect.logInfo(name).pipe(Effect.withSpan(name), Effect.provide(telemetry.layer)),
			)

		await record("before-withdrawal")
		const flushing = telemetry.flush()
		await tick()
		holding = false
		setConsent(false)
		setConsent(true)
		held.rejectAll()
		await flushing
		await record("after-regrant")
		await telemetry.dispose()

		// The first pair is the failed POST; nothing from before the withdrawal goes out again.
		expect(spanNames(calls)).toEqual(["before-withdrawal", "after-regrant"])
		expect(logMessages(calls)).toEqual(["before-withdrawal", "after-regrant"])
	})

	it("sends nothing on pagehide or hide without consent", async () => {
		const { calls, restore: rf } = setupFetch()
		const dom = setupDom()
		restore = () => {
			rf()
			dom.restore()
		}
		const telemetry = make({ ...baseConfig, flushOnUnload: true, privacy: { requireConsent: true } })

		await recordSpans(telemetry, ["before-consent"])
		dom.setHidden()
		dom.fire("visibilitychange")
		dom.fire("pagehide")
		await tick()
		expect(calls).toHaveLength(0)

		// Dropped, not held back for a later grant.
		setConsent(true)
		await telemetry.flush()
		expect(calls).toHaveLength(0)
		await telemetry.dispose()
	})
})
