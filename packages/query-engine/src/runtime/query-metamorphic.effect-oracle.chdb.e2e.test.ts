// Metamorphic laws for the query engine on a real ClickHouse engine (chDB), where a full model of
// every route (raw tables, minute and hour rollups, their splices) would cost more than the law:
// splitting a window adds up, a filter matching every row changes nothing, and shifting rows and
// window together shifts the buckets. Each history writes a generated world under fresh org ids.
import { describe, layer } from "@effect/vitest"
import {
	Array as Arr,
	DateTime,
	Effect,
	Match,
	Number,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { OrgId } from "@maple/domain"
import { QueryEngineExecuteRequest, QueryEngineResult, QuerySpec } from "@maple/domain/query-engine"
import { Diff, Gen, Oracle } from "@maple/oracle"
import {
	ChdbEngine,
	chdbEnabled,
	chdbEngineLayer,
	chdbWarehouse,
	chDateTime,
	chDateTime64,
	canonical,
	type Answer,
} from "./chdb-oracle-test-support"
import {
	ENVIRONMENTS,
	EVENT_NAMES,
	GAUGE,
	insertWorld,
	onlyTables,
	SERVICES,
	WINDOW_SECONDS,
	WINDOW_START_MS,
	world,
	type Span,
	type Table,
	type World,
} from "./query-oracle-world-test-support"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { logsListQuery } from "../ch/queries/logs"
import { spanSearchQuery, traceListQuery, tracesListQuery, tracesRootListQuery } from "../ch/queries/traces"
import { makeQueryEngineExecute } from "./query-engine"

/** A spec or filters object, as plain fields before decoding. */
type Fields = Readonly<Record<string, unknown>>
type Source = "traces" | "logs" | "product_events" | "metrics"

const decodeSpec = Schema.decodeUnknownSync(QuerySpec)
/** A result as the JSON the API sends. */
const encodeResult = Schema.encodeEffect(Schema.toCodecJson(QueryEngineResult))
const tableOf = {
	traces: "spans",
	logs: "logs",
	product_events: "events",
	metrics: "points",
} satisfies Record<Source, Table>

/** Every so many histories the store is emptied, so leftover rows never slow the inserts. */
const RESET_EVERY = 20

/** Insert `w` under a fresh org per shift, and hand back the org ids. */
const seed = (w: World, source: Source, shiftsMs: ReadonlyArray<number>) =>
	Effect.gen(function* () {
		const store = yield* ChdbEngine
		const namespace = store.fresh()
		if (namespace % RESET_EVERY === 0) yield* store.reset
		const rows = onlyTables(w, [tableOf[source]])
		return yield* Effect.forEach(shiftsMs, (shiftMs, i) => {
			const orgId = `org_meta${namespace}_${i}`
			return Effect.as(
				insertWorld(store, rows, () => orgId, shiftMs),
				orgId,
			)
		})
	})

/** One execution of `spec` as `orgId` over seconds [from, to] of the window (both ends included). */
const execute = <A>(
	orgId: string,
	spec: QuerySpec,
	from: number,
	to: number,
	read: (result: Schema.Json) => A,
) =>
	Effect.flatMap(ChdbEngine, (store) =>
		makeQueryEngineExecute(chdbWarehouse(store, []))(
			{ orgId: Schema.decodeSync(OrgId)(orgId) },
			new QueryEngineExecuteRequest({
				startTime: chDateTime(WINDOW_START_MS + from * 1_000),
				endTime: chDateTime(WINDOW_START_MS + to * 1_000),
				query: spec,
			}),
		).pipe(
			Effect.flatMap((response) => encodeResult(response.result)),
			Effect.map((result): Answer<A> => ({ result: read(result) })),
			Effect.catch((error) => Effect.succeed<Answer<A>>({ error: `${error._tag}: ${error.message}` })),
		),
	)

// ---------------------------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------------------------

const someOf = (entries: Arr.NonEmptyReadonlyArray<Gen.Arbitrary<Fields>>) =>
	Gen.map(Gen.array(Gen.oneOf(...entries), { maxLength: 2 }), (parts) =>
		Arr.reduce(parts, {}, (acc: Fields, part) => ({ ...acc, ...part })),
	)
const field = <A>(key: string, value: Gen.Arbitrary<A>) => Gen.map(value, (v): Fields => ({ [key]: v }))

const filtersOf = {
	traces: someOf([
		field("serviceName", Gen.pick(SERVICES)),
		field("statusCode", Gen.pick(["Ok", "Error"] as const)),
		field("rootSpansOnly", Gen.boolean),
		field(
			"attributeFilters",
			Gen.map(Gen.pick(["GET", "POST"]), (value) => [{ key: "http.method", mode: "equals", value }]),
		),
	]),
	logs: someOf([
		field("serviceName", Gen.pick(SERVICES)),
		field(
			"severities",
			Gen.map(Gen.pick(["INFO", "WARN", "ERROR"]), (s) => [s]),
		),
		field("search", Gen.pick(["fail", "login"])),
	]),
	product_events: someOf([
		field(
			"eventNames",
			Gen.map(Gen.pick(EVENT_NAMES), (e) => [e]),
		),
		field(
			"sources",
			Gen.map(Gen.pick(["browser", "server"]), (s) => [s]),
		),
	]),
} satisfies Record<Exclude<Source, "metrics">, Gen.Arbitrary<Fields>>

const groupsOf = {
	traces: ["service", "span_name", "status_code"],
	logs: ["service", "severity"],
	product_events: ["event_name", "host", "kind"],
} satisfies Record<Exclude<Source, "metrics">, ReadonlyArray<string>>

const countSource = Gen.pick(["traces", "logs", "product_events"] as const)

/** A count breakdown (the totals a window-splitting relation adds up). */
const countBreakdown = Gen.flatMap(countSource, (source) =>
	Gen.map(Gen.all({ groupBy: Gen.pick(groupsOf[source]), filters: filtersOf[source] }), (q) => ({
		source,
		filtered: Rec.size(q.filters) > 0,
		spec: decodeSpec({
			kind: "breakdown",
			source,
			metric: "count",
			groupBy: q.groupBy,
			filters: q.filters,
		}),
	})),
)

/** Seconds a < b - 1 < c inside the window (no part shorter than a second), on the hour about half the time. */
const second = Gen.oneOf(
	Gen.map(Gen.int(0, 6), (h) => h * 3_600),
	Gen.int(0, WINDOW_SECONDS),
)
const splitPoints = Gen.map(Gen.array(second, { minLength: 3, maxLength: 3 }), (points) => {
	const [x = 0, y = 0, z = 0] = Arr.sort(points, Order.Number)
	const a = Number.min(x, WINDOW_SECONDS - 4)
	const b = Number.clamp(y, { minimum: a + 2, maximum: WINDOW_SECONDS - 2 })
	return { a, b, c: Number.clamp(z, { minimum: b + 1, maximum: WINDOW_SECONDS }) }
})

/** A breakdown answer as group name to value. */
const groups = (result: Schema.Json): Readonly<Record<string, number>> =>
	Schema.is(
		Schema.Struct({ data: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Number })) }),
	)(result)
		? Rec.fromEntries(Arr.map(result.data, (item) => [item.name, item.value] as const))
		: {}

const sampled = (seedValue: number): World =>
	Option.getOrThrow(Arr.head(Gen.sample(world(1, 30, 12), { count: 1, seed: seedValue })))

const baseWorld = sampled(21)

// ---------------------------------------------------------------------------------------------
// Window splitting
// ---------------------------------------------------------------------------------------------

interface SplitHistory {
	readonly source: Exclude<Source, "metrics">
	readonly spec: QuerySpec
	/** Whether the spec carries filters (the whole then counts only some rows). */
	readonly filtered: boolean
	readonly a: number
	readonly b: number
	readonly c: number
	readonly world: World
}

interface Split {
	readonly whole: Answer<Readonly<Record<string, number>>>
	readonly left: Answer<Readonly<Record<string, number>>>
	readonly right: Answer<Readonly<Record<string, number>>>
}

const rowsIn = (h: SplitHistory) =>
	Arr.filter(h.world[tableOf[h.source]], (row: { readonly at: number }) => row.at >= h.a && row.at <= h.c)
		.length

const added = (left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>) =>
	Rec.filter(
		Rec.union(left, right, (x, y) => x + y),
		(value) => value !== 0,
	)

const windowSplitting = Oracle.law({
	id: "query-engine window splitting",
	statement:
		"For every count breakdown over traces, logs or product events and every window [a, c] split at b, the counts over [a, b - 1s] and [b, c] add up, group by group, to the counts over [a, c]; unfiltered, the whole counts every row in the window.",
	authority:
		"A breakdown's count is additive over time (sum of sample weights, one per row here), whichever tier (raw table or rollup) answers each stretch; request windows include both ends (query-engine runtime validation).",
	limits: "One org, up to 30 rows per table on whole seconds, inside a six-hour window yesterday. Only additive counts: averages, percentiles and distinct counts do not split.",
	owns: ["packages/query-engine/src/runtime/query-engine.ts#makeQueryEngineExecute"],
	histories: {
		arbitrary: Gen.map(
			Gen.all({ query: countBreakdown, points: splitPoints, world: world(1, 30) }),
			({ query, points, world: w }): SplitHistory => ({ ...query, ...points, world: w }),
		),
		constructed: [
			{
				name: "traces by service, split on the hour",
				history: {
					source: "traces",
					filtered: false,
					spec: decodeSpec({
						kind: "breakdown",
						source: "traces",
						metric: "count",
						groupBy: "service",
					}),
					a: 0,
					b: 3 * 3_600,
					c: WINDOW_SECONDS,
					world: baseWorld,
				},
			},
			{
				name: "logs by severity, split off the hour",
				history: {
					source: "logs",
					filtered: false,
					spec: decodeSpec({
						kind: "breakdown",
						source: "logs",
						metric: "count",
						groupBy: "severity",
					}),
					a: 1_234,
					b: 9_001,
					c: 19_999,
					world: baseWorld,
				},
			},
			{
				name: "product events by name, a one-second second half",
				history: {
					source: "product_events",
					filtered: false,
					spec: decodeSpec({
						kind: "breakdown",
						source: "product_events",
						metric: "count",
						groupBy: "event_name",
					}),
					a: 0,
					b: WINDOW_SECONDS - 1,
					c: WINDOW_SECONDS,
					world: baseWorld,
				},
			},
		],
		runs: 50,
	},
	resolve: (h: SplitHistory) => h,
	model: (h) => ({ rows: rowsIn(h), unfiltered: !h.filtered }),
	run: (h) =>
		Effect.gen(function* () {
			const [orgId = ""] = yield* seed(h.world, h.source, [0])
			const [whole, left, right] = yield* Effect.all([
				execute(orgId, h.spec, h.a, h.c, groups),
				execute(orgId, h.spec, h.a, h.b - 1, groups),
				execute(orgId, h.spec, h.b, h.c, groups),
			])
			return { whole, left, right } satisfies Split
		}),
	check: (_h, observed, expected) => {
		const { whole, left, right } = observed
		if (!("result" in whole) || !("result" in left) || !("result" in right)) {
			return Oracle.differs("answered", observed, "three answers")
		}
		const total = Arr.reduce(Rec.values(whole.result), 0, (sum, value) => sum + value)
		return Oracle.first(
			Oracle.differs(
				"split adds up",
				added(left.result, right.result),
				Rec.filter(whole.result, (value) => value !== 0),
			),
			expected.unfiltered
				? Oracle.differs("whole counts every row", total, expected.rows)
				: Oracle.pass,
		)
	},
	calibrations: [
		{
			name: "a row lost from the second half",
			history: "traces by service, split on the hour",
			label: "split adds up",
			corrupt: (observed) => ({
				...observed,
				right:
					"result" in observed.right
						? { result: Rec.map(observed.right.result, (value) => value - 1) }
						: observed.right,
			}),
		},
		{
			name: "a row counted twice in the whole and both halves",
			history: "logs by severity, split off the hour",
			label: "whole counts every row",
			corrupt: (observed) => {
				const bump = (answer: Split["whole"]) =>
					"result" in answer ? { result: Rec.map(answer.result, (value) => value * 2) } : answer
				return { whole: bump(observed.whole), left: bump(observed.left), right: bump(observed.right) }
			},
		},
	],
})

// ---------------------------------------------------------------------------------------------
// No-op filters
// ---------------------------------------------------------------------------------------------

interface NoOp {
	readonly name: string
	readonly filters: Fields
}

/** Filters every generated row satisfies: each must leave every answer as it was. */
const noOps = {
	traces: [
		{ name: "every service", filters: { serviceNames: [...SERVICES] } },
		{ name: "no such service excluded", filters: { excludedServiceNames: ["nobody"] } },
		{ name: "a zero minimum duration", filters: { minDurationMs: 0 } },
		{ name: "every environment", filters: { environments: [...ENVIRONMENTS] } },
		{
			name: "http.method exists",
			filters: { attributeFilters: [{ key: "http.method", mode: "exists" }] },
		},
	],
	logs: [
		{ name: "every service", filters: { serviceNames: [...SERVICES] } },
		{ name: "no such severity excluded", filters: { excludedSeverities: ["TRACE"] } },
		{ name: "every environment", filters: { environments: [...ENVIRONMENTS] } },
		{ name: "user.tier exists", filters: { attributeFilters: [{ key: "user.tier", mode: "exists" }] } },
	],
	product_events: [
		{ name: "every event name", filters: { eventNames: [...EVENT_NAMES] } },
		{ name: "no such event excluded", filters: { excludedEventNames: ["nobody"] } },
		{ name: "every source", filters: { sources: ["browser", "server"] } },
		{ name: "every host", filters: { hosts: ["a.example", "b.example"] } },
	],
} satisfies Record<Exclude<Source, "metrics">, Arr.NonEmptyReadonlyArray<NoOp>>

/** The no-ops of one source, as one list type. */
const noOpsFor = (source: Exclude<Source, "metrics">): Arr.NonEmptyReadonlyArray<NoOp> => noOps[source]

const metricsOf = {
	traces: ["count", "error_rate", "avg_duration"],
	logs: ["count"],
	product_events: ["count", "users"],
} satisfies Record<Exclude<Source, "metrics">, ReadonlyArray<string>>

interface NoOpHistory {
	readonly source: Exclude<Source, "metrics">
	readonly kind: "timeseries" | "breakdown"
	readonly metric: string
	readonly groupBy: string
	readonly noOp: NoOp
	readonly bucketSeconds: number
	readonly from: number
	readonly to: number
	readonly world: World
}

const specOf = (h: NoOpHistory, filters: Option.Option<Fields>) =>
	decodeSpec({
		kind: h.kind,
		source: h.source,
		metric: h.metric,
		groupBy: h.kind === "timeseries" ? [h.groupBy] : h.groupBy,
		...(h.kind === "timeseries" ? { bucketSeconds: h.bucketSeconds } : undefined),
		...Option.match(filters, { onNone: () => undefined, onSome: (value) => ({ filters: value }) }),
	})

const window = Gen.map(
	Gen.all({
		from: Gen.oneOf(Gen.pick([0, 3_600]), Gen.int(0, WINDOW_SECONDS - 60)),
		length: Gen.int(60, WINDOW_SECONDS),
	}),
	({ from, length }) => ({ from, to: Number.min(WINDOW_SECONDS, from + length) }),
)

const noOpHistory: Gen.Arbitrary<NoOpHistory> = Gen.flatMap(countSource, (source) =>
	Gen.map(
		Gen.all({
			kind: Gen.pick(["timeseries", "breakdown"] as const),
			metric: Gen.pick(metricsOf[source]),
			groupBy: Gen.pick(groupsOf[source]),
			noOp: Gen.pick(noOpsFor(source)),
			bucketSeconds: Gen.pick([60, 300, 900]),
			window,
			world: world(1, 30),
		}),
		({ window: w, ...h }): NoOpHistory => ({ source, ...h, ...w }),
	),
)

interface NoOpObserved {
	readonly plain: Answer
	readonly filtered: Answer
}

const decodeGrouped = Schema.decodeUnknownOption(
	Schema.StructWithRest(Schema.Struct({ data: Schema.NonEmptyArray(Schema.Json) }), [
		Schema.Record(Schema.String, Schema.Json),
	]),
)

/** The answer less its first group; an answer with no group to drop is kept, failing the calibration. */
const withoutFirstGroup = (answer: Answer): Answer =>
	Option.match("result" in answer ? decodeGrouped(answer.result) : Option.none(), {
		onNone: () => answer,
		onSome: (grouped) => ({ result: { ...grouped, data: Arr.drop(grouped.data, 1) } }),
	})

const noOpFilters = Oracle.law({
	id: "query-engine no-op filters",
	statement:
		"For every timeseries or breakdown over traces, logs or product events, adding a filter that every row satisfies (all services, an exclusion of a value no row has, a zero minimum duration, an attribute every row carries) leaves the answer unchanged.",
	authority:
		"Filters only narrow the rows read (domain query-engine filter schemas); a filter may move the read from a rollup to the raw table, and both must agree.",
	limits: "Exact aggregations only (counts, error rate, average duration, distinct users): percentiles are sketches that differ between rollups and raw rows by design. Sub-hour buckets only: an hourly logs timeseries reads the hourly rollup, which drops partial edge hours on purpose (ch/queries/logs.ts), so a filter that forces the raw table answers those hours. Floats compare within 1e-9; row order among ties is free.",
	owns: ["packages/query-engine/src/runtime/query-engine.ts#makeQueryEngineExecute"],
	histories: {
		arbitrary: noOpHistory,
		constructed: [
			{
				name: "traces count by service, every service",
				history: {
					source: "traces",
					kind: "breakdown",
					metric: "count",
					groupBy: "service",
					noOp: { name: "every service", filters: { serviceNames: [...SERVICES] } },
					bucketSeconds: 900,
					from: 0,
					to: WINDOW_SECONDS,
					world: baseWorld,
				},
			},
			{
				name: "logs per severity over time, every environment",
				history: {
					source: "logs",
					kind: "timeseries",
					metric: "count",
					groupBy: "severity",
					noOp: { name: "every environment", filters: { environments: [...ENVIRONMENTS] } },
					bucketSeconds: 900,
					from: 0,
					to: WINDOW_SECONDS,
					world: baseWorld,
				},
			},
		],
		runs: 50,
	},
	resolve: (h: NoOpHistory) => h,
	model: () => null,
	run: (h) =>
		Effect.gen(function* () {
			const [orgId = ""] = yield* seed(h.world, h.source, [0])
			const [plain, filtered] = yield* Effect.all([
				execute(orgId, specOf(h, Option.none()), h.from, h.to, canonical),
				execute(orgId, specOf(h, Option.some(h.noOp.filters)), h.from, h.to, canonical),
			])
			return { plain, filtered } satisfies NoOpObserved
		}),
	check: (_h, observed: NoOpObserved) =>
		"error" in observed.plain || "error" in observed.filtered
			? Oracle.differs("answered", observed, "two answers")
			: Oracle.differs("no-op filter", observed.filtered, observed.plain, Diff.near(1e-9)),
	calibrations: [
		{
			name: "the filter dropped a group",
			history: "traces count by service, every service",
			// One group gone, every other field kept, so only the lost group can fail it.
			corrupt: (observed: NoOpObserved) => ({
				...observed,
				filtered: withoutFirstGroup(observed.plain),
			}),
		},
	],
})

// ---------------------------------------------------------------------------------------------
// Time shift
// ---------------------------------------------------------------------------------------------

interface ShiftHistory {
	readonly source: Source
	readonly spec: QuerySpec
	readonly bucketSeconds: number
	/** Whole buckets the rows and the window move by. */
	readonly buckets: number
	readonly from: number
	readonly to: number
	readonly world: World
}

const timeseriesSpec = Gen.flatMap(
	Gen.pick(["traces", "logs", "product_events", "metrics"] as const),
	(source) =>
		Gen.map(
			Gen.all({
				bucketSeconds: Gen.pick([300, 900, 3_600]),
				metric: Gen.pick(
					source === "metrics"
						? ["avg", "max", "min", "count"]
						: source === "traces"
							? metricsOf.traces
							: ["count"],
				),
				groupBy: Gen.pick(source === "metrics" ? ["service", "none"] : groupsOf[source]),
			}),
			(q) => ({
				source,
				bucketSeconds: q.bucketSeconds,
				spec: decodeSpec({
					kind: "timeseries",
					source,
					metric: q.metric,
					groupBy: [q.groupBy],
					bucketSeconds: q.bucketSeconds,
					...(source === "metrics"
						? { filters: { metricName: GAUGE, metricType: "gauge" } }
						: undefined),
				}),
			}),
		),
)

interface Point {
	readonly bucketMs: number
	readonly series: Schema.Json
}

const points = (result: Schema.Json): ReadonlyArray<Point> =>
	Schema.is(
		Schema.Struct({
			data: Schema.Array(Schema.Struct({ bucket: Schema.String, series: Schema.Json })),
		}),
	)(result)
		? Arr.map(result.data, (point) => ({
				bucketMs: DateTime.toEpochMillis(DateTime.makeUnsafe(point.bucket)),
				series: canonical(point.series),
			}))
		: []

const timeShift = Oracle.law({
	id: "query-engine time shift",
	statement:
		"For every timeseries over traces, logs, product events or gauges and every shift by whole buckets (up to three hours), moving every row and the window by the shift moves every bucket by the shift and changes no value.",
	authority:
		"Buckets are epoch-aligned intervals of bucketSeconds (toStartOfInterval), so a shift by whole buckets maps bucket to bucket; which tier answers must not change a value.",
	limits: "One org per side, up to 30 rows per table, shifts that keep every row in the past. Bucket times compare exactly, values within 1e-9.",
	owns: ["packages/query-engine/src/runtime/query-engine.ts#makeQueryEngineExecute"],
	histories: {
		arbitrary: Gen.flatMap(timeseriesSpec, (q) =>
			Gen.map(
				Gen.all({
					buckets: Gen.int(1, 10_800 / q.bucketSeconds),
					window,
					world: world(1, 30),
				}),
				({ buckets, window: w, world: rows }): ShiftHistory => ({ ...q, buckets, ...w, world: rows }),
			),
		),
		constructed: [
			{
				name: "traces by service, shifted off the hour",
				history: {
					source: "traces",
					spec: decodeSpec({
						kind: "timeseries",
						source: "traces",
						metric: "count",
						groupBy: ["service"],
						bucketSeconds: 900,
					}),
					bucketSeconds: 900,
					buckets: 3,
					from: 0,
					to: WINDOW_SECONDS,
					world: baseWorld,
				},
			},
			{
				name: "gauge average, shifted an hour",
				history: {
					source: "metrics",
					spec: decodeSpec({
						kind: "timeseries",
						source: "metrics",
						metric: "avg",
						groupBy: ["service"],
						bucketSeconds: 3_600,
						filters: { metricName: GAUGE, metricType: "gauge" },
					}),
					bucketSeconds: 3_600,
					buckets: 1,
					from: 0,
					to: WINDOW_SECONDS,
					world: baseWorld,
				},
			},
		],
		runs: 50,
	},
	resolve: (h: ShiftHistory) => ({ ...h, shiftSeconds: h.buckets * h.bucketSeconds }),
	model: () => null,
	run: (h) =>
		Effect.gen(function* () {
			const [original = "", shifted = ""] = yield* seed(h.world, h.source, [0, h.shiftSeconds * 1_000])
			const [before, after] = yield* Effect.all([
				execute(original, h.spec, h.from, h.to, points),
				execute(shifted, h.spec, h.from + h.shiftSeconds, h.to + h.shiftSeconds, points),
			])
			return {
				before,
				// Moved back by the shift, so the two answers compare bucket for bucket.
				after:
					"result" in after
						? {
								result: Arr.map(after.result, (p) => ({
									...p,
									bucketMs: p.bucketMs - h.shiftSeconds * 1_000,
								})),
							}
						: after,
			}
		}),
	check: (_h, observed) =>
		"error" in observed.before || "error" in observed.after
			? Oracle.differs("answered", observed, "two answers")
			: Oracle.first(
					// Bucket times exactly: a relative tolerance at epoch scale would hide a second's shift.
					Oracle.differs(
						"time shift",
						Arr.map(observed.after.result, (p) => p.bucketMs),
						Arr.map(observed.before.result, (p) => p.bucketMs),
					),
					Oracle.differs("time shift", observed.after, observed.before, Diff.near(1e-9)),
				),
	calibrations: [
		{
			name: "every bucket one bucket late",
			history: "traces by service, shifted off the hour",
			corrupt: (observed, h) => ({
				...observed,
				after:
					"result" in observed.after
						? {
								result: Arr.map(observed.after.result, (p) => ({
									...p,
									bucketMs: p.bucketMs + h.bucketSeconds * 1_000,
								})),
							}
						: observed.after,
			}),
		},
		{
			name: "every bucket one second late",
			history: "traces by service, shifted off the hour",
			corrupt: (observed) => ({
				...observed,
				after:
					"result" in observed.after
						? {
								result: Arr.map(observed.after.result, (p) => ({
									...p,
									bucketMs: p.bucketMs + 1_000,
								})),
							}
						: observed.after,
			}),
		},
	],
})

// ---------------------------------------------------------------------------------------------
// Newest pages
// ---------------------------------------------------------------------------------------------

const LISTS = ["logs", "spans", "span search", "root spans", "traces"] as const

interface PageHistory {
	readonly list: (typeof LISTS)[number]
	readonly service: Option.Option<(typeof SERVICES)[number]>
	readonly limit: number
	readonly offset: number
	readonly from: number
	readonly to: number
	/** Only rows before this second. Span search pages by offset alone and ignores it. */
	readonly cursor: Option.Option<number>
	readonly world: World
}

/**
 * Every second row moved to the last minutes before `to`, where the narrow probes look, on few enough
 * seconds that rows often tie. Each row has a trace of its own: it names the row, and a trace list
 * has one row per root.
 */
const crowded = (w: World, to: number): World => {
	const move = <A extends { readonly at: number; readonly trace: string }>(rows: ReadonlyArray<A>) =>
		Arr.map(rows, (row, i) => ({
			...row,
			trace: `trace-${i}`,
			at: i % 2 === 0 ? row.at : Number.max(0, to - (row.at % 20) * 20),
		}))
	return { ...w, spans: move(w.spans), logs: move(w.logs) }
}

/** A listed row: its second, and the trace that names it. */
interface PageRow {
	readonly at: string
	readonly trace: string
}
const rowKey = (row: PageRow) => `${row.at} ${row.trace}`

const cursorOf = (h: PageHistory) => (h.list === "span search" ? Option.none() : h.cursor)

const pageSql = (h: PageHistory, orgId: string) => {
	const opts = {
		limit: h.limit,
		offset: h.offset,
		serviceName: Option.getOrUndefined(h.service),
	}
	const cursorMs = Option.map(cursorOf(h), (at) => WINDOW_START_MS + at * 1_000)
	const spanCursor = Option.getOrUndefined(Option.map(cursorMs, (ms) => DateTime.makeUnsafe(ms)))
	const logCursor = Option.getOrUndefined(Option.map(cursorMs, chDateTime64))
	const params = {
		orgId: Schema.decodeSync(OrgId)(orgId),
		startTime: chDateTime(WINDOW_START_MS + h.from * 1_000),
		endTime: chDateTime(WINDOW_START_MS + h.to * 1_000),
	}
	return Match.value(h.list).pipe(
		Match.when("logs", () => compileUnsafe(logsListQuery({ ...opts, cursor: logCursor }), params).sql),
		Match.when(
			"spans",
			() => compileUnsafe(tracesListQuery({ ...opts, cursor: spanCursor }), params).sql,
		),
		Match.when("span search", () => compileUnsafe(spanSearchQuery(opts), params).sql),
		Match.when(
			"root spans",
			() => compileUnsafe(tracesRootListQuery({ ...opts, cursor: spanCursor }), params).sql,
		),
		Match.when("traces", () => {
			const cursor = spanCursor && { timestamp: spanCursor, traceId: "" }
			// Every span has the attribute; `trace_list_mv` does not, so the page comes from raw spans.
			const attributeFilters = [{ key: "user.tier", mode: "exists" }] as const
			return compileUnsafe(traceListQuery({ ...opts, cursor, attributeFilters }), params).sql
		}),
		Match.exhaustive,
	)
}

const newestPages = Oracle.law({
	id: "query-engine newest pages",
	statement:
		"For every log, span, span search, root span or trace list, a page holds exactly the newest matching rows of the window after its offset and before its cursor.",
	authority:
		"The lists are ordered by time, newest first. They look for a page in narrow recent slices before the whole window (ch/queries/newest-first.ts), and no slice may change which rows are returned.",
	limits: "One org, up to 30 rows on whole seconds inside a six-hour window. Rows on one second may come in any order, and any of them may end the page. The trace list is held to it where it pages over raw spans, one span per trace.",
	owns: ["packages/query-engine/src/ch/queries/newest-first.ts#newestRowsFloor"],
	histories: {
		arbitrary: Gen.map(
			Gen.all({
				list: Gen.pick(LISTS),
				service: Gen.oneOf(Gen.pick([Option.none()]), Gen.map(Gen.pick(SERVICES), Option.some)),
				limit: Gen.int(1, 8),
				offset: Gen.pick([0, 0, 1, 5]),
				back: Gen.oneOf(Gen.pick([Option.none()]), Gen.map(Gen.int(0, 900), Option.some)),
				window,
				world: world(1, 30),
			}),
			({ window: w, back, world: rows, ...h }): PageHistory => ({
				...h,
				...w,
				cursor: Option.map(back, (seconds) => Number.max(w.from, w.to - seconds)),
				world: crowded(rows, w.to),
			}),
		),
		constructed: Arr.map(LISTS, (list) => ({
			name: `${list}, a page in the last minutes`,
			history: {
				list,
				service: Option.none(),
				limit: 3,
				offset: 0,
				from: 0,
				to: WINDOW_SECONDS,
				cursor: Option.none(),
				world: crowded(baseWorld, WINDOW_SECONDS),
			},
		})),
		runs: 100,
	},
	resolve: (h: PageHistory) => h,
	model: (h) => {
		const rows: ReadonlyArray<Pick<Span, "at" | "service" | "trace">> =
			h.list === "logs"
				? h.world.logs
				: h.list === "root spans"
					? Arr.filter(h.world.spans, (s) => s.kind === "Server" || s.parent === "")
					: h.list === "traces"
						? Arr.filter(h.world.spans, (s) => s.parent === "")
						: h.world.spans
		const matching = Arr.filter(
			rows,
			(row) =>
				row.at >= h.from &&
				row.at <= h.to &&
				Option.getOrElse(
					Option.map(h.service, (service) => service === row.service),
					() => true,
				) &&
				Option.getOrElse(
					Option.map(cursorOf(h), (cursor) => row.at < cursor),
					() => true,
				),
		)
		const newest = Arr.map(
			Arr.sortWith(matching, (row) => row.at, Order.flip(Order.Number)),
			(row): PageRow => ({ at: chDateTime(WINDOW_START_MS + row.at * 1_000), trace: row.trace }),
		)
		return {
			times: Arr.map(Arr.take(Arr.drop(newest, h.offset), h.limit), (row) => row.at),
			matching: Arr.map(newest, rowKey),
		}
	},
	run: (h) =>
		Effect.gen(function* () {
			const [orgId = ""] = yield* seed(h.world, h.list === "logs" ? "logs" : "traces", [0])
			const store = yield* ChdbEngine
			const rows = yield* store.query(pageSql(h, orgId))
			return Arr.map(rows, (row): PageRow => ({
				at: Str.slice(0, 19)(String(row.timestamp ?? row.startTime)),
				trace: String(row.traceId),
			}))
		}),
	check: (_h, observed, expected) => {
		const listed = Arr.map(observed, rowKey)
		return Oracle.first(
			Oracle.differs(
				"newest page",
				Arr.map(observed, (row) => row.at),
				expected.times,
			),
			// Each listed row is a matching one, and none is listed twice.
			Oracle.differs(
				"rows of the page",
				listed,
				Arr.intersection(Arr.dedupe(listed), expected.matching),
			),
		)
	},
	calibrations: [
		{
			name: "the newest row skipped",
			history: "logs, a page in the last minutes",
			label: "newest page",
			corrupt: (observed) => Arr.drop(observed, 1),
		},
		{
			name: "a row that does not match, on a matching row's second",
			history: "span search, a page in the last minutes",
			label: "rows of the page",
			corrupt: (observed) =>
				Arr.map(observed, (row, i) => (i === 0 ? { ...row, trace: "other" } : row)),
		},
	],
})

describe.skipIf(!chdbEnabled)("query-engine metamorphic laws on chDB", () => {
	layer(chdbEngineLayer, { timeout: 120_000 })("one chDB store", (it) => {
		Oracle.testIn(it, windowSplitting, { timeout: 120_000 })
		Oracle.testIn(it, noOpFilters, { timeout: 120_000 })
		Oracle.testIn(it, timeShift, { timeout: 120_000 })
		Oracle.testIn(it, newestPages, { timeout: 120_000 })
	})
})
