import { FetchError } from "@electric-sql/client"
import { Effect, Option, Schema } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COLLECTION_SYNC_FAILED_EVENT, createSyncBackoff, fetchReportingProgress } from "./collection"

const config = {
	initialDelayMs: 1,
	maxDelayMs: 4,
	multiplier: 2,
	maxRetries: 1,
	jitter: false,
	resetTimeoutMs: 10,
}

const runtime = { runFork: Effect.runFork, runPromise: Effect.runPromise }

const networkError = () => new FetchError(503, "unavailable", undefined, {}, "https://sync.test/v1/shape")

describe("createSyncBackoff", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.spyOn(console, "log").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.useRealTimers()
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
	})

	/** One onError call, with the backoff sleep run out. */
	const fail = async (onError: ReturnType<typeof createSyncBackoff>["onError"]) => {
		const answer = onError(networkError())
		await vi.advanceTimersByTimeAsync(config.maxDelayMs)
		return answer
	}

	it("reports an auth failure as a terminal sync failure for that collection", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		const failed: Array<unknown> = []
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, (event) => {
			if (event instanceof CustomEvent) failed.push(event.detail)
		})
		const { onError } = createSyncBackoff("alerts", config, runtime)
		const unauthorized = new FetchError(401, "unauthorized", undefined, {}, "https://sync.test/v1/shape")
		expect(await onError(unauthorized)).toBeUndefined()
		expect(failed).toEqual([{ collectionId: "alerts", reason: "auth_error", status: 401 }])
	})

	it("stays stopped after an auth failure, even once an earlier reset timer fires", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		let failures = 0
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, () => {
			failures += 1
		})
		const { onError } = createSyncBackoff("alerts", { ...config, maxRetries: 5 }, runtime)
		expect(await fail(onError)).toEqual({})
		const unauthorized = new FetchError(401, "unauthorized", undefined, {}, "https://sync.test/v1/shape")
		expect(await onError(unauthorized)).toBeUndefined()

		await vi.advanceTimersByTimeAsync(config.resetTimeoutMs * 2)
		expect(await fail(onError)).toBeUndefined()
		expect(failures).toBe(1)
	})

	it("does not resume a retry whose backoff sleep an auth failure interrupted", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		let failures = 0
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, () => {
			failures += 1
		})
		const { onError } = createSyncBackoff("alerts", { ...config, maxRetries: 5 }, runtime)
		const sleeping = onError(networkError())
		const unauthorized = new FetchError(401, "unauthorized", undefined, {}, "https://sync.test/v1/shape")
		expect(await onError(unauthorized)).toBeUndefined()
		await vi.advanceTimersByTimeAsync(config.maxDelayMs)
		expect(await sleeping).toBeUndefined()
		expect(failures).toBe(1)
	})

	it("restores the budget only once an ok response's body has been read in full", async () => {
		let reads = 0
		const body = (fail: boolean) =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("[{"))
					if (fail) controller.error(new TypeError("connection closed"))
					else controller.close()
				},
			})
		const respondWith = (fail: boolean) =>
			fetchReportingProgress(() => Promise.resolve(new Response(body(fail), { status: 200 })), {
				onResponseStarted: () => {},
				onRequest: () => {},
				onResponseRead: () => {
					reads += 1
				},
			})

		const broken = await respondWith(true)("https://sync.test/v1/shape")
		expect(reads).toBe(0)
		await expect(broken.text()).rejects.toThrow()
		expect(reads).toBe(0)

		const whole = await respondWith(false)("https://sync.test/v1/shape")
		expect(reads).toBe(0)
		expect(await whole.text()).toBe("[{")
		expect(reads).toBe(1)
	})

	describe("through the fetch client", () => {
		const malformed = () =>
			new Response("[{not json", { status: 200, headers: { "electric-offset": "0_0" } })
		const valid = () => new Response("[]", { status: 200, headers: { "electric-offset": "0_0" } })

		/** One client round: request, read the body, and report the parse failure if it is bad JSON. */
		const round = async (backoff: ReturnType<typeof createSyncBackoff>, response: () => Response) => {
			const fetchClient = fetchReportingProgress(() => Promise.resolve(response()), backoff)
			const text = await (await fetchClient("https://sync.test/v1/shape")).text()
			const parsed = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(text)
			return Option.isNone(parsed) ? fail(backoff.onError) : "processed"
		}

		it("keeps counting malformed 200 responses and stops at maxRetries", async () => {
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, runtime)
			expect(await round(backoff, malformed)).toEqual({})
			expect(await round(backoff, malformed)).toBeUndefined()
		})

		it("never stops a stream whose transport failures alternate with processed responses", async () => {
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, runtime)
			const unreachable = fetchReportingProgress(
				() => Promise.reject(new TypeError("offline")),
				backoff,
			)
			// A failed request reads no body, so it must keep the credit the last response earned.
			const transportFailure = async () => {
				await expect(unreachable("https://sync.test/v1/shape")).rejects.toThrow("offline")
				return fail(backoff.onError)
			}
			const answers = await Effect.runPromise(
				Effect.forEach(Array.from({ length: 5 }), () =>
					Effect.promise(async () => [await round(backoff, valid), await transportFailure()]),
				),
			)
			expect(answers).toEqual(Array.from({ length: 5 }, () => ["processed", {}]))
		})

		it("credits a bodyless 204 between malformed responses", async () => {
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, runtime)
			expect(await round(backoff, malformed)).toEqual({})
			await fetchReportingProgress(
				() => Promise.resolve(new Response(null, { status: 204 })),
				backoff,
			)("https://sync.test/v1/shape")
			expect(await round(backoff, malformed)).toEqual({})
		})
	})
})
