import { ok } from "node:assert"
import { describe, expect, it } from "vitest"
import insertMappings from "../schema/local-inserts.json"
import {
	anyValueString,
	bytesHex,
	encodeLogs,
	encodeMetrics,
	encodeTraces,
	formatTimestampNano,
	OtlpFieldError,
	spanIdHex,
	statusCode,
	traceIdHex,
} from "./encode"
import { decodeMetricsRequest, decodeTraceRequest, encodeMetricsRequest, encodeTraceRequest } from "./proto"
import { Option, Result, Array as Arr, Record as Rec, String as Str } from "effect"

// Field-name set per datasource, parsed from the generated inputSchema string.
// "start_time DateTime64(9), trace_id String, …" → { start_time, trace_id, … }
const schemaFields = (datasource: string): Set<string> => {
	const ds = (insertMappings as { datasources: Record<string, { inputSchema: string }> }).datasources[
		datasource
	]
	ok(ds !== undefined)
	const fields = new Set<string>()
	// Split top-level commas only (types like Map(K, V) / Array(…) contain commas).
	let depth = 0
	let token = ""
	for (const ch of ds.inputSchema) {
		if (ch === "(") depth++
		else if (ch === ")") depth--
		if (ch === "," && depth === 0) {
			fields.add(Str.split(/\s+/)(Str.trim(token))[0])
			token = ""
		} else token += ch
	}
	if (Str.trim(token)) fields.add(Str.split(/\s+/)(Str.trim(token))[0])
	return fields
}

const hex = "0af7651916cd43dd8448eb211c80319c"
const b64 = (h: string): string => Buffer.from(h, "hex").toString("base64")
// Captured from an OpenTelemetry Java agent OTLP/HTTP `POST /v1/traces`
// request. `protobufjs` 7.6.x throws `index out of range` on this payload,
// while newer releases decode it successfully.
const javaAgentTracePayloadB64 =
	"CvULCqUICiUKG2RlcGxveW1lbnQuZW52aXJvbm1lbnQubmFtZRIGCgR0ZXN0ChYKCWhvc3QuYXJjaBIJCgdhYXJjaDY0CisKCWhvc3QubmFtZRIeChx6aGFvamlydWlkZU1hY0Jvb2stQWlyLmxvY2FsCiMKDm9zLmRlc2NyaXB0aW9uEhEKD01hYyBPUyBYIDI2LjQuMQoTCgdvcy50eXBlEggKBmRhcndpbgoWCgpvcy52ZXJzaW9uEggKBjI2LjQuMQqgAQoUcHJvY2Vzcy5jb21tYW5kX2FyZ3MShwEqhAEKVQpTL1VzZXJzL3poYW9qaXJ1aS9MaWJyYXJ5L0phdmEvSmF2YVZpcnR1YWxNYWNoaW5lcy9vcGVuamRrLTIzL0NvbnRlbnRzL0hvbWUvYmluL2phdmEKKwopL3RtcC9tYXBsZS1qYXZhLWFnZW50LTdLMHcvT3RlbFJlcHJvLmphdmEKcAoXcHJvY2Vzcy5leGVjdXRhYmxlLnBhdGgSVQpTL1VzZXJzL3poYW9qaXJ1aS9MaWJyYXJ5L0phdmEvSmF2YVZpcnR1YWxNYWNoaW5lcy9vcGVuamRrLTIzL0NvbnRlbnRzL0hvbWUvYmluL2phdmEKEwoLcHJvY2Vzcy5waWQSBBjtpQIKVwobcHJvY2Vzcy5ydW50aW1lLmRlc2NyaXB0aW9uEjgKNk9yYWNsZSBDb3Jwb3JhdGlvbiBPcGVuSkRLIDY0LUJpdCBTZXJ2ZXIgVk0gMjMrMzctMjM2OQo1ChRwcm9jZXNzLnJ1bnRpbWUubmFtZRIdChtPcGVuSkRLIFJ1bnRpbWUgRW52aXJvbm1lbnQKJwoXcHJvY2Vzcy5ydW50aW1lLnZlcnNpb24SDAoKMjMrMzctMjM2OQo9ChNzZXJ2aWNlLmluc3RhbmNlLmlkEiYKJGQxZTI5NjA0LTI5ODYtNDlmZC1iNWJiLWU0ZjFhN2Q0ZjkyYwohCgxzZXJ2aWNlLm5hbWUSEQoPd2lzY2hvaWNlci11c2VyCj0KFXRlbGVtZXRyeS5kaXN0cm8ubmFtZRIkCiJvcGVudGVsZW1ldHJ5LWphdmEtaW5zdHJ1bWVudGF0aW9uCiQKGHRlbGVtZXRyeS5kaXN0cm8udmVyc2lvbhIICgYyLjI4LjEKIAoWdGVsZW1ldHJ5LnNkay5sYW5ndWFnZRIGCgRqYXZhCiUKEnRlbGVtZXRyeS5zZGsubmFtZRIPCg1vcGVudGVsZW1ldHJ5CiEKFXRlbGVtZXRyeS5zZGsudmVyc2lvbhIICgYxLjYyLjAKTwoXdmNzLnJlcG9zaXRvcnkudXJsLmZ1bGwSNAoyaHR0cHM6Ly9naXRodWIuY29tL1dpc2Nob2ljZXItWGlhbi93aXNjaG9pY2VyLXVzZXISoQMKMQohaW8ub3BlbnRlbGVtZXRyeS5qYXZhLWh0dHAtY2xpZW50EgwyLjI4LjEtYWxwaGESwgIKEGmLshO9k6DTrmM7fx2w70cSCD/XzWWx87T5KgNHRVQwAzkgsMwtvzK3GEEJ4tgtvzK3GEoVCgt0aHJlYWQubmFtZRIGCgRtYWluSi0KCHVybC5mdWxsEiEKH2h0dHA6Ly8xMjcuMC4wLjE6MTgwODEvcGluZz9pPTJKEwoLc2VydmVyLnBvcnQSBBihjQFKEwoKZXJyb3IudHlwZRIFCgM0MDRKHQoOc2VydmVyLmFkZHJlc3MSCwoJMTI3LjAuMC4xSiEKGG5ldHdvcmsucHJvdG9jb2wudmVyc2lvbhIFCgMxLjFKIAoZaHR0cC5yZXNwb25zZS5zdGF0dXNfY29kZRIDGJQDShwKE2h0dHAucmVxdWVzdC5tZXRob2QSBQoDR0VUSg8KCXRocmVhZC5pZBICGAF6AhgChQEDAQAAGidodHRwczovL29wZW50ZWxlbWV0cnkuaW8vc2NoZW1hcy8xLjM3LjAaJ2h0dHBzOi8vb3BlbnRlbGVtZXRyeS5pby9zY2hlbWFzLzEuMjQuMA=="

// Minimal ExportTraceServiceRequest encoded with the upstream OTLP schema.
// Span.flags is field 16, so its fixed32 key is the two-byte sequence 0x85 0x01.
const pythonSpanFlagsPayloadHex =
	"0a480a00124412420a1000000000000000000000000000000000120800000000000000002a0a776974682d666c6167733001390100000000000000410200000000000000850101000000"

const attr = (key: string, str: string) => ({ key, value: { stringValue: str } })

const sampleTraceReq = () => ({
	resourceSpans: [
		{
			resource: { attributes: [attr("service.name", "api"), attr("deployment.environment", "local")] },
			schemaUrl: "https://schema/resource",
			scopeSpans: [
				{
					scope: { name: "tracer", version: "1.2.3", attributes: [attr("scope.k", "v")] },
					schemaUrl: "https://schema/scope",
					spans: [
						{
							traceId: b64(hex),
							spanId: b64("b7ad6b7169203331"),
							parentSpanId: b64("0000000000000000"),
							traceState: "",
							name: "GET /users",
							kind: 2,
							startTimeUnixNano: "1700000000000000000",
							endTimeUnixNano: "1700000001500000000",
							attributes: [attr("http.method", "GET")],
							events: [
								{
									timeUnixNano: "1700000000500000000",
									name: "ev",
									attributes: [attr("a", "b")],
								},
							],
							links: [
								{
									traceId: b64(hex),
									spanId: b64("b7ad6b7169203331"),
									traceState: "",
									attributes: [attr("l", "1")],
								},
							],
							status: { code: 1, message: "" },
						},
					],
				},
			],
		},
	],
})

const sampleMetricsReq = () => {
	const common = { name: "m", description: "d", unit: "1" }
	const point = {
		attributes: [attr("k", "v")],
		startTimeUnixNano: "1700000000000000000",
		timeUnixNano: "1700000001000000000",
		exemplars: [
			{
				traceId: b64(hex),
				spanId: b64("b7ad6b7169203331"),
				timeUnixNano: "1700000000500000000",
				asDouble: 1.5,
				filteredAttributes: [attr("e", "1")],
			},
		],
		flags: 0,
	}
	return {
		resourceMetrics: [
			{
				resource: { attributes: [attr("service.name", "api")] },
				schemaUrl: "",
				scopeMetrics: [
					{
						scope: { name: "meter", version: "1" },
						schemaUrl: "",
						metrics: [
							{ ...common, gauge: { dataPoints: [{ ...point, asDouble: 3.14 }] } },
							{
								...common,
								sum: {
									dataPoints: [{ ...point, asInt: "42" }],
									aggregationTemporality: 2,
									isMonotonic: true,
								},
							},
							{
								...common,
								histogram: {
									dataPoints: [
										{
											...point,
											count: "10",
											sum: 5.5,
											bucketCounts: ["1", "2", "3"],
											explicitBounds: [1, 2],
											min: 0.1,
											max: 9.9,
										},
									],
									aggregationTemporality: 2,
								},
							},
							{
								...common,
								exponentialHistogram: {
									dataPoints: [
										{
											...point,
											count: "7",
											sum: 2.2,
											scale: 1,
											zeroCount: "0",
											positive: { offset: 0, bucketCounts: ["1", "2"] },
											negative: { offset: 0, bucketCounts: [] },
											min: 0,
											max: 1,
										},
									],
									aggregationTemporality: 1,
								},
							},
						],
					},
				],
			},
		],
	}
}

const sampleLogsReq = () => ({
	resourceLogs: [
		{
			resource: { attributes: [attr("service.name", "api")] },
			schemaUrl: "",
			scopeLogs: [
				{
					scope: { name: "logger" },
					schemaUrl: "",
					logRecords: [
						{
							timeUnixNano: "1700000000000000000",
							severityNumber: 9,
							severityText: "",
							body: { stringValue: "hello" },
							attributes: [attr("k", "v")],
							traceId: b64(hex),
							spanId: b64("b7ad6b7169203331"),
							flags: 1,
						},
					],
				},
			],
		},
	],
})

const keysOf = (batch: { ndjson: string }) => new Set(Rec.keys(JSON.parse(Str.split("\n")(batch.ndjson)[0])))

describe("encoder output matches the chDB inputSchema", () => {
	it("traces row keys == traces inputSchema", () => {
		const [batch] = encodeTraces(sampleTraceReq())
		ok(batch !== undefined)
		expect(batch.datasource).toBe("traces")
		expect(keysOf(batch)).toEqual(schemaFields("traces"))
	})

	it("keeps a log record's eventName as event.name, unless the record set that attribute", () => {
		const request = sampleLogsReq()
		const record = request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]
		ok(record !== undefined)
		const rowOf = (logRecord: Record<string, unknown>) => {
			const [batch] = encodeLogs({
				resourceLogs: [{ ...request.resourceLogs[0], scopeLogs: [{ logRecords: [logRecord] }] }],
			})
			ok(batch !== undefined)
			return JSON.parse(Str.split("\n")(batch.ndjson)[0] ?? "{}")
		}
		expect(rowOf({ ...record, eventName: "gen_ai.evaluation.result" }).log_attributes).toEqual({
			k: "v",
			"event.name": "gen_ai.evaluation.result",
		})
		expect(
			rowOf({ ...record, eventName: "from.field", attributes: [attr("event.name", "from.attribute")] })
				.log_attributes,
		).toEqual({ "event.name": "from.attribute" })
	})

	it("logs row keys == logs inputSchema", () => {
		const [batch] = encodeLogs(sampleLogsReq())
		ok(batch !== undefined)
		expect(keysOf(batch)).toEqual(schemaFields("logs"))
	})

	it("each metric type's row keys == its inputSchema", () => {
		const batches = encodeMetrics(sampleMetricsReq())
		const byDs = new Map(Arr.map(batches, (b) => [b.datasource, b]))
		for (const ds of [
			"metrics_gauge",
			"metrics_sum",
			"metrics_histogram",
			"metrics_exponential_histogram",
		]) {
			expect(byDs.has(ds), `missing datasource ${ds}`).toBe(true)
			expect(keysOf(byDs.get(ds)!), `keys for ${ds}`).toEqual(schemaFields(ds))
		}
	})
})

describe("value-level spot checks", () => {
	it("stores a log at its own time, then its observed time, then the receive time", () => {
		const request = sampleLogsReq()
		const record = request.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]
		ok(record !== undefined)
		const [event, observed, received] = [
			"1700000000000000000",
			"1700000100000000000",
			"1700000200000000000",
		]
		const times: ReadonlyArray<readonly [string, string]> = [
			[event, observed],
			["0", observed],
			["0", "0"],
			[event, "0"],
			// Past what DateTime64(9) holds: as good as missing.
			[event, "18446744073709551615"],
		]
		const [batch] = encodeLogs(
			{
				resourceLogs: [
					{
						...request.resourceLogs[0],
						scopeLogs: [
							{
								logRecords: Arr.map(times, ([timeUnixNano, observedTimeUnixNano]) => ({
									...record,
									timeUnixNano,
									observedTimeUnixNano,
									droppedAttributesCount: 7,
								})),
							},
						],
					},
				],
			},
			received,
		)
		ok(batch !== undefined)
		const rows = Arr.map(Str.split("\n")(batch.ndjson), (line) => JSON.parse(line))
		const [atEvent, atObserved, atReceive] = [
			"2023-11-14 22:13:20.000000000",
			"2023-11-14 22:15:00.000000000",
			"2023-11-14 22:16:40.000000000",
		]
		expect(Arr.map(rows, (row) => [row.timestamp, row.observed_timestamp])).toEqual([
			[atEvent, atObserved],
			[atObserved, atObserved],
			[atReceive, atReceive],
			[atEvent, atReceive],
			[atEvent, atReceive],
		])
		expect(Arr.map(rows, (row) => row.dropped_attributes_count)).toEqual([7, 7, 7, 7, 7])
	})

	it("stores a span's flags and what the SDK dropped, and 0 for a span that dropped nothing", () => {
		const request = sampleTraceReq()
		const span = request.resourceSpans[0]?.scopeSpans[0]?.spans[0]
		ok(span !== undefined)
		const truncated = {
			...span,
			flags: 0x301,
			droppedAttributesCount: 3,
			droppedEventsCount: 2,
			droppedLinksCount: 1,
		}
		const [batch] = encodeTraces({
			resourceSpans: [{ ...request.resourceSpans[0], scopeSpans: [{ spans: [truncated, span] }] }],
		})
		ok(batch !== undefined)
		const rows = Arr.map(Str.split("\n")(batch.ndjson), (line) => JSON.parse(line))
		expect(
			Arr.map(rows, (row) => [
				row.flags,
				row.dropped_attributes_count,
				row.dropped_events_count,
				row.dropped_links_count,
			]),
		).toEqual([
			[0x301, 3, 2, 1],
			[0, 0, 0, 0],
		])
	})

	it("trace_id is lowercase hex; duration + status are correct", () => {
		const row = JSON.parse(Arr.getUnsafe(encodeTraces(sampleTraceReq()), 0).ndjson)
		expect(row.trace_id).toBe(hex)
		expect(row.parent_span_id).toBe("") // all-zero → empty
		expect(row.span_kind).toBe("Server")
		expect(row.status_code).toBe("Ok")
		expect(row.duration).toBe(1_500_000_000) // 1.5s in ns
		expect(row.start_time).toBe("2023-11-14 22:13:20.000000000")
		expect(row.span_attributes).toEqual({ "http.method": "GET" })
		expect(row.events_timestamp).toEqual(["2023-11-14 22:13:20.500000000"])
	})

	it("helpers behave like the Rust originals", () => {
		expect(bytesHex(b64(hex))).toBe(hex)
		expect(bytesHex(b64("0000000000000000"))).toBe("")
		expect(formatTimestampNano("0")).toBe("1970-01-01 00:00:00.000000000")
		expect(statusCode(2)).toBe("Error")
		expect(anyValueString({ boolValue: true })).toBe("true")
		expect(anyValueString({ intValue: "7" })).toBe("7")
		expect(anyValueString({ arrayValue: { values: [{ stringValue: "a" }, { intValue: 1 }] } })).toBe(
			'["a","1"]',
		)
	})

	it("keeps histogram start timestamps of 0 or beyond DateTime64(9) insertable", () => {
		const histogramPoint = (startTimeUnixNano: string) => ({
			startTimeUnixNano,
			timeUnixNano: "1700000001000000000",
			count: "1",
			bucketCounts: ["1"],
			explicitBounds: [],
		})
		const batches = encodeMetrics({
			resourceMetrics: [
				{
					scopeMetrics: [
						{
							metrics: [
								{
									name: "h",
									histogram: {
										dataPoints: [
											histogramPoint("0"),
											histogramPoint("18446744073709551615"),
										],
									},
								},
							],
						},
					],
				},
			],
		})
		const rows = Arr.map(
			Str.split("\n")(
				Option.getOrThrow(Arr.findFirst(batches, (batch) => batch.datasource === "metrics_histogram"))
					.ndjson,
			),
			(line) => JSON.parse(line),
		)
		expect(Arr.map(rows, (row) => row.start_timestamp)).toEqual([
			"1970-01-01 00:00:00.000000000",
			"1970-01-01 00:00:00.000000000",
		])
		expect(Arr.map(rows, (row) => row.timestamp)).toEqual([
			"2023-11-14 22:13:21.000000000",
			"2023-11-14 22:13:21.000000000",
		])
	})

	it("decodes bytes attributes as text when they are valid UTF-8", () => {
		expect(anyValueString({ bytesValue: btoa('{"messages":[]}') })).toBe('{"messages":[]}')
		expect(anyValueString({ bytesValue: btoa("\xff\xfe\x01") })).toBe("fffe01")
		// Valid UTF-8 that is really binary stays hex (all zero stays "").
		expect(anyValueString({ bytesValue: btoa("\x01\x02\x7f") })).toBe("01027f")
		expect(anyValueString({ bytesValue: btoa("\0\0\0\0") })).toBe("")
		expect(anyValueString({ bytesValue: btoa("a\tb\r\nc") })).toBe("a\tb\r\nc")
		// A leading BOM is kept, as the Rust encoder keeps it.
		expect(anyValueString({ bytesValue: btoa("\xef\xbb\xbfa") })).toBe("﻿a")
	})

	it("keeps nested arrays and maps as JSON", () => {
		expect(anyValueString({ kvlistValue: { values: [{ key: "n", value: { boolValue: true } }] } })).toBe(
			'{"n":"true"}',
		)
		const part = { kvlistValue: { values: [{ key: "type", value: { stringValue: "text" } }] } }
		const message = {
			kvlistValue: {
				values: [
					{ key: "role", value: { stringValue: "user" } },
					{ key: "parts", value: { arrayValue: { values: [part] } } },
				],
			},
		}
		expect(anyValueString({ arrayValue: { values: [message] } })).toBe(
			'[{"role":"user","parts":[{"type":"text"}]}]',
		)
	})
})

describe("OTLP/JSON hex ids", () => {
	const spanHex = "b7ad6b7169203331"

	// A hex trace id is 32 chars and its base64 form is 24 (span: 16 vs 12), so
	// the two encodings are told apart by length alone.
	it("accepts the hex ids the OTLP/JSON spec mandates, and base64 from protobuf", () => {
		expect(traceIdHex(hex, "t")).toBe(hex)
		expect(traceIdHex(b64(hex), "t")).toBe(hex)
		expect(spanIdHex(spanHex, "s")).toBe(spanHex)
		expect(spanIdHex(b64(spanHex), "s")).toBe(spanHex)
	})

	it("normalizes uppercase hex and treats all-zero / absent ids as unset", () => {
		expect(traceIdHex(Str.toUpperCase(hex), "t")).toBe(hex)
		expect(spanIdHex("0000000000000000", "s")).toBe("")
		expect(spanIdHex(b64("0000000000000000"), "s")).toBe("")
		expect(spanIdHex("", "s")).toBe("")
		expect(spanIdHex(undefined, "s")).toBe("")
	})

	// The regression this guards: before hex was recognized, a 32-char hex trace
	// id was base64-decoded into 24 bytes and stored as 48 hex chars. Traces
	// still self-joined, so it looked fine until compared against the emitter.
	it("stores a hex trace id end-to-end at 32 chars, not 48", () => {
		const req = sampleTraceReq()
		const span = Arr.getUnsafe(Arr.getUnsafe(Arr.getUnsafe(req.resourceSpans, 0).scopeSpans, 0).spans, 0)
		span.traceId = hex
		span.spanId = spanHex
		span.parentSpanId = "0000000000000000"
		Arr.getUnsafe(span.links, 0).traceId = hex
		Arr.getUnsafe(span.links, 0).spanId = spanHex

		const row = JSON.parse(Arr.getUnsafe(encodeTraces(req), 0).ndjson)
		expect(row.trace_id).toBe(hex)
		expect(row.span_id).toBe(spanHex)
		expect(row.parent_span_id).toBe("")
		expect(row.links_trace_id).toEqual([hex])
		expect(row.links_span_id).toEqual([spanHex])
	})

	// ai_trace_index_mv reads only `maple_ai.*` keys and drops spans without a vendor id.
	it("stamps a GenAI span's maple_ai keys into the encoded row, typed values as the Map holds them", () => {
		const span = {
			traceId: b64(hex),
			spanId: b64("b7ad6b7169203331"),
			name: "chat gpt-5",
			kind: 3,
			startTimeUnixNano: "1700000000000000000",
			endTimeUnixNano: "1700000001500000000",
			attributes: [
				attr("gen_ai.operation.name", "chat"),
				attr("gen_ai.conversation.id", "conv-7"),
				attr("gen_ai.request.model", "gpt-5"),
				{ key: "gen_ai.usage.input_tokens", value: { intValue: "120" } },
				{ key: "gen_ai.usage.output_tokens", value: { doubleValue: 30 } },
			],
		}
		const req = { resourceSpans: [{ scopeSpans: [{ scope: { name: "my-agent" }, spans: [span] }] }] }

		const row = JSON.parse(Arr.getUnsafe(encodeTraces(req), 0).ndjson)
		expect(row.span_attributes).toMatchObject({
			"maple_ai.vendor.id": "unknown:genai",
			"maple_ai.vendor.version": "0",
			"maple_ai.session.id": "conv-7",
			"maple_ai.llm_call": "1",
			"maple_ai.model": "gpt-5",
			"maple_ai.usage.input_tokens": "120",
			"maple_ai.usage.output_tokens": "30",
		})
	})

	it("rejects ids that decode to the wrong length, naming the field", () => {
		// 24 bytes of base64 — what a hex trace id used to silently become.
		const tooLong = Buffer.alloc(24, 1).toString("base64")
		expect(() => traceIdHex(tooLong, "span.traceId")).toThrow(OtlpFieldError)
		expect(() => traceIdHex(tooLong, "span.traceId")).toThrow(
			/span\.traceId must be 16 bytes: expected 32 hex chars .* or 24 base64 chars/,
		)
		expect(() => spanIdHex(hex, "span.spanId")).toThrow(/span\.spanId must be 8 bytes/)
		expect(() => traceIdHex("not-hex-and-not-base64!", "span.traceId")).toThrow(OtlpFieldError)
	})

	it("propagates the rejection out of encodeTraces / encodeLogs", () => {
		const req = sampleTraceReq()
		Arr.getUnsafe(Arr.getUnsafe(Arr.getUnsafe(req.resourceSpans, 0).scopeSpans, 0).spans, 0).traceId =
			"0af7651916cd43dd" // 8 bytes
		expect(() => encodeTraces(req)).toThrow(OtlpFieldError)

		const logs = {
			resourceLogs: [
				{
					resource: { attributes: [attr("service.name", "api")] },
					scopeLogs: [{ logRecords: [{ traceId: hex, spanId: "deadbeef" }] }],
				},
			],
		}
		expect(() => encodeLogs(logs)).toThrow(/logRecord\.spanId must be 8 bytes/)
	})
})

describe("protobuf round-trip (proves vendored .proto field numbers)", () => {
	it("traces: object → protobuf → decode → encode keeps the key-set invariant", () => {
		const bytes = encodeTraceRequest(sampleTraceReq())
		const decoded = Result.getOrThrow(decodeTraceRequest(bytes))
		const [batch] = encodeTraces(decoded)
		ok(batch !== undefined)
		expect(keysOf(batch)).toEqual(schemaFields("traces"))
		const row = JSON.parse(batch.ndjson)
		expect(row.trace_id).toBe(hex)
		expect(row.service_name).toBe("api")
		expect(row.span_kind).toBe("Server")
	})

	it("metrics: object → protobuf → decode → encode preserves all four datasources", () => {
		const bytes = encodeMetricsRequest(sampleMetricsReq())
		const decoded = Result.getOrThrow(decodeMetricsRequest(bytes))
		const datasources = new Set(Arr.map(encodeMetrics(decoded), (b) => b.datasource))
		expect(datasources).toEqual(
			new Set(["metrics_gauge", "metrics_sum", "metrics_histogram", "metrics_exponential_histogram"]),
		)
	})
})

describe("external OTLP protobuf compatibility", () => {
	it("decodes a non-zero fixed32 span flags field emitted by the Python SDK", () => {
		const decoded = Result.getOrThrow(
			decodeTraceRequest(Buffer.from(pythonSpanFlagsPayloadHex, "hex")),
		) as {
			resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string; flags: number }> }> }>
		}
		const span = decoded.resourceSpans[0]?.scopeSpans[0]?.spans[0]
		expect(span).toMatchObject({ name: "with-flags", flags: 1 })

		const [batch] = encodeTraces(decoded)
		expect(batch).toMatchObject({ datasource: "traces", rowCount: 1 })
	})

	it("decodes a Java agent OTLP/HTTP traces payload captured from the wire", () => {
		const decoded = Result.getOrThrow(decodeTraceRequest(Buffer.from(javaAgentTracePayloadB64, "base64")))
		const [batch] = encodeTraces(decoded)
		ok(batch !== undefined)
		expect(batch.datasource).toBe("traces")
		expect(batch.rowCount).toBe(1)
		const row = JSON.parse(batch.ndjson)
		expect(row.service_name).toBe("wischoicer-user")
		expect(row.scope_name).toBe("io.opentelemetry.java-http-client")
		expect(row.span_kind).toBe("Client")
		expect(row.resource_attributes["deployment.environment.name"]).toBe("test")
		expect(row.span_attributes["url.full"]).toBe("http://127.0.0.1:18081/ping?i=2")
	})
})

describe("non-finite metric values", () => {
	const gauge = (asDouble: number | string) => ({
		resourceMetrics: [
			{ scopeMetrics: [{ metrics: [{ name: "g", gauge: { dataPoints: [{ asDouble }] } }] }] },
		],
	})
	const valueOf = (req: unknown) => JSON.parse(Arr.getUnsafe(encodeMetrics(req), 0).ndjson).value

	it("keeps NaN and infinities instead of serializing them as null (stored as 0)", () => {
		expect(valueOf(gauge(Number.NaN))).toBe("nan")
		expect(valueOf(gauge(Number.POSITIVE_INFINITY))).toBe("inf")
		expect(valueOf(gauge(Number.NEGATIVE_INFINITY))).toBe("-inf")
		expect(valueOf(gauge(1.5))).toBe(1.5)
	})

	it("reads the proto3-JSON string forms of doubles", () => {
		expect(valueOf(gauge("NaN"))).toBe("nan")
		expect(valueOf(gauge("Infinity"))).toBe("inf")
		expect(valueOf(gauge("-Infinity"))).toBe("-inf")
		expect(valueOf(gauge("2.5"))).toBe(2.5)
		expect(() => encodeMetrics(gauge("not-a-number"))).toThrow(OtlpFieldError)
	})

	it("preserves non-finite histogram sums, bounds and extrema", () => {
		const [batch] = encodeMetrics({
			resourceMetrics: [
				{
					scopeMetrics: [
						{
							metrics: [
								{
									name: "h",
									histogram: {
										dataPoints: [
											{ sum: "NaN", explicitBounds: [1, "Infinity"], min: "-Infinity" },
										],
									},
								},
							],
						},
					],
				},
			],
		})
		ok(batch !== undefined)
		const row = JSON.parse(batch.ndjson)
		expect(row.sum).toBe("nan")
		expect(row.explicit_bounds).toEqual([1, "inf"])
		expect(row.min).toBe("-inf")
		expect(row.max).toBeNull()
	})
})
