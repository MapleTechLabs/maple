import { Effect, Option, Array as Arr } from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fetchShareOgMeta } from "./share-preview"
import type { ApiTarget } from "../worker-env"

/** An in-memory stand-in for the Worker's Cache API, keyed by URL. */
const memoryCaches = () => {
	const entries = new Map<string, Response>()
	return {
		open: async () => ({
			match: async (key: Request) => entries.get(key.url)?.clone(),
			put: async (key: Request, response: Response) => {
				entries.set(key.url, response)
			},
		}),
		entries,
	}
}

const apiAnswering = (answer: () => Promise<Response>) => {
	const calls: Array<Request> = []
	const api: ApiTarget = {
		baseUrl: "https://api.maple.test",
		fetch: async (request) => {
			calls.push(request)
			return answer()
		},
	}
	return { api, calls }
}

const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
	Effect.runPromise(Effect.provide(effect, FetchHttpClient.layer))

const meta = { title: "Checkout", description: "Error rates", imagePath: "/share/og/abc.png" }

describe("fetchShareOgMeta", () => {
	let store: ReturnType<typeof memoryCaches>
	beforeEach(() => {
		store = memoryCaches()
		vi.stubGlobal("caches", store)
	})
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("asks the API once and answers the next load from the cache", async () => {
		const { api, calls } = apiAnswering(async () => Response.json(meta))
		const first = await run(fetchShareOgMeta(api, "tok"))
		const second = await run(fetchShareOgMeta(api, "tok"))
		expect(Option.getOrUndefined(first)).toMatchObject(meta)
		expect(Option.getOrUndefined(second)).toMatchObject(meta)
		expect(calls).toHaveLength(1)
		expect(calls[0]?.url).toBe("https://api.maple.test/v2/share/og-meta")
		expect(await calls[0]?.json()).toEqual({ token: "tok" })
	})

	it("caches a 404 as no preview, and never keys the cache by the token", async () => {
		const { api, calls } = apiAnswering(async () => new Response(null, { status: 404 }))
		expect(Option.isNone(await run(fetchShareOgMeta(api, "mshare_secret")))).toBe(true)
		expect(Option.isNone(await run(fetchShareOgMeta(api, "mshare_secret")))).toBe(true)
		expect(calls).toHaveLength(1)
		expect(Arr.join([...store.entries.keys()], ",")).not.toContain("mshare_secret")
	})

	it("does not cache a 5xx, a 429 or a network failure", async () => {
		const answers = [
			async () => new Response(null, { status: 503 }),
			async () => new Response(null, { status: 429 }),
			async () => Promise.reject(new TypeError("network down")),
		]
		const results = await run(
			Effect.forEach(answers, (answer) => fetchShareOgMeta(apiAnswering(answer).api, "tok")),
		)
		expect(Arr.every(results, Option.isNone)).toBe(true)
		expect(store.entries.size).toBe(0)
	})

	it("gives up on an API slower than the page will wait", async () => {
		vi.useFakeTimers()
		const { api } = apiAnswering(() => new Promise(() => {}))
		const pending = run(fetchShareOgMeta(api, "tok"))
		await vi.advanceTimersByTimeAsync(1600)
		vi.useRealTimers()
		expect(Option.isNone(await pending)).toBe(true)
		expect(store.entries.size).toBe(0)
	})
})
