import { Effect, Layer, Option, Array as Arr } from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { OgRenderer, type EmbeddedImage } from "./render"
import { fetchShareOgMeta, renderShareOgImage } from "./share-preview"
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

describe("fetchShareOgMeta with a cache that will not answer", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("asks the API rather than failing the page", async () => {
		vi.stubGlobal("caches", { open: () => Promise.reject(new Error("cache unavailable")) })
		const { api, calls } = apiAnswering(async () => Response.json(meta))
		expect(Option.getOrUndefined(await run(fetchShareOgMeta(api, "tok")))).toMatchObject(meta)
		expect(calls).toHaveLength(1)
	})

	it("treats an entry it cannot read as a miss", async () => {
		const store = memoryCaches()
		vi.stubGlobal("caches", store)
		const { api, calls } = apiAnswering(async () => Response.json(meta))
		await run(fetchShareOgMeta(api, "tok"))
		const [key] = [...store.entries.keys()]
		store.entries.set(key ?? "", new Response("not json"))
		expect(Option.getOrUndefined(await run(fetchShareOgMeta(api, "tok")))).toMatchObject(meta)
		expect(calls).toHaveLength(2)
	})
})

describe("renderShareOgImage", () => {
	const PNG = new Uint8Array([137, 80, 78, 71])
	const LOGO = new Uint8Array([1, 2, 3])
	const card = (imageUrl?: string) => ({
		title: "Checkout",
		widgetCount: 1,
		tiles: [],
		org: imageUrl === undefined ? { name: "Acme" } : { name: "Acme", imageUrl },
	})

	/** Renders with a stub renderer, recording the images each render was handed. */
	const renderWith = async (answer: () => Promise<Response>, logo: () => Promise<Response>) => {
		const rendered: Array<ReadonlyArray<EmbeddedImage>> = []
		const logoCalls: Array<string> = []
		vi.stubGlobal("fetch", async (input: URL) => {
			logoCalls.push(input.href)
			return logo()
		})
		const renderer = Layer.succeed(OgRenderer)(
			OgRenderer.of({
				render: (_node, _assets, _size, images = []) =>
					Effect.sync(() => {
						rendered.push(images)
						return new Uint8Array(PNG)
					}),
			}),
		)
		const response = await Effect.runPromise(
			renderShareOgImage(apiAnswering(answer).api, "og_1", {
				fetch: async () => new Response(null),
			}).pipe(Effect.provide(Layer.merge(renderer, FetchHttpClient.layer))),
		)
		return { response, rendered, logoCalls }
	}

	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("answers 404 with no body for an id the API refuses", async () => {
		const { response, rendered } = await renderWith(
			async () => new Response(null, { status: 404 }),
			async () => new Response(LOGO),
		)
		expect([response.status, response.body]).toEqual([404, null])
		expect(rendered).toEqual([])
	})

	it("draws the org's logo it could fetch", async () => {
		const { response, rendered } = await renderWith(
			async () => Response.json(card("https://img.test/logo.png")),
			async () => new Response(LOGO),
		)
		expect(response.headers.get("content-type")).toBe("image/png")
		expect(rendered).toEqual([[{ src: "https://img.test/logo.png", data: LOGO }]])
	})

	it("drops a logo that is not https, too large, or would not load, and still draws the card", async () => {
		const plain = await renderWith(
			async () => Response.json(card("http://img.test/logo.png")),
			async () => new Response(LOGO),
		)
		const declared = await renderWith(
			async () => Response.json(card("https://img.test/logo.png")),
			async () => new Response(LOGO, { headers: { "content-length": String(1024 * 1024) } }),
		)
		const streamed = await renderWith(
			async () => Response.json(card("https://img.test/logo.png")),
			async () => new Response(new Uint8Array(600 * 1024)),
		)
		const failed = await renderWith(
			async () => Response.json(card("https://img.test/logo.png")),
			async () => new Response(null, { status: 500 }),
		)
		expect(plain.logoCalls).toEqual([])
		expect(
			Arr.map([plain, declared, streamed, failed], ({ response, rendered }) => [
				response.status,
				rendered,
			]),
		).toEqual([
			[200, [[]]],
			[200, [[]]],
			[200, [[]]],
			[200, [[]]],
		])
	})
})
