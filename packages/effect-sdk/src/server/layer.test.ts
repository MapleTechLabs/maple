import { assert, describe, it } from "@effect/vitest"
import {
	ConfigProvider,
	Data,
	Effect,
	Layer,
	Option,
	pipe,
	Tracer,
	Array as Arr,
	String as Str,
} from "effect"
import { OtlpExporter } from "effect/observability"
import { afterEach, beforeEach, expect, vi } from "vitest"
import { Maple } from "./index.js"
import { layer } from "./layer.js"

interface ExportCall {
	readonly url: string
	readonly authorization: string | null
	readonly sdk: string | null
	readonly userAgent: string | null
	readonly orgScope: string | null
	readonly body: ExportBody
}
interface ExportBody {
	readonly resourceSpans?: ReadonlyArray<{
		readonly resource: { readonly attributes: ReadonlyArray<{ readonly key: string }> }
		readonly scopeSpans: ReadonlyArray<{ readonly spans: ReadonlyArray<ExportedSpan> }>
	}>
	readonly resourceLogs?: ReadonlyArray<{
		readonly scopeLogs: ReadonlyArray<{
			readonly logRecords: ReadonlyArray<{ readonly traceId?: string }>
		}>
	}>
}
interface ExportedSpan {
	readonly name: string
	readonly traceId: string
	readonly traceState?: string
	readonly status: { readonly code: number }
	readonly events: ReadonlyArray<{ readonly name: string }>
}

// Installed for the whole file: `FetchHttpClient` resolves `globalThis.fetch`
// once, so a per-test swap would be missed after the first export.
const calls: Array<ExportCall> = []
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init)
	const text = await request.text()
	calls.push({
		url: request.url,
		authorization: request.headers.get("authorization"),
		sdk: request.headers.get("x-maple-sdk"),
		userAgent: request.headers.get("user-agent"),
		orgScope: request.headers.get("x-scope-orgid"),
		body: text ? JSON.parse(text) : {},
	})
	return new Response(null, { status: 200 })
}

const exportedSpans = (): Array<ExportedSpan> =>
	pipe(
		calls,
		Arr.filter((call) => Str.endsWith("/v1/traces")(call.url)),
		Arr.flatMap((call) => call.body.resourceSpans ?? []),
		Arr.flatMap((resourceSpan) => Arr.flatMap(resourceSpan.scopeSpans, (scope) => scope.spans)),
	)

class DuplicateDocument extends Data.TaggedError("DuplicateDocument")<{}> {}

// `Maple.layer` had no tests, which is how a dead `if (!resolved.endpoint)`
// guard survived long after `resolveResource` started defaulting the endpoint.
// These pin the real contract: this layer ALWAYS exports. A missing ingest key
// is not a disable signal — keyless export to a local `maple start` sink or a
// self-hosted collector is supported, and silently no-op'ing would break it.

const serviceKeys = async (config: Parameters<typeof layer>[0]): Promise<Array<string>> => {
	const context = await Effect.runPromise(Effect.scoped(Layer.build(layer(config))))
	// `CurrentMemoMap` is bookkeeping every `Layer.build` adds, including
	// `Layer.empty`'s — it is not a service the layer contributed.
	return Arr.filter([...context.mapUnsafe.keys()], (key) => key !== "effect/Layer/CurrentMemoMap")
}

describe("Maple.layer", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("installs tracer, logger, and exporter when an ingest key is configured", async () => {
		const keys = await serviceKeys({
			serviceName: "unit-test",
			endpoint: "https://collector.test",
			ingestKey: "secret",
		})

		expect(keys).toContain("effect/Tracer")
		expect(keys).toContain("effect/Logger/CurrentLoggers")
		expect(keys).toContain("effect/observability/OtlpExporter/Flusher")
	})

	it("still exports to a custom endpoint with no ingest key", async () => {
		// The `examples/effect-todo` shape: local-mode sink, no key. Disabling
		// this was a real regression, so it gets a test of its own.
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

		const keys = await serviceKeys({ serviceName: "unit-test", endpoint: "http://127.0.0.1:4318" })

		expect(keys).toContain("effect/Tracer")
		// A self-hosted collector taking unauthenticated writes is legitimate —
		// no scolding.
		expect(warnSpy).not.toHaveBeenCalled()
	})

	it("warns once when keyless against the public ingest, but still builds", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

		// No endpoint → defaults to the public ingest, which 401s without a key.
		const keys = await serviceKeys({ serviceName: "unit-test" })

		expect(keys).toContain("effect/Tracer")
		expect(
			Arr.join(
				Arr.map(warnSpy.mock.calls, (call) => String(call[0])),
				"\n",
			),
		).toContain("401")
	})
})

describe("Maple.profilingLayer", () => {
	const config = {
		serviceName: "checkout",
		endpoint: "https://collector.test",
		ingestKey: "secret",
		samplingIntervalMicros: 1000,
	}

	beforeEach(() => {
		calls.length = 0
	})

	// Give the inspector time to sample CPU work inside the span.
	const work = Effect.sync(() => {
		const until = performance.now() + 100
		let spins = 0
		while (performance.now() < until) spins += 1
		return spins
	})

	it("links profiles to the configured tracer's spans and preserves its context hook", async () => {
		let created: Tracer.Span | undefined
		let active: Tracer.AnySpan | undefined
		const tracer = Tracer.make({
			span(options) {
				const span = Tracer.nativeTracer.span(options)
				if (options.name === "checkout") created = span
				return span
			},
			context(primitive, fiber) {
				active = fiber.cache.span
				return primitive["~effect/Effect/evaluate"](fiber)
			},
		})
		const telemetry = Maple.profilingLayer(config).pipe(
			Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)),
		)
		const span = await Effect.runPromise(
			Effect.gen(function* () {
				const current = yield* Effect.currentSpan
				expect(active).toBe(current)
				yield* work
				return current
			}).pipe(Effect.withSpan("checkout"), Effect.provide(telemetry)),
		)

		expect(span).toBe(created)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.url).toBe("https://collector.test/v1development/profiles")
		expect(calls[0]?.authorization).toBe("Bearer secret")
		expect(calls[0]?.body).toHaveProperty(
			"dictionary.linkTable",
			expect.arrayContaining([{ traceId: span.traceId, spanId: span.spanId }]),
		)
	})

	it("exports service profiles and leaves the tracer untouched when span linking is disabled", async () => {
		const tracer = Tracer.make({ span: (options) => Tracer.nativeTracer.span(options) })
		const telemetry = Maple.profilingLayer({ ...config, linkSpans: false }).pipe(
			Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)),
		)
		const current = await Effect.runPromise(
			work.pipe(Effect.withSpan("checkout"), Effect.andThen(Effect.tracer), Effect.provide(telemetry)),
		)
		expect(current).toBe(tracer)
		expect(calls[0]?.body).toHaveProperty("dictionary.linkTable", [{}])
	})
})

describe("Maple.layer span options", () => {
	const config = {
		serviceName: "unit-test",
		endpoint: "https://collector.test",
		ingestKey: "secret",
		environment: "test",
	}

	beforeEach(() => {
		calls.length = 0
	})

	// Exports happen on scope close (the shutdown flush), not on an interval tick.
	const run = (options: Parameters<typeof layer>[0], program: Effect.Effect<unknown, unknown>) =>
		Effect.runPromise(program.pipe(Effect.exit, Effect.provide(layer(options))))

	it("exports spans on shutdown with the ingest key and resource", async () => {
		await run(config, Effect.void.pipe(Effect.withSpan("hello")))

		const traces = Option.getOrThrow(
			Arr.findFirst(calls, (call) => call.url === "https://collector.test/v1/traces"),
		)
		expect(traces.authorization).toBe("Bearer secret")
		const keys = Arr.map(
			traces.body.resourceSpans?.[0]?.resource.attributes ?? [],
			(attribute) => attribute.key,
		)
		expect(keys).toContain("service.name")
		expect(keys).toContain("deployment.environment.name")
		expect(Arr.map(exportedSpans(), (span) => span.name)).toEqual(["hello"])
	})

	it("names the SDK and its version on export requests, with or without an ingest key", async () => {
		await run(
			{ serviceName: "unit-test", endpoint: "https://collector.test" },
			Effect.void.pipe(Effect.withSpan("hello")),
		)

		const traces = Option.getOrThrow(
			Arr.findFirst(calls, (call) => call.url === "https://collector.test/v1/traces"),
		)
		expect(traces.authorization).toBeNull()
		expect(traces.sdk).toMatch(/^maple-effect-sdk-server\/\d+\.\d+\.\d+$/)
		// The exporter keeps its own agent after ours.
		expect(traces.userAgent).toMatch(/^maple-effect-sdk-server\/\d+\.\d+\.\d+ /)
	})

	// The signal layers share one memoized `layerFlusher`, so its flush drains them all.
	it("drains traces and logs on a manual flush, before shutdown", async () => {
		const exportedBeforeShutdown = await Effect.runPromise(
			Effect.gen(function* () {
				yield* Effect.log("processing").pipe(Effect.withSpan("job.process"))
				const flusher = yield* OtlpExporter.Flusher
				yield* flusher.flush
				return Arr.map(calls, (call) => new URL(call.url).pathname)
			}).pipe(Effect.provide(layer(config))),
		)

		expect(exportedBeforeShutdown).toContain("/v1/traces")
		expect(exportedBeforeShutdown).toContain("/v1/logs")
	})

	it("drops spans past maxQueueSize and reports them to onDrop", async () => {
		const drops: Array<{ readonly signal: string; readonly count: number }> = []
		await run(
			{ ...config, maxQueueSize: 3, onDrop: (drop) => drops.push(drop) },
			Effect.forEach(Arr.range(1, 10), (i) => Effect.void.pipe(Effect.withSpan(`job.${i}`)), {
				discard: true,
			}),
		)

		expect(Arr.map(exportedSpans(), (span) => span.name)).toEqual(["job.1", "job.2", "job.3"])
		expect(Arr.reduce(drops, 0, (total, drop) => total + drop.count)).toBe(7)
		expect(Arr.every(drops, (drop) => drop.signal === "traces")).toBe(true)
	})

	it("drops a subtree but keeps sibling work and its logs", async () => {
		await run(
			{ ...config, dropSpanSubtrees: ["queue.poll"] },
			Effect.gen(function* () {
				yield* Effect.void.pipe(Effect.withSpan("db.query"), Effect.withSpan("queue.poll"))
				yield* Effect.log("processing").pipe(Effect.withSpan("job.process"))
			}),
		)

		const spans = exportedSpans()
		expect(Arr.map(spans, (span) => span.name)).toEqual(["job.process"])
		const logTraceIds = pipe(
			calls,
			Arr.filter((call) => Str.endsWith("/v1/logs")(call.url)),
			Arr.flatMap((call) => call.body.resourceLogs ?? []),
			Arr.flatMap((resourceLog) => Arr.flatMap(resourceLog.scopeLogs, (scope) => scope.logRecords)),
			Arr.map((record) => record.traceId),
		)
		expect(logTraceIds).toContain(spans[0]?.traceId)
	})

	it("exports anticipated failures as Ok with no exception event", async () => {
		await run(
			{ ...config, anticipatedErrorIdentifiers: ["DuplicateDocument"] },
			Effect.fail(new DuplicateDocument()).pipe(Effect.withSpan("documents.insert")),
		)

		const [span] = exportedSpans()
		assert.isDefined(span)
		expect(span.status.code).toBe(1)
		expect(Arr.some(span.events, (event) => event.name === "exception")).toBe(false)
	})

	it("still records unexpected failures as Error", async () => {
		await run(config, Effect.fail(new DuplicateDocument()).pipe(Effect.withSpan("documents.insert")))

		const [span] = exportedSpans()
		assert.isDefined(span)
		expect(span.status.code).toBe(2)
		expect(Arr.some(span.events, (event) => event.name === "exception")).toBe(true)
	})

	// The no-option recipe the docs point to: a Debug span under an Info
	// minimum trace level is unsampled, and so is everything beneath it.
	it("leaves a Debug-level span and its subtree unexported under MinimumTraceLevel Info", async () => {
		await run(
			config,
			Effect.gen(function* () {
				yield* Effect.void.pipe(
					Effect.withSpan("db.query"),
					Effect.withSpan("queue.poll", { level: "Debug" }),
				)
				yield* Effect.void.pipe(Effect.withSpan("job.process"))
			}).pipe(Effect.provideService(Tracer.MinimumTraceLevel, "Info")),
		)

		expect(Arr.map(exportedSpans(), (span) => span.name)).toEqual(["job.process"])
	})
})

describe("Maple.layer head sampling and OTEL_* environment", () => {
	const config = {
		serviceName: "unit-test",
		endpoint: "https://collector.test",
		ingestKey: "secret",
		environment: "test",
	}

	beforeEach(() => {
		calls.length = 0
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	const run = (
		options: Parameters<typeof layer>[0],
		env: Record<string, string>,
		program: Effect.Effect<unknown, unknown> = Effect.void.pipe(Effect.withSpan("hello")),
	) =>
		Effect.runPromise(
			program.pipe(
				Effect.exit,
				Effect.provide(layer(options)),
				Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
			),
		)

	it("samples every trace by default, with no tracestate", async () => {
		await run(config, {})

		const [span] = exportedSpans()
		assert.isDefined(span)
		expect(span.traceState).toBeUndefined()
	})

	it("exports only the traces the rate keeps, each carrying the threshold", async () => {
		const roots = Effect.forEach(Arr.range(1, 64), () => Effect.void.pipe(Effect.withSpan("hello")), {
			discard: true,
		})
		await run({ ...config, traceSampleRate: 0.5 }, {}, roots)

		const spans = exportedSpans()
		// 64 fair coin flips: all kept or all dropped is a one in 2^63 event.
		expect(spans.length).toBeGreaterThan(0)
		expect(spans.length).toBeLessThan(64)
		expect(Arr.every(spans, (span) => span.traceState === "ot=th:8")).toBe(true)
	})

	it("takes the sampler from OTEL_TRACES_SAMPLER when the option is unset", async () => {
		await run(config, { OTEL_TRACES_SAMPLER: "always_off" })
		expect(exportedSpans()).toEqual([])

		await run(config, { OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "0" })
		expect(exportedSpans()).toEqual([])
	})

	it("lets the traceSampleRate option win over OTEL_TRACES_SAMPLER", async () => {
		await run({ ...config, traceSampleRate: 1 }, { OTEL_TRACES_SAMPLER: "always_off" })
		expect(Arr.map(exportedSpans(), (span) => span.name)).toEqual(["hello"])

		calls.length = 0
		await run({ ...config, traceSampleRate: 0 }, { OTEL_TRACES_SAMPLER: "always_on" })
		expect(exportedSpans()).toEqual([])
	})

	// Export headers follow the OTel endpoint, so these configs name no endpoint in code.
	const keyed = { serviceName: "unit-test", ingestKey: "secret", environment: "test" }
	const tracesCall = () =>
		Option.getOrThrow(Arr.findFirst(calls, (call) => Str.endsWith("/v1/traces")(call.url)))

	it("adds OTEL_EXPORTER_OTLP_HEADERS, with the ingest key and the SDK's own headers winning", async () => {
		await run(keyed, {
			OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.test",
			OTEL_EXPORTER_OTLP_HEADERS: "X-Scope-OrgID=team-a,Authorization=Bearer%20env,x-maple-sdk=spoof",
		})

		const traces = tracesCall()
		expect(traces.url).toBe("https://collector.test/v1/traces")
		expect(traces.orgScope).toBe("team-a")
		expect(traces.authorization).toBe("Bearer secret")
		expect(traces.sdk).toMatch(/^maple-effect-sdk-server\//)
	})

	it("keeps OTEL_EXPORTER_OTLP_HEADERS away from an endpoint that is not the OTel one", async () => {
		const env = {
			OTEL_EXPORTER_OTLP_ENDPOINT: "https://other-vendor.test",
			OTEL_EXPORTER_OTLP_HEADERS: "X-Scope-OrgID=team-a",
		}
		// An endpoint in code, then MAPLE_ENDPOINT: neither is the exporter the headers were set for.
		await run(config, env)
		expect(tracesCall().url).toBe("https://collector.test/v1/traces")
		expect(tracesCall().orgScope).toBeNull()

		calls.length = 0
		await run(keyed, { ...env, MAPLE_ENDPOINT: "https://maple-proxy.test" })
		expect(tracesCall().url).toBe("https://maple-proxy.test/v1/traces")
		expect(tracesCall().orgScope).toBeNull()
	})

	it("reads a blank MAPLE_ENDPOINT in the environment as unset, so the headers follow the OTel endpoint", async () => {
		await run(keyed, {
			MAPLE_ENDPOINT: "",
			OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.test",
			OTEL_EXPORTER_OTLP_HEADERS: "X-Scope-OrgID=team-a",
		})
		expect(tracesCall().url).toBe("https://collector.test/v1/traces")
		expect(tracesCall().orgScope).toBe("team-a")
	})

	it("authenticates with an Authorization header from the environment when there is no key", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
		await run(
			{ serviceName: "unit-test" },
			{
				OTEL_EXPORTER_OTLP_ENDPOINT: "https://ingest.maple.dev",
				OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20env",
			},
		)

		expect(tracesCall().authorization).toBe("Bearer env")
		// Not keyless, so no "set MAPLE_INGEST_KEY" warning against the public ingest.
		expect(warnSpy).not.toHaveBeenCalled()
	})
})
