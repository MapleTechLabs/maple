import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { afterEach, vi } from "vitest"
import { type ExportDrop, makeDropReporter, makeOtlpLayer } from "./otlp-layer.js"

describe("makeDropReporter", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("warns once per order of magnitude of each signal's dropped total", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const report = makeDropReporter({ logPrefix: "[Test]" })
		const traces = report("traces", "queue_full")
		const logs = report("logs", "queue_full")

		for (const count of [1, 3, 5, 1, 89, 1]) traces(count)
		logs(4)

		expect(Arr.map(warn.mock.calls, ([line]) => line)).toEqual([
			"[Test] export queue full: spans dropped, 1 so far. Raise `maxQueueSize` or check that the ingest endpoint is reachable.",
			"[Test] export queue full: spans dropped, 10 so far. Raise `maxQueueSize` or check that the ingest endpoint is reachable.",
			"[Test] export queue full: spans dropped, 100 so far. Raise `maxQueueSize` or check that the ingest endpoint is reachable.",
			"[Test] export queue full: log records dropped, 4 so far. Raise `maxQueueSize` or check that the ingest endpoint is reachable.",
		])
	})

	it("warns once when one batch crosses several thresholds", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const traces = makeDropReporter({ logPrefix: "[Test]" })("traces", "queue_full")
		traces(999)
		expect(warn).toHaveBeenCalledTimes(1)
		traces(1)
		expect(warn).toHaveBeenCalledTimes(2)
		traces(1)
		expect(warn).toHaveBeenCalledTimes(2)
	})

	it("hands every drop to the caller's hook instead of warning", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const drops: Array<ExportDrop> = []
		const report = makeDropReporter({ logPrefix: "[Test]", onDrop: (drop) => drops.push(drop) })

		report("traces", "queue_full")(2)
		report("logs", "queue_full")(1)
		report("traces", "rejected")(3)

		expect(drops).toEqual([
			{ signal: "traces", count: 2, total: 2, reason: "queue_full" },
			{ signal: "logs", count: 1, total: 1, reason: "queue_full" },
			{ signal: "traces", count: 3, total: 5, reason: "rejected" },
		])
		expect(warn).not.toHaveBeenCalled()
	})

	it("contains a hook that throws", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {})
		const report = makeDropReporter({
			logPrefix: "[Test]",
			onDrop: () => {
				throw new Error("hook failed")
			},
		})
		expect(() => report("logs", "rejected")(1)).not.toThrow()
		expect(error).toHaveBeenCalledTimes(1)
	})
})

describe("makeOtlpLayer", () => {
	it("counts drops per build when one layer value is built twice", async () => {
		const totals: Array<number> = []
		const shared = makeOtlpLayer({
			baseUrl: "https://collector.test",
			resource: { serviceName: "unit-test" },
			logPrefix: "[Test]",
			maxQueueSize: 3,
			onDrop: (drop) => totals.push(drop.total),
			spans: {},
		}).pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(
				Layer.succeed(FetchHttpClient.Fetch, async () => new Response(null, { status: 200 })),
			),
		)
		const tenSpans = Effect.forEach(
			Arr.range(1, 10),
			(i) => Effect.void.pipe(Effect.withSpan(`job.${i}`)),
			{
				discard: true,
			},
		)

		await Effect.runPromise(tenSpans.pipe(Effect.provide(shared)))
		const firstRun = Arr.last(totals)
		await Effect.runPromise(tenSpans.pipe(Effect.provide(shared)))

		expect(firstRun).toEqual(Option.some(7))
		expect(Arr.last(totals)).toEqual(Option.some(7))
	})
})
