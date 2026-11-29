import { FetchError, ShapeStream as ElectricStream } from "@electric-sql/client"
import { Array as Arr, Effect, Option, Schema } from "effect"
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

	it("retries within the budget, then stops for good", async () => {
		const { onError } = createSyncBackoff("alerts", config, undefined)
		expect(await fail(onError)).toEqual({})
		expect(await fail(onError)).toBeUndefined()

		// The reset scheduled by the first retry would have restored the budget.
		await vi.advanceTimersByTimeAsync(config.resetTimeoutMs * 2)
		expect(await fail(onError)).toBeUndefined()
	})

	it("restores the budget once a stream has gone quiet for the reset timeout", async () => {
		const { onError } = createSyncBackoff("alerts", config, undefined)
		expect(await fail(onError)).toEqual({})
		await vi.advanceTimersByTimeAsync(config.resetTimeoutMs)
		expect(await fail(onError)).toEqual({})
	})

	it("reports an auth failure as a terminal sync failure for that collection", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		const failed: Array<unknown> = []
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, (event) => {
			if (event instanceof CustomEvent) failed.push(event.detail)
		})
		const { onError } = createSyncBackoff("alerts", config, undefined)
		const unauthorized = new FetchError(401, "unauthorized", undefined, {}, "https://sync.test/v1/shape")
		expect(await onError(unauthorized)).toBeUndefined()
		expect(failed).toEqual([{ collectionId: "alerts" }])
	})

	it("stays stopped after an auth failure, even once an earlier reset timer fires", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		let failures = 0
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, () => {
			failures += 1
		})
		const { onError } = createSyncBackoff("alerts", { ...config, maxRetries: 5 }, undefined)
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
		const { onError } = createSyncBackoff("alerts", { ...config, maxRetries: 5 }, undefined)
		const sleeping = onError(networkError())
		const unauthorized = new FetchError(401, "unauthorized", undefined, {}, "https://sync.test/v1/shape")
		expect(await onError(unauthorized)).toBeUndefined()
		await vi.advanceTimersByTimeAsync(config.maxDelayMs)
		expect(await sleeping).toBeUndefined()
		expect(failures).toBe(1)
	})

	it("stays stopped after a schema validation error", async () => {
		const { onError } = createSyncBackoff("alerts", { ...config, maxRetries: 5 }, undefined)
		const schemaError = Object.assign(new Error("bad row"), { name: "SchemaValidationError" })
		expect(await onError(schemaError)).toBeUndefined()
		expect(await fail(onError)).toBeUndefined()
	})

	it("restores the budget after a successful fetch, so intermittent errors never stop a healthy stream", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		let failures = 0
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, () => {
			failures += 1
		})
		const { onError, onResponseRead, onResponseStarted } = createSyncBackoff(
			"alerts",
			{ ...config, resetTimeoutMs: 1_000_000 },
			undefined,
		)
		// Fail, then sync fine, many times over: more errors than the budget of one.
		await Effect.runPromise(
			Effect.forEach(Array.from({ length: 5 }), () =>
				Effect.promise(async () => {
					expect(await fail(onError)).toEqual({})
					onResponseRead()
					onResponseStarted()
				}),
			),
		)
		expect(failures).toBe(0)
	})

	it("stays stopped when a fetch succeeds after the budget is spent", async () => {
		const { onError, onResponseRead, onResponseStarted } = createSyncBackoff("alerts", config, undefined)
		expect(await fail(onError)).toEqual({})
		expect(await fail(onError)).toBeUndefined()
		onResponseRead()
		onResponseStarted()
		expect(await fail(onError)).toBeUndefined()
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
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, undefined)
			expect(await round(backoff, malformed)).toEqual({})
			expect(await round(backoff, malformed)).toBeUndefined()
		})

		it("restores the budget once the client reads the next body after a processed response", async () => {
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, undefined)
			expect(await round(backoff, malformed)).toEqual({})
			expect(await round(backoff, valid)).toBe("processed")
			expect(await round(backoff, malformed)).toEqual({})
			expect(await round(backoff, valid)).toBe("processed")
			expect(await round(backoff, malformed)).toEqual({})
		})

		it("never stops a stream whose transport failures alternate with processed responses", async () => {
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, undefined)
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
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, undefined)
			expect(await round(backoff, malformed)).toEqual({})
			await fetchReportingProgress(
				() => Promise.resolve(new Response(null, { status: 204 })),
				backoff,
			)("https://sync.test/v1/shape")
			expect(await round(backoff, malformed)).toEqual({})
		})

		it("never credits a POST subset snapshot to the stream", async () => {
			const backoff = createSyncBackoff("alerts", { ...config, resetTimeoutMs: 1_000_000 }, undefined)
			const snapshot = fetchReportingProgress(() => Promise.resolve(valid()), backoff)
			expect(await round(backoff, malformed)).toEqual({})
			await (await snapshot("https://sync.test/v1/shape", { method: "POST", body: "{}" })).text()
			expect(await round(backoff, malformed)).toBeUndefined()
		})

		it("tells subset snapshots apart by parameter name, not by text in the URL", async () => {
			const read = async (backoff: ReturnType<typeof createSyncBackoff>, url: string) => {
				const fetchClient = fetchReportingProgress(() => Promise.resolve(valid()), backoff)
				await (await fetchClient(url)).text()
			}
			const streamRead = createSyncBackoff(
				"alerts",
				{ ...config, resetTimeoutMs: 1_000_000 },
				undefined,
			)
			expect(await round(streamRead, malformed)).toEqual({})
			await read(streamRead, "https://sync.test/v1/shape?table=subset__events&where=x%3D'subset__'")
			expect(await round(streamRead, malformed)).toEqual({})

			const snapshotRead = createSyncBackoff(
				"alerts",
				{ ...config, resetTimeoutMs: 1_000_000 },
				undefined,
			)
			expect(await round(snapshotRead, malformed)).toEqual({})
			await read(snapshotRead, "https://sync.test/v1/shape?table=events&subset__limit=10")
			expect(await round(snapshotRead, malformed)).toBeUndefined()
		})
	})
})

describe("createSyncBackoff with the real Electric stream", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	const headers = (offset: string, upToDate: boolean): Headers => {
		const result = new Headers({
			"electric-handle": "h1",
			"electric-offset": offset,
			"electric-schema": JSON.stringify({ id: { type: "text" } }),
		})
		if (upToDate) result.set("electric-up-to-date", "")
		return result
	}
	const insert = JSON.stringify([{ key: "1", value: { id: "1" }, headers: { operation: "insert" } }])
	const upToDate = JSON.stringify([{ headers: { control: "up-to-date" } }])

	it("credits a processed chunk before its prefetched successor fails to parse", async () => {
		const target = new EventTarget()
		vi.stubGlobal("window", target)
		let failures = 0
		target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, () => {
			failures += 1
		})
		vi.spyOn(console, "log").mockImplementation(() => {})
		// Malformed first (spends the budget of one), then A, whose headers prefetch a malformed B.
		const replies = [
			() => new Response("[{bad", { status: 200, headers: headers("0_0", true) }),
			() => new Response(insert, { status: 200, headers: headers("0_1", false) }),
			() => new Response("[{bad", { status: 200, headers: headers("0_2", true) }),
			() => new Response(upToDate, { status: 200, headers: headers("0_3", true) }),
		]
		const answers: Array<unknown> = []
		const backoff = createSyncBackoff(
			"alerts",
			{ ...config, maxRetries: 1, resetTimeoutMs: 1_000_000 },
			undefined,
		)
		const abort = new AbortController()
		// Live requests park until the test aborts the stream.
		const parked = (signal: AbortSignal | null | undefined) =>
			new Promise<Response>((_, reject) =>
				signal?.addEventListener("abort", () => reject(signal.reason)),
			)
		const stream = new ElectricStream({
			url: "https://sync.test/v1/shape",
			params: { table: "alerts" },
			signal: abort.signal,
			fetchClient: fetchReportingProgress((_input, init) => {
				const reply = replies.shift()
				return reply ? Promise.resolve(reply()) : parked(init?.signal)
			}, backoff),
			onError: async (error) => {
				const answer = await backoff.onError(error)
				answers.push(answer)
				return answer
			},
		})
		// Settles on the final up-to-date, or on the stream stopping for good.
		await new Promise<void>((resolve) => {
			target.addEventListener(COLLECTION_SYNC_FAILED_EVENT, () => resolve())
			stream.subscribe((messages) => {
				if (
					Arr.some(
						messages,
						(message) => "headers" in message && message.headers.control === "up-to-date",
					)
				)
					resolve()
			})
		})
		abort.abort()

		expect(replies).toEqual([])
		expect(answers).toEqual([{}, {}])
		expect(failures).toBe(0)
	})
})
