import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Logger, Option, Ref, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { ServiceOperationsRequest, WarehouseConfigError, type TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import { makeRecordingTracer, spansNamed } from "@maple/backend/testing/recording-tracer"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import type { QueryEngineServiceApi } from "@maple/backend/services/warehouse/QueryEngineService"
import { makeDashboardReads, withinBudget } from "./dashboard-reads"

const TRACE_ID = "7f3a4b5c6d7e8f901234567890abcdef"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_dashboard_reads"),
	userId: Schema.decodeSync(UserId)("user_dashboard_reads"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const spanRow = (spanId: string) => ({
	traceId: TRACE_ID,
	spanId,
	parentSpanId: "",
	spanName: "GET /checkout",
	rawSpanName: "http.server GET",
	serviceName: "api",
	spanKind: "Server",
	durationMs: 12,
	startTime: "2026-07-15 12:00:00.000",
	statusCode: "Ok",
	statusMessage: "",
	spanAttributes: "{}",
	resourceAttributes: "{}",
	relationship: "related",
})

const wideReadFailure = new WarehouseConfigError({
	message: "widened hierarchy read failed",
	pipeName: "spanHierarchy",
})

/** The hinted window the widening tests read first. */
const HINT_START = "2026-07-15 11:30:00"
const HINT_END = "2026-07-15 12:30:00"
/** Index bounds of a trace that ran hours past that window. */
const LONG_TRACE = [
	{ traceId: TRACE_ID, timestamp: "2026-07-15 11:45:00", endTimestamp: "2026-07-15 16:10:00" },
]

const probeRow = (timestamp: string, endTimestamp: string) => ({ traceId: TRACE_ID, timestamp, endTimestamp })

type Rows = ReadonlyArray<Record<string, unknown>>

/** A warehouse answering from `rowsFor`, recording every statement it ran. */
const makeWarehouse = (rowsFor: (sql: string) => Effect.Effect<Rows, WarehouseConfigError>) => {
	const statements: string[] = []
	const decode = (compiled: CompiledQueryInput<unknown>) => {
		const query = compiledQueryOf(compiled)
		statements.push(query.sql)
		return rowsFor(query.sql).pipe(Effect.flatMap((rows) => query.decodeRows(rows).pipe(Effect.orDie)))
	}
	const warehouse = makeWarehouseServiceStub({
		// SAFETY: these reads hand the stub a plain compiled query, never a capability compile.
		compiledQuery: ((_tenant: unknown, compiled: CompiledQueryInput<unknown>) =>
			decode(compiled)) as never,
		// SAFETY: as above.
		compiledQueryFirst: ((_tenant: unknown, compiled: CompiledQueryInput<unknown>) =>
			decode(compiled).pipe(Effect.map((rows) => Option.fromNullishOr(rows[0])))) as never,
	})
	return { warehouse, statements }
}

/**
 * Probes and hierarchy reads: the recent probe, the full probe, then the spans. `nearProbe`
 * answers the probe bounded on both sides (a caller window), `totalSpans` the count read.
 */
const traceWarehouse = (options: {
	readonly recentProbe: Rows
	readonly fullProbe: Rows
	readonly nearProbe?: Rows
	readonly spans: number
	readonly totalSpans?: number
	/** What a hierarchy read past the caller's window (the widened one) answers instead. */
	readonly wide?: number | WarehouseConfigError
	/** A read that never answers: a count (any, or the widened one), the widened hierarchy read, or the window check. */
	readonly stalled?: "count" | "wideCount" | "wide" | "check"
}) =>
	makeWarehouse((sql) => {
		if (Str.includes("AS relationship")(sql)) {
			const wide = Str.includes(HINT_END)(sql) ? undefined : options.wide
			if (wide !== undefined && typeof wide !== "number") return Effect.fail(wide)
			if (wide !== undefined && options.stalled === "wide") return Effect.never
			return Effect.succeed(
				// A widened read's span ids are padded with `f`, so a test can tell whose rows came back.
				Array.from({ length: wide ?? options.spans }, (_, index) =>
					spanRow(Str.padStart(16, wide === undefined ? "0" : "f")(index.toString(16))),
				),
			)
		}
		if (Str.includes("AS spanCount")(sql)) {
			if (options.stalled === "count") return Effect.never
			if (options.stalled === "wideCount" && !Str.includes(HINT_END)(sql)) return Effect.never
			return Effect.succeed([{ spanCount: options.totalSpans ?? options.spans }])
		}
		if (Str.includes("MinTimestamp <")(sql))
			return options.stalled === "check" ? Effect.never : Effect.succeed(options.nearProbe ?? [])
		return Effect.succeed(Str.includes("MaxTimestamp >=")(sql) ? options.recentProbe : options.fullProbe)
	})

/** Collects the message of every log line the wrapped effect writes. */
const captureLogs = () => {
	const messages: string[] = []
	const layer = Logger.layer([Logger.make(({ message }) => void messages.push(String(message)))])
	return { messages, layer }
}

const hierarchyStatements = (statements: ReadonlyArray<string>) =>
	Arr.filter(statements, (sql) => Str.includes("AS relationship")(sql))

interface CacheCall {
	readonly route: string
	/** The TTL the write would get for the computed value, when the read sets one. */
	readonly ttlSeconds: number | undefined
}

/** The query engine as the reads see it: `cachedDirect` runs the compute and records the call. */
const makeQueryEngine = (
	calls: CacheCall[],
	wrap: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E> = (effect) => effect,
): QueryEngineServiceApi => ({
	execute: () => Effect.die("execute is not used by these reads"),
	evaluate: () => Effect.die("evaluate is not used by these reads"),
	evaluateSeries: () => Effect.die("evaluateSeries is not used by these reads"),
	cachedDirect: (_tenant, route, _payload, effect, _policy, _schema, ttlSecondsFor) =>
		wrap(effect).pipe(
			Effect.tap((value) =>
				Effect.sync(() => calls.push({ route, ttlSeconds: ttlSecondsFor?.(value) })),
			),
		),
})

const hierarchyStatement = (statements: ReadonlyArray<string>) =>
	Option.getOrUndefined(Arr.findFirst(statements, (sql) => Str.includes("AS relationship")(sql)))

describe("makeDashboardReads.spanHierarchy", () => {
	it.effect("reads the caller's window without probing", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({ recentProbe: [], fullProbe: [], spans: 1 })
			const calls: CacheCall[] = []
			const result = yield* makeDashboardReads({
				warehouse,
				queryEngine: makeQueryEngine(calls),
			}).spanHierarchy(tenant, {
				traceId: TRACE_ID,
				startTime: "2026-07-15 11:30:00",
				endTime: "2026-07-15 12:30:00",
			})
			expect(result.rows).toHaveLength(1)
			expect(result.truncated).toBe(false)
			expect(result.totalSpanCount).toBe(1)
			expect(Arr.map(calls, (call) => call.route)).toEqual(["spanHierarchy"])
			// The spans, and one index lookup that confirms the window holds the whole trace.
			expect(statements).toHaveLength(2)
			expect(hierarchyStatements(statements)).toHaveLength(1)
			expect(hierarchyStatement(statements)).toContain("'2026-07-15 11:30:00'")
		}),
	)

	it.effect("keeps the caller's window when the index holds the trace inside it", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: [probeRow("2026-07-15 11:45:00", "2026-07-15 12:20:00")],
				spans: 1,
			})
			yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) }).spanHierarchy(tenant, {
				traceId: TRACE_ID,
				startTime: "2026-07-15 11:30:00",
				endTime: "2026-07-15 12:30:00",
			})
			expect(statements).toHaveLength(2)
			expect(hierarchyStatements(statements)).toHaveLength(1)
		}),
	)

	it.effect("widens a caller window the trace runs past, to the trace's own bounds", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-07-20T12:00:00Z")))
			const bounds = [probeRow("2026-07-15 11:45:00", "2026-07-15 16:10:00")]
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: bounds,
				nearProbe: bounds,
				spans: 1,
			})
			const result = yield* makeDashboardReads({
				warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, {
				traceId: TRACE_ID,
				startTime: "2026-07-15 11:30:00",
				endTime: "2026-07-15 12:30:00",
			})
			expect(result.rows).toHaveLength(1)
			const reads = hierarchyStatements(statements)
			expect(reads).toHaveLength(2)
			expect(reads[1]).toContain("'2026-07-15 10:45:00'")
			expect(reads[1]).toContain("'2026-07-15 17:10:00'")
		}),
	)

	it.effect("covers spans that start long after the root, an hour past the last one", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: [probeRow("2026-06-01 08:00:00", "2026-06-01 09:30:00")],
				spans: 1,
			})
			yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) }).spanHierarchy(tenant, {
				traceId: TRACE_ID,
			})
			expect(statements).toHaveLength(3)
			const hierarchy = hierarchyStatement(statements)
			expect(hierarchy).toContain("'2026-06-01 07:00:00'")
			expect(hierarchy).toContain("'2026-06-01 10:30:00'")
		}),
	)

	it.effect("asks the full probe when the recent one starts at its own cutoff", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-07-15T12:00:00Z")))
			const { warehouse, statements } = traceWarehouse({
				// The recent probe cannot see the rows before 2026-07-13 12:00.
				recentProbe: [probeRow("2026-07-13 12:05:00", "2026-07-13 12:20:00")],
				fullProbe: [probeRow("2026-07-13 11:00:00", "2026-07-13 12:20:00")],
				spans: 1,
			})
			yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) }).spanHierarchy(tenant, {
				traceId: TRACE_ID,
			})
			expect(statements).toHaveLength(3)
			expect(hierarchyStatement(statements)).toContain("'2026-07-13 10:00:00'")
		}),
	)

	it.effect("keeps the hinted spans when the widened read fails", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: LONG_TRACE,
				spans: 3,
				wide: wideReadFailure,
			})
			const result = yield* makeDashboardReads({
				warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, { traceId: TRACE_ID, startTime: HINT_START, endTime: HINT_END })
			expect(hierarchyStatements(statements)).toHaveLength(2)
			expect(result.rows).toHaveLength(3)
			expect(result.truncated).toBe(false)
			// Three spans of a longer trace: their number is not the trace's.
			expect(result.totalSpanCount).toBeUndefined()
		}),
	)

	it.effect("keeps the spans around the hint when the widened read is past the cap", () =>
		Effect.gen(function* () {
			const { warehouse } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: LONG_TRACE,
				spans: 3,
				wide: 5001,
				totalSpans: 182_340,
			})
			const result = yield* makeDashboardReads({
				warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, { traceId: TRACE_ID, startTime: HINT_START, endTime: HINT_END })
			// The wide read would hold the trace's earliest 5,000 spans, not the hinted ones.
			expect(result.rows).toHaveLength(3)
			expect(result.truncated).toBe(true)
			expect(result.totalSpanCount).toBe(182_340)
		}),
	)

	it.effect("keeps the spans around the hint when the hinted read is past the cap too", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: LONG_TRACE,
				spans: 5001,
				wide: 6000,
				totalSpans: 182_340,
			})
			const result = yield* makeDashboardReads({
				warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, { traceId: TRACE_ID, startTime: HINT_START, endTime: HINT_END })
			expect(result.rows).toHaveLength(5000)
			expect(result.rows[0]?.spanId).toBe("0000000000000000")
			expect(result.truncated).toBe(true)
			expect(result.totalSpanCount).toBe(182_340)
			// No second span read: past the cap already, the wider window is only counted.
			expect(hierarchyStatements(statements)).toHaveLength(1)
		}),
	)

	it.effect("reports no total when a capped trace's wider count does not answer", () =>
		Effect.gen(function* () {
			const { warehouse } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: LONG_TRACE,
				spans: 5001,
				totalSpans: 7000,
				stalled: "wideCount",
			})
			const fiber = yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) })
				.spanHierarchy(tenant, { traceId: TRACE_ID, startTime: HINT_START, endTime: HINT_END })
				.pipe(Effect.forkChild)
			yield* TestClock.adjust("25 seconds")
			const result = yield* Fiber.join(fiber)
			expect(result.rows).toHaveLength(5000)
			expect(result.truncated).toBe(true)
			// 7,000 is the count inside the hint: part of a trace that runs wider, so not its total.
			expect(result.totalSpanCount).toBeUndefined()
		}),
	)

	it.effect("never narrows the caller's window when the trace only runs later", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: [probeRow("2026-07-15 13:40:00", "2026-07-15 16:10:00")],
				spans: 1,
			})
			yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) }).spanHierarchy(tenant, {
				traceId: TRACE_ID,
				startTime: HINT_START,
				endTime: HINT_END,
			})
			const wide = hierarchyStatements(statements)[1]
			expect(wide).toContain(`'${HINT_START}'`)
			expect(wide).toContain("'2026-07-15 17:10:00'")
			// One index check, and no trace-wide probe: the widening adds a single read.
			expect(statements).toHaveLength(3)
		}),
	)

	it.effect("keeps a settled recent probe without the every-partition fallback", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-07-15T12:00:00Z")))
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [probeRow("2026-07-15 10:00:00", "2026-07-15 10:05:00")],
				fullProbe: [],
				spans: 1,
			})
			yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) }).spanHierarchy(tenant, {
				traceId: TRACE_ID,
			})
			expect(statements).toHaveLength(2)
			expect(hierarchyStatement(statements)).toContain("'2026-07-15 11:05:00'")
		}),
	)

	it.effect("returns the capped spans uncounted when the count outlasts the request", () =>
		Effect.gen(function* () {
			const { warehouse } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				spans: 5001,
				stalled: "count",
			})
			const logs = captureLogs()
			const fiber = yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) })
				.spanHierarchy(tenant, { traceId: TRACE_ID })
				.pipe(Effect.provide(logs.layer), Effect.forkChild)
			// Under the engine's 30 s stop, which would lose the spans with the count.
			yield* TestClock.adjust("25 seconds")
			const result = yield* Fiber.join(fiber)
			expect(result.rows).toHaveLength(5000)
			expect(result.truncated).toBe(true)
			expect(result.totalSpanCount).toBeUndefined()
			expect(logs.messages).toEqual(["trace span count hit its deadline"])
		}),
	)

	it.effect("keeps the hinted spans when the widened read outlasts the request", () =>
		Effect.gen(function* () {
			const { warehouse } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: LONG_TRACE,
				spans: 3,
				wide: 40,
				stalled: "wide",
			})
			const logs = captureLogs()
			const fiber = yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) })
				.spanHierarchy(tenant, { traceId: TRACE_ID, startTime: HINT_START, endTime: HINT_END })
				.pipe(Effect.provide(logs.layer), Effect.forkChild)
			yield* TestClock.adjust("25 seconds")
			const result = yield* Fiber.join(fiber)
			expect(result.rows).toHaveLength(3)
			expect(result.rows[0]?.spanId).toBe("0000000000000000")
			expect(result.totalSpanCount).toBeUndefined()
			expect(logs.messages).toEqual(["widened trace read hit its deadline"])
		}),
	)

	it.effect("reads the hinted window, with a warning, when the window check is slow", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				nearProbe: LONG_TRACE,
				spans: 3,
				stalled: "check",
			})
			const logs = captureLogs()
			const fiber = yield* makeDashboardReads({ warehouse, queryEngine: makeQueryEngine([]) })
				.spanHierarchy(tenant, { traceId: TRACE_ID, startTime: HINT_START, endTime: HINT_END })
				.pipe(Effect.provide(logs.layer), Effect.forkChild)
			yield* TestClock.adjust("3 seconds")
			const result = yield* Fiber.join(fiber)
			expect(result.rows).toHaveLength(3)
			expect(hierarchyStatements(statements)).toHaveLength(1)
			expect(logs.messages).toEqual(["trace window check hit its budget"])
		}),
	)

	it.effect("reads one sentinel span past the cap to report truncation", () =>
		Effect.gen(function* () {
			const { warehouse, statements } = traceWarehouse({ recentProbe: [], fullProbe: [], spans: 5001 })
			const result = yield* makeDashboardReads({
				warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, { traceId: TRACE_ID })
			expect(result.truncated).toBe(true)
			expect(result.rows).toHaveLength(5000)
			// No probe hit, so the read stays unbounded rather than guessing a window.
			expect(hierarchyStatement(statements)).not.toContain("Timestamp >=")
		}),
	)

	it.effect("counts the spans of a truncated trace, and only of a truncated one", () =>
		Effect.gen(function* () {
			const counted = (statements: ReadonlyArray<string>) =>
				Arr.filter(statements, (sql) => Str.includes("AS spanCount")(sql))
			const truncated = traceWarehouse({
				recentProbe: [],
				fullProbe: [],
				spans: 5001,
				totalSpans: 182_340,
			})
			const result = yield* makeDashboardReads({
				warehouse: truncated.warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, { traceId: TRACE_ID })
			expect(result.totalSpanCount).toBe(182_340)
			expect(counted(truncated.statements)).toHaveLength(1)

			const whole = traceWarehouse({ recentProbe: [], fullProbe: [], spans: 5000 })
			const complete = yield* makeDashboardReads({
				warehouse: whole.warehouse,
				queryEngine: makeQueryEngine([]),
			}).spanHierarchy(tenant, { traceId: TRACE_ID })
			expect(complete.truncated).toBe(false)
			expect(complete.totalSpanCount).toBe(5000)
			expect(counted(whole.statements)).toHaveLength(0)
		}),
	)

	it.effect("barely caches a trace not found yet, and settles a found one by its last span", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-07-16T12:00:00Z")))
			const calls: CacheCall[] = []
			yield* Effect.forEach([0, 1], (spans) =>
				makeDashboardReads({
					warehouse: traceWarehouse({ recentProbe: [], fullProbe: [], spans }).warehouse,
					queryEngine: makeQueryEngine(calls),
				}).spanHierarchy(tenant, { traceId: TRACE_ID }),
			)
			// The found trace ended a day before "now", so it can no longer change.
			expect(Arr.map(calls, (call) => call.ttlSeconds)).toEqual([1, 600])
			// A capped read shows the earliest spans only: when the trace last grew is unknown.
			const capped: CacheCall[] = []
			yield* makeDashboardReads({
				warehouse: traceWarehouse({ recentProbe: [], fullProbe: [], spans: 5001 }).warehouse,
				queryEngine: makeQueryEngine(capped),
			}).spanHierarchy(tenant, { traceId: TRACE_ID })
			expect(Arr.map(capped, (call) => call.ttlSeconds)).toEqual([60])
		}),
	)
})

const missingRollup = new WarehouseConfigError({
	message: "Table service_operations_minutely does not exist",
	pipeName: "serviceOperations",
	clickhouseType: "UNKNOWN_TABLE",
})

const operationsPayload = Schema.decodeSync(ServiceOperationsRequest)({
	serviceName: "api",
	startTime: "2026-07-15 12:00:00",
	endTime: "2026-07-15 13:00:00",
	limit: 25,
})

describe("makeDashboardReads.serviceOperations", () => {
	it.effect("labels a rollup fallback on the caller's span, not the cache's", () =>
		Effect.gen(function* () {
			const { warehouse } = makeWarehouse((sql) => {
				if (Str.includes("service_operations_")(sql)) return Effect.fail(missingRollup)
				if (Str.includes("AS bucket")(sql)) return Effect.succeed([])
				return Effect.succeed([
					{
						spanName: "GET /checkout",
						spanCount: "8",
						estimatedSpanCount: "8",
						errorCount: "0",
						estimatedErrorCount: "0",
						errorRate: "0",
						avgDurationMs: "10",
						p50DurationMs: "9",
						p95DurationMs: "20",
						p99DurationMs: "30",
					},
				])
			})
			const { spans, tracer } = makeRecordingTracer()
			const queryEngine = makeQueryEngine([], (effect) => Effect.withSpan(effect, "cache"))
			const rows = yield* makeDashboardReads({ warehouse, queryEngine })
				.serviceOperations(tenant, operationsPayload)
				.pipe(Effect.withSpan("request"), Effect.withTracer(tracer))
			expect(Arr.map(rows, (row) => row.spanName)).toEqual(["GET /checkout"])
			expect(spansNamed(spans, "request")[0]?.attributes.get("query.rollup.fallback")).toBe(true)
			expect(spansNamed(spans, "cache")[0]?.attributes.has("query.rollup.fallback")).toBe(false)
		}),
	)
})

describe("withinBudget", () => {
	const context = { orgId: "org_dashboard_reads", layer: "serviceDbEdges" }

	it.effect("passes a read that finishes inside its budget through", () =>
		Effect.gen(function* () {
			const result = yield* withinBudget(Effect.succeed(["edge"]), "12 seconds", [], context)
			expect(result).toEqual({ value: ["edge"], timedOut: false })
		}),
	)

	it.effect("interrupts a read past its budget and flags the empty stand-in", () =>
		Effect.gen(function* () {
			const interrupted = yield* Ref.make(false)
			const slow = Effect.sleep("30 seconds").pipe(
				Effect.as(["edge"]),
				Effect.onInterrupt(() => Ref.set(interrupted, true)),
			)
			const fiber = yield* Effect.forkChild(withinBudget(slow, "12 seconds", [], context))
			yield* TestClock.adjust("12 seconds")
			const result = yield* Fiber.join(fiber)
			expect(result).toEqual({ value: [], timedOut: true })
			expect(yield* Ref.get(interrupted)).toBe(true)
		}),
	)

	it.effect("still fails on a read that errors inside its budget", () =>
		Effect.gen(function* () {
			const failure = new WarehouseConfigError({ message: "bad route", pipeName: "serviceDbEdges" })
			const exit = yield* Effect.exit(withinBudget(Effect.fail(failure), "12 seconds", [], context))
			expect(exit._tag).toBe("Failure")
		}),
	)
})
