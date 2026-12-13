import { ok } from "node:assert"
import { describe, expect, it } from "vitest"
import * as Gen from "@maple/oracle/gen"
import insertMappings from "../src/schema/local-inserts.json"
import { Option, Result, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { encodeLogs, encodeMetrics, encodeTraces, OtlpFieldError } from "../src/otlp/encode"
import { checkOtlpJson } from "../src/otlp/json"
import {
	decodeLogsRequest,
	decodeMetricsRequest,
	decodeTraceRequest,
	encodeTraceRequest,
} from "../src/otlp/proto"

// Any body a sender posts to /v1/{traces,logs,metrics} must end as rows that fit
// the datasource's columns, or as an OtlpFieldError (a 400 naming the field).
// Anything else the encoders throw is a 500 for the sender's mistake.

const decodeManifest = Schema.decodeUnknownSync(
	Schema.Struct({
		datasources: Schema.Record(Schema.String, Schema.Struct({ inputSchema: Schema.String })),
	}),
)

/** `name Type, ...` from the insert manifest, split on top-level commas. */
const columns = (datasource: string): Map<string, string> => {
	const entry = decodeManifest(insertMappings).datasources[datasource]
	ok(entry !== undefined)
	const { inputSchema } = entry
	const result = new Map<string, string>()
	let depth = 0
	let token = ""
	const flush = () => {
		const trimmed = Str.trim(token)
		const space = Option.getOrElse(Str.indexOf(" ")(trimmed), () => -1)
		if (space > 0) result.set(Str.slice(0, space)(trimmed), Str.trim(Str.slice(space + 1)(trimmed)))
		token = ""
	}
	for (const ch of inputSchema) {
		if (ch === "(") depth++
		else if (ch === ")") depth--
		if (ch === "," && depth === 0) flush()
		else token += ch
	}
	flush()
	return result
}

const isInteger = (value: unknown) =>
	(typeof value === "number" && Number.isInteger(value)) ||
	(typeof value === "string" && /^-?\d+$/.test(value))

/** Does a JSON value fit a ClickHouse column type, as JSONEachRow would read it? */
const fits = (type: string, value: unknown): boolean => {
	const inner = (prefix: string) => Str.slice(prefix.length, -1)(type)
	if (Str.startsWith("Nullable(")(type)) return value === null || fits(inner("Nullable("), value)
	if (Str.startsWith("LowCardinality(")(type)) return fits(inner("LowCardinality("), value)
	if (Str.startsWith("Array(")(type))
		return Arr.isArray(value) && Arr.every(value, (item) => fits(inner("Array("), item))
	if (Str.startsWith("Map(")(type))
		return (
			typeof value === "object" &&
			value !== null &&
			!Arr.isArray(value) &&
			Arr.every(Rec.values(value), (item) => typeof item === "string")
		)
	if (type === "String" || Str.startsWith("DateTime64")(type)) return typeof value === "string"
	if (/^U?Int\d+$/.test(type)) return isInteger(value)
	if (type === "Float64") return typeof value === "number" || typeof value === "string"
	if (type === "Bool") return typeof value === "boolean" || value === 0 || value === 1
	return false
}

const decodeRow = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

/** Encode, then hold every emitted row to its datasource's columns. */
const assertRowsFit = (encode: () => ReturnType<typeof encodeTraces>) => {
	let batches: ReturnType<typeof encodeTraces>
	try {
		batches = encode()
	} catch (error) {
		// The one acceptable failure: a 400 that names the field.
		expect(Schema.is(OtlpFieldError)(error) ? "OtlpFieldError" : String(error)).toBe("OtlpFieldError")
		return
	}
	for (const batch of batches) {
		const schema = columns(batch.datasource)
		const lines = Str.split("\n")(batch.ndjson)
		expect(lines).toHaveLength(batch.rowCount)
		for (const line of lines) {
			const row = decodeRow(line)
			for (const [name, value] of Rec.toEntries(row)) {
				const type = schema.get(name)
				expect({ column: name, type, fits: type !== undefined && fits(type, value) }).toEqual({
					column: name,
					type,
					fits: true,
				})
			}
		}
	}
}

/** A value of the wrong JSON type, where a sender got the shape wrong. */
const wrongType = Gen.oneOf(
	Gen.Constant(null),
	Gen.integer,
	Gen.number,
	Gen.boolean,
	Gen.text({ maxLength: 8 }),
	Gen.Constant({}),
	Gen.Constant([]),
	Gen.Constant([1, "x"]),
	Gen.Constant({ nested: { deeper: [] } }),
	// Strings where numbers, ids or base64 belong.
	Gen.pick([
		"",
		"!",
		"NaN",
		"-1",
		"1e400",
		"9223372036854775808",
		"-9223372036854775809",
		"0x10",
		" 1",
		Str.repeat(30)("9"),
		Str.repeat(12)("-9"),
		"1.5",
		"==",
	]),
)

/** Mostly the right shape; now and then the wrong type in its place. */
const w = <T>(arb: Gen.Arbitrary<T>, mangled: boolean): Gen.Arbitrary<unknown> =>
	mangled ? Gen.weighted({ weight: 6, arbitrary: arb }, { weight: 1, arbitrary: wrongType }) : arb

const id = (bytes: number) =>
	Gen.oneOf(
		Gen.map(Gen.bytes({ minLength: bytes, maxLength: bytes }), (b) => Buffer.from(b).toString("base64")),
		Gen.Constant(""),
	)
const nanos = Gen.oneOf(Gen.map(Gen.unsigned63, String), Gen.natural, Gen.Constant("0"))

const otlpBodies = (mangled: boolean) => {
	const anyValue = Gen.recursive<unknown>(Gen.all({ stringValue: w(Gen.text(), mangled) }), 4, (child) =>
		Gen.oneOf(
			Gen.all({ stringValue: w(Gen.text(), mangled) }),
			Gen.all({ boolValue: w(Gen.boolean, mangled) }),
			Gen.all({ intValue: w(Gen.oneOf(Gen.integer, Gen.map(Gen.int64, String)), mangled) }),
			Gen.all({
				doubleValue: w(Gen.oneOf(Gen.number, Gen.pick(["NaN", "Infinity", "-Infinity"])), mangled),
			}),
			Gen.all({ bytesValue: mangled ? Gen.oneOf(id(4), Gen.text({ maxLength: 6 })) : id(4) }),
			Gen.all({
				arrayValue: Gen.all({ values: w(Gen.array(child, { maxLength: 3 }), mangled) }),
			}),
			Gen.all({
				kvlistValue: Gen.all({
					values: w(
						Gen.array(Gen.partial({ key: w(Gen.text(), mangled), value: w(child, mangled) }), {
							maxLength: 3,
						}),
						mangled,
					),
				}),
			}),
			Gen.Constant({}),
		),
	)
	const attributes = w(
		Gen.array(Gen.partial({ key: w(Gen.text(), mangled), value: w(anyValue, mangled) }), {
			maxLength: 4,
		}),
		mangled,
	)
	const resource = w(Gen.partial({ attributes }), mangled)
	const scope = w(
		Gen.partial({ name: w(Gen.text(), mangled), version: w(Gen.text(), mangled), attributes }),
		mangled,
	)
	const span = Gen.partial({
		traceId: w(id(16), mangled),
		spanId: w(id(8), mangled),
		parentSpanId: w(id(8), mangled),
		traceState: w(Gen.text(), mangled),
		name: w(Gen.text(), mangled),
		kind: w(Gen.int(0, 5), mangled),
		startTimeUnixNano: w(nanos, mangled),
		endTimeUnixNano: w(nanos, mangled),
		attributes,
		events: w(
			Gen.array(
				Gen.partial({ timeUnixNano: w(nanos, mangled), name: w(Gen.text(), mangled), attributes }),
				{ maxLength: 2 },
			),
			mangled,
		),
		links: w(
			Gen.array(
				Gen.partial({
					traceId: w(id(16), mangled),
					spanId: w(id(8), mangled),
					traceState: w(Gen.text(), mangled),
					attributes,
				}),
				{ maxLength: 2 },
			),
			mangled,
		),
		status: w(Gen.partial({ code: w(Gen.int(0, 2), mangled), message: w(Gen.text(), mangled) }), mangled),
	})
	const traces = Gen.partial({
		resourceSpans: w(
			Gen.array(
				Gen.partial({
					resource,
					schemaUrl: w(Gen.text(), mangled),
					scopeSpans: w(
						Gen.array(
							Gen.partial({
								scope,
								schemaUrl: w(Gen.text(), mangled),
								spans: w(Gen.array(span, { maxLength: 3 }), mangled),
							}),
							{ maxLength: 2 },
						),
						mangled,
					),
				}),
				{ maxLength: 2 },
			),
			mangled,
		),
	})
	const logRecord = Gen.partial({
		timeUnixNano: w(nanos, mangled),
		observedTimeUnixNano: w(nanos, mangled),
		severityNumber: w(Gen.int(0, 24), mangled),
		severityText: w(Gen.text(), mangled),
		body: w(anyValue, mangled),
		attributes,
		flags: w(Gen.int(0, 255), mangled),
		traceId: w(id(16), mangled),
		spanId: w(id(8), mangled),
	})
	const logs = Gen.partial({
		resourceLogs: w(
			Gen.array(
				Gen.partial({
					resource,
					schemaUrl: w(Gen.text(), mangled),
					scopeLogs: w(
						Gen.array(
							Gen.partial({
								scope,
								schemaUrl: w(Gen.text(), mangled),
								logRecords: w(Gen.array(logRecord, { maxLength: 3 }), mangled),
							}),
							{ maxLength: 2 },
						),
						mangled,
					),
				}),
				{ maxLength: 2 },
			),
			mangled,
		),
	})
	const count = w(Gen.oneOf(Gen.natural, Gen.map(Gen.natural, String)), mangled)
	const double = w(Gen.oneOf(Gen.number, Gen.pick(["NaN", "Infinity", "-Infinity"])), mangled)
	const exemplars = w(
		Gen.array(
			Gen.partial({
				traceId: w(id(16), mangled),
				spanId: w(id(8), mangled),
				timeUnixNano: w(nanos, mangled),
				asDouble: double,
				filteredAttributes: attributes,
			}),
			{ maxLength: 2 },
		),
		mangled,
	)
	const point = {
		attributes,
		startTimeUnixNano: w(nanos, mangled),
		timeUnixNano: w(nanos, mangled),
		exemplars,
		flags: w(Gen.int(0, 255), mangled),
	}
	const numberPoint = Gen.oneOf(
		Gen.partial({ ...point, asDouble: double }),
		Gen.partial({ ...point, asInt: w(Gen.oneOf(Gen.integer, Gen.map(Gen.int64, String)), mangled) }),
	)
	const buckets = w(
		Gen.partial({
			offset: w(Gen.int(-100, 100), mangled),
			bucketCounts: w(Gen.array(count, { maxLength: 4 }), mangled),
		}),
		mangled,
	)
	const histogramPoint = Gen.partial({
		...point,
		count,
		sum: double,
		bucketCounts: w(Gen.array(count, { maxLength: 4 }), mangled),
		explicitBounds: w(Gen.array(double, { maxLength: 3 }), mangled),
		min: double,
		max: double,
	})
	const expPoint = Gen.partial({
		...point,
		count,
		sum: double,
		scale: w(Gen.int(-10, 20), mangled),
		zeroCount: count,
		positive: buckets,
		negative: buckets,
		min: double,
		max: double,
	})
	const points = <T>(arb: Gen.Arbitrary<T>) => w(Gen.array(arb, { maxLength: 3 }), mangled)
	const temporality = w(Gen.int(0, 2), mangled)
	const metric = Gen.oneOf(
		Gen.partial({
			name: w(Gen.text(), mangled),
			unit: w(Gen.text(), mangled),
			gauge: w(Gen.partial({ dataPoints: points(numberPoint) }), mangled),
		}),
		Gen.partial({
			name: w(Gen.text(), mangled),
			sum: w(
				Gen.partial({
					dataPoints: points(numberPoint),
					aggregationTemporality: temporality,
					isMonotonic: w(Gen.boolean, mangled),
				}),
				mangled,
			),
		}),
		Gen.partial({
			name: w(Gen.text(), mangled),
			histogram: w(
				Gen.partial({ dataPoints: points(histogramPoint), aggregationTemporality: temporality }),
				mangled,
			),
		}),
		Gen.partial({
			name: w(Gen.text(), mangled),
			exponentialHistogram: w(
				Gen.partial({ dataPoints: points(expPoint), aggregationTemporality: temporality }),
				mangled,
			),
		}),
	)
	const metrics = Gen.partial({
		resourceMetrics: w(
			Gen.array(
				Gen.partial({
					resource,
					schemaUrl: w(Gen.text(), mangled),
					scopeMetrics: w(
						Gen.array(
							Gen.partial({
								scope,
								schemaUrl: w(Gen.text(), mangled),
								metrics: w(Gen.array(metric, { maxLength: 3 }), mangled),
							}),
							{ maxLength: 2 },
						),
						mangled,
					),
				}),
				{ maxLength: 2 },
			),
			mangled,
		),
	})
	return { traces, logs, metrics }
}

const valid = otlpBodies(false)
const mangled = otlpBodies(true)

/** Every path to a value inside `root`, the root itself included. */
const paths = (root: unknown): ReadonlyArray<ReadonlyArray<string | number>> => {
	const out: Array<ReadonlyArray<string | number>> = [[]]
	const walk = (value: unknown, at: ReadonlyArray<string | number>) => {
		if (Arr.isArray(value))
			Arr.forEach(value, (item, i) => (out.push([...at, i]), walk(item, [...at, i])))
		else if (typeof value === "object" && value !== null)
			for (const [key, item] of Rec.toEntries(value)) {
				out.push([...at, key])
				walk(item, [...at, key])
			}
	}
	walk(root, [])
	return out
}

/** `root` with the value at `path` replaced (a deep copy; the input is untouched).
 * BOUNDARY: generated bodies are arbitrary JSON by design; the encoders take `unknown`. */
const replaceAt = (root: unknown, path: ReadonlyArray<string | number>, replacement: unknown): unknown => {
	if (path.length === 0) return replacement
	const [head, ...rest] = path
	if (Arr.isArray(root))
		return Arr.map(root, (item, i) => (i === head ? replaceAt(item, rest, replacement) : item))
	const entries = typeof root === "object" && root !== null ? Rec.toEntries(root) : []
	return Rec.fromEntries(
		Arr.map(entries, ([key, item]) => [key, key === head ? replaceAt(item, rest, replacement) : item]),
	)
}

/**
 * A well-formed body with exactly one value of the wrong type. One mistake at a
 * time is what reaches the encoders: a body with several is almost always
 * refused at the boundary before any of them is read.
 */
const oneWrongValue = <T>(arb: Gen.Arbitrary<T>) =>
	Gen.map(Gen.all([arb, Gen.natural, wrongType]), ([body, pick, bad]) => {
		const all = paths(body)
		return replaceAt(body, Arr.getUnsafe(all, pick % all.length), bad)
	})

describe("OTLP protobuf ingest", () => {
	it("encodes every span of a well-formed request into rows that fit the traces columns", () => {
		Gen.assert(
			valid.traces,
			(request) => {
				const decoded = Result.getOrThrow(decodeTraceRequest(encodeTraceRequest(request)))
				assertRowsFit(() => encodeTraces(decoded))
			},
			{ runs: 300 },
		)
	})

	it("turns arbitrary bytes into a decode error or rows that fit", () => {
		Gen.assert(
			Gen.bytes({ maxLength: 256 }),
			(bytes) => {
				for (const [decode, encode] of [
					[decodeTraceRequest, encodeTraces],
					[decodeLogsRequest, encodeLogs],
					[decodeMetricsRequest, encodeMetrics],
				] as const) {
					const decoded = decode(bytes)
					if (Result.isFailure(decoded)) continue // OtlpDecodeFailed: a 400
					assertRowsFit(() => encode(decoded.success))
				}
			},
			{ runs: 500 },
		)
	})
})

/** The JSON ingest path: a 400 at the shape check, or rows that fit. */
const ingestJson = (signal: "traces" | "logs" | "metrics", body: unknown) => {
	const checked = checkOtlpJson(signal, body)
	if (Result.isFailure(checked)) return
	const encode = { traces: encodeTraces, logs: encodeLogs, metrics: encodeMetrics }[signal]
	assertRowsFit(() => encode(checked.success))
}

describe("OTLP JSON ingest", () => {
	const validBySignal: Record<"traces" | "logs" | "metrics", Gen.Arbitrary<unknown>> = valid
	for (const signal of ["traces", "logs", "metrics"] as const)
		it(`handles any single wrong value in a ${signal} body`, () => {
			Gen.assert(oneWrongValue(validBySignal[signal]), (body) => ingestJson(signal, body), {
				runs: 2000,
			})
		})

	it("rejects a malformed trace body at the boundary or stores rows that fit", () => {
		Gen.assert(mangled.traces, (body) => ingestJson("traces", body), { runs: 1000 })
	})

	it("rejects a malformed log body at the boundary or stores rows that fit", () => {
		Gen.assert(mangled.logs, (body) => ingestJson("logs", body), { runs: 1000 })
	})

	it("rejects a malformed metrics body at the boundary or stores rows that fit", () => {
		Gen.assert(mangled.metrics, (body) => ingestJson("metrics", body), { runs: 1000 })
	})

	it("stores every well-formed metrics body as rows that fit", () => {
		Gen.assert(
			valid.metrics,
			(body) => {
				expect(Result.isSuccess(checkOtlpJson("metrics", body))).toBe(true)
				ingestJson("metrics", body)
			},
			{ runs: 500 },
		)
	})

	it("accepts every well-formed body the protobuf path would", () => {
		Gen.assert(
			Gen.all([valid.traces, valid.logs]),
			([traces, logs]) => {
				expect(Result.isSuccess(checkOtlpJson("traces", traces))).toBe(true)
				expect(Result.isSuccess(checkOtlpJson("logs", logs))).toBe(true)
			},
			{ runs: 300 },
		)
	})

	it("survives any JSON value as a body", () => {
		Gen.assert(
			Gen.jsonValue,
			(body) => {
				ingestJson("traces", body)
				ingestJson("logs", body)
				ingestJson("metrics", body)
			},
			{ runs: 300 },
		)
	})
})
