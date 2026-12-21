import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Option, Stream, String as Str } from "effect"
import { FetchHttpClient, Headers, HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import {
	apiPathOf,
	clearLastApiTrace,
	getLastApiTrace,
	lastApiTraceStream,
	RecordLastApiTrace,
	scopeLastApiTraceTo,
	traceIdFromHeaders,
	withLastApiTrace,
} from "./last-api-trace"

const API_BASE = "https://app.maple.test/_api"

const runWithClient = <A, E>(
	fetchStub: typeof globalThis.fetch,
	body: (client: HttpClient.HttpClient) => Effect.Effect<A, E>,
) =>
	Effect.gen(function* () {
		const client = withLastApiTrace(yield* HttpClient.HttpClient, API_BASE)
		return yield* body(client)
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetchStub))

describe("apiPathOf", () => {
	it("strips proxy prefix, query params, and hash", () => {
		assert.strictEqual(
			apiPathOf(
				"https://app.maple.test/_api/internal/traces/query?token=secret&limit=50#top",
				API_BASE,
			),
			"/internal/traces/query",
		)
		assert.strictEqual(apiPathOf("https://app.maple.test/_api", API_BASE), "/")
		assert.strictEqual(
			apiPathOf("https://api.maple.dev/v2/dashboards?search=foo", "https://api.maple.dev"),
			"/v2/dashboards",
		)
	})
})

const traceIdFromTraceparent = (header: string | null): string | null =>
	header === null ? null : (Str.split("-")(header)[1] ?? null)

describe("traceIdFromHeaders", () => {
	it("extracts W3C traceparent and x-trace-id and rejects invalid or all-zero IDs", () => {
		const validId = "4bf92f3577b34da6a3ce929d0e0e4736"
		assert.deepStrictEqual(
			traceIdFromHeaders(Headers.fromInput({ traceparent: `00-${validId}-00f067aa0ba902b7-01` })),
			Option.some(validId),
		)
		assert.deepStrictEqual(
			traceIdFromHeaders(Headers.fromInput({ "x-trace-id": Str.toUpperCase(validId) })),
			Option.some(validId),
		)
		assert.deepStrictEqual(
			traceIdFromHeaders(
				Headers.fromInput({ traceparent: "00-00000000000000000000000000000000-00f067aa0ba902b7-01" }),
			),
			Option.none(),
		)
		assert.deepStrictEqual(
			traceIdFromHeaders(Headers.fromInput({ "x-trace-id": "not-a-trace-id" })),
			Option.none(),
		)
	})
})

describe("withLastApiTrace", () => {
	it.effect("captures trace ID, method, sanitized path, duration, and status from FetchHttpClient", () =>
		Effect.gen(function* () {
			clearLastApiTrace()
			scopeLastApiTraceTo("org_a")

			let sentTraceId: string | null = null
			const responseDeferred = yield* Deferred.make<Response>()
			const runPromise = Effect.runPromiseWith(yield* Effect.context())
			const fetchStub: typeof globalThis.fetch = (input, init) => {
				const request = input instanceof Request ? input : new Request(input, init)
				sentTraceId = traceIdFromTraceparent(request.headers.get("traceparent"))
				return runPromise(Deferred.await(responseDeferred))
			}

			const fiber = yield* Effect.forkChild(
				runWithClient(fetchStub, (client) =>
					client.post(`${API_BASE}/internal/query-engine/execute-batch?secret=1`),
				),
			)

			yield* TestClock.adjust("185 millis")
			yield* Deferred.succeed(responseDeferred, new Response("{}", { status: 200 }))
			yield* Fiber.join(fiber)

			assert.isNotNull(sentTraceId)
			assert.deepStrictEqual(getLastApiTrace(), {
				traceId: sentTraceId,
				method: "POST",
				path: "/internal/query-engine/execute-batch",
				durationMs: 185,
				status: 200,
			})
		}),
	)

	it.effect("prefers explicit x-trace-id response header and captures 5xx and transport failures", () =>
		Effect.gen(function* () {
			clearLastApiTrace()
			scopeLastApiTraceTo("org_a")

			const serverTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
			const stub500: typeof globalThis.fetch = async () =>
				new Response("boom", { status: 503, headers: { "x-trace-id": serverTraceId } })

			yield* runWithClient(stub500, (client) => client.get(`${API_BASE}/v2/dashboards`))
			assert.deepStrictEqual(getLastApiTrace(), {
				traceId: serverTraceId,
				method: "GET",
				path: "/v2/dashboards",
				durationMs: 0,
				status: 503,
			})

			let transportTraceId: string | null = null
			const stubDrop: typeof globalThis.fetch = (input, init) => {
				const request = input instanceof Request ? input : new Request(input, init)
				transportTraceId = traceIdFromTraceparent(request.headers.get("traceparent"))
				return Promise.reject(new TypeError("Failed to fetch"))
			}

			yield* Effect.result(
				runWithClient(stubDrop, (client) => client.get(`${API_BASE}/internal/traces`)),
			)
			assert.isNotNull(transportTraceId)
			assert.deepStrictEqual(getLastApiTrace(), {
				traceId: transportTraceId,
				method: "GET",
				path: "/internal/traces",
				durationMs: 0,
				status: null,
			})
		}),
	)

	it.effect("ignores non-API origins and requests with RecordLastApiTrace disabled", () =>
		Effect.gen(function* () {
			clearLastApiTrace()
			scopeLastApiTraceTo("org_a")

			const ok: typeof globalThis.fetch = async () =>
				new Response("{}", {
					status: 200,
					headers: { "x-trace-id": "11111111111111111111111111111111" },
				})

			yield* runWithClient(ok, (client) => client.get("https://other.example/version.json"))
			assert.isNull(getLastApiTrace())

			yield* runWithClient(ok, (client) => client.get(`${API_BASE}/internal/overview`))
			assert.strictEqual(getLastApiTrace()?.traceId, "11111111111111111111111111111111")

			const paletteOk: typeof globalThis.fetch = async () =>
				new Response("{}", {
					status: 200,
					headers: { "x-trace-id": "22222222222222222222222222222222" },
				})

			yield* runWithClient(paletteOk, (client) =>
				client
					.post(`${API_BASE}/internal/query-engine/execute-batch`)
					.pipe(Effect.provideService(RecordLastApiTrace, false)),
			)
			assert.strictEqual(getLastApiTrace()?.traceId, "11111111111111111111111111111111")
		}),
	)

	it.effect(
		"isolates traces across org switches, including late in-flight responses from the previous org",
		() =>
			Effect.gen(function* () {
				clearLastApiTrace()
				scopeLastApiTraceTo("org_a")

				const slowOrgAResponse = yield* Deferred.make<Response>()
				const runPromise = Effect.runPromiseWith(yield* Effect.context())
				const slowStub: typeof globalThis.fetch = () => runPromise(Deferred.await(slowOrgAResponse))

				const inFlightOrgA = yield* Effect.forkChild(
					runWithClient(slowStub, (client) => client.get(`${API_BASE}/internal/org-a-secret`)),
				)
				// Yield so the request starts under org_a's scope.
				yield* Effect.yieldNow

				// Switch to org_b before org_a's request resolves.
				scopeLastApiTraceTo("org_b")
				assert.isNull(getLastApiTrace())

				yield* Deferred.succeed(
					slowOrgAResponse,
					new Response("{}", {
						status: 200,
						headers: { "x-trace-id": "33333333333333333333333333333333" },
					}),
				)
				yield* Fiber.join(inFlightOrgA)

				// Late response from org_a must not leak into org_b.
				assert.isNull(getLastApiTrace())

				const orgBStub: typeof globalThis.fetch = async () =>
					new Response("{}", {
						status: 200,
						headers: { "x-trace-id": "44444444444444444444444444444444" },
					})
				yield* runWithClient(orgBStub, (client) => client.get(`${API_BASE}/internal/org-b`))
				assert.strictEqual(getLastApiTrace()?.traceId, "44444444444444444444444444444444")

				// Sign-out clears everything.
				clearLastApiTrace()
				assert.isNull(getLastApiTrace())
			}),
	)

	it.effect("streams trace updates for the active org and emits null on org switch", () =>
		Effect.gen(function* () {
			clearLastApiTrace()
			const collector = yield* Effect.forkChild(
				Stream.runCollect(Stream.take(lastApiTraceStream("org_stream"), 3)),
			)
			yield* Effect.yieldNow

			const ok: typeof globalThis.fetch = async () =>
				new Response("{}", {
					status: 200,
					headers: { "x-trace-id": "55555555555555555555555555555555" },
				})
			yield* runWithClient(ok, (client) => client.get(`${API_BASE}/internal/traces`))
			scopeLastApiTraceTo("org_other")

			const seen = yield* Fiber.join(collector)
			assert.strictEqual(seen[0], null)
			assert.strictEqual(seen[1]?.traceId, "55555555555555555555555555555555")
			assert.strictEqual(seen[2], null)
		}),
	)
})
