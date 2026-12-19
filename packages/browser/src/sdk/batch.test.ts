import { afterEach, describe, expect, it, vi } from "vitest"
import { BatchQueue } from "./batch"
import type { ExportResult } from "./span"

afterEach(() => vi.useRealTimers())

describe("BatchQueue.forceFlush", () => {
	it("includes a strict export in a flush called synchronously from that exporter", async () => {
		vi.useFakeTimers()
		const nested = vi.fn()
		let finish = (): void => {}
		const queue = new BatchQueue<string>(
			{
				export(_items, callback) {
					void queue.forceFlush().then(nested)
					finish = () => callback({ code: 0 })
				},
				shutdown: async () => {},
			},
			1_000,
			true,
		)
		queue.add("a")
		const flush = queue.forceFlush()
		await vi.advanceTimersByTimeAsync(0)
		expect(nested).not.toHaveBeenCalled()
		finish()
		await flush
		await vi.advanceTimersByTimeAsync(0)
		expect(nested).toHaveBeenCalledTimes(1)
	})

	it("keeps ownership of later batches when the first explicit export flushes again", async () => {
		vi.useFakeTimers()
		const results: Array<(result: ExportResult) => void> = []
		const nested = vi.fn()
		const outer = vi.fn()
		const queue = new BatchQueue<number>(
			{
				export(_items, callback) {
					results.push(callback)
					if (results.length === 2) void queue.forceFlush().then(nested, nested)
				},
				shutdown: async () => {},
			},
			1_000,
			true,
		)
		// One full batch starts automatically. The next 513 items need two explicit exports.
		for (let i = 0; i < 1_025; i++) queue.add(i)
		const flush = queue.forceFlush().then(outer, outer)
		expect(results).toHaveLength(3)
		results[0]?.({ code: 0 })
		results[1]?.({ code: 0 })
		await vi.advanceTimersByTimeAsync(0)
		expect(outer).not.toHaveBeenCalled()
		expect(nested).not.toHaveBeenCalled()
		const error = new Error("last batch failed")
		results[2]?.({ code: 1, error })
		await flush
		await vi.advanceTimersByTimeAsync(0)
		expect(outer).toHaveBeenCalledWith(error)
		expect(nested).toHaveBeenCalledWith(undefined)
	})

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
