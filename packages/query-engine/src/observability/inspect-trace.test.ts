import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { inspectTrace } from "./inspect-trace"

import { WarehouseExecutor } from "./WarehouseExecutor"
import type { WarehouseExecutorApi } from "./WarehouseExecutor"
import { compiledQueryOf } from "../execution/compiled-input"
import { OrgId } from "@maple/domain"
import { WarehouseQuotaExceededError } from "@maple/domain/http/warehouse-errors"

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
const NOW = Date.parse("2026-04-10T00:00:00Z")

interface Captured {
	pipeCalls: Array<{ pipe: string; params: Record<string, unknown> }>
	probes: string[]
	counts: string[]
}

const spanRow = {
	traceId: TRACE_ID,
	spanId: "b7ad6b7169203331",
	parentSpanId: "",
	spanName: "GET /orders",
	rawSpanName: "http.server GET",
	serviceName: "api",
	spanKind: "Server",
	durationMs: 12,
	startTime: "2026-03-20 08:00:00.000000000",
	statusCode: "Unset",
	statusMessage: "",
	spanAttributes: JSON.stringify({
		"http.request.method": "GET",
		"http.route": "/orders",
		"http.response.status_code": "200",
		"cache.result": "hit",
	}),
	resourceAttributes: "{}",
	relationship: "related",
}

/** The end of the hour around the hint the widening tests pass (12:00). */
const HINTED_END = "2026-04-09 13:00:00"
const LONG_TRACE_HINT = { timestampHint: DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-09T12:00:00Z")) }
/** Index rows of a trace that ran hours past that hinted hour. */
const LONG_TRACE_ROWS = ["2026-04-09 11:50:00", "2026-04-09 15:30:00"]

const probeBound = (sql: string, op: ">=" | "<") => new RegExp(`Timestamp ${op} '([^']+)'`).exec(sql)?.[1]

/**
 * `span_hierarchy` answers only inside `window` (the trace's real location);
 * the probe aggregates the trace_index rows (`indexRows`, or the one at `probeTimestamp`)
 * that its bounds can see.
 */
const makeExecutor = (
	captured: Captured,
	opts: {
		window?: { start: string; end: string }
		probeTimestamp?: string
		indexRows?: ReadonlyArray<string>
		/** Spans a covering read returns (default one); `totalSpans` answers the count read. */
		spans?: number
		totalSpans?: number
		/** Answer every read, not only one that covers `window`. */
		anyWindow?: boolean
		/** What a read wider than the hinted hour answers: a span count, a failure, or nothing. */
		wide?: number | "fail" | "hang"
		/** The count read never answers. */
		countHangs?: boolean
		/** Every index probe runs past its budget. */
		probeOverBudget?: boolean
		/** Run by a read that never answers, once it is waiting. */
		onHang?: Effect.Effect<unknown>
	},
): WarehouseExecutorApi => ({
	orgId: OrgId.make("org_test"),
	compiledQuery: (compiled) => compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
	compiledQueryFirst: (compiled) => {
		const query = compiledQueryOf(compiled)
		if (Str.includes("AS spanCount")(query.sql)) {
			captured.counts.push(query.sql)
			if (opts.countHangs === true) return Effect.andThen(opts.onHang ?? Effect.void, Effect.never)
			return query.decodeFirstRow([{ spanCount: opts.totalSpans ?? 0 }]).pipe(Effect.orDie)
		}
		captured.probes.push(query.sql)
		if (opts.probeOverBudget === true)
			return Effect.fail(
				new WarehouseQuotaExceededError({
					message: "the index probe ran past its time limit",
					pipeName: "traceLocateProbe",
					setting: "max_execution_time",
				}),
			)
		const lower = probeBound(query.sql, ">=")
		const upper = probeBound(query.sql, "<")
		const rows = opts.indexRows ?? (opts.probeTimestamp === undefined ? [] : [opts.probeTimestamp])
		const visible = Arr.sort(
			Arr.filter(
				rows,
				(ts) => (lower === undefined || ts >= lower) && (upper === undefined || ts < upper),
			),
			Str.Order,
		)
		return query
			.decodeFirstRow(
				visible.length > 0
					? [{ traceId: "probe", timestamp: visible[0], endTimestamp: visible[visible.length - 1] }]
					: [],
			)
			.pipe(Effect.orDie)
	},
	query: (pipe: string, params: Record<string, unknown>) => {
		captured.pipeCalls.push({ pipe, params })
		const inWindow =
			opts.anyWindow === true ||
			(opts.window !== undefined &&
				String(params.start_time) <= opts.window.start &&
				String(params.end_time) >= opts.window.end)
		const isWide = opts.wide !== undefined && String(params.end_time) !== HINTED_END
		if (pipe === "span_hierarchy" && isWide && opts.wide === "fail")
			return Effect.fail(
				new WarehouseQuotaExceededError({
					message: "span_hierarchy ran past its time limit",
					pipeName: "span_hierarchy",
					setting: "max_execution_time",
				}),
			)
		if (pipe === "span_hierarchy" && isWide && opts.wide === "hang")
			return Effect.andThen(opts.onHang ?? Effect.void, Effect.never)
		const count = isWide && typeof opts.wide === "number" ? opts.wide : (opts.spans ?? 1)
		const data: ReadonlyArray<Record<string, unknown>> =
			pipe === "span_hierarchy" && inWindow
				? Arr.makeBy(count, (index) =>
						index === 0
							? spanRow
							: { ...spanRow, spanId: Str.padStart(16, "0")(index.toString(16)) },
					)
				: []
		return Effect.succeed({ data: data as ReadonlyArray<never> })
	},
})

const run = (executor: WarehouseExecutorApi, options?: Parameters<typeof inspectTrace>[1]) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(NOW)
		return yield* inspectTrace(TRACE_ID, options).pipe(Effect.provideService(WarehouseExecutor, executor))
	})

const hierarchyCalls = (captured: Captured) =>
	Arr.filter(captured.pipeCalls, (c) => c.pipe === "span_hierarchy")

/** A timestamp hint far from where the fixture trace actually is. */
const STALE_HINT = DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-05T12:00:00Z"))

describe("inspectTrace", () => {
	it.effect("locates a recent trace in the last day's partitions, then reads only its own hours", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					window: { start: "2026-04-09 12:00:00", end: "2026-04-09 12:00:00" },
					probeTimestamp: "2026-04-09 12:00:00.250000000",
				}),
			)
			assert.strictEqual(result.spanCount, 1)
			// The hit tier, then the day just below its edge for earlier spans of the same trace.
			assert.lengthOf(captured.probes, 2)
			assert.include(captured.probes[1], "Timestamp >= '2026-04-08 00:00:00'")
			assert.include(captured.probes[1], "Timestamp < '2026-04-09 00:00:00'")
			assert.include(
				captured.probes[0],
				"Bucket >= toStartOfFiveMinutes(toDateTime64('2026-04-09 00:00:00', 9))",
			)
			assert.lengthOf(hierarchyCalls(captured), 1)
			assert.deepStrictEqual(result.scanned, {
				startTime: "2026-04-09 11:00:00",
				endTime: "2026-04-09 13:00:00",
				widened: false,
			})
		}),
	)

	it.effect("rejects a padded trace id before reading the warehouse", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const error = yield* inspectTrace(` ${TRACE_ID} `).pipe(
				Effect.provideService(WarehouseExecutor, makeExecutor(captured, {})),
				Effect.flip,
			)
			assert.strictEqual(error._tag, "SchemaError")
			assert.lengthOf(captured.pipeCalls, 0)
			assert.lengthOf(captured.probes, 0)
		}),
	)

	it.effect("walks back a day at a time while a long trace still has rows below the tier edge", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					window: { start: "2026-04-07 22:00:00", end: "2026-04-09 02:00:00" },
					indexRows: ["2026-04-07 22:00:00", "2026-04-08 12:00:00", "2026-04-09 02:00:00"],
				}),
			)
			assert.strictEqual(result.spanCount, 1)
			// The day tier, two days below its edge that hold rows, and the empty day that stops the walk.
			assert.lengthOf(captured.probes, 4)
			assert.include(captured.probes[3], "Timestamp >= '2026-04-06 00:00:00'")
			assert.deepStrictEqual(result.scanned, {
				startTime: "2026-04-07 21:00:00",
				endTime: "2026-04-09 03:00:00",
				widened: false,
			})
		}),
	)

	it.effect("finds a trace from the last week in the second tier, bounded to its days", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					window: { start: "2026-04-07 08:00:00", end: "2026-04-07 08:00:00" },
					probeTimestamp: "2026-04-07 08:00:00.250000000",
				}),
			)
			assert.strictEqual(result.spanCount, 1)
			assert.lengthOf(captured.probes, 3)
			assert.include(captured.probes[1], "Timestamp >= '2026-04-03 00:00:00'")
			assert.include(captured.probes[1], "Timestamp < '2026-04-09 00:00:00'")
			assert.include(captured.probes[1], "Bucket < toDateTime64('2026-04-09 00:00:00', 9)")
			assert.lengthOf(hierarchyCalls(captured), 1)
		}),
	)

	it.effect("finds a trace older than a week in the month tier", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					window: { start: "2026-03-20 08:00:00", end: "2026-03-20 08:00:00" },
					probeTimestamp: "2026-03-20 08:00:00.250000000",
				}),
			)
			assert.strictEqual(result.spanCount, 1)
			// Day and week miss, the month tier holds it, and the day below that tier is checked.
			assert.lengthOf(captured.probes, 4)
			assert.include(captured.probes[2], "Timestamp >= '2026-03-11 00:00:00'")
			assert.include(captured.probes[2], "Timestamp < '2026-04-03 00:00:00'")
			// No probe reaches the 730-day edge.
			assert.isFalse(Arr.some(captured.probes, Str.includes("2024-04-10")))
			const [read] = hierarchyCalls(captured)
			assert.lengthOf(hierarchyCalls(captured), 1)
			assert.strictEqual(read?.params.start_time, "2026-03-20 07:00:00")
			assert.strictEqual(read?.params.end_time, "2026-03-20 09:00:00")
		}),
	)

	it.effect("reaches a trace past 30 days unless the org's horizon is shorter", () =>
		Effect.gen(function* () {
			// 68 days before NOW.
			const stored = {
				window: { start: "2026-02-01 08:00:00", end: "2026-02-01 08:00:00" },
				probeTimestamp: "2026-02-01 08:00:00.250000000",
			}
			const within30Days = yield* run(makeExecutor({ pipeCalls: [], probes: [], counts: [] }, stored), {
				widenedLookbackHours: 30 * 24,
			})
			assert.strictEqual(within30Days.spanCount, 0)

			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const kept = yield* run(makeExecutor(captured, stored), { widenedLookbackHours: 90 * 24 })
			assert.strictEqual(kept.spanCount, 1)
			// 90 days before NOW bounds the tier that holds it.
			assert.include(captured.probes[3], "Timestamp >= '2026-01-10 00:00:00'")
			const [read] = hierarchyCalls(captured)
			assert.strictEqual(read?.params.start_time, "2026-02-01 07:00:00")

			// A caller that does not know the horizon reaches it too.
			const byDefault = yield* run(makeExecutor({ pipeCalls: [], probes: [], counts: [] }, stored))
			assert.strictEqual(byDefault.spanCount, 1)
		}),
	)

	it.effect("returns empty after every tier misses when the trace is nowhere", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(makeExecutor(captured, {}))
			assert.strictEqual(result.spanCount, 0)
			// 24h, 7d, 30d, 90d, 365d, then the rest of the 730 days.
			assert.lengthOf(captured.probes, 6)
			// trace_index is written with the spans, so a miss there skips the span read.
			assert.lengthOf(captured.pipeCalls, 0)
			assert.deepStrictEqual(result.scanned, {
				startTime: "2024-04-10 00:00:00",
				endTime: "2026-04-10 00:00:00",
				widened: false,
			})
		}),
	)

	it.effect("widens when a timestamp hint misses the trace and reports what it scanned", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					window: { start: "2026-03-20 08:00:00", end: "2026-03-20 08:00:00" },
					probeTimestamp: "2026-03-20 08:00:00.250000000",
				}),
				{ timestampHint: STALE_HINT },
			)
			assert.strictEqual(result.spanCount, 1)
			// The index check beside the hinted read sees a day either side of it and finds nothing.
			assert.lengthOf(captured.probes, 5)
			assert.include(captured.probes[0], "Timestamp >= '2026-04-04 11:00:00'")
			assert.include(captured.probes[0], "Timestamp < '2026-04-06 13:00:00'")
			// A hint read nothing near now, so the tiers start open-ended at the last day.
			assert.notInclude(captured.probes[1], "Timestamp <")
			assert.strictEqual(hierarchyCalls(captured)[0]?.params.start_time, "2026-04-05 11:00:00")
			assert.deepStrictEqual(result.scanned, {
				startTime: "2026-03-20 07:00:00",
				endTime: "2026-03-20 09:00:00",
				widened: true,
			})
		}),
	)

	it.effect("checks a hinted read against the index once, and reads once when the trace fits", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					window: { start: "2026-04-09 12:00:00", end: "2026-04-09 12:00:00" },
					indexRows: ["2026-04-09 11:58:00", "2026-04-09 12:20:00"],
				}),
				{ timestampHint: DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-09T12:00:00Z")) },
			)
			assert.strictEqual(result.spanCount, 1)
			assert.lengthOf(captured.probes, 1)
			assert.include(captured.probes[0], "Timestamp >= '2026-04-08 11:00:00'")
			assert.include(captured.probes[0], "Timestamp < '2026-04-10 13:00:00'")
			assert.lengthOf(hierarchyCalls(captured), 1)
			assert.strictEqual(result.scanned?.widened, false)
		}),
	)

	it.effect("widens a hinted read to the trace's bounds when the trace runs past the hint", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					// The hinted hour holds spans too, so the first read is not a miss.
					anyWindow: true,
					indexRows: ["2026-04-09 11:50:00", "2026-04-09 15:30:00"],
				}),
				{ timestampHint: DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-09T12:00:00Z")) },
			)
			assert.strictEqual(result.spanCount, 1)
			// One index check: the day it reaches past the hint runs up to now, so nothing is walked.
			assert.lengthOf(captured.probes, 1)
			const reads = hierarchyCalls(captured)
			assert.lengthOf(reads, 2)
			assert.strictEqual(reads[0]?.params.end_time, "2026-04-09 13:00:00")
			assert.deepStrictEqual(result.scanned, {
				startTime: "2026-04-09 10:50:00",
				endTime: "2026-04-09 16:30:00",
				widened: true,
			})
		}),
	)

	it.effect("follows a trace that began days before the hint back to its first span", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					anyWindow: true,
					indexRows: [
						"2026-04-07 08:00:00",
						"2026-04-07 20:00:00",
						"2026-04-08 20:00:00",
						"2026-04-09 11:50:00",
					],
				}),
				LONG_TRACE_HINT,
			)
			// The check, two earlier days that hold the trace, and the empty day that ends the walk.
			assert.lengthOf(captured.probes, 4)
			assert.strictEqual(result.scanned?.startTime, "2026-04-07 07:00:00")
			assert.strictEqual(result.scanned?.widened, true)
		}),
	)

	it.effect("follows a trace that ran days past the hint forward to its last span", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, {
					anyWindow: true,
					indexRows: ["2026-04-06 11:50:00", "2026-04-07 10:00:00", "2026-04-08 09:00:00"],
				}),
				{ timestampHint: DateTime.toDateUtc(DateTime.makeUnsafe("2026-04-06T12:00:00Z")) },
			)
			// The check, the next day that holds the trace, and the empty day that ends the walk.
			assert.lengthOf(captured.probes, 3)
			assert.deepStrictEqual(result.scanned, {
				startTime: "2026-04-06 10:50:00",
				endTime: "2026-04-08 10:00:00",
				widened: true,
			})
		}),
	)

	it.effect("flags a trace past the span cap and reports its real span count", () =>
		Effect.gen(function* () {
			const located = {
				window: { start: "2026-04-09 12:00:00", end: "2026-04-09 12:00:00" },
				probeTimestamp: "2026-04-09 12:00:00",
			}
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, { ...located, spans: 5001, totalSpans: 182_340 }),
			)
			assert.strictEqual(result.truncated, true)
			assert.strictEqual(result.spanCount, 5000)
			assert.strictEqual(result.totalSpanCount, 182_340)
			assert.lengthOf(captured.counts, 1)
			assert.include(captured.counts[0], "Timestamp >= '2026-04-09 11:00:00'")

			const whole: Captured = { pipeCalls: [], probes: [], counts: [] }
			const complete = yield* run(makeExecutor(whole, { ...located, spans: 3 }))
			assert.strictEqual(complete.truncated, false)
			assert.strictEqual(complete.totalSpanCount, 3)
			assert.lengthOf(whole.counts, 0)
		}),
	)

	/** Reads `rows` as the hierarchy and `signals` as the per-span signals of one explicit window. */
	const signalExecutor = (
		rows: ReadonlyArray<Record<string, unknown>>,
		signals: ReadonlyArray<Record<string, unknown>> | "fail",
		seen: Array<string> = [],
	): WarehouseExecutorApi => ({
		orgId: OrgId.make("org_test"),
		compiledQuery: (compiled) => {
			seen.push(compiledQueryOf(compiled).sql)
			return signals === "fail"
				? Effect.fail(
						new WarehouseQuotaExceededError({
							message: "the signals read ran past its time limit",
							pipeName: "traceSpanSignals",
							setting: "max_execution_time",
						}),
					)
				: compiledQueryOf(compiled).decodeRows(signals).pipe(Effect.orDie)
		},
		compiledQueryFirst: (compiled) => compiledQueryOf(compiled).decodeFirstRow([]).pipe(Effect.orDie),
		query: (pipe) =>
			Effect.succeed({ data: (pipe === "span_hierarchy" ? rows : []) as ReadonlyArray<never> }),
	})
	const WINDOW = { timeRange: { startTime: "2026-04-09 11:00:00", endTime: "2026-04-09 13:00:00" } }
	const CHILD_ID = "c0ffee0000000001"
	const signalRow = {
		spanId: spanRow.spanId,
		spanStart: "2026-03-20 08:00:00.000000000",
		sampleRate: 1,
		eventCount: 0,
		eventNames: "[]",
		exceptionCount: 0,
		exceptionType: "",
		exceptionMessage: "",
	}

	it.effect("marks the spans that recorded events, with the first exception summarised", () =>
		Effect.gen(function* () {
			const result = yield* run(
				signalExecutor(
					[spanRow, { ...spanRow, spanId: CHILD_ID, parentSpanId: spanRow.spanId }],
					[
						{
							...signalRow,
							spanId: CHILD_ID,
							eventCount: 3,
							eventNames: JSON.stringify(["retry", "exception", "retry"]),
							exceptionCount: 1,
							exceptionType: "TimeoutError",
							exceptionMessage: "upstream timed out",
						},
					],
				),
				WINDOW,
			)
			assert.strictEqual(result.signalsRead, true)
			assert.isUndefined(result.spans[0]?.events)
			assert.isUndefined(result.spans[0]?.sampleRate)
			assert.deepStrictEqual(result.spans[0]?.children[0]?.events, {
				count: 3,
				names: ["retry", "exception", "retry"],
				exceptionCount: 1,
				exception: { type: "TimeoutError", message: "upstream timed out" },
			})
		}),
	)

	it.effect("reads the signals of this trace over the window the tree was read from", () =>
		Effect.gen(function* () {
			const seen: Array<string> = []
			yield* run(signalExecutor([spanRow], [], seen), WINDOW)
			assert.lengthOf(seen, 1)
			assert.include(seen[0], " AS exceptionCount")
			assert.include(seen[0], `traces.TraceId = '${TRACE_ID}'`)
			assert.include(seen[0], "traces.Timestamp >= '2026-04-09 11:00:00'")
			assert.include(seen[0], "traces.Timestamp <= '2026-04-09 13:00:00'")
		}),
	)

	it.effect("says the trace's bounds were not checked when the wider read fails", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, { anyWindow: true, indexRows: LONG_TRACE_ROWS, wide: "fail" }),
				LONG_TRACE_HINT,
			)
			assert.strictEqual(result.spanCount, 1)
			assert.strictEqual(result.boundsUnchecked, true)
			assert.isUndefined(result.keptHintWindow)
		}),
	)

	it.effect("says the trace's bounds were not checked when the index probe runs past its budget", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, { anyWindow: true, probeOverBudget: true }),
				LONG_TRACE_HINT,
			)
			assert.strictEqual(result.spanCount, 1)
			assert.strictEqual(result.boundsUnchecked, true)
			assert.isUndefined(result.keptHintWindow)
		}),
	)

	it.effect("leaves both flags unset for a hinted trace that fits its window", () =>
		Effect.gen(function* () {
			const captured: Captured = { pipeCalls: [], probes: [], counts: [] }
			const result = yield* run(
				makeExecutor(captured, { anyWindow: true, indexRows: ["2026-04-09 12:00:00"] }),
				LONG_TRACE_HINT,
			)
			assert.strictEqual(result.spanCount, 1)
			assert.isUndefined(result.boundsUnchecked)
			assert.isUndefined(result.keptHintWindow)
		}),
	)
})
