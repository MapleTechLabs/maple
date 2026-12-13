import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, DateTime, Deferred, Effect, Fiber, Layer, Schema, Scope, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { afterEach, expect, vi } from "vitest"
import { make, makeHandle, MapleEvents } from "./events.js"

interface PostedBatch {
	readonly url: string
	readonly headers: Record<string, string>
	readonly contentType: string | undefined
	readonly lines: Array<Record<string, unknown>>
}

/** One NDJSON line as the gateway would parse it. */
const parseLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

/** An `HttpClient` that records every NDJSON POST and answers with `status`. */
const stubClient = (status = 200) => {
	const posts: Array<PostedBatch> = []
	const client = HttpClient.make((request) => {
		const body = request.body
		const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""
		posts.push({
			url: request.url,
			headers: { ...request.headers },
			contentType: body._tag === "Uint8Array" ? body.contentType : undefined,
			lines: Arr.map(
				Arr.filter(Str.split("\n")(text), (line) => line.length > 0),
				(line) => parseLine(line),
			),
		})
		return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })))
	})
	return { posts, layer: Layer.succeed(HttpClient.HttpClient, client) }
}

// Explicit config so nothing depends on ambient env; interval off so tests
// drive flushes themselves.
const config = {
	serviceName: "billing",
	endpoint: "https://ingest.test/",
	ingestKey: "secret",
	flushInterval: 0,
} as const

const withEvents = <A, E>(
	cfg: Parameters<typeof make>[0],
	httpLayer: Layer.Layer<HttpClient.HttpClient>,
	body: (events: MapleEvents["Service"]) => Effect.Effect<A, E>,
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const events = yield* make(cfg).pipe(Effect.provide(httpLayer))
			return yield* body(events)
		}),
	)

describe("MapleEvents (server)", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it.effect("uses the Effect clock at capture time and respects explicit epoch timestamps", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* TestClock.setTime(1_800_000_000_001)
					yield* events.track("first")
					yield* TestClock.adjust(42)
					yield* events.track("second")
					yield* events.track("explicit", { timestamp: 0 })
				}),
			)
			expect(Arr.map(Arr.getUnsafe(posts, 0).lines, (line) => line.timestamp)).toEqual([
				"2027-01-15T08:00:00.001Z",
				"2027-01-15T08:00:00.043Z",
				"1970-01-01T00:00:00.000Z",
			])
		}),
	)

	it.effect("posts one NDJSON line per event with the ingest key and identity fields", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("plan_started", {
						userId: "user_1",
						groupId: "org_1",
						visitorId: "v-1",
						sessionId: "s-1",
						timestamp: DateTime.toDateUtc(DateTime.makeUnsafe("2026-08-17T10:00:00.000Z")),
						url: "https://app.example.com/billing",
						pagePath: "/billing",
						attributes: { plan: "startup", seats: 5, trial: false, dropped: undefined },
					})
					yield* events.track("  padded  ")
					yield* events.flush
				}),
			)

			expect(posts).toHaveLength(1)
			const [batch] = posts
			assert.isDefined(batch)
			expect(batch.url).toBe("https://ingest.test/v1/events")
			expect(batch.headers.authorization).toBe("Bearer secret")
			expect(batch.contentType).toBe("application/x-ndjson")
			expect(batch.lines).toEqual([
				{
					name: "plan_started",
					timestamp: "2026-08-17T10:00:00.000Z",
					source: "server",
					service_name: "billing",
					visitor_id: "v-1",
					user_id: "user_1",
					group_id: "org_1",
					session_id: "s-1",
					url: "https://app.example.com/billing",
					page_path: "/billing",
					attributes: { plan: "startup", seats: "5", trial: "false" },
				},
				expect.objectContaining({
					name: "padded",
					source: "server",
					service_name: "billing",
					visitor_id: "",
					user_id: "",
					group_id: "",
					session_id: "",
					url: "",
					page_path: "",
					attributes: {},
				}),
			])
			expect(typeof Arr.getUnsafe(batch.lines, 1).timestamp).toBe("string")
		}),
	)

	it.effect("writes user and account properties on events, identify and groupIdentify", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("plan_started", {
						userId: "user_1",
						groupId: "org_1",
						set: { plan: "pro", seats: 12, gone: null },
						unset: ["trial_ends", " "],
						groupSet: { tier: "gold" },
					})
					yield* events.identify("user_1", {
						visitorId: "install-1",
						setOnce: { first_plan: "free" },
					})
					yield* events.groupIdentify("org_1", { industry: "fintech" }, { unset: ["legacy"] })
					yield* events.flush
				}),
			)

			const lines = posts[0]?.lines ?? []
			expect(lines).toEqual([
				expect.objectContaining({
					name: "plan_started",
					attributes: {},
					set: { plan: "pro", seats: "12" },
					unset: ["trial_ends"],
					group_set: { tier: "gold" },
				}),
				expect.objectContaining({
					name: "$identify",
					user_id: "user_1",
					visitor_id: "install-1",
					set_once: { first_plan: "free" },
				}),
				expect.objectContaining({
					name: "$groupidentify",
					user_id: "",
					group_id: "org_1",
					group_set: { industry: "fintech" },
					group_unset: ["legacy"],
				}),
			])
			// An event without property writes sends none of the fields.
			expect(lines[1]).not.toHaveProperty("set")
			expect(lines[0]).not.toHaveProperty("set_once")
		}),
	)

	it.effect("batches: nothing is posted until flush, and flush with an empty buffer posts nothing", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* events.flush
					expect(posts).toHaveLength(0)
					yield* events.track("a")
					yield* events.track("b")
					yield* events.track("c")
					expect(posts).toHaveLength(0)
					yield* events.flush
					expect(posts).toHaveLength(1)
					expect(Arr.map(Arr.getUnsafe(posts, 0).lines, (line) => line.name)).toEqual([
						"a",
						"b",
						"c",
					])
					yield* events.flush
					expect(posts).toHaveLength(1)
				}),
			)
		}),
	)

	it.effect("flushes early once maxBatchSize events are buffered", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			yield* withEvents({ ...config, maxBatchSize: 2 }, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("a")
					yield* events.track("b")
					// The size-triggered flush is forked; let it run.
					yield* Effect.yieldNow
					yield* Effect.yieldNow
					expect(posts).toHaveLength(1)
					expect(Arr.map(Arr.getUnsafe(posts, 0).lines, (line) => line.name)).toEqual(["a", "b"])
				}),
			)
		}),
	)

	it.effect("sends the backlog built up behind a slow POST in one request", () =>
		Effect.gen(function* () {
			const released = yield* Deferred.make<void>()
			const posts: Array<number> = []
			const client = HttpClient.make((request) => {
				const body = request.body
				const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""
				posts.push(Arr.filter(Str.split("\n")(text), (line) => line.length > 0).length)
				const answer = Effect.succeed(
					HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
				)
				return posts.length === 1 ? Effect.andThen(Deferred.await(released), answer) : answer
			})
			yield* withEvents(
				{ ...config, maxBatchSize: 2 },
				Layer.succeed(HttpClient.HttpClient, client),
				(events) =>
					Effect.gen(function* () {
						yield* Effect.forEach(["a", "b"], (name) => events.track(name), { discard: true })
						yield* Effect.yieldNow
						yield* Effect.yieldNow
						// The first POST is still in flight while six more events arrive.
						yield* Effect.forEach(["c", "d", "e", "f", "g", "h"], (name) => events.track(name), {
							discard: true,
						})
						yield* Deferred.succeed(released, undefined)
						yield* events.flush
						expect(posts).toEqual([2, 6])
					}),
			)
		}),
	)

	it.effect("drains the buffer when the scope closes", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			const scope = yield* Scope.make()
			const events = yield* make(config).pipe(Effect.provide(layer), Scope.provide(scope))
			yield* events.track("shutdown_event")
			expect(posts).toHaveLength(0)
			yield* Scope.close(scope, undefined as never)
			expect(posts).toHaveLength(1)
			expect(Arr.getUnsafe(Arr.getUnsafe(posts, 0).lines, 0).name).toBe("shutdown_event")
		}),
	)

	it.effect("closes with the scope: the last events go out, later tracks are refused", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const { posts, layer } = stubClient()
			const scope = yield* Scope.make()
			const events = yield* make({ ...config, maxBatchSize: 2 }).pipe(
				Effect.provide(layer),
				Scope.provide(scope),
			)
			yield* Effect.forEach(["a", "b", "c", "d", "e"], (name) => events.track(name), {
				discard: true,
			})
			yield* Scope.close(scope, undefined as never)
			expect(Arr.map(posts, (post) => Arr.map(post.lines, (line) => line.name))).toEqual([
				["a", "b", "c", "d", "e"],
			])

			yield* events.track("late")
			yield* events.flush
			expect(posts).toHaveLength(1)
			expect(warn).toHaveBeenCalledTimes(1)
		}),
	)

	it.effect("closing during a POST waits for it, then sends the rest once", () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>()
			const released = yield* Deferred.make<void>()
			const posts: Array<Array<unknown>> = []
			const client = HttpClient.make((request) => {
				const body = request.body
				const text = body._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : ""
				posts.push(
					Arr.map(
						Arr.filter(Str.split("\n")(text), (line) => line.length > 0),
						(line) => parseLine(line).name,
					),
				)
				const answer = Effect.succeed(
					HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
				)
				return posts.length === 1
					? Deferred.succeed(started, undefined).pipe(
							Effect.andThen(Deferred.await(released)),
							Effect.andThen(answer),
						)
					: answer
			})
			const scope = yield* Scope.make()
			const events = yield* make({ ...config, maxBatchSize: 2 }).pipe(
				Effect.provideService(HttpClient.HttpClient, client),
				Scope.provide(scope),
			)
			yield* Effect.forEach(["a", "b"], (name) => events.track(name), { discard: true })
			yield* Deferred.await(started)
			yield* events.track("c")

			const closing = yield* Effect.forkChild(Scope.close(scope, undefined as never))
			yield* Effect.yieldNow
			yield* Effect.yieldNow
			expect(closing.pollUnsafe()).toBeUndefined()
			expect(posts).toHaveLength(1)

			yield* Deferred.succeed(released, undefined)
			yield* Fiber.join(closing)
			expect(posts).toEqual([["a", "b"], ["c"]])
		}),
	)

	it.effect("never fails the caller: a rejected batch is dropped with a warning", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const { posts, layer } = stubClient(401)
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("a")
					yield* events.flush
					yield* events.flush
				}),
			)
			expect(posts).toHaveLength(1)
			expect(warn).toHaveBeenCalledTimes(1)
			expect(String(Arr.getUnsafe(Arr.getUnsafe(warn.mock.calls, 0), 0))).toContain("401")
		}),
	)

	it.effect("warns on the first rejection at epoch zero and again after the cooldown", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const { layer } = stubClient(401)
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* TestClock.setTime(0)
					yield* events.track("first")
					yield* events.flush
					expect(warn).toHaveBeenCalledTimes(1)
					yield* TestClock.adjust(29_999)
					yield* events.track("suppressed")
					yield* events.flush
					expect(warn).toHaveBeenCalledTimes(1)
					yield* TestClock.adjust(1)
					yield* events.track("next")
					yield* events.flush
					expect(warn).toHaveBeenCalledTimes(2)
				}),
			)
		}),
	)

	it.effect("ignores an empty event name and drops events without an ingest key", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const { posts, layer } = stubClient()
			yield* withEvents({ ...config, ingestKey: undefined }, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("   ")
					yield* events.track("real")
					yield* events.flush
				}),
			)
			expect(posts).toHaveLength(0)
			expect(Arr.map(warn.mock.calls, (call) => String(call[0]))).toEqual([
				expect.stringContaining("non-empty event name"),
				expect.stringContaining("no ingest key"),
			])
		}),
	)

	it.effect("is usable as the MapleEvents service", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			const serviceLayer = Layer.effect(MapleEvents, make(config)).pipe(Layer.provide(layer))
			yield* MapleEvents.use((events) =>
				Effect.gen(function* () {
					yield* events.track("via_layer", { userId: "u" })
					yield* events.flush
				}),
			).pipe(Effect.provide(serviceLayer))
			expect(Arr.getUnsafe(Arr.getUnsafe(posts, 0).lines, 0)).toMatchObject({
				name: "via_layer",
				user_id: "u",
			})
		}),
	)

	it("makeHandle: fire-and-forget track, flush and dispose over fetch", async () => {
		const bodies: Array<string> = []
		const original = globalThis.fetch
		globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
			bodies.push(
				typeof init?.body === "string"
					? init.body
					: new TextDecoder().decode(init?.body as ArrayBuffer),
			)
			return new Response(null, { status: 200 })
		}
		try {
			const handle = makeHandle(config)
			handle.track("signup_completed", { userId: "user_9" })
			await handle.flush()
			expect(bodies).toHaveLength(1)
			expect(JSON.parse(Str.trim(Arr.getUnsafe(bodies, 0)))).toMatchObject({
				name: "signup_completed",
				user_id: "user_9",
			})
			handle.track("last_one")
			await handle.dispose()
			expect(bodies).toHaveLength(2)
			expect(JSON.parse(Str.trim(Arr.getUnsafe(bodies, 1)))).toMatchObject({ name: "last_one" })
		} finally {
			globalThis.fetch = original
		}
	})
})
