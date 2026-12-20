import * as Policy from "@maple/domain/policy"
// Oracle laws for the metrics builder's two aggregation stages: a seeded world of gauges and
// counters goes into the real migrated tables once, queries run through the real query engine,
// and every bucket and group must equal a plain TypeScript reference of "reduce each series in
// time, then combine the series of a group".
//
// The world is random per run; replay one with METRICS_FUZZ_SEED=<the world seed in the failure>.
// A failing query prints its own seed and replay token (see @maple/oracle's README).

import { assert, describe, layer } from "@effect/vitest"
import {
	DateTime,
	Number as Num,
	Arbitrary,
	Array as Arr,
	Context,
	Effect,
	Layer,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { MetricName, OrgId, ServiceName, UserId } from "@maple/domain"
import {
	QueryEngineExecuteRequest,
	type MetricsMetric,
	type MetricsSpaceAggregation,
	type QuerySpec,
} from "@maple/domain/query-engine"
import { Gen, Oracle } from "@maple/oracle"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { makeQueryEngineExecute } from "@maple/query-engine/runtime"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"
import { defined } from "@maple/backend-testing/defined"
import type { TenantContext } from "@maple/domain/http"
import {
	type Buckets,
	checkBreakdown,
	checkSeries,
	type ObservedBreakdown,
	type ObservedSeries,
} from "./metrics-aggregation.oracle-checks"

const WORLD_SEED = Number(process.env.METRICS_FUZZ_SEED || DateTime.nowUnsafe().epochMilliseconds % 2 ** 31)

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_metrics_fuzz"),
	userId: Schema.decodeSync(UserId)("user_metrics_fuzz"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const MINUTE_MS = 60_000
const GRID_MS = 1_800_000
const WEEK_MS = 7 * 24 * 60 * MINUTE_MS
// The seed places the window on the 1800 s grid every fuzzed bucket width divides, 17 s past a
// line so edge buckets are partial. Only the week comes from the clock (the tables' TTL keeps
// rows near now); a week is whole grid steps, so a replayed seed sees the same buckets.
const WINDOW_START_MS =
	Math.floor(DateTime.nowUnsafe().epochMilliseconds / WEEK_MS) * WEEK_MS -
	WEEK_MS +
	(WORLD_SEED % 96) * GRID_MS +
	17_000
const WINDOW_MS = 90 * MINUTE_MS

const chDateTime = (ms: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const iso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))
const quote = (value: string): string => `'${Str.replace(/[\\']/g, "\\$&")(value)}'`

interface Point {
	readonly ms: number
	readonly startMs: number
	readonly value: number
}
interface Series {
	readonly service: string
	readonly attributes: Readonly<Record<string, string>>
	readonly resource: Readonly<Record<string, string>>
	readonly points: ReadonlyArray<Point>
}
type World = ReadonlyArray<Series>

/** mulberry32: a tiny seeded PRNG so the world replays from the seed alone. */
const prng = (seed: number) => {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const SERVICES = ["api", "worker", "web"] as const
const HOSTS = ["h1", "h2", "h3", "h4"] as const

const buildWorld = (seed: number, kind: "gauge" | "counter"): World => {
	const rand = prng(seed + (kind === "gauge" ? 1 : 2))
	const pick = <A>(items: ReadonlyArray<A>): A => defined(items[Math.floor(rand() * items.length)])
	const generated = Arr.makeBy(24, (i): Series => {
		// The first four are witnesses every calibration needs, whatever the seed: each service
		// and host, a namespace, and samples across the whole window.
		const witness = i < HOSTS.length
		const intervalMs = pick([5_000, 10_000, 15_000, 30_000, 60_000])
		// Series start before the window (counters need a previous sample) and some stop early.
		const firstMs = WINDOW_START_MS - pick([0, 60_000, 300_000]) + Math.floor(rand() * 5) * 1000
		const stopsEarly = rand() < 0.2 && !witness
		const lastMs = WINDOW_START_MS + WINDOW_MS * (stopsEarly ? rand() : 1.05)
		const points: Point[] = []
		let startMs = firstMs - 3_600_000
		let total = Math.floor(rand() * 1000)
		for (let ms = firstMs; ms < lastMs; ms += intervalMs) {
			if (kind === "gauge") {
				points.push({ ms, startMs, value: Num.round((rand() * 200 - 50) * 100, 0) / 100 })
				continue
			}
			const reset = rand() < 0.01
			if (reset) {
				total = Math.floor(rand() * 5)
				// Half the resets restamp StartTimeUnix the way a restarted SDK does.
				if (rand() < 0.5) startMs = ms - 1000
			} else total += Math.floor(rand() * 20)
			points.push({ ms, startMs, value: total })
		}
		const service = pick(SERVICES)
		const namespace = pick(["prod", "staging", ""])
		const host = pick(HOSTS)
		return {
			service: witness ? defined(SERVICES[i % SERVICES.length]) : service,
			attributes: Rec.fromEntries(
				Arr.filter(
					[
						["namespace", witness ? (i % 2 === 0 ? "prod" : "staging") : namespace],
						["job", pick(["scrape", "push"])],
					] as const,
					([, v]) => v !== "",
				),
			),
			resource: { "host.name": witness ? defined(HOSTS[i]) : host },
			points,
		}
	})
	// Two series with the same service, labels and resource ARE one series to
	// the warehouse; keep the first so the reference agrees on identity.
	return Arr.dedupeWith(generated, (a, b) => identityOf(a) === identityOf(b))
}

const identityOf = (s: Series): string => JSON.stringify([s.service, s.attributes, s.resource])

const total = (values: ReadonlyArray<number>): number => Arr.reduce(values, 0, (a, b) => a + b)

interface MetricsQuery {
	readonly kind: "gauge" | "counter"
	readonly metric: MetricsMetric
	readonly space: MetricsSpaceAggregation | null
	readonly groupService: boolean
	readonly attributeKeys: ReadonlyArray<string>
	readonly resourceKeys: ReadonlyArray<string>
	readonly bucketSeconds: number
	readonly startOffsetSeconds: number
	readonly durationSeconds: number
	readonly serviceFilter: string | null
	readonly seriesLimit: number | null
}

const GAUGES = buildWorld(WORLD_SEED, "gauge")
const COUNTERS = buildWorld(WORLD_SEED, "counter")
const worldOf = (q: MetricsQuery): World => (q.kind === "gauge" ? GAUGES : COUNTERS)

// ---------------------------------------------------------------------------------------------
// The reference: what each law owes, from the query and the world alone.
// ---------------------------------------------------------------------------------------------

const groupOf = (series: Series, q: MetricsQuery): string => {
	const parts: string[] = []
	if (q.groupService) parts.push(series.service)
	for (const key of q.attributeKeys) parts.push(series.attributes[key] ?? "")
	for (const key of q.resourceKeys) parts.push(series.resource[key] ?? "")
	if (parts.length === 0) return "all"
	if (parts.length === 1) return parts[0] || "(empty)"
	return (
		Arr.join(
			Arr.filter(parts, (p) => p !== ""),
			" · ",
		) || "(empty)"
	)
}

const combine = (values: ReadonlyArray<number>, space: MetricsSpaceAggregation): number => {
	switch (space) {
		case "sum":
			return total(values)
		case "avg":
			return total(values) / values.length
		case "min":
			return Num.ReducerMin.combineAll(values)
		case "max":
			return Num.ReducerMax.combineAll(values)
		case "count":
			return values.length
	}
}

const reduceInTime = (points: ReadonlyArray<Point>, metric: MetricsMetric): number => {
	const values = Arr.map(points, (p) => p.value)
	switch (metric) {
		case "avg":
			return total(values) / values.length
		case "sum":
			return total(values)
		case "min":
			return Num.ReducerMin.combineAll(values)
		case "max":
			return Num.ReducerMax.combineAll(values)
		case "count":
			return values.length
		default:
			return Arr.reduce(points, defined(points[0]), (best, p) => (p.ms > best.ms ? p : best)).value
	}
}

/** `metricDeltaExpr`: reset-aware increment against the previous sample of the series. */
const deltasOf = (points: ReadonlyArray<Point>, fromMs: number): ReadonlyArray<Point> => {
	const visible = Arr.filter(points, (p) => p.ms >= fromMs)
	return Arr.map(visible, (p, i) => {
		const prev = i === 0 ? p : visible[i - 1]
		assert.isDefined(prev)
		const restarted = p.startMs > prev.ms && p.startMs < p.ms
		const delta = p.value < prev.value || restarted ? p.value : p.value - prev.value
		return { ...p, value: delta }
	})
}

const defaultSpace = (metric: MetricsMetric): MetricsSpaceAggregation =>
	metric === "avg" || metric === "min" || metric === "max" ? metric : "sum"

interface ExpectedSeries {
	readonly kind: "timeseries"
	readonly buckets: Buckets
	/** The series limit dropped at least one group. */
	readonly trimmed: boolean
	/** The first or last bucket is cut by the query window. */
	readonly partialEdge: boolean
}

const referenceSeries = (world: World, q: MetricsQuery): ExpectedSeries => {
	const startMs = WINDOW_START_MS + q.startOffsetSeconds * 1000
	const endMs = startMs + q.durationSeconds * 1000
	const bucketMs = q.bucketSeconds * 1000
	const isCounter = q.metric === "rate" || q.metric === "increase"
	// bucket -> group -> per-series values
	const cells = new Map<number, Map<string, number[]>>()
	for (const series of world) {
		if (q.serviceFilter !== null && series.service !== q.serviceFilter) continue
		const points = isCounter ? deltasOf(series.points, startMs - bucketMs) : series.points
		const byBucket = new Map<number, Point[]>()
		for (const p of points) {
			if (p.ms < startMs || p.ms > endMs) continue
			const bucket = Math.floor(p.ms / bucketMs) * bucketMs
			byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), p])
		}
		const group = groupOf(series, q)
		for (const [bucket, inBucket] of byBucket) {
			const value = isCounter
				? total(Arr.map(inBucket, (p) => p.value))
				: reduceInTime(inBucket, q.metric)
			const groups = cells.get(bucket) ?? new Map<string, number[]>()
			groups.set(group, [...(groups.get(group) ?? []), value])
			cells.set(bucket, groups)
		}
	}
	const space = q.space ?? defaultSpace(q.metric)
	const out = new Map<number, Map<string, number>>()
	for (const [bucket, groups] of cells) {
		const covered =
			(Num.ReducerMin.combine(bucket + bucketMs, Math.floor(endMs / 1000) * 1000) -
				Num.ReducerMax.combine(bucket, startMs)) /
			1000
		const row = new Map<string, number>()
		for (const [group, values] of groups) {
			const combined = combine(values, space)
			row.set(
				group,
				q.metric === "rate" && space !== "count" ? (covered > 0 ? combined / covered : 0) : combined,
			)
		}
		out.set(bucket, row)
	}
	const grouped = q.groupService || q.attributeKeys.length + q.resourceKeys.length > 0
	let trimmed = false
	if (q.seriesLimit !== null && grouped) {
		const peaks = new Map<string, number>()
		for (const row of out.values())
			for (const [group, value] of row)
				peaks.set(group, Num.ReducerMax.combine(peaks.get(group) ?? -Infinity, value))
		const kept = new Set(
			Arr.map(
				[...peaks]
					.sort(([ga, a], [gb, b]) => (b - a !== 0 ? b - a : ga < gb ? -1 : 1))
					.slice(0, q.seriesLimit),
				([group]) => group,
			),
		)
		trimmed = peaks.size > kept.size
		for (const row of out.values())
			for (const group of row.keys()) if (!kept.has(group)) row.delete(group)
	}
	return {
		kind: "timeseries",
		buckets: Rec.fromEntries(
			Arr.flatMap([...out], ([bucket, row]) =>
				row.size === 0 ? [] : [[iso(bucket), Rec.fromEntries(row)] as const],
			),
		),
		trimmed,
		partialEdge: startMs % bucketMs !== 0 || endMs % bucketMs !== 0,
	}
}

/**
 * A breakdown: one whole-window bucket, half-open [start, end), counters read a
 * fixed 600 s back for each series' previous sample, groups with an empty label
 * dropped, ranked by value.
 */
const BREAKDOWN_LOOKBACK_MS = 600_000

type Dimension = "service" | "attribute" | "resource_attribute"

/** The breakdown names one dimension; keep only that kind's keys. */
const breakdownOf = (q: MetricsQuery): { readonly dim: Dimension; readonly query: MetricsQuery } => {
	const dim: Dimension =
		q.attributeKeys.length > 0
			? "attribute"
			: q.resourceKeys.length > 0
				? "resource_attribute"
				: "service"
	return {
		dim,
		query: {
			...q,
			groupService: dim === "service",
			attributeKeys: dim === "attribute" ? q.attributeKeys : [],
			resourceKeys: dim === "resource_attribute" ? q.resourceKeys : [],
		},
	}
}

const referenceBreakdown = (world: World, q: MetricsQuery): Readonly<Record<string, number>> => {
	const startMs = WINDOW_START_MS + q.startOffsetSeconds * 1000
	const endMs = startMs + q.durationSeconds * 1000
	const isCounter = q.metric === "rate" || q.metric === "increase"
	const perGroup = new Map<string, number[]>()
	for (const series of world) {
		if (q.serviceFilter !== null && series.service !== q.serviceFilter) continue
		const points = isCounter ? deltasOf(series.points, startMs - BREAKDOWN_LOOKBACK_MS) : series.points
		const inWindow = Arr.filter(points, (p) => p.ms >= startMs && p.ms < endMs)
		if (inWindow.length === 0) continue
		const value = isCounter ? total(Arr.map(inWindow, (p) => p.value)) : reduceInTime(inWindow, q.metric)
		const parts = [
			...(q.groupService ? [series.service] : []),
			...Arr.map(q.attributeKeys, (key) => series.attributes[key] ?? ""),
			...Arr.map(q.resourceKeys, (key) => series.resource[key] ?? ""),
		]
		const group = Arr.join(
			Arr.filter(parts, (part) => part !== ""),
			" · ",
		)
		perGroup.set(group, [...(perGroup.get(group) ?? []), value])
	}
	const space = q.space ?? defaultSpace(q.metric)
	const out: Record<string, number> = {}
	for (const [group, values] of perGroup) {
		if (group === "") continue
		const combined = combine(values, space)
		out[group] = q.metric === "rate" && space !== "count" ? combined / q.durationSeconds : combined
	}
	return out
}

// ---------------------------------------------------------------------------------------------
// The real code: the query engine over the seeded tables.
// ---------------------------------------------------------------------------------------------

const decodeJsonRows = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({ data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) }),
	),
)

const engineOn = (database: string) => {
	const runRows = (sql: string) =>
		Effect.promise(() =>
			clickhouseExec(normalizeSqlForClickHouseClient(sql), database, {
				default_format: "JSON",
				output_format_json_quote_64bit_integers: "0",
			}).then((body) => decodeJsonRows(body).data),
		)
	const execute = makeQueryEngineExecute({
		rawSqlQuery: (_tenant, sql) => runRows(sql),
		compiledQuery: (_tenant, compiled) =>
			runRows(compiledQueryOf(compiled).sql).pipe(
				Effect.flatMap((rows) => compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie)),
			),
		compiledQueryWithCapabilities: (_tenant, compile) =>
			compile(baselineWarehouseCapabilities()).pipe(
				Effect.orDie,
				Effect.flatMap((compiled) =>
					runRows(compiledQueryOf(compiled).sql).pipe(
						Effect.flatMap((rows) =>
							compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie),
						),
					),
				),
			),
	})
	return (request: QueryEngineExecuteRequest) => execute(tenant, request)
}

/** The query engine over a database seeded with both worlds. */
class MetricsWarehouse extends Context.Service<
	MetricsWarehouse,
	{ readonly execute: ReturnType<typeof engineOn> }
>()("MetricsOracleWarehouse") {}

const insertWorld = (database: string, world: World, table: string, name: string, extra: string) => {
	const mapOf = (m: Readonly<Record<string, string>>) =>
		`map(${Arr.join(
			Arr.flatMap(Rec.toEntries(m), ([k, v]) => [quote(k), quote(v)]),
			", ",
		)})`
	const rows = Arr.flatMap(world, (s) =>
		Arr.map(
			s.points,
			(p) =>
				`(${quote(tenant.orgId)}, ${quote(s.service)}, ${quote(name)}, ${quote(chDateTime(p.startMs))}, ${quote(chDateTime(p.ms))}, ${p.value}, ${mapOf(s.attributes)}, ${mapOf(s.resource)}${extra})`,
		),
	)
	const columns = `OrgId, ServiceName, MetricName, StartTimeUnix, TimeUnix, Value, Attributes, ResourceAttributes${extra === "" ? "" : ", AggregationTemporality, IsMonotonic"}`
	return clickhouseExec(`INSERT INTO ${table} (${columns}) VALUES\n${Arr.join(rows, ",\n")}`, database)
}

/** Built once for both laws: a migrated database holding both worlds, dropped after the law's suite. */
const warehouseLayer = Layer.effect(
	MetricsWarehouse,
	Effect.map(
		Effect.acquireRelease(
			Effect.promise(async () => {
				const database = uniqueDatabase("maple_metrics_oracle_e2e")
				await clickhouseExec(`CREATE DATABASE ${database}`)
				await applyRealMigrations(database)
				await insertWorld(database, GAUGES, "metrics_gauge", "fuzz.gauge", "")
				await insertWorld(database, COUNTERS, "metrics_sum", "fuzz.counter", ", 2, true")
				return database
			}),
			(database) => Effect.promise(() => clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)),
		),
		(database) => ({ execute: engineOn(database) }),
	),
)

const filtersOf = (q: MetricsQuery) => ({
	metricName: Schema.decodeSync(MetricName)(q.kind === "gauge" ? "fuzz.gauge" : "fuzz.counter"),
	metricType: q.kind === "gauge" ? ("gauge" as const) : ("sum" as const),
	...(q.serviceFilter === null
		? undefined
		: { serviceName: Schema.decodeSync(ServiceName)(q.serviceFilter) }),
	...(q.attributeKeys.length > 0 ? { groupByAttributeKeys: q.attributeKeys } : undefined),
	...(q.resourceKeys.length > 0 ? { groupByResourceAttributeKeys: q.resourceKeys } : undefined),
})

const specOf = (q: MetricsQuery): QuerySpec => {
	const groupBy: Array<Dimension> = []
	if (q.groupService) groupBy.push("service")
	if (q.attributeKeys.length > 0) groupBy.push("attribute")
	if (q.resourceKeys.length > 0) groupBy.push("resource_attribute")
	return {
		kind: "timeseries",
		source: "metrics",
		metric: q.metric,
		...(q.space === null ? undefined : { spaceAggregation: q.space }),
		...(groupBy.length === 0 ? undefined : { groupBy }),
		filters: filtersOf(q),
		bucketSeconds: q.bucketSeconds,
		...(q.seriesLimit === null ? undefined : { seriesLimit: q.seriesLimit }),
	}
}

const requestOf = (q: MetricsQuery, query: QuerySpec) => {
	const startMs = WINDOW_START_MS + q.startOffsetSeconds * 1000
	return new QueryEngineExecuteRequest({
		startTime: chDateTime(startMs),
		endTime: chDateTime(startMs + q.durationSeconds * 1000),
		query,
	})
}

// ---------------------------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------------------------

/** A subset of `values`, in their order. Shrinks toward none. */
const subset = <const A extends string>(
	values: Arr.NonEmptyReadonlyArray<A>,
): Arbitrary.Arbitrary<ReadonlyArray<A>> =>
	Arbitrary.map(Arbitrary.all(Arr.map(values, () => Gen.pick([false, true]))), (flags) =>
		Arr.filter(values, (_, i) => flags[i] === true),
	)

const metricsQuery: Arbitrary.Arbitrary<MetricsQuery> = Arbitrary.map(
	Arbitrary.all({
		kind: Gen.pick(["gauge", "counter"]),
		gaugeMetric: Gen.pick(["avg", "sum", "min", "max", "count", "latest"]),
		counterMetric: Gen.pick(["rate", "increase"]),
		space: Gen.option(Gen.pick(["sum", "avg", "min", "max", "count"])),
		groupService: Gen.pick([false, true]),
		attributeKeys: subset(["namespace", "job"]),
		resourceKeys: subset(["host.name"]),
		bucketSeconds: Gen.pick([60, 120, 300, 900]),
		startOffsetSeconds: Gen.int(0, 1800),
		durationSeconds: Gen.int(120, 3600),
		serviceFilter: Gen.option(Gen.pick(["api", "worker"])),
		seriesLimit: Gen.option(Gen.int(1, 4)),
	}),
	({ gaugeMetric, counterMetric, ...rest }): MetricsQuery => ({
		...rest,
		metric: rest.kind === "gauge" ? gaugeMetric : counterMetric,
	}),
)

/** A plain query, for the hand-built edges to adjust. */
const query = (overrides: Partial<MetricsQuery>): MetricsQuery => ({
	kind: "gauge",
	metric: "avg",
	space: null,
	groupService: false,
	attributeKeys: [],
	resourceKeys: [],
	bucketSeconds: 300,
	startOffsetSeconds: 0,
	durationSeconds: 3600,
	serviceFilter: null,
	seriesLimit: null,
	...overrides,
})

type SeriesRows = ObservedSeries["rows"]

/** The first group of the first non-empty bucket, with `change` applied to its value. */
const withFirstValue = (rows: SeriesRows, change: (value: number) => number): SeriesRows =>
	Option.match(
		Arr.findFirstIndex(rows, ([, groups]) => !Rec.isEmptyRecord(groups)),
		{
			onNone: () => rows,
			onSome: (index) =>
				Arr.map(rows, ([bucket, groups], i) =>
					i !== index
						? ([bucket, groups] as const)
						: Option.match(Arr.head(Rec.toEntries(groups)), {
								onNone: () => [bucket, groups] as const,
								onSome: ([group, value]) =>
									[bucket, { ...groups, [group]: change(value) }] as const,
							}),
				),
		},
	)

/** The world seed rides on every violation, so a failure names the world to replay. */
const inWorld = (verdict: Option.Option<Oracle.Violation>): Option.Option<Oracle.Violation> =>
	Option.map(
		verdict,
		(v) =>
			new Oracle.Violation({
				label: v.label,
				path: `${v.path} (world seed ${WORLD_SEED}, METRICS_FUZZ_SEED replays it)`,
				actual: v.actual,
				expected: v.expected,
			}),
	)

// ---------------------------------------------------------------------------------------------
// Laws
// ---------------------------------------------------------------------------------------------

const timeseries = Oracle.law({
	id: "metrics-timeseries",
	statement:
		"For every metrics timeseries query over gauges or counters, each bucket holds, per group, the series reduced in time (counters as reset-aware increases, rate per covered second) and then combined across the group's series; a series limit keeps the groups with the highest peaks.",
	authority: "The metrics builder's two-stage aggregation (packages/query-engine) and its docs",
	limits: "One world per run: 24 series per kind over three services, two labels and four hosts. Values compare within 1e-6 relative.",
	histories: {
		arbitrary: metricsQuery,
		constructed: [
			{
				name: "counter rate in one bucket wider than the window",
				history: query({ kind: "counter", metric: "rate", bucketSeconds: 900, durationSeconds: 120 }),
			},
			{
				name: "rate counted per group, not divided",
				history: query({ kind: "counter", metric: "rate", space: "count", groupService: true }),
			},
			{
				name: "series limit 1 across every dimension",
				history: query({
					metric: "max",
					groupService: true,
					attributeKeys: ["namespace", "job"],
					resourceKeys: ["host.name"],
					seriesLimit: 1,
					bucketSeconds: 60,
					durationSeconds: 600,
				}),
			},
			{
				name: "latest gauge per service from the window start",
				history: query({ metric: "latest", groupService: true }),
			},
			{
				name: "increase of one service by host",
				history: query({
					kind: "counter",
					metric: "increase",
					serviceFilter: "api",
					resourceKeys: ["host.name"],
					bucketSeconds: 120,
					startOffsetSeconds: 1234,
				}),
			},
		],
		runs: 150,
		states: ["gauge", "counter", "grouped", "trimmed by the series limit", "partial edge bucket"],
	},
	resolve: (q: MetricsQuery) => ({ query: q, world: worldOf(q) }),
	model: (plan): ExpectedSeries => referenceSeries(plan.world, plan.query),
	run: (plan) =>
		Effect.flatMap(MetricsWarehouse, (warehouse) =>
			warehouse.execute(requestOf(plan.query, specOf(plan.query))),
		).pipe(
			Effect.map((response): ObservedSeries => ({
				kind: response.result.kind,
				rows:
					response.result.kind === "timeseries"
						? Arr.map(
								response.result.data,
								(point) => [iso(Date.parse(point.bucket)), point.series] as const,
							)
						: [],
			})),
		),
	check: (_plan, observed, expected) => inWorld(checkSeries(observed, expected)),
	reached: (plan, _observed, expected) => [
		plan.query.kind,
		...(plan.query.groupService || plan.query.attributeKeys.length + plan.query.resourceKeys.length > 0
			? ["grouped"]
			: []),
		...(expected.trimmed ? ["trimmed by the series limit"] : []),
		...(expected.partialEdge ? ["partial edge bucket"] : []),
	],
	calibrations: [
		{
			name: "a value off by a thousandth",
			history: "increase of one service by host",
			corrupt: (observed) => ({
				...observed,
				rows: withFirstValue(observed.rows, (v) => v * 1.001 + 0.001),
			}),
		},
		{
			name: "a group dropped from a bucket",
			history: "rate counted per group, not divided",
			corrupt: (observed) => ({
				...observed,
				rows: Arr.map(
					observed.rows,
					([bucket, groups]) =>
						[bucket, Rec.fromEntries(Arr.drop(Rec.toEntries(groups), 1))] as const,
				),
			}),
		},
		{
			name: "a rate left undivided",
			history: "counter rate in one bucket wider than the window",
			corrupt: (observed) => ({
				...observed,
				rows: withFirstValue(observed.rows, (v) => v * 120),
			}),
		},
		{
			name: "a bucket returned twice",
			label: "distinct buckets",
			history: "increase of one service by host",
			corrupt: (observed) => ({
				...observed,
				rows: Option.match(Arr.head(observed.rows), {
					onNone: () => observed.rows,
					onSome: (row) => [row, ...observed.rows],
				}),
			}),
		},
	],
})

interface BreakdownHistory {
	readonly query: MetricsQuery
	readonly limit: number
}

interface ExpectedBreakdown {
	readonly kind: "breakdown"
	/** Every group the window holds, by value; the response returns the top `limit`. */
	readonly groups: Readonly<Record<string, number>>
	readonly limit: number
}

const breakdown = Oracle.law({
	id: "metrics-breakdown",
	statement:
		"For every metrics breakdown over gauges or counters, the response holds the top `limit` groups of the window, each the series reduced over the half-open window (counters against a sample up to 600 s back) and combined across the group; a group with an empty label is left out.",
	authority: "The metrics breakdown builder (packages/query-engine) and its docs",
	limits: "Order among the returned rows is not checked, nor which of several tied groups is returned.",
	histories: {
		arbitrary: Arbitrary.all({ query: metricsQuery, limit: Gen.int(1, 8) }),
		constructed: [
			{
				name: "top two hosts of four",
				history: { query: query({ resourceKeys: ["host.name"] }), limit: 2 },
			},
			{
				name: "rate by service, limit above the groups",
				history: { query: query({ kind: "counter", metric: "rate", groupService: true }), limit: 8 },
			},
			{
				name: "empty namespace labels left out",
				history: { query: query({ metric: "sum", attributeKeys: ["namespace"] }), limit: 8 },
			},
		],
		runs: 150,
		states: ["gauge", "counter", "cut by the limit", "every group returned"],
	},
	resolve: (h: BreakdownHistory) => {
		const { dim, query: q } = breakdownOf(h.query)
		return { dim, query: q, limit: h.limit, world: worldOf(q) }
	},
	model: (plan): ExpectedBreakdown => ({
		kind: "breakdown",
		groups: referenceBreakdown(plan.world, plan.query),
		limit: plan.limit,
	}),
	run: (plan) =>
		Effect.flatMap(MetricsWarehouse, (warehouse) =>
			warehouse.execute(
				requestOf(plan.query, {
					kind: "breakdown",
					source: "metrics",
					metric: plan.query.metric,
					...(plan.query.space === null ? undefined : { spaceAggregation: plan.query.space }),
					groupBy: plan.dim,
					filters: filtersOf(plan.query),
					limit: plan.limit,
				}),
			),
		).pipe(
			Effect.map((response): ObservedBreakdown => ({
				kind: response.result.kind,
				rows:
					response.result.kind === "breakdown"
						? Arr.map(response.result.data, (item) => ({ name: item.name, value: item.value }))
						: [],
			})),
		),
	check: (_plan, observed, expected) => inWorld(checkBreakdown(observed, expected)),
	reached: (plan, _observed, expected) => [
		plan.query.kind,
		Rec.size(expected.groups) > expected.limit ? "cut by the limit" : "every group returned",
	],
	calibrations: [
		{
			name: "a value off by a thousandth",
			history: "rate by service, limit above the groups",
			corrupt: (observed) => ({
				...observed,
				rows: Arr.map(observed.rows, (row, i) =>
					i === 0 ? { ...row, value: row.value * 1.001 + 0.001 } : row,
				),
			}),
		},
		{
			name: "one row too few",
			history: "empty namespace labels left out",
			corrupt: (observed) => ({ ...observed, rows: Arr.dropRight(observed.rows, 1) }),
		},
		{
			name: "the top row returned twice in place of the second",
			label: "distinct names",
			history: "top two hosts of four",
			corrupt: (observed) => ({
				...observed,
				rows: Option.match(Arr.head(observed.rows), {
					onNone: () => observed.rows,
					onSome: (top) => [top, top, ...Arr.drop(observed.rows, 2)],
				}),
			}),
		},
		{
			name: "the top row swapped for a group left out",
			history: "top two hosts of four",
			corrupt: (observed, plan) => {
				const returned = new Set(Arr.map(observed.rows, (row) => row.name))
				const groups = referenceBreakdown(plan.world, plan.query)
				return Option.match(
					Arr.findFirst(Rec.toEntries(groups), ([name]) => !returned.has(name)),
					{
						onNone: () => observed,
						onSome: ([name, value]) => ({
							...observed,
							rows: [{ name, value }, ...Arr.drop(observed.rows, 1)],
						}),
					},
				)
			},
		},
	],
})

describe.skipIf(!clickhouseE2eEnabled)("metrics aggregation oracle", () => {
	// One seeded warehouse for both laws: the migrations dominate the suite's time. The block
	// name carries the world seed, so every failure (calibrations too) can be replayed.
	layer(warehouseLayer, { timeout: 240_000 })(
		`on a warehouse seeded with METRICS_FUZZ_SEED=${WORLD_SEED}`,
		(it) => {
			Oracle.testIn(it, timeseries, { timeout: 240_000 })
			Oracle.testIn(it, breakdown, { timeout: 240_000 })
		},
	)
})
