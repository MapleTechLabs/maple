import { describe, it } from "@effect/vitest"
import { Effect, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"

import { afterEach, expect, vi } from "vitest"
import { make } from "./flushable.js"

interface FetchCall {
	readonly url: string
	readonly headers: Record<string, string>
	readonly body: unknown
}

const setupFetch = (responder: (url: string) => Response = () => new Response(null, { status: 200 })) => {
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
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
		calls.push({ url, headers, body })
		return responder(url)
	}
	return { calls, restore: () => void (globalThis.fetch = original) }
}

// The keyless tests resolve the key and endpoint from env. Effect snapshots
// `process.env` on first read, so ambient values are cleared before any test runs.
for (const name of ["MAPLE_INGEST_KEY", "MAPLE_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"]) {
	vi.stubEnv(name, undefined)
}

// Deterministic config that doesn't depend on ambient env, with the auto-flush
// timer off so tests flush explicitly.
const baseConfig = {
	serviceName: "unit-test",
	serviceNamespace: "unit-test-ns",
	repositoryUrl: "https://github.com/acme/shop",
	endpoint: "https://collector.test",
	ingestKey: "secret",
	environment: "test",
	autoFlushInterval: false as const,
}

const traceCallsOf = (calls: ReadonlyArray<FetchCall>) =>
	Arr.filter(calls, (c) => Str.endsWith("/v1/traces")(c.url))

interface TracesBody {
	readonly resourceSpans: ReadonlyArray<{
		readonly scopeSpans: ReadonlyArray<{ readonly spans: ReadonlyArray<{ readonly name: string }> }>
	}>
}

const isTracesBody = (body: unknown): body is TracesBody =>
	typeof body === "object" && body !== null && "resourceSpans" in body

const spanNamesOf = (calls: ReadonlyArray<FetchCall>): Array<string> =>
	Arr.flatMap(calls, (c) =>
		isTracesBody(c.body)
			? Arr.flatMap(c.body.resourceSpans, (rs) =>
					Arr.flatMap(rs.scopeSpans, (ss) => Arr.map(ss.spans, (span) => span.name)),
				)
			: [],
	)

describe("MapleFlush.make (server)", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
		vi.useRealTimers()
	})

	it("buffers spans and POSTs to /v1/traces with auth + resource attrs on flush", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(baseConfig)

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-1"), Effect.provide(telemetry.layer)),
		)
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-2"), Effect.provide(telemetry.layer)),
		)

		await telemetry.flush()

		const traceCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		expect(traceCall.url).toBe("https://collector.test/v1/traces")
		expect(traceCall.headers.authorization).toBe("Bearer secret")
		const body = traceCall.body as {
			resourceSpans: Array<{
				resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }
				scopeSpans: Array<{ spans: Array<{ name: string }> }>
			}>
		}
		const spans = Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0).scopeSpans, 0).spans
		expect(Arr.map(spans, (s) => s.name).sort()).toEqual(["op-1", "op-2"])
		const attrs = Arr.getUnsafe(body.resourceSpans, 0).resource.attributes
		const attrMap = Rec.fromEntries(Arr.map(attrs, (a) => [a.key, a.value.stringValue]))
		expect(attrMap["service.name"]).toBe("unit-test")
		expect(attrMap["service.namespace"]).toBe("unit-test-ns")
		expect(attrMap["vcs.repository.url.full"]).toBe("https://github.com/acme/shop")
		expect(attrMap["maple.sdk.type"]).toBe("server")
		// Dual-emit: legacy key for Tinybird MVs + OTel-canonical key.
		expect(attrMap["deployment.environment"]).toBe("test")
		expect(attrMap["deployment.environment.name"]).toBe("test")
		// Per-process UUID, same as the Cloudflare preset.
		expect(attrMap["service.instance.id"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
		)
	})

	it("exports without Authorization to a custom endpoint when no ingest key is configured", async () => {
		const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
		const { calls, restore: r } = setupFetch()
		restore = () => {
			r()
			consoleInfoSpy.mockRestore()
		}
		const { ingestKey: _ingestKey, ...keyless } = baseConfig
		const telemetry = make({ ...keyless, endpoint: "http://localhost:4318" })

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush()

		const tracesCall = Option.getOrThrow(
			Arr.findFirst(calls, (c) => c.url === "http://localhost:4318/v1/traces"),
		)
		expect(tracesCall.body).toBeDefined()
		expect(tracesCall.headers).not.toHaveProperty("authorization")
		expect(consoleInfoSpy).not.toHaveBeenCalled()
	})

	it("appends custom tracesPath / logsPath to the endpoint", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({
			...baseConfig,
			tracesPath: "/otlp/traces",
			logsPath: "/otlp/logs",
		})

		await Effect.runPromise(
			Effect.logInfo("hi").pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()

		expect(Arr.some(calls, (c) => c.url === "https://collector.test/otlp/traces")).toBe(true)
		expect(Arr.some(calls, (c) => c.url === "https://collector.test/otlp/logs")).toBe(true)
	})

	it("normalizes a trailing slash on the endpoint (no double slash)", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, endpoint: "https://collector.test/" })

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush()

		const traceCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.includes("/v1/traces")(c.url)))
		expect(traceCall.url).toBe("https://collector.test/v1/traces")
	})
})

/** Keeps the CPU on one span long enough for the profiler to take samples of it. */
const busy = (ms: number) =>
	Effect.sync(() => {
		const until = performance.now() + ms
		let spins = 0
		while (performance.now() < until) spins += 1
		return spins
	}).pipe(Effect.withSpan("busy"))

const PROFILES_URL = "https://collector.test/v1development/profiles"
const profiling = { samplingIntervalMicros: 1000 }

/**
 * The profiler posts through Effect's fetch client, which keeps the first `globalThis.fetch` it
 * reads; a fetch that looks the global up on each call lets every test's stub see its requests.
 */
const runProfiled = <A, E>(effect: Effect.Effect<A, E>) =>
	Effect.runPromise(
		effect.pipe(
			Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
		),
	)

describe("MapleFlush.make (server) with profiling", () => {
	let restore: () => void

	afterEach(() => restore?.())

	it("profiles while the layer runs and sends the last window, with the flush key, when it closes", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, profiling })

		await runProfiled(busy(100).pipe(Effect.provide(telemetry.layer)))

		const sent = Arr.filter(calls, (call) => call.url === PROFILES_URL)
		expect(sent).toHaveLength(1)
		expect(sent[0]?.headers["authorization"]).toBe("Bearer secret")
	})

	it("still exports spans through the tracer that records span switches", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, profiling })

		await runProfiled(busy(20).pipe(Effect.provide(telemetry.layer)))
		await telemetry.flush()

		const traces = Arr.filter(calls, (call) => call.url === "https://collector.test/v1/traces")
		expect(JSON.stringify(Arr.map(traces, (call) => call.body))).toContain('"name":"busy"')
	})
})

describe("MapleFlush.make (server) head sampling", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
		vi.stubEnv("OTEL_TRACES_SAMPLER", undefined)
		vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", undefined)
	})

	const exportedNames = async (config: Parameters<typeof make>[0]): Promise<Array<string>> => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(config)
		await Effect.runPromise(Effect.void.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush()
		return spanNamesOf(traceCallsOf(calls))
	}

	it("samples every trace by default", async () => {
		expect(await exportedNames(baseConfig)).toEqual(["op"])
	})

	it("drops the traces the traceSampleRate option rejects", async () => {
		expect(await exportedNames({ ...baseConfig, traceSampleRate: 0 })).toEqual([])
	})

	it("takes the sampler from OTEL_TRACES_SAMPLER when the option is unset", async () => {
		vi.stubEnv("OTEL_TRACES_SAMPLER", "parentbased_traceidratio")
		vi.stubEnv("OTEL_TRACES_SAMPLER_ARG", "0")
		expect(await exportedNames(baseConfig)).toEqual([])
	})

	it("lets the traceSampleRate option win over OTEL_TRACES_SAMPLER", async () => {
		vi.stubEnv("OTEL_TRACES_SAMPLER", "always_off")
		expect(await exportedNames({ ...baseConfig, traceSampleRate: 1 })).toEqual(["op"])
	})
})
