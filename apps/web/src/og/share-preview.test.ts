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

	it("draws the org's logo it could fetch", async () => {
		const { response, rendered } = await renderWith(
			async () => Response.json(card("https://img.test/logo.png")),
			async () => new Response(LOGO),
		)
		expect(response.headers.get("content-type")).toBe("image/png")
		expect(rendered).toEqual([[{ src: "https://img.test/logo.png", data: LOGO }]])
	})
})
