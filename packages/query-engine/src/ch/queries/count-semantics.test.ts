// Count-scale invariants for traces queries.
//
// A single dashboard must never show two answers to "how many spans?". Two
// things have to hold for that:
//
//   1. DEFINITION — every route that emits a `count` column emits the same
//      sample-weighted estimate (`sum(SampleRate)` on row-level tables,
//      `sum(WeightedCount)` on the hourly rollup), never a raw row count.
//   2. POPULATION — the rows being counted are the same set regardless of which
//      table a route picks or which dimension the caller grouped by. In
//      practice that means `service_overview_spans` (entry-point spans only) is
//      reachable only from a `rootOnly` query.
//
// Breaking either produced the bug this file exists to prevent: a "Spans" stat
// reading 5.5B directly above a status donut totalling 26.6M.

import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { tracesBreakdownQuery, tracesTimeseriesQuery } from "./traces"
import type { TracesBaseWhereOpts } from "./query-helpers"
import { OrgId } from "@maple/domain"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"

const baseParams = {
	orgId: OrgId.make("org_123"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

/** The SELECT expression aliased as `count`, e.g. `sum(SampleRate)`. */
function countExpr(sql: string): string {
	// Scan by line rather than by regex over the whole string: the expression can
	// itself contain commas (`if(sum(a) > 0, sum(a), sum(b))`).
	const found = Arr.findFirst(Str.split("\n")(sql), (l) => / AS count\b/.test(l))
	if (Option.isNone(found)) throw new Error(`no count column in:\n${sql}`)
	const line = found.value
	return Str.trim(Str.slice(0, Option.getOrThrow(Str.indexOf(" AS count")(line)))(line))
}

function sourceTable(sql: string): string {
	const tables = Arr.map(Arr.fromIterable(Str.matchAll(/FROM (\w+)/g)(sql)), (m) => Arr.getUnsafe(m, 1))
	// Union/CTE shapes read several tables; the invariant cares about the set.
	return Arr.join([...new Set(tables)].sort(), "+")
}

/** Every count expression must weight by SampleRate, on either table shape. */
function expectWeighted(sql: string) {
	const expr = countExpr(sql)
	expect(
		Str.includes("SampleRate")(expr) ||
			Str.includes("WeightedCount")(expr) ||
			Str.includes("Estimated")(expr),
		`count expression "${expr}" is not sample-weighted`,
	).toBe(true)
	expect(expr).not.toBe("count()")
}

// Each entry pins one routing branch of `tracesTimeseriesQuery`, so a new
// branch that forgets to weight its count fails here rather than in prod.
const TIMESERIES_ROUTES: ReadonlyArray<{
	name: string
	table: string
	opts: Parameters<typeof tracesTimeseriesQuery>[0]
}> = [
	{
		name: "raw traces",
		table: "traces",
		opts: { metric: "count", needsSampling: false, groupBy: ["http_method"], bucketSeconds: 3600 },
	},
	{
		// `status_code` is what keeps this on the flat per-span scan: the overview
		// rollup tiers pre-aggregate it away into `ErrorCount`, so they cannot group
		// by it. Without a groupBy outside `OVERVIEW_ROLLUP_GROUP_KEYS` these opts
		// now route to the tiers below.
		name: "service_overview_spans MV",
		table: "service_overview_spans",
		opts: {
			metric: "count",
			needsSampling: false,
			rootOnly: true,
			groupBy: ["status_code"],
			bucketSeconds: 300,
		},
	},
	{
		// The alert-evaluation shape: one metric, sub-hour bucket, root spans only.
		// `computeAlertBuckets` never sets `allMetrics`, which used to force this
		// onto the per-span scan above; it now reads the minutely rollup instead.
		name: "annual service overview union (single metric, no allMetrics)",
		table: "service_overview_minutely+service_overview_spans",
		opts: { metric: "count", needsSampling: false, rootOnly: true, bucketSeconds: 300 },
	},
	{
		// Raw partial-hour edges unioned with the whole-hour rollup interior.
		name: "traces_aggregates_hourly rollup",
		table: "traces+traces_aggregates_hourly",
		opts: { metric: "count", needsSampling: false, groupBy: ["service"], bucketSeconds: 3600 },
	},
	{
		// All three tiers: raw partial-minute edges, the minutely rollup for the
		// sub-hour remainder, and the hourly rollup for the whole-hour interior.
		name: "annual service overview union",
		table: "service_overview_hourly+service_overview_minutely+service_overview_spans",
		opts: {
			metric: "count",
			needsSampling: true,
			allMetrics: true,
			rootOnly: true,
			bucketSeconds: 3600,
		},
	},
	{
		// Sub-hour bucket: the hourly tier is dropped, because an hour-floored row
		// has no position inside the hour. Weighting must survive that too.
		name: "annual service overview union (sub-hour bucket)",
		table: "service_overview_minutely+service_overview_spans",
		opts: {
			metric: "count",
			needsSampling: true,
			allMetrics: true,
			rootOnly: true,
			bucketSeconds: 300,
		},
	},
]

describe("traces count is sample-weighted on every route", () => {
	it("weights counts on every timeseries path", () => {
		for (const route of TIMESERIES_ROUTES) {
			const { sql } = compileUnsafe(tracesTimeseriesQuery(route.opts), baseParams)
			expect
				.soft(sourceTable(sql), `weights count on the ${route.name} timeseries path`)
				.toBe(route.table)
			expectWeighted(sql)
		}
	})

	// The gateway keeps every error and samples the rest, so stored rows overstate the rate.
	it("weights both sides of the error rate on every timeseries path", () => {
		for (const route of TIMESERIES_ROUTES) {
			const { sql } = compileUnsafe(
				tracesTimeseriesQuery({ ...route.opts, metric: "error_rate" }),
				baseParams,
			)
			expect.soft(sql, route.name).toMatch(/sumIf\([\w.]*SampleRate, [\w.]*StatusCode = 'Error'\)/)
			expect.soft(sql, route.name).not.toMatch(/\bif\(sum\(bCount\) > 0, sum\(bErrorCount\)/)
		}
	})
})

// The dimensions the query builder offers for traces. Grouping is a projection
// of the same rows — it must never change how many spans exist.
const BREAKDOWN_DIMENSIONS = [
	{ groupBy: "service" },
	{ groupBy: "span_name" },
	{ groupBy: "status_code" },
	{ groupBy: "http_method" },
	{ groupBy: "attribute", groupByAttributeKey: "rpc.service" },
] as const

describe("a breakdown totals the same regardless of the dimension", () => {
	for (const filters of [{}, { rootOnly: true }, { serviceName: "api" }] as TracesBaseWhereOpts[]) {
		const keys = Rec.keys<string, unknown>({ ...filters })
		const label = keys.length > 0 ? Arr.join(keys, "+") : "no filters"

		it(`uses one count definition and one population across dimensions (${label})`, () => {
			const compiled = Arr.map(
				BREAKDOWN_DIMENSIONS,
				(dim) =>
					compileUnsafe(tracesBreakdownQuery({ metric: "count", ...dim, ...filters }), {
						orgId: OrgId.make("org_123"),
						startTime: baseParams.startTime,
						endTime: baseParams.endTime,
					}).sql,
			)

			// Compare the definition, not the table it reads (qualifiers differ per table).
			const exprs = new Set(
				Arr.map(compiled, (sql) => Str.replace(/\b[a-z_]+\.(?=[A-Z])/g, "")(countExpr(sql))),
			)
			expect([...exprs]).toEqual(["sum(SampleRate)"])

			// Table may differ (the MV can serve some dimensions and not others),
			// but the entry-point-only MV is reachable only when the query asked
			// for entry points — so the counted population is identical either way.
			for (const sql of compiled) {
				if (Str.includes("FROM service_overview_spans")(sql)) {
					expect(filters.rootOnly).toBe(true)
				}
			}
		})
	}
})

describe("timeseries and breakdown agree for the same query", () => {
	// Same window, same filters, same dimension: summing the timeseries buckets
	// must reproduce the breakdown total. Both sides therefore have to count the
	// same rows with the same expression.
	const cases: ReadonlyArray<{ groupBy: string; opts: TracesBaseWhereOpts }> = [
		{ groupBy: "service", opts: {} },
		{ groupBy: "status_code", opts: {} },
		{ groupBy: "span_name", opts: { serviceName: "api" } },
		{ groupBy: "http_method", opts: { rootOnly: true } },
	]

	const breakdownSql = (groupBy: string, opts: TracesBaseWhereOpts) =>
		compileUnsafe(tracesBreakdownQuery({ metric: "count", groupBy, ...opts }), {
			orgId: OrgId.make("org_123"),
			startTime: baseParams.startTime,
			endTime: baseParams.endTime,
		}).sql

	const timeseriesSql = (groupBy: string, opts: TracesBaseWhereOpts, bucketSeconds: number) =>
		compileUnsafe(
			tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: [groupBy],
				bucketSeconds,
				...opts,
			}),
			{ ...baseParams, bucketSeconds },
		).sql

	// Sub-hour buckets keep the timeseries on a row-level table, so both sides
	// compile to literally the same count over literally the same table.
	it("matches definition and population across groupings in five-minute buckets", () => {
		for (const { groupBy, opts } of cases) {
			const ts = timeseriesSql(groupBy, opts, 300)
			const bd = breakdownSql(groupBy, opts)

			expect
				.soft(countExpr(ts), `matches definition and population for groupBy=${groupBy} (5m buckets)`)
				.toBe(countExpr(bd))
			expect
				.soft(
					sourceTable(ts),
					`matches definition and population for groupBy=${groupBy} (5m buckets)`,
				)
				.toBe(sourceTable(bd))
		}
	})

	// At >= 1h an eligible timeseries reads the hourly rollup. It stays comparable
	// because the rollup covers only whole hours and raw `traces` covers the two
	// partial edge hours — the halves tile the requested window exactly. Reading
	// the rollup alone (`Hour BETWEEN startTime AND endTime`) dropped the partial
	// head hour and took the trailing hour whole, which put an hourly chart up to
	// an hour of traffic below the breakdown of the same window.
	for (const { groupBy, opts } of cases) {
		it(`matches definition and window for groupBy=${groupBy} (1h buckets)`, () => {
			const ts = timeseriesSql(groupBy, opts, 3600)
			const bd = breakdownSql(groupBy, opts)

			// Dimensions the rollup cannot serve stay entirely row-level.
			if (!Str.includes("FROM traces_aggregates_hourly")(ts)) {
				expect(countExpr(ts)).toBe(countExpr(bd))
				expect(sourceTable(ts)).toBe(sourceTable(bd))
				return
			}

			// Both union branches weight, and the outer query just sums the partials.
			expect(ts).toContain("sum(traces.SampleRate) AS bWeightedCount")
			expect(ts).toContain("sum(traces_aggregates_hourly.WeightedCount) AS bWeightedCount")
			expect(countExpr(ts)).toBe("sum(bWeightedCount)")

			// The edges cover [start, firstFullHour) ∪ [endHour, end] and the interior
			// covers [firstFullHour, endHour) — no gap, no double count.
			const firstFullHour =
				"if(toDateTime('2024-01-01 00:00:00') = toStartOfHour(toDateTime('2024-01-01 00:00:00')), " +
				"toStartOfHour(toDateTime('2024-01-01 00:00:00')), " +
				"toStartOfHour(toDateTime('2024-01-01 00:00:00')) + INTERVAL 1 HOUR)"
			const endHour = "toStartOfHour(toDateTime('2024-01-02 00:00:00'))"
			expect(ts).toContain(`(Timestamp < ${firstFullHour} OR Timestamp >= ${endHour})`)
			expect(ts).toContain(`Hour >= ${firstFullHour}`)
			expect(ts).toContain(`Hour < ${endHour}`)
			// The inclusive-end rollup bound is the bug; it must not come back.
			expect(ts).not.toContain("Hour <=")
		})
	}
})
