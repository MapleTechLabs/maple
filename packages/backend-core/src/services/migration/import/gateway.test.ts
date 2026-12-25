import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Ref } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { sendToGateway } from "./gateway"
import type { GatewayRequest } from "./otlp"

const request: GatewayRequest = { path: "/v1/logs", contentType: "application/json", body: "{}", records: 10 }
const gateway = { baseUrl: "https://ingest.test", ingestKey: "maple_sk_test" }

const answerTo = (status: number, body = "", headers: Readonly<Record<string, string>> = {}) =>
	sendToGateway(
		HttpClient.make((sent) =>
			Effect.succeed(HttpClientResponse.fromWeb(sent, new Response(body, { status, headers }))),
		),
		gateway,
		request,
	)

describe("sendToGateway", () => {
	it.effect("reads how many records were refused", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* answerTo(200, "{}"), { _tag: "Taken", refused: 0 })
			assert.deepStrictEqual(yield* answerTo(200, ""), { _tag: "Taken", refused: 0 })
			assert.deepStrictEqual(
				yield* answerTo(200, '{"partialSuccess":{"rejectedLogRecords":"3","errorMessage":"x"}}'),
				{ _tag: "Taken", refused: 3 },
			)
			assert.deepStrictEqual(yield* answerTo(202, '{"accepted":8}'), { _tag: "Taken", refused: 2 })
		}),
	)

	it.effect("tells a limit, a busy gateway, an outage and a refusal apart", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* answerTo(402), { _tag: "OverLimit" })
			assert.deepStrictEqual(yield* answerTo(429), { _tag: "Busy", waitMs: 30_000 })
			assert.deepStrictEqual(yield* answerTo(429, "", { "retry-after": "5" }), {
				_tag: "Busy",
				waitMs: 5000,
			})
			assert.deepInclude(yield* answerTo(503), { _tag: "Failed", isRefusal: false })
			assert.deepInclude(yield* answerTo(400), { _tag: "Failed", isRefusal: true })
			assert.deepInclude(yield* answerTo(413), { _tag: "Failed", isRefusal: true })
			// Not about the data: the same request may be taken later.
			assert.deepInclude(yield* answerTo(401), { _tag: "Failed", isRefusal: false })
		}),
	)

	it.effect("compresses OTLP and leaves event rows as they are", () =>
		Effect.gen(function* () {
			const encodingOf = (sent: GatewayRequest) =>
				Effect.gen(function* () {
					const seen = yield* Ref.make<string | undefined>("not sent")
					const client = HttpClient.make((http) =>
						Effect.as(
							Ref.set(seen, http.headers["content-encoding"]),
							HttpClientResponse.fromWeb(http, new Response("{}")),
						),
					)
					yield* sendToGateway(client, gateway, sent)
					return yield* Ref.get(seen)
				})
			assert.strictEqual(yield* encodingOf(request), "gzip")
			assert.isUndefined(
				yield* encodingOf({ ...request, path: "/v1/events", contentType: "application/x-ndjson" }),
			)
		}),
	)

	it.effect("gives up on a gateway that does not answer", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				sendToGateway(
					HttpClient.make(() => Effect.never),
					gateway,
					request,
				),
			)
			// Compressing the body is real time.
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
			yield* TestClock.adjust("61 seconds")
			assert.deepInclude(yield* Fiber.join(fiber), { _tag: "Failed", isRefusal: false })
		}),
	)

	it.effect("counts data as taken when the gateway accepts it and its answer never ends", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				sendToGateway(
					HttpClient.make((sent) =>
						Effect.succeed(HttpClientResponse.fromWeb(sent, new Response(new ReadableStream()))),
					),
					gateway,
					request,
				),
			)
			yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
			yield* TestClock.adjust("61 seconds")
			assert.deepStrictEqual(yield* Fiber.join(fiber), { _tag: "Taken", refused: 0 })
		}),
	)
})
