import { assert, describe, it } from "@effect/vitest"
import { Number as Num, Array as Arr, Effect, Record as Rec, String as Str, Tracer } from "effect"
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http"
import { PRODUCT_EVENT_NAME_KEY } from "@maple/domain/tinybird/product-event-attributes"
import { makeProductEvents, toProductEventLine } from "./ProductEventsService"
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
	it("projects an event onto the /v1/events wire line", () => {
		const line = toProductEventLine(
			{
				name: "plan_started",
				userId: "user_1",
				groupId: "org_1",
				attributes: { plan_id: "startup", "": "dropped", empty: "" },
			},
			NOW,
		)
		assert.deepStrictEqual(line, {
			name: "plan_started",
			timestamp: "2026-08-17T12:00:00.000Z",
			source: "server",
			service_name: "maple-api",
			user_id: "user_1",
			group_id: "org_1",
			attributes: { plan_id: "startup" },
		})
	})

	it("sends account properties as group_set_once, and only with an account to write them on", () => {
		const event = {
			name: "member_joined",
			userId: "user_1",
			groupSetOnce: { signup_email_class: "work", empty: "" },
		} as const
		assert.deepStrictEqual(toProductEventLine({ ...event, groupId: "org_1" }, NOW), {
			name: "member_joined",
			timestamp: "2026-08-17T12:00:00.000Z",
			source: "server",
			service_name: "maple-api",
			user_id: "user_1",
			group_id: "org_1",
			group_set_once: { signup_email_class: "work" },
		})
		assert.isUndefined(toProductEventLine(event, NOW).group_set_once)
		assert.isUndefined(toProductEventLine({ ...event, groupId: "" }, NOW).group_set_once)
	})

	it("caps attributes at 32 keys and 1024-char values, and omits empty ids", () => {
		const attributes: Record<string, string> = {}
		for (let i = 0; i < 40; i++) attributes[`k${i}`] = Str.repeat(2000)("x")
		const line = toProductEventLine({ name: "signup_completed", userId: "", attributes }, NOW)
		assert.isUndefined(line.user_id)
		assert.isUndefined(line.group_id)
		assert.strictEqual(Rec.keys(line.attributes ?? {}).length, 32)
		assert.strictEqual(line.attributes?.k0?.length, 1024)
	})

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

	// A span carrying `maple.product_event.name` is itself projected into
	// `product_events` as a `Source='trace'` row, so the span that posts an event
	// must not carry it, or every server event lands twice.
	it.effect("stamps the deployment environment and the emitting Worker on every event", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([200])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: "maple_sk_test",
				environment: "preview",
				serviceName: "maple-alerting",
			})
			yield* events.track({
				name: "first_data_received",
				groupId: "org_1",
				attributes: { signals: "logs" },
			})
			const line = JSON.parse(captured[0]?.body ?? "{}")
			assert.strictEqual(line.service_name, "maple-alerting")
			assert.deepStrictEqual(line.attributes, { signals: "logs", environment: "preview" })
		}),
	)

	it.effect("sends a batch as one request, one line per event, and nothing for an empty batch", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([200])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: "maple_sk_test",
			})
			yield* events.trackAll([])
			yield* events.trackAll([
				{ name: "feature_used", groupId: "org_1", attributes: { feature: "slo" } },
				{ name: "feature_used", groupId: "org_1", attributes: { feature: "dashboard" } },
			])
			assert.strictEqual(captured.length, 1)
			const lines = Str.split("\n")(Str.trimEnd(captured[0]?.body ?? ""))
			assert.deepStrictEqual(
				Arr.map(lines, (line) => JSON.parse(line).attributes.feature),
				["slo", "dashboard"],
			)
		}),
	)

	it.effect("keeps the environment when a caller fills every attribute slot or sets its own", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([200])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: "maple_sk_test",
				environment: "production",
			})
			const filler = Rec.fromEntries(Arr.makeBy(32, (i): [string, string] => [`k${i}`, "v"]))
			yield* events.track({
				name: "feature_used",
				groupId: "org_1",
				attributes: { environment: "spoofed", ...filler },
			})
			const sent = JSON.parse(captured[0]?.body ?? "{}").attributes
			assert.strictEqual(sent.environment, "production")
			assert.strictEqual(Rec.keys(sent).length, 32)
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

	it.effect("retries once on 5xx and never fails the caller", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([503, 503, 503])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: "k",
			})
			yield* events.track({ name: "plan_started", groupId: "org_1" })
			assert.strictEqual(captured.length, 2)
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

	it.effect("is a no-op without an ingest key", () =>
		Effect.gen(function* () {
			const { client, captured } = stubClient([200])
			const events = makeProductEvents({
				httpClient: client,
				endpoint: "https://ingest.example.test",
				ingestKey: undefined,
			})
			assert.isFalse(events.enabled)
			yield* events.track({ name: "plan_started", groupId: "org_1" })
			assert.strictEqual(captured.length, 0)
		}),
	)
})
