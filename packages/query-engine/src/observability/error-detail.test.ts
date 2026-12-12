import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Array as Arr, Option } from "effect"
import { errorDetail } from "./error-detail"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type { WarehouseExecutorApi } from "./WarehouseExecutor"
import { compiledQueryOf } from "../execution/compiled-input"
import { OrgId } from "@maple/domain"

interface CapturedCalls {
	pipeCalls: Array<{ pipe: string; params: Record<string, unknown> }>
}

const traceRow = (traceId: string, startTime: string) => ({
	traceId,
	startTime,
	durationMicros: 1000,
	spanCount: 3,
	services: ["api"],
	rootSpanName: "GET /",
	errorMessage: "boom",
	errorSpanId: "span-err",
	errorSpanName: "chat gpt-x",
	errorServiceName: "api",
	errorModel: "gpt-x",
	errorToolName: "",
	errorHttpMethod: "",
	errorHttpRoute: "",
	errorQueryContext: "",
	errorType: "",
	errorLabel: "RateLimitError",
	exceptionType: "RateLimitError",
	exceptionMessage: "429 from gpt-x",
})

/** Rows for compiled (non-pipe) reads, routed by the context name a query runs under. */
type CompiledRows = Partial<Record<string, ReadonlyArray<Record<string, unknown>>>>

const makeMockExecutor = (
	captured: CapturedCalls,
	tracesData: ReadonlyArray<unknown>,
	compiledRows: CompiledRows = {},
	logsData: ReadonlyArray<unknown> = [],
): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled, options) => {
		const query = compiledQueryOf(compiled)
		captured.pipeCalls.push({ pipe: options?.context ?? "compiled", params: { sql: query.sql } })
		return query.decodeRows(compiledRows[options?.context ?? ""] ?? []).pipe(Effect.orDie)
	},
	compiledQueryFirst: (compiled) => compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
	query: (pipe: string, params: Record<string, unknown>) => {
		captured.pipeCalls.push({ pipe, params })
		return Effect.succeed({
			data: (pipe === "error_detail_traces"
				? tracesData
				: pipe === "list_logs"
					? logsData
					: []) as ReadonlyArray<never>,
		})
	},
})

const makeLayer = (executor: WarehouseExecutorApi) => Layer.succeed(WarehouseExecutor, executor)

const timeRange = { startTime: "2026-04-01 00:00:00", endTime: "2026-04-08 00:00:00" }

describe("errorDetail", () => {
	it.effect("bounds each per-trace list_logs call to ±1h around the trace start", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* errorDetail({
				fingerprintHash: "123",
				timeRange,
			}).pipe(
				Effect.provide(
					makeLayer(makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00.123")])),
				),
			)

			const logs = Arr.filter(captured.pipeCalls, (c) => c.pipe === "list_logs")
			assert.lengthOf(logs, 1)
			// Without an explicit range, pipe-dispatch falls back to an all-time
			// sentinel window (2023→2099) and the lookup scans full retention.
			assert.strictEqual(Arr.getUnsafe(logs, 0).params.start_time, "2026-04-03 11:00:00")
			assert.strictEqual(Arr.getUnsafe(logs, 0).params.end_time, "2026-04-03 13:00:00")
		}),
	)

	it.effect("falls back to the input time range when the trace start is unparseable", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }

			yield* errorDetail({
				fingerprintHash: "123",
				timeRange,
			}).pipe(Effect.provide(makeLayer(makeMockExecutor(captured, [traceRow("t1", "not-a-date")]))))

			const logs = Arr.filter(captured.pipeCalls, (c) => c.pipe === "list_logs")
			assert.lengthOf(logs, 1)
			assert.strictEqual(Arr.getUnsafe(logs, 0).params.start_time, timeRange.startTime)
			assert.strictEqual(Arr.getUnsafe(logs, 0).params.end_time, timeRange.endTime)
		}),
	)

	it.effect("surfaces the failing span with only the attributes it carries", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(
					makeLayer(makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00")])),
				),
			)
			const span = Arr.getUnsafe(result.traces, 0).errorSpan
			assert.isDefined(span)
			assert.strictEqual(span.name, "chat gpt-x")
			assert.strictEqual(span.statusMessage, "boom")
			assert.deepStrictEqual(span.attributes, { "gen_ai.request.model": "gpt-x" })
		}),
	)

	it.effect("names the error the sampled traces belong to", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(
					makeLayer(makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00")])),
				),
			)
			assert.deepStrictEqual(result.error, {
				label: "RateLimitError",
				exceptionType: "RateLimitError",
				message: "429 from gpt-x",
				serviceName: "api",
			})
		}),
	)

	it.effect("leaves the error unnamed when no trace was sampled", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured, []))),
			)
			assert.isUndefined(result.error)
		}),
	)

	const summaryRow = (overrides: Record<string, unknown> = {}) => ({
		occurrences: 42,
		firstSeen: "2026-04-01 03:00:00",
		lastSeen: "2026-04-02 10:00:00",
		errorLabel: "Unknown Error",
		exceptionType: "",
		exceptionMessage: "",
		statusMessage: "{}",
		serviceCount: 1,
		services: ["landing"],
		noExceptionCount: 42,
		spanlessCount: 0,
		...overrides,
	})

	it.effect("anchors the sample window on the fingerprint's last occurrence", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({
				fingerprintHash: "123",
				timeRange: { startTime: "2026-04-08 00:00:00", endTime: "2026-04-08 06:00:00" },
				anchorWithin: { startTime: "2026-03-09 06:00:00", endTime: "2026-04-08 06:00:00" },
			}).pipe(
				Effect.provide(
					makeLayer(makeMockExecutor(captured, [], { errorFingerprintSummary: [summaryRow()] })),
				),
			)
			const traces = Option.getOrThrow(
				Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "error_detail_traces"),
			)
			assert.strictEqual(traces.params.start_time, "2026-04-02 04:00:00")
			assert.strictEqual(traces.params.end_time, "2026-04-02 10:01:00")
			assert.isTrue(result.anchored)
			assert.strictEqual(result.summary?.occurrences, 42)
			assert.deepStrictEqual(result.summary?.services, ["landing"])
		}),
	)

	it.effect("keeps an explicit window and still names the error from error_events", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(
					makeLayer(
						makeMockExecutor(captured, [], {
							errorFingerprintSummary: [
								summaryRow({ exceptionType: "TypeError", errorLabel: "TypeError" }),
							],
						}),
					),
				),
			)
			const traces = Option.getOrThrow(
				Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "error_detail_traces"),
			)
			assert.strictEqual(traces.params.start_time, timeRange.startTime)
			assert.isFalse(result.anchored)
			// "{}" is no message at all; the identity says so by leaving it empty.
			assert.deepStrictEqual(result.error, {
				label: "TypeError",
				exceptionType: "TypeError",
				message: "",
				serviceName: "landing",
			})
		}),
	)

	it.effect("returns occurrences with no span from their error rows, beside the sampled traces", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange, limit: 3 }).pipe(
				Effect.provide(
					makeLayer(
						makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00.123")], {
							errorFingerprintSummary: [
								summaryRow({ occurrences: 3, noExceptionCount: 0, spanlessCount: 2 }),
							],
							errorDetailSpanlessOccurrences: [
								{
									timestamp: "2026-04-03 12:05:00",
									traceId: "",
									serviceName: "worker",
									errorLabel: "TimeoutError",
									exceptionType: "TimeoutError",
									exceptionMessage: "job timed out",
								},
								{
									timestamp: "2026-04-03 12:04:00",
									traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
									serviceName: "worker",
									errorLabel: "TimeoutError",
									exceptionType: "TimeoutError",
									exceptionMessage: "{}",
								},
							],
						}),
					),
				),
			)
			// The trace sampled by its span is unchanged; the rows with no span come back apart.
			assert.deepStrictEqual(
				Arr.map(result.traces, (t) => t.traceId),
				["t1"],
			)
			assert.deepStrictEqual(result.spanlessOccurrences, [
				{
					timestamp: "2026-04-03T12:05:00.000Z",
					serviceName: "worker",
					label: "TimeoutError",
					exceptionType: "TimeoutError",
					message: "job timed out",
				},
				{
					timestamp: "2026-04-03T12:04:00.000Z",
					serviceName: "worker",
					label: "TimeoutError",
					exceptionType: "TimeoutError",
					message: "",
					traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
				},
			])
			const read = Option.getOrThrow(
				Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "errorDetailSpanlessOccurrences"),
			)
			assert.include(String(read.params.sql), "LIMIT 3")
		}),
	)

	it.effect("does not read occurrences with no span when the summary counted none", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(
					makeLayer(
						makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00.123")], {
							errorFingerprintSummary: [summaryRow()],
						}),
					),
				),
			)
			assert.isUndefined(result.spanlessOccurrences)
			assert.isFalse(Arr.some(captured.pipeCalls, (c) => c.pipe === "errorDetailSpanlessOccurrences"))
		}),
	)

	it.effect("reads occurrences with no span when the anchored sample starts before the summary", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			// Last seen one hour into the summary, so the six-hour sample starts five hours before it.
			const result = yield* errorDetail({
				fingerprintHash: "123",
				timeRange: { startTime: "2026-04-08 00:00:00", endTime: "2026-04-08 06:00:00" },
				anchorWithin: { startTime: "2026-04-01 00:00:00", endTime: "2026-05-01 00:00:00" },
			}).pipe(
				Effect.provide(
					makeLayer(
						makeMockExecutor(captured, [], {
							errorFingerprintSummary: [summaryRow({ lastSeen: "2026-04-01 01:00:00" })],
							errorDetailSpanlessOccurrences: [
								{
									timestamp: "2026-03-31 23:00:00",
									traceId: "",
									serviceName: "worker",
									errorLabel: "TimeoutError",
									exceptionType: "TimeoutError",
									exceptionMessage: "job timed out",
								},
							],
						}),
					),
				),
			)
			const read = Option.getOrThrow(
				Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "errorDetailSpanlessOccurrences"),
			)
			assert.include(String(read.params.sql), "2026-03-31 19:00:00")
			assert.deepStrictEqual(
				Arr.map(result.spanlessOccurrences ?? [], (o) => o.timestamp),
				["2026-03-31T23:00:00.000Z"],
			)
		}),
	)

	it.effect("does not read occurrences with no span for an error last seen as the summary ends", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			// The sample ends a minute past the last occurrence, so past the summary; nothing is there.
			const result = yield* errorDetail({
				fingerprintHash: "123",
				timeRange: { startTime: "2026-04-08 00:00:00", endTime: "2026-04-08 06:00:00" },
				anchorWithin: { startTime: "2026-04-01 00:00:00", endTime: "2026-05-01 00:00:00" },
			}).pipe(
				Effect.provide(
					makeLayer(
						makeMockExecutor(captured, [], {
							errorFingerprintSummary: [summaryRow({ lastSeen: "2026-04-30 23:59:30" })],
						}),
					),
				),
			)
			assert.isUndefined(result.spanlessOccurrences)
			assert.isFalse(Arr.some(captured.pipeCalls, (c) => c.pipe === "errorDetailSpanlessOccurrences"))
		}),
	)

	it.effect("labels an exception-less error by its span and lists error logs first", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const row = {
				...traceRow("t1", "2026-04-03 12:00:00"),
				errorLabel: "Unknown Error",
				exceptionType: "",
				exceptionMessage: "",
				errorMessage: "",
				errorSpanName: "GET /api/org",
				errorModel: "",
				errorHttpMethod: "GET",
				errorHttpRoute: "",
				errorHttpStatus: "404",
			}
			const logs = [
				{ timestamp: "2026-04-03 12:00:03", severityText: "Info", body: "Tool completed" },
				{ timestamp: "2026-04-03 12:00:01", severityText: "Error", body: "lookup failed" },
			]
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(makeLayer(makeMockExecutor(captured, [row], {}, logs))),
			)
			assert.strictEqual(result.error?.label, "GET 404 /api/org")
			assert.deepStrictEqual(
				Arr.map(Arr.getUnsafe(result.traces, 0).logs, (l) => l.body),
				["lookup failed", "Tool completed"],
			)
			assert.strictEqual(
				Arr.getUnsafe(result.traces, 0).errorSpan?.attributes["http.response.status_code"],
				"404",
			)
		}),
	)

	it.effect("keeps each correlated log's cause attributes, and only those", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const logs = [
				{
					timestamp: "2026-04-03 12:00:01",
					severityText: "Error",
					body: "request failed",
					logAttributes: JSON.stringify({
						"log.error": "pq: too many connections",
						"http.route": "/api/org",
					}),
				},
				{
					timestamp: "2026-04-03 12:00:02",
					severityText: "Info",
					body: "retrying",
					logAttributes: "{}",
				},
			]
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(
					makeLayer(makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00")], {}, logs)),
				),
			)
			assert.deepStrictEqual(
				Arr.map(Arr.getUnsafe(result.traces, 0).logs, (l) => l.keyAttributes),
				[{ "log.error": "pq: too many connections" }, undefined],
			)
		}),
	)

	it.effect("names fingerprints that fire in the same traces", () =>
		Effect.gen(function* () {
			const captured: CapturedCalls = { pipeCalls: [] }
			const result = yield* errorDetail({ fingerprintHash: "123", timeRange }).pipe(
				Effect.provide(
					makeLayer(
						makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00")], {
							errorCooccurringFingerprints: [
								{
									fingerprintHash: "999",
									errorLabel: "OtlpIngestError",
									serviceName: "api",
									traces: 1,
									count: 1,
								},
							],
						}),
					),
				),
			)
			assert.deepStrictEqual(result.related, [
				{ fingerprintHash: "999", label: "OtlpIngestError", serviceName: "api", traces: 1 },
			])
			const related = Option.getOrThrow(
				Arr.findFirst(captured.pipeCalls, (c) => c.pipe === "errorCooccurringFingerprints"),
			)
			assert.include(String(related.params.sql), "'t1'")
		}),
	)

	it.effect("warms the route before fanning out when warmRoute is provided", () =>
		Effect.gen(function* () {
			const events: string[] = []
			const captured: CapturedCalls = { pipeCalls: [] }
			const base = makeMockExecutor(captured, [traceRow("t1", "2026-04-03 12:00:00")])
			const executor: WarehouseExecutorApi = {
				...base,
				warmRoute: Effect.sync(() => {
					events.push("warmRoute")
				}),
				compiledQuery: (compiled, options) =>
					Effect.sync(() => {
						events.push(`compiled:${options?.context ?? ""}`)
					}).pipe(Effect.andThen(base.compiledQuery(compiled, options))),
				query: <P extends Parameters<WarehouseExecutorApi["query"]>[0]>(
					pipe: P,
					params: Record<string, unknown>,
					options?: Parameters<WarehouseExecutorApi["query"]>[2],
				) =>
					Effect.sync(() => {
						events.push(`query:${pipe}`)
					}).pipe(Effect.andThen(base.query(pipe, params, options))),
			}

			yield* errorDetail({ fingerprintHash: "123", timeRange, includeTimeseries: true }).pipe(
				Effect.provide(makeLayer(executor)),
			)

			assert.strictEqual(events[0], "warmRoute")
		}),
	)
})
