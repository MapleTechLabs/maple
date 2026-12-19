import { describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Option, Scope, Array as Arr, Record as Rec, String as Str } from "effect"
import { afterEach, expect, vi } from "vitest"
import { make, WorkerEnvironment } from "./index.js"

interface FetchCall {
	readonly url: string
	readonly headers: Record<string, string>
	readonly body: unknown
}

const env = {
	MAPLE_ENDPOINT: "https://collector.test",
	MAPLE_INGEST_KEY: "secret",
	MAPLE_ENVIRONMENT: "test",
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

describe("MapleCloudflareSDK.make", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
	})

	it("buffers spans and POSTs to /v1/traces with auth + resource attrs on flush", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ serviceName: "unit-test" })

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-1"), Effect.provide(telemetry.layer)),
		)
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-2"), Effect.provide(telemetry.layer)),
		)

		await telemetry.flush(env)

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
		expect(attrMap["maple.sdk.type"]).toBe("cloudflare")
		// Dual-emit: legacy key for Tinybird MVs + OTel-canonical key for new
		// dashboards. Both MUST be present until MVs migrate to coalesce().
		expect(attrMap["deployment.environment"]).toBe("test")
		expect(attrMap["deployment.environment.name"]).toBe("test")
		// Per-isolate UUID stamped at module load so dashboards can attribute
		// telemetry to a specific replica. Not asserting a specific value
		// (changes per test process); just that it's a valid UUID string.
		expect(attrMap["service.instance.id"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
		)
	})

	it("defaults to https://ingest.maple.dev when no endpoint is configured", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ serviceName: "unit-test" })

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		// No MAPLE_ENDPOINT — falls through to public default. Ingest key is
		// required to avoid the no-op short-circuit; we're testing endpoint
		// defaulting here, not the no-op behavior.
		await telemetry.flush({ MAPLE_INGEST_KEY: "secret" })

		const tracesCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		expect(tracesCall.url).toBe("https://ingest.maple.dev/v1/traces")
	})

	it("exports without Authorization to a custom endpoint when no ingest key is configured", async () => {
		const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
		const { calls, restore: r } = setupFetch()
		restore = () => {
			r()
			consoleInfoSpy.mockRestore()
		}
		const telemetry = make({ serviceName: "unit-test" })

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush({ MAPLE_ENDPOINT: "http://localhost:4318" })

		const tracesCall = Option.getOrThrow(
			Arr.findFirst(calls, (c) => c.url === "http://localhost:4318/v1/traces"),
		)
		expect(tracesCall.body).toBeDefined()
		expect(tracesCall.headers).not.toHaveProperty("authorization")
		expect(consoleInfoSpy).not.toHaveBeenCalled()
	})

	it("no-op flush still drains buffers (resolution is one-shot per isolate)", async () => {
		const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
		const { calls, restore: r } = setupFetch()
		restore = () => {
			r()
			consoleInfoSpy.mockRestore()
		}
		const telemetry = make({ serviceName: "unit-test" })

		// First two flushes happen with no key — buffers should be drained.
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("dropped-1"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush({})
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("dropped-2"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush({})

		// Even if a key shows up later, env was resolved on first flush — the
		// SDK is locked into no-op for this isolate. Confirms (a) no POST,
		// (b) earlier spans were drained rather than retained.
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("also-dropped"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush({ MAPLE_INGEST_KEY: "secret" })
		expect(calls.length).toBe(0)
	})

	it("explicit config overrides env", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({
			serviceName: "unit-test",
			endpoint: "https://override.test",
			ingestKey: "override-key",
		})

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush(env)

		const call = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		expect(call.url).toBe("https://override.test/v1/traces")
		expect(call.headers.authorization).toBe("Bearer override-key")
	})

	it("overlapping flushes export every span exactly once", async () => {
		const calls: Array<{ url: string; body: unknown }> = []
		const original = globalThis.fetch
		restore = () => void (globalThis.fetch = original)
		globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			calls.push({
				url,
				body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			})
			await new Promise<void>((resolve) => setTimeout(resolve, 5))
			return new Response(null, { status: 200 })
		}

		const telemetry = make({ serviceName: "unit-test" })

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("overlap-a"), Effect.provide(telemetry.layer)),
		)
		const first = telemetry.flush(env)
		// Let the first flush drain and start its POST before the second span ends.
		await new Promise<void>((resolve) => setTimeout(resolve, 1))
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("overlap-b"), Effect.provide(telemetry.layer)),
		)
		const second = telemetry.flush(env)
		await Promise.all([first, second])

		const exported = Arr.map(
			Arr.filter(calls, (c) => Str.endsWith("/v1/traces")(c.url)),
			(c) => {
				const body = c.body as {
					resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>
				}
				return Arr.flatMap(body.resourceSpans, (rs) =>
					Arr.flatMap(rs.scopeSpans, (ss) => Arr.map(ss.spans, (s) => s.name)),
				)
			},
		)
		expect(exported).toEqual([["overlap-a"], ["overlap-b"]])
	})

	it("layer is stable across calls (same Tracer instance)", () => {
		const telemetry = make({ serviceName: "unit-test" })
		const a = telemetry.layer
		const b = telemetry.layer
		expect(a).toBe(b)
		expect(Layer.isLayer(a)).toBe(true)
	})
})

describe("MapleCloudflareSDK.make requestLayer", () => {
	it("flushes with the Worker env once the scope it was built into closes", async () => {
		const { calls, restore } = setupFetch()
		try {
			const telemetry = make({ serviceName: "unit-test" })
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const services = yield* Layer.buildWithScope(
						telemetry.requestLayer.pipe(Layer.provide(Layer.succeed(WorkerEnvironment, env))),
						scope,
					)
					yield* Effect.undefined.pipe(Effect.withSpan("op-1"), Effect.provide(services))
					// Nothing leaves the isolate while the event is still running.
					expect(calls).toHaveLength(0)
					yield* Scope.close(scope, Exit.void)
				}),
			)
			const traces = Arr.filter(calls, (call) => call.url === "https://collector.test/v1/traces")
			expect(traces).toHaveLength(1)
			expect(traces[0]?.headers.authorization).toBe("Bearer secret")
			const body = traces[0]?.body as {
				resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>
			}
			expect(
				Arr.map(
					Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0)?.scopeSpans, 0)?.spans,
					(span) => span.name,
				),
			).toEqual(["op-1"])
		} finally {
			restore()
		}
	})
})

describe("MapleCloudflareSDK.make head sampling and export headers", () => {
	let restore: () => void

	afterEach(() => {
		restore?.()
	})

	const flushed = async (config: Parameters<typeof make>[0], bindings: Record<string, string>) => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(config)
		await Effect.runPromise(Effect.void.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush(bindings)
		return Arr.filter(calls, (c) => Str.endsWith("/v1/traces")(c.url))
	}

	it("drops the traces the traceSampleRate option rejects", async () => {
		expect(await flushed({ serviceName: "unit-test", traceSampleRate: 0 }, env)).toEqual([])
		expect(await flushed({ serviceName: "unit-test", traceSampleRate: 1 }, env)).toHaveLength(1)
	})

	it("adds OTEL_EXPORTER_OTLP_HEADERS from bindings, with the ingest key winning", async () => {
		const bindings = {
			MAPLE_INGEST_KEY: "secret",
			OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.test",
			OTEL_EXPORTER_OTLP_HEADERS: "X-Scope-OrgID=team-a,Authorization=nope",
		}
		const [call] = await flushed({ serviceName: "unit-test" }, bindings)
		expect(call?.headers["x-scope-orgid"]).toBe("team-a")
		expect(call?.headers.authorization).toBe("Bearer secret")
	})

	it("keeps OTEL_EXPORTER_OTLP_HEADERS away from MAPLE_ENDPOINT", async () => {
		const bindings = { ...env, OTEL_EXPORTER_OTLP_HEADERS: "X-Scope-OrgID=team-a" }
		const [call] = await flushed({ serviceName: "unit-test" }, bindings)
		expect(call?.url).toBe("https://collector.test/v1/traces")
		expect(call?.headers).not.toHaveProperty("x-scope-orgid")
	})

	it("stays a no-op keyless against the hosted ingest, whatever headers the environment holds", async () => {
		const bindings = { OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20Zm9v,x-vendor-key=zzz" }
		expect(await flushed({ serviceName: "unit-test" }, bindings)).toEqual([])
	})

	it("exports keyless to the hosted ingest when the OTel variables carry the credential", async () => {
		const bindings = {
			OTEL_EXPORTER_OTLP_ENDPOINT: "https://ingest.maple.dev",
			OTEL_EXPORTER_OTLP_HEADERS: "x-maple-ingest-key=from-env",
		}
		const [call] = await flushed({ serviceName: "unit-test" }, bindings)
		expect(call?.url).toBe("https://ingest.maple.dev/v1/traces")
		expect(call?.headers["x-maple-ingest-key"]).toBe("from-env")
	})
})
