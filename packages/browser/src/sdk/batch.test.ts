import { afterEach, describe, expect, it, vi } from "vitest"
import { BatchQueue } from "./batch"
import type { ExportResult } from "./span"

afterEach(() => vi.useRealTimers())

describe("BatchQueue.forceFlush", () => {
	it("waits for the scheduled export before reporting the new batch's error", async () => {
		vi.useFakeTimers()
		const results: Array<(result: ExportResult) => void> = []
		const queue = new BatchQueue<string>(
			{ export: (_items, callback) => void results.push(callback), shutdown: () => Promise.resolve() },
			1_000,
			true,
		)
		queue.add("a")
		await vi.advanceTimersByTimeAsync(1_000)
		queue.add("b")
		const failed = vi.fn()
		const flush = queue.forceFlush().catch(failed)
		const error = new Error("new batch failed")
		results[1]?.({ code: 1, error })
		await vi.advanceTimersByTimeAsync(0)
		expect(failed).not.toHaveBeenCalled()

		results[0]?.({ code: 0 })
		await flush
		expect(failed).toHaveBeenCalledWith(error)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("waits for the scheduled export already in flight, so an exit flush covers it", async () => {
		vi.useFakeTimers()
		const results: Array<(result: ExportResult) => void> = []
		const queue = new BatchQueue<string>(
			{ export: (_items, callback) => void results.push(callback), shutdown: () => Promise.resolve() },
			1_000,
			true,
		)
		queue.add("a")
		await vi.advanceTimersByTimeAsync(1_000)
		expect(results).toHaveLength(1)

		let flushed = false
		void queue.forceFlush().then(() => {
			flushed = true
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(flushed).toBe(false)

		results[0]?.({ code: 0 })
		await vi.advanceTimersByTimeAsync(0)
		expect(flushed).toBe(true)
	})
})

describe("BatchQueue.shutdown", () => {
	it("closes its exporter once and releases the timeout even when final serialization throws", async () => {
		vi.useFakeTimers()
		const shutdown = vi.fn(async () => {})
		const queue = new BatchQueue<string>(
			{
				export() {
					throw new RangeError("serialization failed")
				},
				shutdown,
			},
			1_000,
			true,
		)
		queue.add("last")
		const closing = queue.shutdown()
		expect(queue.shutdown()).toBe(closing)
		await expect(closing).rejects.toThrow("serialization failed")
		expect(shutdown).toHaveBeenCalledTimes(1)
		expect(vi.getTimerCount()).toBe(0)
	})
})
