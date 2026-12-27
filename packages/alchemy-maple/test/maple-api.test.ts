import { Duration, Effect, Exit, Fiber, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { describe, expect, it } from "@effect/vitest"
import { listAll, MapleApi, MapleApiFromHttpClient, type MapleApiContract } from "../src/MapleApi"
import { isMapleApiResponseError, type MaplePublicErrorType } from "../src/errors"
import { MapleEnvironment } from "../src/MapleEnvironment"

const environment = Layer.succeed(MapleEnvironment, {
	baseUrl: "https://maple.test",
	apiKey: Redacted.make("maple_ak_test"),
})

const errorEnvelope = (overrides: {
	readonly retryable: boolean
	readonly retry_after_seconds?: number
	readonly retry_at?: string
}) => ({
	error: {
		_tag: "@maple/http/errors/ApiKeyNotFoundError",
		type: "not_found_error",
		code: "api_key_not_found",
		title: "API key not found",
		message: "No such API key.",
		recovery: "none",
		...overrides,
	},
})

const retryableErrorEnvelope = (overrides: {
	readonly retry_after_seconds?: number
	readonly retry_at?: string
}) => ({
	error: {
		_tag: "@maple/http/errors/WarehouseUpstreamError",
		type: "api_error",
		code: "warehouse_unavailable",
		title: "Database is temporarily unavailable",
		message: "Retry in a few seconds.",
		retryable: true,
		recovery: "retry",
		...overrides,
	},
})

const clientLayer = (respond: (request: HttpClientRequest.HttpClientRequest) => Response) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)))),
	)
describe("MapleApi errors", () => {
	it.effect("preserves the complete semantic error body", () => {
		const http = clientLayer(
			() =>
				new Response(JSON.stringify(errorEnvelope({ retryable: false })), {
					status: 404,
					headers: { "content-type": "application/json" },
				}),
		)
		return Effect.gen(function* () {
			const api = yield* MapleApi
			const error = yield* Effect.flip(api.get("/v2/api_keys/key_missing"))
			expect(isMapleApiResponseError(error)).toBe(true)
			if (!isMapleApiResponseError(error)) return
			expect(error.status).toBe(404)
			expect(error._tag).toBe("@maple/http/errors/ApiKeyNotFoundError")
			expect(error.error).toEqual(errorEnvelope({ retryable: false }).error)
		}).pipe(
			Effect.provide(MapleApiFromHttpClient().pipe(Layer.provide(environment), Layer.provide(http))),
		)
	})

	it.effect("waits until a future retry_at before retrying", () => {
		let attempts = 0
		const http = clientLayer(() => {
			attempts += 1
			return attempts === 1
				? new Response(
						JSON.stringify(retryableErrorEnvelope({ retry_at: "1970-01-01T00:00:05.000Z" })),
						{ status: 503 },
					)
				: new Response(JSON.stringify({ ok: true }), { status: 200 })
		})
		return Effect.gen(function* () {
			const api = yield* MapleApi
			const fiber = yield* Effect.forkChild(api.get("/v2/api_keys/key_retry"))
			yield* TestClock.adjust(Duration.zero)
			expect(attempts).toBe(1)
			yield* TestClock.adjust(Duration.seconds(4))
			expect(attempts).toBe(1)
			yield* TestClock.adjust(Duration.seconds(1))
			expect(yield* Fiber.join(fiber)).toEqual({ ok: true })
			expect(attempts).toBe(2)
		}).pipe(
			Effect.provide(MapleApiFromHttpClient().pipe(Layer.provide(environment), Layer.provide(http))),
		)
	})
})

describe("MapleApi writes", () => {
	const attemptsOf = (status: number, type: MaplePublicErrorType) => {
		const { error } = retryableErrorEnvelope({ retry_after_seconds: 1 })
		const envelope = { error: { ...error, type } }
		let attempts = 0
		const http = clientLayer(() => {
			attempts += 1
			return attempts === 1
				? new Response(JSON.stringify(envelope), { status })
				: new Response(JSON.stringify({ ok: true }), { status: 200 })
		})
		return Effect.gen(function* () {
			const api = yield* MapleApi
			const fiber = yield* Effect.forkChild(Effect.exit(api.post("/v2/dashboards", { name: "d" })))
			yield* TestClock.adjust(Duration.seconds(1))
			yield* Fiber.join(fiber)
			return attempts
		}).pipe(
			Effect.provide(MapleApiFromHttpClient().pipe(Layer.provide(environment), Layer.provide(http))),
		)
	}

	it.effect("sends a rate limited write again, but not one a 5xx may have applied", () =>
		Effect.gen(function* () {
			expect(yield* attemptsOf(429, "rate_limit_error")).toBe(2)
			expect(yield* attemptsOf(503, "api_error")).toBe(1)
		}),
	)
})

describe("MapleApi uploads", () => {
	const unavailable = () =>
		new Response(JSON.stringify(retryableErrorEnvelope({ retry_after_seconds: 1 })), { status: 503 })
	const stored = () => new Response(JSON.stringify({ id: "smap_1" }), { status: 200 })

	/** Uploads once against `answer`, which is given the 1-based try; returns the tries and the exit. */
	const upload = (
		answer: (attempt: number) => Effect.Effect<Response, HttpClientError.HttpClientError>,
	) => {
		const bodies: Array<unknown> = []
		const http = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make((request) => {
				bodies.push(request.body)
				return Effect.map(answer(bodies.length), (response) =>
					HttpClientResponse.fromWeb(request, response),
				)
			}),
		)
		return Effect.gen(function* () {
			const api = yield* MapleApi
			const fiber = yield* Effect.forkChild(
				Effect.exit(api.upload("/v2/source_maps", new Uint8Array([1, 2]), "application/json")),
			)
			yield* TestClock.adjust(Duration.minutes(1))
			return { bodies, exit: yield* Fiber.join(fiber) }
		}).pipe(
			Effect.provide(MapleApiFromHttpClient().pipe(Layer.provide(environment), Layer.provide(http))),
		)
	}

	it.effect("sends the same bytes again after a retryable 503", () =>
		Effect.gen(function* () {
			const { bodies, exit } = yield* upload((n) => Effect.sync(n === 1 ? unavailable : stored))
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(bodies).toHaveLength(2)
			expect(bodies[1]).toEqual(bodies[0])
		}),
	)

	it.effect("sends again after a lost connection or a gateway page", () =>
		Effect.gen(function* () {
			const lost = yield* upload((n) =>
				n === 1
					? Effect.fail(
							new HttpClientError.HttpClientError({
								reason: new HttpClientError.TransportError({
									request: HttpClientRequest.post("https://maple.test"),
								}),
							}),
						)
					: Effect.sync(stored),
			)
			expect([lost.bodies.length, Exit.isSuccess(lost.exit)]).toEqual([2, true])
			const gateway = yield* upload((n) =>
				Effect.sync(n === 1 ? () => new Response("<html>", { status: 502 }) : stored),
			)
			expect([gateway.bodies.length, Exit.isSuccess(gateway.exit)]).toEqual([2, true])
		}),
	)

	it.effect("stops after six more tries, and at once on a refusal", () =>
		Effect.gen(function* () {
			const down = yield* upload(() => Effect.sync(unavailable))
			expect([down.bodies.length, Exit.isFailure(down.exit)]).toEqual([7, true])
			const refused = yield* upload(() =>
				Effect.sync(
					() => new Response(JSON.stringify(errorEnvelope({ retryable: false })), { status: 404 }),
				),
			)
			expect([refused.bodies.length, Exit.isFailure(refused.exit)]).toEqual([1, true])
		}),
	)
})

describe("listAll", () => {
	const pagedApi = (pages: Record<string, unknown>, requested: Array<string>): MapleApiContract => {
		const unused = () => Effect.undefined
		return {
			get: (path) => {
				requested.push(path)
				return Effect.succeed(pages[path])
			},
			post: unused,
			patch: unused,
			put: unused,
			delete: unused,
			upload: unused,
		}
	}

	it.effect("follows next_cursor in order and stops when has_more is false", () =>
		Effect.gen(function* () {
			const requested: Array<string> = []
			const api = pagedApi(
				{
					"/api/v2/dashboards?limit=100": { data: [1, 2], has_more: true, next_cursor: "c 1" },
					"/api/v2/dashboards?limit=100&cursor=c%201": {
						data: [3],
						has_more: true,
						next_cursor: "c2",
					},
					"/api/v2/dashboards?limit=100&cursor=c2": {
						data: [4],
						has_more: false,
						next_cursor: null,
					},
				},
				requested,
			)
			const items = yield* listAll(api, "/api/v2/dashboards")
			expect(items).toEqual([1, 2, 3, 4])
			expect(requested).toEqual([
				"/api/v2/dashboards?limit=100",
				"/api/v2/dashboards?limit=100&cursor=c%201",
				"/api/v2/dashboards?limit=100&cursor=c2",
			])
		}),
	)
})
