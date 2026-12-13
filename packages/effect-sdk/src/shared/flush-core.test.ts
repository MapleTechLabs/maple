import { describe, it } from "@effect/vitest"
import { afterEach, expect, it as vitestIt, vi } from "vitest"
import { Clock, DateTime, Effect, Metric, Number as Num, Redacted, Array as Arr, String as Str } from "effect"
import {
	buildResolved,
	fetchTransport,
	makeSerializedFlush,
	runFlush,
	type FlushTransport,
	makeSignalState,
} from "./flush-core.js"
import { makeLogBuffer } from "./flushable-logger.js"
import { makeMetricBuffer } from "./flushable-metrics.js"
import { makeSpanBuffer } from "./flushable-tracer.js"

const resolved = buildResolved(
	{
		endpoint: "https://collector.test",
		ingestKey: Redacted.make("test-key"),
		resource: { serviceName: "test", serviceVersion: undefined, attributes: {} },
	},
	{ userAgent: "test", keyless: "disable-at-maple-ingest" },
)

const recordSpan = (spans: ReturnType<typeof makeSpanBuffer>, name: string) =>
	Effect.undefined.pipe(Effect.withSpan(name), Effect.provide(spans.tracerLayer))

const recordLog = (logs: ReturnType<typeof makeLogBuffer>, message: string) =>
	Effect.logInfo(message).pipe(Effect.provide(logs.loggerLayer))

describe("buildResolved", () => {
	vitestIt("stamps the SDK identity on a header browsers allow, alongside user-agent", () => {
		// A page cannot set `user-agent`; ingest reads `x-maple-sdk` as `maple.sdk`.
		expect(resolved.headers["user-agent"]).toBe("test")
		expect(resolved.headers["x-maple-sdk"]).toBe("test")
		expect(resolved.headers.authorization).toBe("Bearer test-key")
	})

	const keylessTo = (endpoint: string | undefined) => ({
		endpoint,
		ingestKey: undefined,
		resource: { serviceName: "test", serviceVersion: undefined, attributes: {} },
	})

	vitestIt("disables keyless export only against Maple's hosted ingest", () => {
		const policy = { userAgent: "test", keyless: "disable-at-maple-ingest" } as const
		expect(buildResolved(keylessTo("https://ingest.maple.dev"), policy).noOp).toBe(true)
		expect(buildResolved(keylessTo("https://ingest.eu.maple.dev/"), policy).noOp).toBe(true)
		expect(buildResolved(keylessTo(undefined), policy).noOp).toBe(true)
		const local = buildResolved(keylessTo("http://localhost:4318"), policy)
		expect(local.noOp).toBe(false)
		expect(local.headers).not.toHaveProperty("authorization")
	})

	vitestIt("merges extra headers under the SDK's own, and counts their Authorization as a key", () => {
		const policy = { userAgent: "test", keyless: "disable-at-maple-ingest" } as const
		const extra = { "x-scope-orgid": "team-a", "content-type": "text/plain", authorization: "Bearer env" }
		const keyless = buildResolved({ ...keylessTo("https://ingest.maple.dev"), headers: extra }, policy)
		expect(keyless.noOp).toBe(false)
		expect(keyless.headers.authorization).toBe("Bearer env")
		expect(keyless.headers["x-scope-orgid"]).toBe("team-a")
		expect(keyless.headers["content-type"]).toBe("application/json")
		const keyed = buildResolved(
			{
				...keylessTo("https://ingest.maple.dev"),
				ingestKey: Redacted.make("test-key"),
				headers: extra,
			},
			policy,
		)
		expect(keyed.headers.authorization).toBe("Bearer test-key")
		// The gateway's own key header counts too; a header that is no credential does not.
		const keyHeader = { ...keylessTo("https://ingest.maple.dev"), headers: { "x-maple-ingest-key": "k" } }
		expect(buildResolved(keyHeader, policy).noOp).toBe(false)
		const noCredential = { ...keylessTo("https://ingest.maple.dev"), headers: { "x-scope-orgid": "a" } }
		expect(buildResolved(noCredential, policy).noOp).toBe(true)
	})

	vitestIt("sends keyless writes without Authorization under the send policy", () => {
		const sent = buildResolved(keylessTo("https://ingest.maple.dev"), {
			userAgent: "test",
			keyless: "send",
		})
		expect(sent.noOp).toBe(false)
		expect(sent.headers).not.toHaveProperty("authorization")
	})
})

describe("runFlush", () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it.live("retains failed and cooldown batches while allowing the other signal to succeed", () =>
		Effect.gen(function* () {
			vi.useFakeTimers()
			vi.setSystemTime(DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-01T00:00:00Z")))
			const spans = makeSpanBuffer()
			const logs = makeLogBuffer()
			const metrics = makeMetricBuffer()
			const tracesState = makeSignalState()
			const logsState = makeSignalState()
			const metricsState = makeSignalState()
			const traceBodies: unknown[] = []
			const logBodies: unknown[] = []
			let failTraces = true
			const transport: FlushTransport = {
				post: async (url, _headers, body) => {
					if (Str.endsWith("/v1/traces")(url)) {
						if (failTraces) throw new Error("collector unavailable")
						traceBodies.push(body)
					} else if (Str.endsWith("/v1/logs")(url)) {
						logBodies.push(body)
					}
				},
			}
			const flush = () =>
				runFlush({
					resolved,
					spans,
					logs,
					metrics,
					tracesState,
					logsState,
					metricsState,
					transport,
					logPrefix: "[test]",
					onNoOp: () => undefined,
				})

			yield* recordSpan(spans, "first")
			yield* recordLog(logs, "first-log")
			yield* Effect.promise(flush)
			expect(spans.size()).toBe(1)
			expect(logs.size()).toBe(0)
			expect(logBodies).toHaveLength(1)

			yield* recordSpan(spans, "second")
			yield* Effect.promise(flush)
			expect(spans.size()).toBe(2)
			expect(traceBodies).toHaveLength(0)

			failTraces = false
			vi.advanceTimersByTime(60_000)
			yield* Effect.promise(flush)
			expect(spans.size()).toBe(0)
			expect(traceBodies).toHaveLength(1)
			const body = traceBodies[0] as {
				resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>
			}
			expect(
				Arr.map(
					Arr.getUnsafe(Arr.getUnsafe(body.resourceSpans, 0).scopeSpans, 0).spans,
					(span) => span.name,
				),
			).toEqual(["first", "second"])
		}),
	)

	vitestIt("aborts a default-transport POST that never answers after 10s and keeps its batch", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const signals: Array<AbortSignal | null | undefined> = []
		const original = globalThis.fetch
		globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) => {
			signals.push(init?.signal)
			// Ignores the abort, like a request whose owner was cancelled.
			return new Promise<Response>(() => {})
		}
		const spans = makeSpanBuffer()
		await Effect.runPromise(recordSpan(spans, "slow"))
		vi.useFakeTimers()
		const tracesState = makeSignalState()
		let settled = false
		const flushed = runFlush({
			resolved,
			spans,
			logs: makeLogBuffer(),
			metrics: makeMetricBuffer(),
			tracesState,
			logsState: makeSignalState(),
			metricsState: makeSignalState(),
			transport: fetchTransport,
			logPrefix: "[test]",
		}).then(() => {
			settled = true
		})

		await vi.advanceTimersByTimeAsync(9_999)
		expect(settled).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		await flushed
		globalThis.fetch = original
		errorSpy.mockRestore()
		expect(Arr.map(signals, (signal) => signal?.aborted)).toEqual([true])
		expect(spans.size()).toBe(1)
		expect(tracesState.disabledUntil).toBeGreaterThan(DateTime.toEpochMillis(DateTime.nowUnsafe()))
	})

	vitestIt("serializes overlapping flush calls", async () => {
		let active = 0
		let peak = 0
		let release: (() => void) | undefined
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const run = makeSerializedFlush(async () => {
			active = Num.increment(active)
			peak = Num.max(peak, active)
			await gate
			active = Num.decrement(active)
		})

		const first = run()
		const second = run()
		await Promise.resolve()
		expect(peak).toBe(1)
		release?.()
		await Promise.all([first, second])
		expect(peak).toBe(1)
	})

	vitestIt("starts a `now` drain in the same task, and queues later drains behind it", async () => {
		const seen: string[] = []
		const gates = new Map<string, () => void>()
		const run = makeSerializedFlush(async (value: string) => {
			seen.push(value)
			await new Promise<void>((resolve) => gates.set(value, resolve))
		})

		const first = run("queued")
		await Promise.resolve()
		const urgent = run.now("urgent")
		expect(seen).toEqual(["queued", "urgent"])
		const later = run("later")
		gates.get("queued")?.()
		await first
		await Promise.resolve()
		expect(seen).toEqual(["queued", "urgent"])
		gates.get("urgent")?.()
		await urgent
		await vi.waitFor(() => expect(seen).toEqual(["queued", "urgent", "later"]))
		gates.get("later")?.()
		await later
	})

	vitestIt("recovers after a rejected drain", async () => {
		const seen: number[] = []
		const run = makeSerializedFlush(async (value: number) => {
			seen.push(value)
			if (value === 1) throw new Error("fixture failure")
		})
		const first = run(1)
		const second = run(2)
		await expect(first).rejects.toThrow("fixture failure")
		await second
		await run(3)
		expect(seen).toEqual([1, 2, 3])
	})

	vitestIt("starts the next drain when the one before it never settles", async () => {
		vi.useFakeTimers()
		const seen: number[] = []
		const run = makeSerializedFlush(async (value: number) => {
			seen.push(value)
			if (value === 1) await new Promise<never>(() => {})
		})
		void run(1)
		const second = run(2)
		await vi.advanceTimersByTimeAsync(14_999)
		expect(seen).toEqual([1])
		await vi.advanceTimersByTimeAsync(1)
		await second
		expect(seen).toEqual([1, 2])
	})

	vitestIt("gives each stuck drain its own wait instead of releasing the queue at once", async () => {
		vi.useFakeTimers()
		const seen: number[] = []
		const run = makeSerializedFlush(async (value: number) => {
			seen.push(value)
			await new Promise<never>(() => {})
		})
		void run(1)
		void run(2)
		void run(3)
		await vi.advanceTimersByTimeAsync(15_000)
		expect(seen).toEqual([1, 2])
		await vi.advanceTimersByTimeAsync(14_999)
		expect(seen).toEqual([1, 2])
		await vi.advanceTimersByTimeAsync(1)
		expect(seen).toEqual([1, 2, 3])
	})

	it.live("sends the newest items first and restores both failed requests once, in drain order", () =>
		Effect.gen(function* () {
			const spans = makeSpanBuffer()
			yield* Effect.forEach(["a", "b", "c", "d"], (name) => recordSpan(spans, name), { discard: true })
			const tracesState = makeSignalState()
			const sent: Array<Array<string>> = []
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			const flush = (tailBytes: number) =>
				runFlush({
					resolved,
					spans,
					logs: makeLogBuffer(),
					metrics: makeMetricBuffer(),
					tracesState,
					logsState: makeSignalState(),
					metricsState: makeSignalState(),
					transport: {
						post: async (_url, _headers, body) => {
							const { resourceSpans } = body as {
								resourceSpans: Array<{
									scopeSpans: Array<{ spans: Array<{ name: string }> }>
								}>
							}
							sent.push(
								Arr.map(
									Arr.getUnsafe(Arr.getUnsafe(resourceSpans, 0).scopeSpans, 0).spans,
									(span) => span.name,
								),
							)
							// The newest request fails last: completion order must not decide the restore order.
							if (sent.length === 1) await new Promise((resolve) => setTimeout(resolve, 5))
							throw new Error("collector unavailable")
						},
					},
					logPrefix: "[test]",
					mode: { _tag: "Unload", tailBytes: () => tailBytes },
				})

			// Room for one span, not for two.
			const flushed = flush(600)
			// Both requests were issued before `runFlush` returned.
			expect(sent).toEqual([["d"], ["a", "b", "c"]])
			yield* recordSpan(spans, "newer")
			yield* Effect.promise(() => flushed)

			expect(errorSpy).toHaveBeenCalledTimes(1)
			expect(tracesState.disabledUntil).toBeGreaterThan(yield* Clock.currentTimeMillis)

			// No room for even the newest item: one request, in drain order.
			sent.length = 0
			yield* Effect.promise(() => flush(1))
			errorSpy.mockRestore()
			expect(sent).toEqual([["a", "b", "c", "d", "newer"]])
		}),
	)

	it.live("exports Effect metric snapshots as OTLP metrics", () =>
		Effect.gen(function* () {
			const spans = makeSpanBuffer()
			const logs = makeLogBuffer()
			const metrics = makeMetricBuffer()
			const counter = Metric.counter("test.requests_total", {
				description: "Test requests",
				incremental: true,
			})
			yield* Metric.update(counter, 3).pipe(Effect.provide(metrics.layer))

			let metricsBody: unknown
			yield* Effect.promise(() =>
				runFlush({
					resolved,
					spans,
					logs,
					metrics,
					tracesState: makeSignalState(),
					logsState: makeSignalState(),
					metricsState: makeSignalState(),
					transport: {
						post: async (url, _headers, body) => {
							if (Str.endsWith("/v1/metrics")(url)) metricsBody = body
						},
					},
					logPrefix: "[test]",
					onNoOp: () => undefined,
				}),
			)

			const body = metricsBody as {
				resourceMetrics: Array<{
					scopeMetrics: Array<{
						metrics: Array<{
							name: string
							sum: { dataPoints: Array<{ asDouble: number }> }
						}>
					}>
				}>
			}
			const exported = Arr.getUnsafe(
				Arr.getUnsafe(Arr.getUnsafe(body.resourceMetrics, 0).scopeMetrics, 0).metrics,
				0,
			)
			expect(exported.name).toBe("test.requests_total")
			expect(Arr.getUnsafe(exported.sum.dataPoints, 0).asDouble).toBe(3)
		}),
	)

	it.live("retries a changed metric after a failed export", () =>
		Effect.gen(function* () {
			vi.useFakeTimers()
			vi.setSystemTime(DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-01T00:00:00Z")))
			const spans = makeSpanBuffer()
			const logs = makeLogBuffer()
			const metrics = makeMetricBuffer()
			const counter = Metric.counter("test.retry_total")
			yield* Metric.update(counter, 1).pipe(Effect.provide(metrics.layer))

			let attempts = 0
			const tracesState = makeSignalState()
			const logsState = makeSignalState()
			const metricsState = makeSignalState()
			const flush = () =>
				runFlush({
					resolved,
					spans,
					logs,
					metrics,
					tracesState,
					logsState,
					metricsState,
					transport: {
						post: async (url) => {
							if (!Str.endsWith("/v1/metrics")(url)) return
							attempts += 1
							if (attempts === 1) throw new Error("collector unavailable")
						},
					},
					logPrefix: "[test]",
					onNoOp: () => undefined,
				})

			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			yield* Effect.promise(flush)
			yield* Effect.promise(flush)
			vi.advanceTimersByTime(60_000)
			yield* Effect.promise(flush)
			errorSpy.mockRestore()

			expect(attempts).toBe(2)
		}),
	)

	vitestIt("logs an outage once, says nothing while it lasts, and reports the recovery", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
		const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
		const spans = makeSpanBuffer()
		const blocked = new TypeError("NetworkError when attempting to fetch resource.")
		const delivered: unknown[] = []
		let fail = true
		let attempts = 0
		const tracesState = makeSignalState()
		const flush = () =>
			runFlush({
				resolved,
				spans,
				logs: makeLogBuffer(),
				metrics: makeMetricBuffer(),
				tracesState,
				logsState: makeSignalState(),
				metricsState: makeSignalState(),
				transport: {
					post: async (_url, _headers, body) => {
						attempts += 1
						if (fail) throw blocked
						delivered.push(body)
					},
				},
				logPrefix: "[test]",
			})

		await Effect.runPromise(recordSpan(spans, "first"))
		await flush()
		expect(errorSpy).toHaveBeenCalledTimes(1)
		expect(errorSpy.mock.calls[0]?.[0]).toContain("[test] traces flush failed; cooldown 60s")
		expect(errorSpy.mock.calls[0]?.[1]).toBe(blocked)

		// Flush ticks inside the cooldown: no request, no output, nothing lost.
		await Effect.runPromise(recordSpan(spans, "second"))
		vi.advanceTimersByTime(5_000)
		await flush()
		vi.advanceTimersByTime(50_000)
		await flush()
		expect(attempts).toBe(1)
		expect(spans.size()).toBe(2)

		// The retry after the cooldown fails too: same outage, so no second line.
		vi.advanceTimersByTime(5_000)
		await flush()
		expect(attempts).toBe(2)
		expect(spans.size()).toBe(2)
		vi.advanceTimersByTime(59_999)
		await flush()
		expect(attempts).toBe(2)
		expect(errorSpy).toHaveBeenCalledTimes(1)
		expect(warnSpy).not.toHaveBeenCalled()
		expect(infoSpy).not.toHaveBeenCalled()

		fail = false
		vi.advanceTimersByTime(1)
		await flush()
		expect(spans.size()).toBe(0)
		expect(delivered).toMatchObject([
			{ resourceSpans: [{ scopeSpans: [{ spans: [{ name: "first" }, { name: "second" }] }] }] },
		])
		expect(infoSpy.mock.calls).toEqual([["[test] traces flush recovered after 2 failed attempts"]])

		// A healthy flush is silent, and the next outage is announced again.
		await Effect.runPromise(recordSpan(spans, "third"))
		await flush()
		expect(infoSpy).toHaveBeenCalledTimes(1)
		fail = true
		await Effect.runPromise(recordSpan(spans, "fourth"))
		await flush()
		expect(errorSpy).toHaveBeenCalledTimes(2)
		expect(spans.size()).toBe(1)
	})

	vitestIt("does not take an unload flush for a recovery: the outage stays one outage", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {})
		const spans = makeSpanBuffer()
		let fail = true
		const tracesState = makeSignalState()
		const flush = (unload?: boolean) =>
			runFlush({
				resolved,
				spans,
				logs: makeLogBuffer(),
				metrics: makeMetricBuffer(),
				tracesState,
				logsState: makeSignalState(),
				metricsState: makeSignalState(),
				transport: {
					post: async () => {
						if (fail) throw new Error("collector unavailable")
					},
				},
				logPrefix: "[test]",
				mode: unload ? { _tag: "Unload", tailBytes: () => 0 } : undefined,
			})

		await Effect.runPromise(recordSpan(spans, "first"))
		await flush()
		expect(errorSpy).toHaveBeenCalledTimes(1)

		// The unload transport reports a POST it could not wait for as sent.
		fail = false
		await flush(true)
		expect(infoSpy).not.toHaveBeenCalled()

		// The page came back and the endpoint is still down: the same outage, not a new one.
		fail = true
		await Effect.runPromise(recordSpan(spans, "second"))
		await flush()
		expect(errorSpy).toHaveBeenCalledTimes(1)

		fail = false
		vi.advanceTimersByTime(60_000)
		await flush()
		expect(infoSpy.mock.calls).toEqual([["[test] traces flush recovered after 2 failed attempts"]])
	})
})
