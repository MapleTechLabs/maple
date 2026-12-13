// Both engines must put the same OTLP on the wire for the same metrics: the
// flushable presets' encoder is checked against Effect's own `OtlpMetrics`.
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Metric, Order, Redacted, Schema, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OtlpExporter, OtlpMetrics, OtlpSerialization } from "effect/observability"
import { buildResolved, encodeOtlpJson, makeSignalState, runFlush } from "./flush-core.js"
import { makeLogBuffer } from "./flushable-logger.js"
import { makeMetricBuffer } from "./flushable-metrics.js"
import { makeSpanBuffer } from "./flushable-tracer.js"

const MetricsBody = Schema.fromJsonString(
	Schema.Struct({
		resourceMetrics: Schema.Array(
			Schema.Struct({
				scopeMetrics: Schema.Array(
					Schema.Struct({ metrics: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
				),
			}),
		),
	}),
)
const decodeMetrics = Schema.decodeUnknownSync(MetricsBody)

/** The metrics of one body, timestamps removed, in name order. */
const metricsOf = (json: string) =>
	Arr.sort(
		Arr.flatMap(
			decodeMetrics(Str.replace(/,"(?:startTimeUnixNano|timeUnixNano)":"\d+"/g, "")(json))
				.resourceMetrics,
			(resource) => Arr.flatMap(resource.scopeMetrics, (scope) => scope.metrics),
		),
		Order.mapInput(Str.Order, (metric: Readonly<Record<string, unknown>>) => String(metric["name"])),
	)

const record = Effect.gen(function* () {
	yield* Metric.update(Metric.counter("requests", { description: "Requests" }), 3)
	yield* Metric.update(Metric.counter("big.requests", { bigint: true }), 9_007_199_254_740_993n)
	yield* Metric.update(Metric.counter("by.route", { attributes: { route: "/a" } }), 1)
	yield* Metric.update(Metric.counter("by.route", { attributes: { route: "/b" } }), 2)
	yield* Metric.update(Metric.gauge("heap", { attributes: { unit: "bytes" } }), 512)
	yield* Metric.update(Metric.frequency("status"), "ok")
	yield* Metric.update(Metric.frequency("status"), "ok")
	yield* Metric.update(
		Metric.histogram("latency", {
			boundaries: Metric.linearBoundaries({ start: 0, width: 10, count: 3 }),
			attributes: { time_unit: "milliseconds" },
		}),
		15,
	)
	yield* Metric.update(
		Metric.summary("size", { maxAge: "1 minute", maxSize: 10, quantiles: [0.5, 0.9] }),
		4,
	)
})

const effectBody = (metrics: ReturnType<typeof makeMetricBuffer>) =>
	Effect.gen(function* () {
		const bodies: Array<string> = []
		const client = HttpClient.make((request) => {
			const body = request.body
			if (body._tag === "Uint8Array") bodies.push(new TextDecoder().decode(body.body))
			return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })))
		})
		yield* Effect.scoped(
			Effect.gen(function* () {
				yield* OtlpMetrics.make({
					url: "https://collector.test/v1/metrics",
					resource: { serviceName: "test" },
					exportInterval: "1 hour",
				})
				const flusher = yield* OtlpExporter.Flusher
				yield* flusher.flush
			}).pipe(
				Effect.provide([
					metrics.layer,
					OtlpExporter.layerFlusher,
					OtlpSerialization.layerJson,
					Layer.succeed(HttpClient.HttpClient, client),
				]),
			),
		)
		return Arr.getUnsafe(bodies, 0)
	})

const flushableBody = (metrics: ReturnType<typeof makeMetricBuffer>) => {
	let json = ""
	return Effect.promise(() =>
		runFlush({
			resolved: buildResolved(
				{
					endpoint: "https://collector.test",
					ingestKey: Redacted.make("test-key"),
					resource: { serviceName: "test", serviceVersion: undefined, attributes: {} },
				},
				{ userAgent: "test", keyless: "disable-at-maple-ingest" },
			),
			spans: makeSpanBuffer(),
			logs: makeLogBuffer(),
			metrics,
			tracesState: makeSignalState(),
			logsState: makeSignalState(),
			metricsState: makeSignalState(),
			transport: {
				post: async (url, _headers, body) => {
					if (Str.endsWith("/v1/metrics")(url)) json = JSON.stringify(body)
				},
			},
			logPrefix: "[test]",
		}),
	).pipe(Effect.map(() => json))
}

describe("flushable metrics encoding", () => {
	it.live("matches Effect's OtlpMetrics for every metric type", () =>
		Effect.gen(function* () {
			const metrics = makeMetricBuffer()
			yield* record.pipe(Effect.provide(metrics.layer))
			const expected = metricsOf(yield* effectBody(metrics))
			const actual = metricsOf(yield* flushableBody(metrics))
			assert.deepStrictEqual(actual, expected)
		}),
	)

	it.live("sends a start time before the export time", () =>
		Effect.gen(function* () {
			const metrics = makeMetricBuffer()
			yield* Metric.update(Metric.counter("requests"), 1).pipe(Effect.provide(metrics.layer))
			const json = yield* flushableBody(metrics)
			const point = /"startTimeUnixNano":"(\d+)","timeUnixNano":"(\d+)"/.exec(json)
			assert.isNotNull(point)
			assert.isTrue(BigInt(point?.[1] ?? "0") <= BigInt(point?.[2] ?? "0"))
			assert.strictEqual(point?.[1], metrics.startTimeUnixNano)
		}),
	)

	it("writes non-finite numbers as OTLP/JSON strings, not null", () => {
		assert.strictEqual(
			encodeOtlpJson({ sum: Number.NaN, min: Number.POSITIVE_INFINITY, max: 1 }),
			'{"sum":"NaN","min":"Infinity","max":1}',
		)
	})
})
