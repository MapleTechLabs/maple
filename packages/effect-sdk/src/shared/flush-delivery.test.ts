// How a flush treats each answer: split on 413, drop on a permanent 4xx,
// retry after a transient failure, and report every drop.
import { describe, it } from "@effect/vitest"
import { afterEach, expect, it as vitestIt, vi } from "vitest"
import { Array as Arr, DateTime, Effect, Number as Num, Redacted, Schema, String as Str } from "effect"
import type { ExportDrop } from "./export-drop.js"
import { makeDropReporter } from "./export-drop.js"
import {
	buildResolved,
	ExportRejected,
	type FlushTransport,
	makeSignalState,
	parseRetryAfter,
	runFlush,
} from "./flush-core.js"
import { makeLogBuffer } from "./flushable-logger.js"
import { makeMetricBuffer } from "./flushable-metrics.js"
import { makeSpanBuffer } from "./flushable-tracer.js"
import { nowMillis } from "./time.js"

const resolved = buildResolved(
	{
		endpoint: "https://collector.test",
		ingestKey: Redacted.make("test-key"),
		resource: { serviceName: "test", serviceVersion: undefined, attributes: {} },
	},
	{ userAgent: "test", keyless: "disable-at-maple-ingest" },
)

const TracesBody = Schema.Struct({
	resourceSpans: Schema.Array(
		Schema.Struct({
			scopeSpans: Schema.Array(
				Schema.Struct({ spans: Schema.Array(Schema.Struct({ name: Schema.String })) }),
			),
		}),
	),
})
const decodeTraces = Schema.decodeUnknownSync(TracesBody)

const spanNames = (body: unknown) =>
	Arr.flatMap(decodeTraces(body).resourceSpans, (resource) =>
		Arr.flatMap(resource.scopeSpans, (scope) => Arr.map(scope.spans, (span) => span.name)),
	)

const recordSpans = (spans: ReturnType<typeof makeSpanBuffer>, names: ReadonlyArray<string>) =>
	Effect.forEach(
		names,
		(name) => Effect.void.pipe(Effect.withSpan(name), Effect.provide(spans.tracerLayer)),
		{
			discard: true,
		},
	)

/** A collector that answers each traces request with `answer(names)`, or 200 when it returns nothing. */
const setup = (answer: (names: ReadonlyArray<string>) => ExportRejected | undefined) => {
	const spans = makeSpanBuffer()
	const tracesState = makeSignalState()
	const sent: Array<ReadonlyArray<string>> = []
	const drops: Array<ExportDrop> = []
	const transport: FlushTransport = {
		post: async (url, _headers, body) => {
			if (!Str.endsWith("/v1/traces")(url)) return
			const names = spanNames(body)
			const rejection = answer(names)
			if (rejection !== undefined) throw rejection
			sent.push(names)
		},
	}
	const flush = () =>
		runFlush({
			resolved,
			spans,
			logs: makeLogBuffer(),
			metrics: makeMetricBuffer(),
			tracesState,
			logsState: makeSignalState(),
			metricsState: makeSignalState(),
			transport,
			logPrefix: "[test]",
			reportDrop: makeDropReporter({ logPrefix: "[test]", onDrop: (drop) => drops.push(drop) }),
		})
	return { spans, tracesState, sent, drops, flush }
}

const rejected = (status: number, retryAfterMs?: number) => new ExportRejected({ status, retryAfterMs })

describe("flush delivery", () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it.live("halves a request on 413 until only the oversized span is dropped", () =>
		Effect.gen(function* () {
			vi.spyOn(console, "error").mockImplementation(() => {})
			const { spans, sent, drops, flush } = setup((names) =>
				Arr.contains(names, "huge") ? rejected(413) : undefined,
			)
			yield* recordSpans(spans, ["a", "b", "huge", "c"])
			yield* Effect.promise(flush)
			expect(Arr.flatten(sent).sort()).toEqual(["a", "b", "c"])
			expect(drops).toEqual([{ signal: "traces", count: 1, total: 1, reason: "rejected" }])
			expect(spans.size()).toBe(0)
		}),
	)

	it.live("stops splitting a request refused at any size after a bounded number of POSTs", () =>
		Effect.gen(function* () {
			vi.spyOn(console, "error").mockImplementation(() => {})
			let posts = 0
			const { spans, drops, flush } = setup(() => {
				posts = Num.increment(posts)
				return rejected(413)
			})
			yield* recordSpans(
				spans,
				Arr.makeBy(200, (i) => `s${i}`),
			)
			yield* Effect.promise(flush)
			// The first POST plus two per split.
			expect(posts).toBe(33)
			expect(drops).toEqual([{ signal: "traces", count: 200, total: 200, reason: "rejected" }])
			expect(spans.size()).toBe(0)
		}),
	)

	it.live("does not announce a recovery on a flush that only dropped rejected items", () =>
		Effect.gen(function* () {
			vi.spyOn(console, "error").mockImplementation(() => {})
			const info = vi.spyOn(console, "info").mockImplementation(() => {})
			let status: number | undefined = 401
			const { spans, tracesState, flush } = setup(() =>
				status === undefined ? undefined : rejected(status),
			)
			tracesState.failures = 2
			yield* recordSpans(spans, ["a"])
			yield* Effect.promise(flush)
			expect(info).not.toHaveBeenCalled()
			expect(tracesState.failures).toBe(2)

			status = undefined
			yield* recordSpans(spans, ["b"])
			yield* Effect.promise(flush)
			expect(info).toHaveBeenCalledWith("[test] traces flush recovered after 2 failed attempts")
		}),
	)

	it.live("drops a batch refused for good, logs the status once, and keeps sending", () =>
		Effect.gen(function* () {
			const error = vi.spyOn(console, "error").mockImplementation(() => {})
			let status: number | undefined = 401
			const { spans, tracesState, sent, drops, flush } = setup(() =>
				status === undefined ? undefined : rejected(status),
			)
			yield* recordSpans(spans, ["a", "b"])
			yield* Effect.promise(flush)
			yield* recordSpans(spans, ["c"])
			yield* Effect.promise(flush)
			expect(spans.size()).toBe(0)
			expect(tracesState.disabledUntil).toBe(0)
			expect(Arr.map(drops, (drop) => drop.count)).toEqual([2, 1])
			expect(error).toHaveBeenCalledTimes(1)

			status = undefined
			yield* recordSpans(spans, ["d"])
			yield* Effect.promise(flush)
			expect(sent).toEqual([["d"]])
		}),
	)

	it.live("keeps a rate-limited batch and waits out the server's Retry-After", () =>
		Effect.gen(function* () {
			vi.useFakeTimers()
			vi.setSystemTime(DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-01T00:00:00Z")))
			vi.spyOn(console, "error").mockImplementation(() => {})
			const { spans, tracesState, drops, flush } = setup(() => rejected(429, 5000))
			yield* recordSpans(spans, ["a"])
			yield* Effect.promise(flush)
			expect(spans.size()).toBe(1)
			expect(drops).toEqual([])
			expect(Num.subtract(tracesState.disabledUntil, nowMillis())).toBe(5000)
		}),
	)

	it.live("sends at most 1000 spans per request, oldest first", () =>
		Effect.gen(function* () {
			const { spans, sent, flush } = setup(() => undefined)
			yield* recordSpans(
				spans,
				Arr.makeBy(2500, (i) => `s${i}`),
			)
			yield* Effect.promise(flush)
			expect(Arr.map(sent, (names) => names.length)).toEqual([1000, 1000, 500])
			expect(Arr.getUnsafe(Arr.getUnsafe(sent, 0), 0)).toBe("s0")
		}),
	)
})

describe("parseRetryAfter", () => {
	vitestIt("reads seconds and HTTP dates, bounded to 1s..10min", () => {
		const now = Date.parse("2026-01-01T00:00:00Z")
		expect(parseRetryAfter("30", now)).toBe(30_000)
		expect(parseRetryAfter("0", now)).toBe(1000)
		expect(parseRetryAfter("86400", now)).toBe(600_000)
		expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:10 GMT", now)).toBe(10_000)
		expect(parseRetryAfter("soon", now)).toBeUndefined()
		expect(parseRetryAfter(null, now)).toBeUndefined()
	})
})

describe("buffer overflow", () => {
	vitestIt("reports spans the full buffer turned away", async () => {
		const drops: Array<ExportDrop> = []
		const report = makeDropReporter({ logPrefix: "[test]", onDrop: (drop) => drops.push(drop) })
		const spans = makeSpanBuffer({ onFull: report("traces", "queue_full") })
		await Effect.runPromise(
			recordSpans(
				spans,
				Arr.makeBy(10_002, (i) => `s${i}`),
			),
		)
		expect(spans.size()).toBe(10_000)
		expect(Arr.reduce(drops, 0, (sum, drop) => sum + drop.count)).toBe(2)
		expect(Arr.every(drops, (drop) => drop.reason === "queue_full")).toBe(true)
	})
})
