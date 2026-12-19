import { assert, describe, it } from "@effect/vitest"
import { Number as Num, Array as Arr, Effect, String as Str, Tracer } from "effect"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { PRODUCT_EVENT_NAME_KEY } from "@maple/domain/tinybird/product-event-attributes"
import { makeProductEvents } from "./ProductEventsService"
import { at } from "../../testing/indexed"

interface Captured {
	readonly url: string
	readonly method: string
	readonly headers: Record<string, string>
	readonly body: string
}

/** An HttpClient that records the request and answers with the given statuses in order. */
const stubClient = (statuses: ReadonlyArray<number>) => {
	const captured: Array<Captured> = []
	let call = 0
	const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
		Effect.gen(function* () {
			const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
			captured.push({ url: request.url, method: request.method, headers: { ...request.headers }, body })
			const status = statuses[Num.ReducerMin.combine(call, statuses.length - 1)] ?? 200
			call += 1
			return HttpClientResponse.fromWeb(request, new Response(null, { status }))
		}),
	)
	return { client, captured }
}

const NOW = Date.UTC(2026, 7, 17, 12, 0, 0)

describe("ProductEventsService", () => {
	it.effect("POSTs one NDJSON line with the bearer ingest key", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([200])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test/",
				ingestKey: "maple_sk_test",
			})
			assert.isTrue(events.enabled)
			yield* events.track({
				name: "signup_completed",
				userId: "user_abc",
				attributes: { email_domain: "example.com" },
				timestamp: NOW,
			})
			assert.strictEqual(captured.length, 1)
			const request = at(captured, 0)
			assert.strictEqual(request.method, "POST")
			assert.strictEqual(request.url, "https://ingest.example.test/v1/events")
			assert.strictEqual(request.headers.authorization, "Bearer maple_sk_test")
			assert.match(request.headers["content-type"] ?? "", /application\/x-ndjson/)
			assert.isTrue(Str.endsWith("\n")(request.body))
			const lines = Str.split("\n")(Str.trimEnd(request.body))
			assert.strictEqual(lines.length, 1)
			assert.deepStrictEqual(JSON.parse(lines[0]), {
				name: "signup_completed",
				timestamp: "2026-08-17T12:00:00.000Z",
				source: "server",
				service_name: "maple-api",
				user_id: "user_abc",
				attributes: { email_domain: "example.com" },
			})
		}),
	)

	it.effect("does not mark its own span as a trace-derived product event", () =>
		Effect.gen(function* () {
			const spans: Array<Tracer.NativeSpan> = []
			const tracer = Tracer.make({
				span(options) {
					const span = new Tracer.NativeSpan(options)
					spans.push(span)
					return span
				},
			})
			const { client } = stubClient([200])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: "maple_sk_test",
			})
			yield* events.track({ name: "plan_started", groupId: "org_1" }).pipe(Effect.withTracer(tracer))
			const trackSpan = Arr.findFirst(spans, (span) => span.name === "ProductEvents.track")
			assert.isTrue(trackSpan._tag === "Some")
			assert.isFalse(Arr.some(spans, (span) => span.attributes.has(PRODUCT_EVENT_NAME_KEY)))
		}),
	)

	it.effect("does not retry a 4xx", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([400])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: "k",
			})
			yield* events.track({ name: "plan_started", groupId: "org_1" })
			assert.strictEqual(captured.length, 1)
		}),
	)
})
