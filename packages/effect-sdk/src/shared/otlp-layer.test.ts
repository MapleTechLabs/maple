import { describe, expect, it } from "@effect/vitest"
import { Array as Arr } from "effect"

import { afterEach, vi } from "vitest"
import { makeDropReporter } from "./otlp-layer.js"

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

	it("names no option a preset with a fixed queue does not have", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		makeDropReporter({ logPrefix: "[Test]", hasFixedQueue: true })("traces", "queue_full")(1)
		expect(warn.mock.calls[0]?.[0]).toBe(
			"[Test] export queue full: spans dropped, 1 so far. Check that the ingest endpoint is reachable.",
		)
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
