import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, DateTime, Effect, Exit, Fiber, Layer, Schema, Scope, String as Str } from "effect"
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

/** An `HttpClient` that records every NDJSON POST and answers with `status` and `body`. */
const stubClient = (status = 200, body: string | null = null) => {
	const posts: Array<PostedBatch> = []
	const client = HttpClient.make((request) => {
		const sent = request.body
		const text = sent._tag === "Uint8Array" ? new TextDecoder().decode(sent.body) : ""
		posts.push({
			url: request.url,
			headers: { ...request.headers },
			contentType: sent._tag === "Uint8Array" ? sent.contentType : undefined,
			lines: Arr.map(
				Arr.filter(Str.split("\n")(text), (line) => line.length > 0),
				(line) => parseLine(line),
			),
		})
		return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status })))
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

	it.effect("drops an event with an invalid timestamp and keeps the rest", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			yield* Effect.addFinalizer(() => Effect.sync(() => warn.mockRestore()))
			const { posts, layer } = stubClient()
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("bad_date", { timestamp: Number.NaN })
					yield* events.track("bad_date", { timestamp: Number.NaN })
					yield* events.track("good")
					yield* events.flush
				}),
			)
			expect(posts[0]?.lines).toEqual([expect.objectContaining({ name: "good" })])
			expect(warn).toHaveBeenCalledTimes(1)
		}),
	)

	it.effect("says so once when the gateway stores fewer events than it was sent", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const { layer } = stubClient(200, `{"accepted":1}`)
			yield* withEvents(config, layer, (events) =>
				Effect.gen(function* () {
					yield* events.track("stored")
					yield* events.flush
					expect(warn).not.toHaveBeenCalled()
					yield* events.track("stored")
					yield* events.track("backfilled", { timestamp: Date.UTC(2020, 0, 1) })
					yield* events.flush
					yield* events.track("stored")
					yield* events.track("backfilled", { timestamp: Date.UTC(2020, 0, 1) })
					yield* events.flush
				}),
			)
			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("Maple stored 1 of 2 events"))
		}),
	)

	it.effect("says so once when events pile up past the buffer", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			yield* Effect.addFinalizer(() => Effect.sync(() => warn.mockRestore()))
			const { posts, layer } = stubClient()
			yield* withEvents({ ...config, maxBatchSize: 5_000 }, layer, (events) =>
				Effect.gen(function* () {
					yield* Effect.forEach(Arr.range(1, 1_000), () => events.track("backfill"), {
						discard: true,
					})
					expect(warn).not.toHaveBeenCalled()
					yield* events.track("newest")
					yield* events.track("newest")
					yield* events.flush
				}),
			)
			expect(posts[0]?.lines).toHaveLength(1_000)
			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("the oldest are dropped"))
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

	it.effect("gives up on a gateway that never answers, so closing the scope ends", () =>
		Effect.gen(function* () {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
			const hung = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make(() => Effect.never),
			)
			const scope = yield* Scope.make()
			const events = yield* make(config).pipe(Effect.provide(hung), Scope.provide(scope))
			yield* events.track("plan_started")
			const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
			yield* TestClock.adjust("15 seconds")
			yield* Fiber.join(closing)
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("got no answer in 15s"), "")
		}),
	)

	it.effect("posts the batch of a flush its caller gave up on", () =>
		Effect.gen(function* () {
			const posted: string[] = []
			const slow = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make((request) =>
					Effect.sync(() => {
						posted.push(request.url)
						return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
					}).pipe(Effect.delay("2 seconds")),
				),
			)
			yield* withEvents(config, slow, (events) =>
				Effect.gen(function* () {
					yield* events.track("plan_started")
					const flushing = yield* Effect.forkChild(Effect.timeoutOption(events.flush, "1 second"))
					yield* TestClock.adjust("1 second")
					yield* Fiber.join(flushing)
					expect(posted).toHaveLength(0)
					yield* TestClock.adjust("1 second")
					expect(posted).toHaveLength(1)
				}),
			)
		}),
	)

	it.effect("flushes that wait for a slow POST share the next one", () =>
		Effect.gen(function* () {
			const posted: string[][] = []
			const slow = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make((request) => {
					const text =
						request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
					posted.push(
						Arr.map(Arr.filter(Str.split("\n")(text), Str.isNonEmpty), (line) =>
							String(parseLine(line).name),
						),
					)
					return Effect.succeed(
						HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
					).pipe(Effect.delay("2 seconds"))
				}),
			)
			yield* withEvents(config, slow, (events) =>
				Effect.gen(function* () {
					const trackAndFlush = (name: string) =>
						Effect.andThen(events.track(name), Effect.forkChild(events.flush))
					const first = yield* trackAndFlush("a")
					yield* TestClock.adjust("1 second")
					// Both wait behind the first POST, and the second one's event joins the same batch.
					const waiting = [yield* trackAndFlush("b"), yield* trackAndFlush("c")]
					yield* TestClock.adjust("1 second")
					yield* Fiber.join(first)
					// The next flush takes the permit on its own fiber, a turn after the first one ends.
					yield* Effect.yieldNow
					expect(posted).toEqual([["a"], ["b", "c"]])
					yield* TestClock.adjust("2 seconds")
					yield* Effect.forEach(waiting, Fiber.join)
					// The shared flush is over, so the next call starts its own.
					const last = yield* trackAndFlush("d")
					yield* TestClock.adjust("2 seconds")
					yield* Fiber.join(last)
					expect(posted).toEqual([["a"], ["b", "c"], ["d"]])
				}),
			)
		}),
	)

	it.effect("flush while the scope closes waits for the final POST", () =>
		Effect.gen(function* () {
			let answered = 0
			const slow = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make((request) =>
					Effect.sync(() => {
						answered += 1
						return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
					}).pipe(Effect.delay("2 seconds")),
				),
			)
			const scope = yield* Scope.make()
			const events = yield* make(config).pipe(Effect.provide(slow), Scope.provide(scope))
			yield* events.track("a")
			yield* Effect.forkChild(events.flush)
			yield* TestClock.adjust("1 second")
			yield* events.track("b")
			// The close waits for the first POST before it drains "b".
			const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
			yield* TestClock.adjust(0)
			const answeredAtFlush = yield* Effect.forkChild(
				Effect.andThen(
					events.flush,
					Effect.sync(() => answered),
				),
			)
			yield* TestClock.adjust("1 second")
			yield* TestClock.adjust("2 seconds")
			yield* Fiber.join(closing)
			expect(yield* Fiber.join(answeredAtFlush)).toBe(2)
		}),
	)

	it.effect("a flush given up on while the scope closes returns at once, and its POST goes out", () =>
		Effect.gen(function* () {
			let answered = 0
			const slow = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make((request) =>
					Effect.sync(() => {
						answered += 1
						return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
					}).pipe(Effect.delay("2 seconds")),
				),
			)
			const scope = yield* Scope.make()
			const events = yield* make(config).pipe(Effect.provide(slow), Scope.provide(scope))
			yield* events.track("a")
			yield* Effect.forkChild(events.flush)
			yield* TestClock.adjust("1 second")
			yield* events.track("b")
			const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void))
			yield* TestClock.adjust(0)
			// The second POST starts a second from now and takes two; this gives up in between.
			const answeredAtGiveUp = yield* Effect.forkChild(
				Effect.andThen(
					Effect.timeoutOption(events.flush, "2 seconds"),
					Effect.sync(() => answered),
				),
			)
			yield* TestClock.adjust("1 second")
			yield* TestClock.adjust("1 second")
			yield* TestClock.adjust("1 second")
			expect(yield* Fiber.join(answeredAtGiveUp)).toBe(1)
			yield* Fiber.join(closing)
			expect(answered).toBe(2)
		}),
	)

	it.effect("flush from a finalizer of the same scope sends the last events", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			yield* withEvents(config, layer, (events) => events.track("seen"))
			const scope = yield* Scope.make()
			const events = yield* make(config).pipe(Effect.provide(layer), Scope.provide(scope))
			yield* Scope.addFinalizer(scope, events.flush)
			yield* events.track("last")
			yield* Scope.close(scope, Exit.void)
			expect(
				Arr.map(
					Arr.flatMap(posts, ({ lines }) => lines),
					({ name }) => name,
				),
			).toEqual(["seen", "last"])
		}),
	)

	it.effect("flush after the scope closed ends without posting", () =>
		Effect.gen(function* () {
			const { posts, layer } = stubClient()
			const scope = yield* Scope.make()
			const events = yield* make(config).pipe(Effect.provide(layer), Scope.provide(scope))
			yield* Scope.close(scope, Exit.void)
			expect(Exit.isSuccess(yield* Effect.exit(events.flush))).toBe(true)
			expect(posts).toHaveLength(0)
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
