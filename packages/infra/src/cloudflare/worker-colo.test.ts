import { Deferred, Effect, Fiber, Option } from "effect"
import { HttpClient, HttpClientError, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { describe, expect, it } from "vitest"
import { isolateColoCache, lookupColo, TRACE_URL } from "./worker-colo.ts"

const TRACE_BODY =
	"fl=29f1\nh=cloudflare.com\nip=2a06:98c0::1\nts=1760000000.1\nvisit_scheme=https\ncolo=IAD\nhttp=http/1.1\nloc=US\n"

/** An HttpClient that answers every request with `body`, recording the URLs it was sent. */
const answering = (body: string, status = 200) => {
	const urls: Array<string> = []
	const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
		Effect.sync(() => {
			urls.push(request.url)
			return HttpClientResponse.fromWeb(request, new Response(body, { status }))
		}),
	)
	return { client, urls }
}

describe("lookupColo", () => {
	it("reads the data center from the trace endpoint", async () => {
		const { client, urls } = answering(TRACE_BODY)
		const colo = await Effect.runPromise(
			lookupColo().pipe(Effect.provideService(HttpClient.HttpClient, client)),
		)
		expect(colo).toEqual(Option.some("IAD"))
		expect(urls).toEqual([TRACE_URL])
	})

	it("answers none when the trace request fails", async () => {
		const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
			Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({ request }),
				}),
			),
		)
		const colo = await Effect.runPromise(
			lookupColo().pipe(Effect.provideService(HttpClient.HttpClient, client)),
		)
		expect(colo).toEqual(Option.none())
	})
})

describe("isolateColoCache", () => {
	it("a lookup that succeeds after another failed replaces the unknown", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				let calls = 0
				const release = yield* Deferred.make<void>()
				const colo = yield* isolateColoCache(
					Effect.suspend(() => {
						calls++
						return calls === 1
							? Deferred.await(release).pipe(Effect.as(Option.some("IAD")))
							: Effect.succeedNone
					}),
				)
				const slow = yield* Effect.forkChild(colo)
				yield* Effect.yieldNow
				expect(yield* colo).toBe("unknown")
				yield* Deferred.succeed(release, undefined)
				expect(yield* Fiber.join(slow)).toBe("IAD")
				expect(yield* colo).toBe("IAD")
				expect(calls).toBe(2)
			}),
		)
	})
})
