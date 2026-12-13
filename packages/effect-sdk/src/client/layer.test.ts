import { describe, it } from "@effect/vitest"
import { resetConsentForTests, setConsent } from "@maple/browser-session"
import { Effect, ManagedRuntime, Metric, Result, Array as Arr, String as Str } from "effect"
import { OtlpExporter } from "effect/observability"
import { afterEach, expect, vi } from "vitest"
import { layer } from "./layer.js"

// Regression guard for the `withSessionLink` extraction: `Maple.layer` (the
// Otlp-based client preset) must still wire the replay-session decorator, so a
// span created under it reports its trace id to the published session sink.
// (That the decorator also stamps `session.id` onto the OTLP span is asserted
// robustly — off the actual exported body — in flushable.test.ts.)

// `FetchHttpClient` resolves `globalThis.fetch` once, so the stub is installed
// for the whole file and each test swaps the handler behind it.
const ok = async (_request: Request) => new Response(null, { status: 200 })
let onFetch = ok
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => onFetch(new Request(input, init))

const setupFetch = () => {
	onFetch = ok
	return () => void (onFetch = ok)
}

describe("Maple.layer (client) — session linking after refactor", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
	})

	it("records the trace id and stamps session.id via the published session sink", async () => {
		const restoreFetch = setupFetch()
		const g = globalThis as Record<string, unknown>
		const recordTraceId = vi.fn()
		g.__MAPLE_BROWSER_SESSION__ = { sessionId: "sess-xyz", recordTraceId }
		restore = () => {
			restoreFetch()
			delete g.__MAPLE_BROWSER_SESSION__
		}

		const TracerLive = layer({
			serviceName: "web-test",
			endpoint: "https://collector.test",
			ingestKey: "secret",
		})

		await Effect.runPromise(Effect.void.pipe(Effect.withSpan("page-load"), Effect.provide(TracerLive)))

		// The session sink saw this span's trace id — proves the decorator is
		// still wired into Maple.layer post-extraction.
		expect(recordTraceId).toHaveBeenCalledTimes(1)
		expect(Arr.getUnsafe(Arr.getUnsafe(recordTraceId.mock.calls, 0), 0)).toMatch(/^[0-9a-f]{32}$/i)
	})

	it("applies span options and still stamps session.id on the exported span", async () => {
		const bodies: Array<string> = []
		onFetch = async (request) => {
			if (Str.endsWith("/v1/traces")(request.url)) bodies.push(await request.text())
			return new Response(null, { status: 200 })
		}
		const g = globalThis as Record<string, unknown>
		g.__MAPLE_BROWSER_SESSION__ = { sessionId: "sess-xyz", recordTraceId: vi.fn() }
		restore = () => {
			onFetch = ok
			delete g.__MAPLE_BROWSER_SESSION__
		}

		const TracerLive = layer({
			serviceName: "web-test",
			endpoint: "https://collector.test",
			ingestKey: "secret",
			dropSpanNames: ["noise."],
		})
		await Effect.runPromise(
			Effect.void.pipe(
				Effect.withSpan("noise.poll"),
				Effect.andThen(Effect.void.pipe(Effect.withSpan("page-load"))),
				Effect.provide(TracerLive),
			),
		)

		const payload = Arr.join(bodies, "\n")
		expect(payload).toContain('"page-load"')
		expect(payload).not.toContain('"noise.poll"')
		expect(payload).toContain("sess-xyz")
	})

	it("names the SDK and its version on export requests, with or without an ingest key", async () => {
		const hints: Array<{ readonly sdk: string | null; readonly authorization: string | null }> = []
		onFetch = async (request) => {
			if (Str.endsWith("/v1/traces")(request.url))
				hints.push({
					sdk: request.headers.get("x-maple-sdk"),
					authorization: request.headers.get("authorization"),
				})
			return new Response(null, { status: 200 })
		}
		restore = () => void (onFetch = ok)

		const run = (ingestKey: string | undefined) =>
			Effect.runPromise(
				Effect.void.pipe(
					Effect.withSpan("page-load"),
					Effect.provide(
						layer({ serviceName: "web-test", endpoint: "https://collector.test", ingestKey }),
					),
				),
			)
		await run("secret")
		await run(undefined)

		expect(Arr.map(hints, (hint) => hint.authorization)).toEqual(["Bearer secret", null])
		expect(hints).toHaveLength(2)
		for (const hint of hints) expect(hint.sdk).toMatch(/^maple-effect-sdk-client\/\d+\.\d+\.\d+$/)
	})
})

// vitest runs in node, where globalThis is not an EventTarget: a minimal shim for page events.
const setupDom = () => {
	const listeners: Record<string, Set<() => void>> = {}
	const g = globalThis as Record<string, unknown>
	const orig = { add: g.addEventListener, remove: g.removeEventListener, document: g.document }
	g.addEventListener = (type: string, fn: () => void) => void (listeners[type] ??= new Set()).add(fn)
	g.removeEventListener = (type: string, fn: () => void) => void listeners[type]?.delete(fn)
	g.document = { visibilityState: "visible" }
	return {
		fire: (type: string) => Arr.forEach([...(listeners[type] ?? [])], (fn) => fn()),
		listenerCount: (type: string) => listeners[type]?.size ?? 0,
		restore: () => {
			g.addEventListener = orig.add
			g.removeEventListener = orig.remove
			g.document = orig.document
		},
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("Maple.layer (client) — page lifecycle", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
	})

	const config = {
		serviceName: "web-test",
		endpoint: "https://collector.test",
		ingestKey: "secret",
		tracerExportInterval: "1 hour",
		emitSessionMeta: false,
		replay: { enabled: false },
	} as const

	const recordTraces = () => {
		const traces: Array<string> = []
		onFetch = async (request) => {
			if (Str.endsWith("/v1/traces")(request.url)) traces.push(await request.text())
			return new Response(null, { status: 200 })
		}
		return traces
	}

	it("sends pending spans when the page is hidden, before the layer is released", async () => {
		const traces = recordTraces()
		const dom = setupDom()
		const runtime = ManagedRuntime.make(layer(config))
		restore = () => {
			onFetch = ok
			dom.restore()
		}

		await runtime.runPromise(Effect.void.pipe(Effect.withSpan("checkout")))
		expect(traces).toHaveLength(0)
		dom.fire("pagehide")
		await tick()
		expect(Arr.join(traces, "\n")).toContain('"checkout"')

		await runtime.dispose()
		expect(dom.listenerCount("pagehide")).toBe(0)
	})

	it("leaves the page's global error handlers alone", async () => {
		recordTraces()
		const dom = setupDom()
		const runtime = ManagedRuntime.make(layer(config))
		restore = () => {
			onFetch = ok
			dom.restore()
		}
		await runtime.runPromise(Effect.void)
		expect(dom.listenerCount("error")).toBe(0)
		expect(dom.listenerCount("unhandledrejection")).toBe(0)
		await runtime.dispose()
	})

	it("under requireConsent sends nothing before the grant, then post-grant spans and metrics", async () => {
		const posts: Array<{ readonly url: string; readonly body: string }> = []
		onFetch = async (request) => {
			posts.push({ url: request.url, body: await request.text() })
			return new Response(null, { status: 200 })
		}
		restore = () => {
			onFetch = ok
			setConsent(false)
			resetConsentForTests()
		}
		const runtime = ManagedRuntime.make(layer({ ...config, privacy: { requireConsent: true } }))
		const counter = Metric.counter("consent_counter")
		const flush = Effect.flatMap(Effect.service(OtlpExporter.Flusher), (flusher) => flusher.flush)

		await runtime.runPromise(
			Effect.all([Effect.void.pipe(Effect.withSpan("before-consent")), Metric.update(counter, 5)]).pipe(
				Effect.andThen(flush),
			),
		)
		expect(posts).toEqual([])

		setConsent(true)
		await runtime.runPromise(
			Effect.all([Effect.void.pipe(Effect.withSpan("after-consent")), Metric.update(counter, 2)]).pipe(
				Effect.andThen(flush),
			),
		)
		const sent = (path: string) =>
			Arr.join(
				Arr.filterMap(posts, (post) =>
					Str.endsWith(path)(post.url) ? Result.succeed(post.body) : Result.failVoid,
				),
				"\n",
			)
		expect(sent("/v1/traces")).toContain('"after-consent"')
		expect(sent("/v1/traces")).not.toContain('"before-consent"')
		expect(sent("/v1/metrics")).toContain('"consent_counter"')
		await runtime.dispose()
	})

	it("sends what is pending through OtlpExporter.Flusher", async () => {
		const traces = recordTraces()
		restore = () => void (onFetch = ok)
		const runtime = ManagedRuntime.make(layer(config))
		await runtime.runPromise(
			Effect.gen(function* () {
				yield* Effect.void.pipe(Effect.withSpan("flushed"))
				const flusher = yield* OtlpExporter.Flusher
				yield* flusher.flush
			}),
		)
		expect(Arr.join(traces, "\n")).toContain('"flushed"')
		await runtime.dispose()
	})
})
