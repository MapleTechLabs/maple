import { gunzipSync } from "node:zlib"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Redacted, Array as Arr } from "effect"

import { FetchHttpClient } from "effect/http"
import { OtlpIngest } from "./OtlpIngest"
import { ScraperEnv, type ScraperEnvConfig } from "./Env"
import { endedSpansNamed, makeCapturingTracer } from "./testing/capturing-tracer"
import type { OtlpExportRequest } from "@maple/prometheus-otlp"

const testEnv: ScraperEnvConfig = {
	MAPLE_API_URL: "http://api.test",
	SD_INTERNAL_TOKEN: Redacted.make("internal-token"),
	MAPLE_INGEST_URL: "http://ingest.test",
	SCRAPER_CONCURRENCY: 10,
	SCRAPER_RECONCILE_INTERVAL_SECONDS: 60,
	SCRAPER_OTLP_MAX_DATA_POINTS: 10_000,
	SCRAPER_OTLP_MAX_BODY_BYTES: 4 * 1024 * 1024,
	UPTIME_CONCURRENCY: 20,
	UPTIME_ORG_CONCURRENCY: 4,
	PORT: 0,
}

const TestLayer = OtlpIngest.layer.pipe(
	Layer.provide(Layer.mergeAll(FetchHttpClient.layer, Layer.succeed(ScraperEnv, testEnv))),
)

const SAMPLE_REQUEST: OtlpExportRequest = {
	resourceMetrics: [
		{
			resource: { attributes: [{ key: "service.name", value: { stringValue: "node" } }] },
			scopeMetrics: [
				{
					scope: { name: "maple-prometheus-scraper" },
					metrics: [
						{
							name: "up",
							description: "",
							unit: "",
							gauge: {
								dataPoints: [
									{
										attributes: [],
										startTimeUnixNano: "0",
										timeUnixNano: "1750000000000000000",
										asDouble: 1,
									},
								],
							},
						},
					],
				},
			],
		},
	],
}

interface RecordedRequest {
	url: string
	method: string
	headers: Record<string, string>
	/** Decompressed. */
	body: string | null
	wireBytes: number
}

const stubFetch = (
	recorded: Array<RecordedRequest>,
	respond: () => Response | Promise<Response>,
): typeof globalThis.fetch =>
	(async (input: string | URL | Request, init?: RequestInit) => {
		const headers: Record<string, string> = {}
		new Headers(init?.headers).forEach((value, key) => {
			headers[key] = value
		})
		recorded.push({
			url: input instanceof Request ? input.url : input.toString(),
			method: init?.method ?? "GET",
			headers,
			body:
				typeof init?.body === "string"
					? init.body
					: init?.body instanceof Uint8Array
						? new TextDecoder().decode(
								headers["content-encoding"] === "gzip" ? gunzipSync(init.body) : init.body,
							)
						: null,
			wireBytes: init?.body instanceof Uint8Array ? init.body.byteLength : 0,
		})
		return respond()
	}) as typeof globalThis.fetch

describe("OtlpIngest", () => {
	it.effect("posts OTLP JSON to the gateway with the org's ingest key", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const recorded: Array<RecordedRequest> = []
				const otlp = yield* OtlpIngest
				yield* otlp.send("maple_pk_test_key", SAMPLE_REQUEST).pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch(recorded, () => Response.json({ partialSuccess: {} })),
					),
				)

				assert.strictEqual(recorded[0]?.url, "http://ingest.test/v1/metrics")
				assert.strictEqual(recorded[0]?.method, "POST")
				assert.strictEqual(recorded[0]?.headers.authorization, "Bearer maple_pk_test_key")
				assert.strictEqual(recorded[0]?.headers["content-type"], "application/json")
				assert.strictEqual(recorded[0]?.headers["content-encoding"], "gzip")
				assert.deepStrictEqual(JSON.parse(recorded[0]?.body ?? "{}"), SAMPLE_REQUEST)
			}).pipe(Effect.provide(TestLayer))

			// surfaces a billing-limit rejection (402) as a typed error
			yield* Effect.gen(function* () {
				const otlp = yield* OtlpIngest
				const error = yield* otlp.send("maple_pk_test_key", SAMPLE_REQUEST).pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch([], () => new Response("metrics limit reached", { status: 402 })),
					),
					Effect.flip,
				)
				assert.strictEqual(error.reason, "delivery_blocked")
				assert.strictEqual(error.statusCode, 402)
				assert.include(error.message, "billing limit")
			}).pipe(Effect.provide(TestLayer))

			// Any other rejection loses the export (bad key, oversized body), so it is a
			// real failure: it errors the span and holds cadence.
			// fails and errors its span on any other non-2xx response
			yield* Effect.gen(function* () {
				const tracer = makeCapturingTracer()
				const otlp = yield* OtlpIngest
				const error = yield* otlp.send("maple_pk_test_key", SAMPLE_REQUEST).pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch([], () => new Response("nope", { status: 401 })),
					),
					Effect.provide(tracer.layer),
					Effect.flip,
				)
				assert.strictEqual(error.reason, "scrape_failed")
				assert.strictEqual(error.statusCode, 401)
				const [span] = endedSpansNamed(tracer.ended, "OtlpIngest.send")
				assert.isDefined(span)
				assert.isTrue(Exit.isFailure(span.exit))
				assert.strictEqual(span.attributes.get("http.response.status_code"), 401)
			}).pipe(Effect.provide(TestLayer))

			// A billing block is the expected, caller-side outcome for an org over its
			// limit: the typed error still reaches the caller, but the span stays Ok.
			// annotates rather than errors its span on a billing rejection (402)
			yield* Effect.gen(function* () {
				const tracer = makeCapturingTracer()
				const otlp = yield* OtlpIngest
				yield* otlp.send("maple_pk_test_key", SAMPLE_REQUEST).pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch([], () => new Response("metrics limit reached", { status: 402 })),
					),
					Effect.provide(tracer.layer),
					Effect.flip,
				)

				const spans = endedSpansNamed(tracer.ended, "OtlpIngest.send")
				assert.lengthOf(spans, 1)
				assert.isTrue(Exit.isSuccess(Arr.getUnsafe(spans, 0).exit))
				assert.strictEqual(Arr.getUnsafe(spans, 0).attributes.get("error.type"), "delivery_blocked")
				assert.strictEqual(Arr.getUnsafe(spans, 0).attributes.get("http.response.status_code"), 402)
			}).pipe(Effect.provide(TestLayer))
		}),
	)

	describe("chunked delivery", () => {
		/** Budget of 2 data points per POST, so a 5-point export needs 3 requests. */
		const ChunkedLayer = OtlpIngest.layer.pipe(
			Layer.provide(
				Layer.mergeAll(
					FetchHttpClient.layer,
					Layer.succeed(ScraperEnv, { ...testEnv, SCRAPER_OTLP_MAX_DATA_POINTS: 2 }),
				),
			),
		)

		const LARGE_REQUEST: OtlpExportRequest = {
			resourceMetrics: [
				{
					resource: { attributes: [{ key: "service.name", value: { stringValue: "scylla" } }] },
					scopeMetrics: [
						{
							scope: { name: "maple-prometheus-scraper" },
							metrics: [
								{
									name: "scylla_reactor_utilization",
									description: "",
									unit: "",
									gauge: {
										dataPoints: Array.from({ length: 5 }, (_, index) => ({
											attributes: [
												{ key: "shard", value: { stringValue: String(index) } },
											],
											startTimeUnixNano: "0",
											timeUnixNano: "1750000000000000000",
											asDouble: index,
										})),
									},
								},
							],
						},
					],
				},
			],
		}

		const pointsIn = (body: string | null) => {
			// Annotated rather than asserted: `JSON.parse` is `any`, and the body is
			// the request this test just handed to the client.
			const parsed: OtlpExportRequest = JSON.parse(body ?? '{"resourceMetrics":[]}')
			return Arr.flatMap(parsed.resourceMetrics, (resourceMetrics) =>
				Arr.flatMap(resourceMetrics.scopeMetrics, (scopeMetrics) =>
					Arr.flatMap(scopeMetrics.metrics, (metric) => metric.gauge?.dataPoints ?? []),
				),
			)
		}

		// The 413 that took the customer's ScyllaDB board blind: the gateway
		// rejects an oversized body whole, so one export must become several
		// POSTs rather than one all-or-nothing request.
		it.effect("splits a large export across several POSTs without losing data points", () =>
			Effect.gen(function* () {
				const recorded: Array<RecordedRequest> = []
				const otlp = yield* OtlpIngest
				yield* otlp.send("maple_pk_test_key", LARGE_REQUEST).pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch(recorded, () => Response.json({ partialSuccess: {} })),
					),
				)

				assert.lengthOf(recorded, 3)
				assert.deepStrictEqual(
					Arr.map(recorded, (request) => pointsIn(request.body).length),
					[2, 2, 1],
				)
				assert.deepStrictEqual(
					Arr.flatMap(recorded, (request) =>
						Arr.map(pointsIn(request.body), (point) => point.asDouble),
					),
					[0, 1, 2, 3, 4],
				)
				for (const request of recorded) {
					assert.strictEqual(request.headers.authorization, "Bearer maple_pk_test_key")
				}
			}).pipe(Effect.provide(ChunkedLayer)),
		)

		it.effect("fails an export whose points the gateway left out, after sending every chunk once", () =>
			Effect.gen(function* () {
				const tracer = makeCapturingTracer()
				const recorded: Array<RecordedRequest> = []
				const otlp = yield* OtlpIngest
				const error = yield* otlp.send("maple_pk_test_key", LARGE_REQUEST).pipe(
					Effect.provideService(
						FetchHttpClient.Fetch,
						stubFetch(recorded, () =>
							// OTLP/JSON writes an int64 as a string, and a number is as valid.
							recorded.length === 3
								? Response.json({ partialSuccess: {} })
								: Response.json({
										partialSuccess: {
											rejectedDataPoints: recorded.length === 1 ? "1" : 2,
											errorMessage: "could not be decoded",
										},
									}),
						),
					),
					Effect.provide(tracer.layer),
					Effect.flip,
				)

				assert.strictEqual(error.reason, "scrape_failed")
				assert.include(error.message, "3 of 5 data points")
				assert.include(error.message, "could not be decoded")
				assert.lengthOf(recorded, 3)
				const [span] = endedSpansNamed(tracer.ended, "OtlpIngest.send")
				assert.isDefined(span)
				assert.isTrue(Exit.isFailure(span.exit))
				assert.strictEqual(span.attributes.get("maple.otlp.rejected_points"), 3)
				assert.strictEqual(span.attributes.get("maple.otlp.chunks_delivered"), 3)
			}).pipe(Effect.provide(ChunkedLayer)),
		)

		it.effect("takes an accepted export whose response body says nothing as delivered", () =>
			Effect.forEach(["", "ok", "{}", '{"partialSuccess":{"errorMessage":"a warning"}}'], (body) =>
				Effect.gen(function* () {
					const recorded: Array<RecordedRequest> = []
					const otlp = yield* OtlpIngest
					yield* otlp.send("maple_pk_test_key", SAMPLE_REQUEST).pipe(
						Effect.provideService(
							FetchHttpClient.Fetch,
							stubFetch(recorded, () => new Response(body)),
						),
					)
					assert.lengthOf(recorded, 1)
				}),
			).pipe(Effect.provide(TestLayer)),
		)
	})
})
