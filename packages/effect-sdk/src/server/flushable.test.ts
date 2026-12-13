import { assert, describe, it } from "@effect/vitest"
import {
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Scope,
	Option,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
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
		expect(attrMap["maple.sdk.type"]).toBe("server")
		// Dual-emit: legacy key for Tinybird MVs + OTel-canonical key.
		expect(attrMap["deployment.environment"]).toBe("test")
		expect(attrMap["deployment.environment.name"]).toBe("test")
		// Per-process UUID, same as the Cloudflare preset.
		expect(attrMap["service.instance.id"]).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
		)
	})

	it("ships Effect log records to /v1/logs with severity + body", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(baseConfig)

		await Effect.runPromise(
			Effect.gen(function* () {
				yield* Effect.logInfo("hello world")
				yield* Effect.logError("kaboom")
			}).pipe(Effect.provide(telemetry.layer)),
		)

		await telemetry.flush()

		const logCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/logs")(c.url)))
		const body = logCall.body as {
			resourceLogs: Array<{
				scopeLogs: Array<{
					logRecords: Array<{ severityText: string; body: { stringValue?: string } }>
				}>
			}>
		}
		const records = Arr.getUnsafe(Arr.getUnsafe(body.resourceLogs, 0).scopeLogs, 0).logRecords
		expect(records).toHaveLength(2)
		expect(Arr.getUnsafe(records, 0).severityText).toBe("Info")
		expect(Arr.getUnsafe(records, 0).body.stringValue).toBe("hello world")
		expect(Arr.getUnsafe(records, 1).severityText).toBe("Error")
	})

	it.effect("ends in-flight spans when an outer Effect.timeoutOrElse interrupts the work", () =>
		Effect.gen(function* () {
			const { calls, restore: r } = setupFetch()
			restore = r
			const telemetry = make(baseConfig)

			const slowWork = Effect.sleep(Duration.seconds(10)).pipe(Effect.withSpan("slow-op"))
			const wrapped = Effect.timeoutOrElse(slowWork, {
				duration: Duration.millis(20),
				orElse: () => Effect.void,
			})

			const fiber = yield* Effect.forkChild(Effect.provide(wrapped, telemetry.layer))
			yield* TestClock.adjust(Duration.millis(20))
			yield* Fiber.join(fiber)

			yield* Effect.promise(() => telemetry.flush())

			const traceCall = Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url))
			expect(
				Option.isSome(traceCall),
				"expected traces to be POSTed even though the inner span was interrupted",
			).toBe(true)
			const body = Option.getOrThrow(traceCall).body as {
				resourceSpans: Array<{
					scopeSpans: Array<{
						spans: Array<{
							name: string
							status: { code: number; message?: string }
							attributes: Array<{ key: string; value: { boolValue?: boolean } }>
						}>
					}>
				}>
			}
			const found = Arr.findFirst(
				Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0).scopeSpans, 0).spans,
				(s) => s.name === "slow-op",
			)
			expect(Option.isSome(found), "slow-op span should be present in the export").toBe(true)
			const span = Option.getOrThrow(found)
			assert.strictEqual(span.status.code, 1)
			assert.strictEqual(span.status.message, undefined)
			const interrupted = Option.getOrThrow(
				Arr.findFirst(span.attributes, (a) => a.key === "maple.interrupted"),
			)
			assert.strictEqual(interrupted.value.boolValue, true)
		}),
	)

	it("second flush is a no-op when buffer is empty", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(baseConfig)

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-once"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()
		const firstCount = calls.length
		await telemetry.flush()
		expect(calls.length).toBe(firstCount)
	})

	it("runs in no-op mode when no ingest key is configured", async () => {
		const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
		const { calls, restore: r } = setupFetch()
		restore = () => {
			r()
			consoleInfoSpy.mockRestore()
		}
		// No `ingestKey` and no endpoint → resolveResource yields no key → no-op.
		const telemetry = make({ serviceName: "unit-test", autoFlushInterval: false })

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush()

		expect(calls.length).toBe(0)
		expect(consoleInfoSpy).toHaveBeenCalledTimes(1)
		expect(Arr.getUnsafe(Arr.getUnsafe(consoleInfoSpy.mock.calls, 0), 0)).toContain(
			"no ingest key configured",
		)

		// One-shot: a second flush stays silent.
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-2"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()
		expect(calls.length).toBe(0)
		expect(consoleInfoSpy).toHaveBeenCalledTimes(1)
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

	it("survives a failing collector — disables the signal for a cooldown", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const { calls, restore: r } = setupFetch(() => new Response(null, { status: 500 }))
		restore = () => {
			r()
			consoleErrorSpy.mockRestore()
		}
		const telemetry = make(baseConfig)

		await Effect.runPromise(Effect.undefined.pipe(Effect.withSpan("op"), Effect.provide(telemetry.layer)))
		await telemetry.flush() // fails, sets cooldown
		const failedCount = calls.length

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("op-2"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush() // within cooldown, no POST
		expect(calls.length).toBe(failedCount)
		expect(consoleErrorSpy).toHaveBeenCalled()
	})

	it("dispose sends spans a failed flush put in cooldown once the collector is back", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {})
		let status = 500
		const { calls, restore: r } = setupFetch(() => new Response(null, { status }))
		restore = () => {
			r()
			vi.restoreAllMocks()
		}
		const telemetry = make(baseConfig)
		const record = (name: string) =>
			Effect.runPromise(Effect.undefined.pipe(Effect.withSpan(name), Effect.provide(telemetry.layer)))

		await record("rejected")
		await telemetry.flush()
		status = 200
		await record("queued")
		await telemetry.dispose()
		expect(spanNamesOf(traceCallsOf(calls).slice(1))).toEqual(["rejected", "queued"])
	})

	it("dispose sends spans that end while its POST is in flight, and refuses later ones", async () => {
		let record: (name: string) => Promise<void> = async () => {}
		let first = true
		const { calls, restore: r } = setupFetch((url) => {
			if (first && Str.endsWith("/v1/traces")(url)) {
				first = false
				void record("during")
			}
			return new Response(null, { status: 200 })
		})
		restore = r
		const telemetry = make(baseConfig)
		record = (name) =>
			Effect.runPromise(Effect.undefined.pipe(Effect.withSpan(name), Effect.provide(telemetry.layer)))

		await record("before")
		await telemetry.dispose()
		await record("after")
		await telemetry.flush()
		expect(spanNamesOf(traceCallsOf(calls))).toEqual(["before", "during"])
	})

	it("auto-flushes on the interval without a manual flush, and dispose() stops the timer", async () => {
		vi.useFakeTimers()
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, autoFlushInterval: 5_000 })

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("timed-op"), Effect.provide(telemetry.layer)),
		)

		// No manual flush — advance past the interval and let async work settle.
		await vi.advanceTimersByTimeAsync(5_000)
		expect(Arr.some(calls, (c) => Str.endsWith("/v1/traces")(c.url))).toBe(true)
		const afterAuto = calls.length

		// dispose() clears the timer (its final flush is a no-op — buffer drained).
		await telemetry.dispose()
		await vi.advanceTimersByTimeAsync(10_000)
		expect(calls.length).toBe(afterAuto)
	})

	it("does nothing more after dispose, and a second dispose is the first", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(baseConfig)
		const record = (name: string) =>
			Effect.runPromise(Effect.undefined.pipe(Effect.withSpan(name), Effect.provide(telemetry.layer)))

		await record("before")
		await Promise.all([telemetry.dispose(), telemetry.dispose()])
		const traces = () => Arr.filter(calls, (c) => Str.endsWith("/v1/traces")(c.url))
		expect(traces()).toHaveLength(1)

		await record("after")
		await telemetry.flush()
		await telemetry.dispose()
		expect(traces()).toHaveLength(1)
	})

	it("drops spans whose name matches a dropSpanNames prefix", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, dropSpanNames: ["internal."] })

		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("internal.healthcheck"), Effect.provide(telemetry.layer)),
		)
		await Effect.runPromise(
			Effect.undefined.pipe(Effect.withSpan("public.request"), Effect.provide(telemetry.layer)),
		)
		await telemetry.flush()

		const traceCall = Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
		const names = Arr.map(
			Arr.getUnsafe(
				Arr.getUnsafe(
					(
						traceCall.body as {
							resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>
						}
					).resourceSpans,
					0,
				).scopeSpans,
				0,
			).spans,
			(s) => s.name,
		)
		expect(names).toEqual(["public.request"])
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

	it("does not start an auto-flush timer when autoFlushInterval is false", () => {
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(() => 0)
		restore = () => setIntervalSpy.mockRestore()
		make({ ...baseConfig, autoFlushInterval: false })
		expect(setIntervalSpy).not.toHaveBeenCalled()
	})

	it("links log records to the active span and maps log severity", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make(baseConfig)

		await Effect.runPromise(
			Effect.logInfo("inside the span").pipe(
				Effect.withSpan("parent-span"),
				Effect.provide(telemetry.layer),
			),
		)
		await telemetry.flush()

		const span = Arr.getUnsafe(
			Arr.getUnsafe(
				Arr.getUnsafe(
					(
						Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/traces")(c.url)))
							.body as {
							resourceSpans: Array<{
								scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string }> }>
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

		const record = Arr.getUnsafe(
			Arr.getUnsafe(
				Arr.getUnsafe(
					(
						Option.getOrThrow(Arr.findFirst(calls, (c) => Str.endsWith("/v1/logs")(c.url)))
							.body as {
							resourceLogs: Array<{
								scopeLogs: Array<{
									logRecords: Array<{
										traceId?: string
										spanId?: string
										severityNumber?: number
									}>
								}>
							}>
						}
					).resourceLogs,
					0,
				).scopeLogs,
				0,
			).logRecords,
			0,
		)
		assert.isDefined(record)

		// The log carries the enclosing span's trace + span ids…
		expect(record.traceId).toBe(span.traceId)
		expect(record.spanId).toBe(span.spanId)
		// …and Info maps to OTLP severity number 9.
		expect(record.severityNumber).toBe(9)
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

	it("dispose stops a running profiler, sending its last window, and no later build starts one", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, profiling })

		await runProfiled(
			Effect.scoped(
				Effect.gen(function* () {
					yield* Layer.build(telemetry.layer)
					yield* busy(100)
					yield* Effect.promise(telemetry.dispose)
					const afterDispose = Arr.filter(calls, (call) => call.url === PROFILES_URL).length
					expect(afterDispose).toBe(1)
					yield* Layer.build(telemetry.layer)
					yield* busy(100)
				}),
			),
		)

		expect(Arr.filter(calls, (call) => call.url === PROFILES_URL)).toHaveLength(1)
	})

	it("starts no second profiler when the layer is built again while one runs", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, profiling })

		await runProfiled(
			Effect.scoped(
				Effect.gen(function* () {
					yield* Layer.build(telemetry.layer)
					yield* Layer.build(telemetry.layer)
					yield* busy(100)
				}),
			),
		)

		expect(Arr.filter(calls, (call) => call.url === PROFILES_URL)).toHaveLength(1)
	})

	it("keeps profiling until the last build that holds the profiler closes", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ ...baseConfig, profiling })
		const profilesSent = () => Arr.filter(calls, (call) => call.url === PROFILES_URL).length

		await runProfiled(
			Effect.gen(function* () {
				const first = yield* Scope.make()
				const second = yield* Scope.make()
				yield* Layer.buildWithScope(telemetry.layer, first)
				yield* Layer.buildWithScope(telemetry.layer, second)
				yield* busy(100)
				yield* Scope.close(first, Exit.void)
				// The second build still holds it: nothing stopped, nothing sent yet.
				expect(profilesSent()).toBe(0)
				yield* busy(100)
				yield* Scope.close(second, Exit.void)
				expect(profilesSent()).toBe(1)
			}),
		)
	})

	it("does not profile where export is off: no key against Maple's hosted ingest", async () => {
		const { calls, restore: r } = setupFetch()
		restore = r
		const telemetry = make({ serviceName: "unit-test", autoFlushInterval: false, profiling })

		await runProfiled(busy(100).pipe(Effect.provide(telemetry.layer)))

		expect(calls).toEqual([])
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
