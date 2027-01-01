import { DateTime, Array as Arr, String as Str, Option } from "effect"
import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	spanLinkedFromQuery,
	spanSearchQuery,
	traceListQuery,
	traceListRootOnlyFilters,
	traceIndexMeasuresQuery,
	traceRootFacetQuery,
	traceServicesByTraceIdsQuery,
	traceSummariesQuery,
	tracesListQuery,
	tracesRootListQuery,
	tracesTimeseriesQuery,
} from "./traces"

import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

describe("traceSummariesQuery", () => {
	it("pages root-scoped filters over trace_list_mv before aggregating", () => {
		const { sql } = compileUnsafe(
			traceSummariesQuery({
				serviceName: "api",
				hasError: true,
				spanName: "GET /users",
				spanScope: "root",
				limit: 51,
				offset: 10,
				cursor: { timestamp: DateTime.makeUnsafe("2024-01-01T12:00:00Z"), traceId: "trace123" },
			}),
			baseParams,
		)
		expect(sql).not.toContain("FROM traces")
		expect(sql).toContain("trace_list_mv.ServiceName = 'api'")
		expect(sql).toContain("trace_list_mv.StatusCode = 'Error'")
		expect(sql).toContain("trace_list_mv.SpanName = 'GET /users'")
		expect(sql).toContain("trace_list_mv.TraceId < 'trace123'")
		expect(sql).toMatch(/ORDER BY ts DESC, traceId DESC\s+LIMIT 61\)\)/)
	})

	it("counts a root span stored twice once in the page", () => {
		for (const opts of [{ limit: 51 }, { limit: 51, minDurationMs: 5, spanScope: "root" as const }]) {
			const { sql } = compileUnsafe(traceSummariesQuery(opts), baseParams)
			expect(sql).toMatch(/SELECT DISTINCT ON \(ts, traceId\)/)
		}
	})
})

it("tracesListQuery", () => {
	{
		// applies cursor pagination
		const q = tracesListQuery({ cursor: DateTime.makeUnsafe("2024-01-01T12:00:00.250Z") })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("Timestamp < '2024-01-01 12:00:00.250'")
	}
	{
		// applies the same filters to both the cutoff and outer stages
		const q = tracesListQuery({ serviceName: "api", errorsOnly: true })
		const { sql } = compileUnsafe(q, baseParams)
		// Once per stage, and once in each of the two probes that narrow the cutoff scan.
		expect.soft(Arr.fromIterable(Str.matchAll(/ServiceName = 'api'/g)(sql))).toHaveLength(4)
		expect.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(4)
		// Plus once in the outer SELECT's `hasError` expression.
		expect.soft(Arr.fromIterable(Str.matchAll(/StatusCode = 'Error'/g)(sql))).toHaveLength(5)
	}
})

describe("traceServicesByTraceIdsQuery", () => {
	it("aggregates one page of trace services, seeked through trace_index", () => {
		const { sql } = compileUnsafe(
			traceServicesByTraceIdsQuery({ traceIds: ["trace-a", "trace-b"] }),
			baseParams,
		)

		expect(sql).toContain(
			"argMin(service_map_spans.ServiceName, (if(ParentSpanId = '', 0, 1), Timestamp))",
		)
		expect(sql).toContain("GROUP BY traceId")
	})
})

it("tracesRootListQuery", () => {
	{
		// applies cursor pagination
		const q = tracesRootListQuery({ cursor: DateTime.makeUnsafe("2024-01-01T12:00:00.250Z") })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("Timestamp < '2024-01-01 12:00:00.250'")
	}
	{
		// pages an any-span search in one order, so traces sharing a timestamp do not swap pages
		const q = tracesRootListQuery({
			limit: 50,
			offset: 50,
			anySpanFilters: [
				{ scope: "span", filter: { key: "db.system", value: "postgres", mode: "equals" } },
			],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toMatch(/ORDER BY ts DESC, traceId DESC, spanId DESC\s+LIMIT 50\s+OFFSET 50/)
	}
	{
		// applies the same filters to both stages and both probes
		const q = tracesRootListQuery({ serviceName: "api", errorsOnly: true })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(Arr.fromIterable(Str.matchAll(/ServiceName = 'api'/g)(sql))).toHaveLength(4)
		expect.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(4)
		// Plus once in the outer SELECT's `hasError` expression.
		expect.soft(Arr.fromIterable(Str.matchAll(/StatusCode = 'Error'/g)(sql))).toHaveLength(5)
	}
})

/**
 * Body of the `TraceId IN (SELECT traceId FROM (…))` page subquery. Scans for
 * the balanced closing paren — the cursor predicate nests its own parens, so a
 * non-greedy regex stops short.
 */
function pageSubquery(sql: string): string {
	const marker = "TraceId IN (SELECT traceId FROM ("
	const start = Option.getOrThrow(Str.indexOf(marker)(sql))
	expect(start).toBeGreaterThan(-1)

	let depth = 1
	for (let i = start + marker.length; i < sql.length; i++) {
		if (sql[i] === "(") depth++
		else if (sql[i] === ")" && --depth === 0) return Str.slice(start + marker.length, i)(sql)
	}
	throw new Error("unbalanced page subquery")
}

describe("traceListQuery", () => {
	it("orders the raw-traces page by the ns start time stage 1 pages by", () => {
		const { sql } = compileUnsafe(
			traceListQuery({ attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }] }),
			baseParams,
		)
		expect(sql).toContain("ORDER BY startTime DESC, traceId DESC")
	})

	describe("keyset paging over trace_list_mv", () => {
		// One second holding five traces whose TraceId order (stage 1's tiebreak
		// on the second-granular MV) runs opposite to their ns start order.
		const roots = [
			{ traceId: "t5", startTime: DateTime.makeUnsafe("2024-01-01T12:00:00.100Z") },
			{ traceId: "t4", startTime: DateTime.makeUnsafe("2024-01-01T12:00:00.200Z") },
			{ traceId: "t3", startTime: DateTime.makeUnsafe("2024-01-01T12:00:00.300Z") },
			{ traceId: "t2", startTime: DateTime.makeUnsafe("2024-01-01T12:00:00.400Z") },
			{ traceId: "t1", startTime: DateTime.makeUnsafe("2024-01-01T12:00:00.500Z") },
			{ traceId: "t0", startTime: DateTime.makeUnsafe("2024-01-01T11:59:59.000Z") },
		]
		type Root = (typeof roots)[number]
		type Cursor = { timestamp: DateTime.Utc; traceId: string }
		const second = (ts: DateTime.Utc) => Math.floor(DateTime.toEpochMillis(ts) / 1000) * 1000
		const desc = (key: (r: Root) => number) => (a: Root, b: Root) =>
			key(b) !== key(a) ? key(b) - key(a) : Str.localeCompare(a.traceId)(b.traceId)

		/** Evaluates one page the way ClickHouse would, reading stage 2's order off the SQL. */
		const page = (cursor: Cursor | undefined): Root[] => {
			const { sql } = compileUnsafe(traceListQuery({ limit: 2, cursor }), baseParams)
			expect(pageSubquery(sql)).toContain("FROM trace_list_mv")
			const outerOrder = Str.slice(Option.getOrThrow(Str.lastIndexOf("ORDER BY ")(sql)))(sql)
			const cut = cursor && { ts: second(cursor.timestamp), traceId: cursor.traceId }
			const stage1 = Arr.filter(
				roots,
				(r) =>
					!cut ||
					second(r.startTime) < cut.ts ||
					(second(r.startTime) === cut.ts && r.traceId < cut.traceId),
			)
				.sort(desc((r) => second(r.startTime)))
				.slice(0, 2)
			const stage2Key = Str.startsWith("ORDER BY startSecond")(outerOrder)
				? (r: Root) => second(r.startTime)
				: (r: Root) => DateTime.toEpochMillis(r.startTime)
			return stage1.sort(desc(stage2Key))
		}

		it("never repeats or skips a trace when paging by the last row", () => {
			const seen: string[] = []
			let cursor: Cursor | undefined
			for (let i = 0; i < 5; i++) {
				const rows = page(cursor)
				seen.push(...Arr.map(rows, (r) => r.traceId))
				const last = rows.at(-1)
				if (!last) break
				cursor = { timestamp: last.startTime, traceId: last.traceId }
			}
			expect(seen).toEqual(["t5", "t4", "t3", "t2", "t1", "t0"])
		})
	})

	it("falls back to raw traces paging when a filter the MV lacks is present", () => {
		{
			const { sql } = compileUnsafe(
				traceListQuery({ attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }] }),
				baseParams,
			)
			const inner = pageSubquery(sql)

			expect.soft(inner).toContain("FROM traces")
			expect.soft(inner).toContain("ParentSpanId = ''")
			// NOT the entry-point predicate tracesRootListQuery uses — that matches
			// one span per service and would re-introduce duplicate rows per trace.
			expect.soft(inner).not.toContain("SpanKind IN ('Server', 'Consumer')")
			expect
				.soft(inner)
				.toContain(
					"if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) = 'u1'",
				)
		}
		{
			// measures the whole trace's wall clock, not the root span's Duration
			const { sql } = compileUnsafe(traceListQuery({}), baseParams)

			expect
				.soft(sql)
				.toContain(
					"intDiv(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) - min(toUnixTimestamp64Nano(traces.Timestamp)), 1000) AS durationMicros",
				)
		}
		{
			// breaks cursor ties on TraceId so same-timestamp traces are not skipped
			const inner = pageSubquery(
				compileUnsafe(
					traceListQuery({
						cursor: {
							timestamp: DateTime.makeUnsafe("2024-01-01T12:00:00Z"),
							traceId: "trace123",
						},
					}),
					baseParams,
				).sql,
			)

			expect
				.soft(inner)
				.toContain(
					"(trace_list_mv.Timestamp < '2024-01-01 12:00:00' OR (trace_list_mv.Timestamp = '2024-01-01 12:00:00' AND trace_list_mv.TraceId < 'trace123'))",
				)
		}
		{
			// filters traces in the paging stage, and never re-filters the aggregate
			const { sql } = compileUnsafe(
				traceListQuery({ serviceName: "api", errorsOnly: true, minDurationMs: 250 }),
				baseParams,
			)
			const inner = pageSubquery(sql)

			expect.soft(inner).toContain("ServiceName = 'api'")
			expect.soft(inner).toContain("StatusCode = 'Error'")
			expect.soft(inner).toContain("Duration >= 250000000")
			expect.soft(inner).toContain("Timestamp >= '2024-01-01 00:00:00'")
			expect.soft(inner).toContain("Timestamp <= '2024-01-02 00:00:00'")

			// The aggregate is scoped by OrgId + TraceId + a PADDED window: re-applying
			// the span filters there would drop the very children spanCount has to
			// count, and an exact time bound would clip children that outlive the
			// window — but a completely unbounded aggregate defeats partition pruning
			// and times out on prod retention, hence the ±1h pad.
			const outer = Str.replace(
				inner,
				"",
			)(Str.slice(Option.getOrThrow(Str.indexOf("FROM traces")(sql)))(sql))
			expect.soft(outer).toContain("OrgId = 'org_1'")
			expect.soft(outer).not.toContain("ServiceName = 'api'")
			expect.soft(outer).toContain("Timestamp >= subtractHours(toDateTime('2024-01-01 00:00:00'), 1)")
			expect.soft(outer).toContain("Timestamp <= addHours(toDateTime('2024-01-02 00:00:00'), 1)")
		}
	})
})

it("spanSearchQuery", () => {
	{
		// keeps broad span searches on the raw traces table
		const q = spanSearchQuery({ spanName: "GET /users", limit: 20 })
		const { sql } = compileUnsafe(q, baseParams)

		expect.soft(sql).toContain("FROM traces")
		expect.soft(sql).not.toContain("FROM trace_index")
		expect.soft(sql).toContain("SpanName = 'GET /users'")
	}
	{
		// two-stages the raw-traces path so the attribute Maps are read after a cutoff
		const q = spanSearchQuery({ spanName: "GET /users", limit: 20, offset: 5 })
		const { sql } = compileUnsafe(q, baseParams)

		// `traces` is sorted (OrgId, ServiceName, SpanName, toDateTime(Timestamp)),
		// so `ORDER BY Timestamp DESC` cannot read in order — single-stage meant
		// materializing SpanAttributes and ResourceAttributes for every matching
		// row in range before LIMIT discarded all but N.
		expect.soft(sql).toContain("Timestamp >= (SELECT minOrNull(ts) FROM (")
		// The cutoff must cover every row the outer query can examine.
		expect.soft(sql).toContain("LIMIT 25")
	}
	{
		// does not add a cutoff on the trace id path
		const q = spanSearchQuery({ traceId: "trace_123", limit: 50 })
		const { sql } = compileUnsafe(q, baseParams)

		expect.soft(sql).not.toContain("SELECT minOrNull(ts)")
	}
	{
		// an empty trace id is still a predicate: every stage must count the rows the page returns
		const { sql } = compileUnsafe(spanSearchQuery({ traceId: "", limit: 1 }), baseParams)
		expect(Str.split("FROM traces")(sql).slice(1)).toHaveLength(4)
		expect(Str.split("TraceId = ''")(sql)).toHaveLength(5)
	}
})

describe("statusCode on MV-routed trace queries", () => {
	it("emits StatusCode = 'Ok' in both union branches of traces_aggregates_hourly timeseries", () => {
		const { sql } = compileUnsafe(
			tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				rootOnly: true,
				statusCode: "Ok",
				bucketSeconds: 3600,
			}),
			{ ...baseParams, bucketSeconds: 3600 },
		)
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("FROM traces_aggregates_hourly")
		expect(Arr.fromIterable(Str.matchAll(/StatusCode = 'Ok'/g)(sql))).toHaveLength(2)
	})
})

describe("traceListQuery over trace_index", () => {
	const sqlOf = (opts: Parameters<typeof traceListQuery>[0]) =>
		compileUnsafe(traceListQuery(opts), baseParams).sql

	it("lists rootless traces from the index, counted once, in first-span order", () => {
		{
			const sql = sqlOf({ root: "missing" })
			expect.soft(sql).toContain("min(trace_index.MinTimestamp) AS ts")
			expect.soft(sql).toContain("HAVING min(trace_index.MinTimestamp) >= '2024-01-01 00:00:00'")
			expect.soft(sql).toContain("max(trace_index.HasRoot) = 0")
			expect.soft(sql).toContain("min(trace_index.AllSpansCounted) = 1")
			expect.soft(sql).not.toContain("trace_list_mv")
			// Stage 2 reports the instant stage 1 ordered by.
			expect.soft(sql).toContain("min(traces.Timestamp) AS startTime")
			expect.soft(sql).toContain("if(countIf(traces.ParentSpanId = '') = 0, 1, 0) AS rootless")
			expect.soft(sql).toContain("ORDER BY startTime DESC, traceId DESC")
		}
		{
			// lists every trace in time order without needing a recorded count
			const sql = sqlOf({ root: "any" })
			expect.soft(sql).not.toContain("min(trace_index.AllSpansCounted) = 1")
			expect.soft(sql).not.toContain("HasRoot")
			// A span count bound or sort does need one.
			expect
				.soft(sqlOf({ root: "any", minSpanCount: 2 }))
				.toContain("min(trace_index.AllSpansCounted) = 1")
			expect
				.soft(sqlOf({ root: "any", sortBy: "spanCount" }))
				.toContain("min(trace_index.AllSpansCounted) = 1")
		}

		// names the root-scoped filters a list of rootless traces cannot apply
		expect.soft(traceListRootOnlyFilters({ root: "missing", serviceName: "api" })).toEqual([])
		expect
			.soft(
				traceListRootOnlyFilters({
					root: "any",
					statusCode: "Error",
					minDurationMs: 10,
					attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }],
				}),
			)
			.toEqual(["statusCode", "minDurationMs", "attributeFilters"])
		expect.soft(traceListRootOnlyFilters({ root: "missing", errorsOnly: false })).toEqual(["errorsOnly"])
		// Stored roots answer every filter.
		expect.soft(traceListRootOnlyFilters({ minSpanCount: 5, statusCode: "Error" })).toEqual([])
	})
})

describe("traceRootFacetQuery", () => {
	it("classes each trace of the window once, history apart", () => {
		const { sql } = compileUnsafe(traceRootFacetQuery({ serviceName: "api" }), baseParams)
		expect(sql).toContain(
			"multiIf(min(trace_index.AllSpansCounted) = 0, 'unknown', max(trace_index.HasRoot) = 1, 'stored', 'missing') AS root",
		)
		expect(sql).toContain("GROUP BY traceId")
		expect(sql).toContain("countIf(trace_index.ServiceName = 'api') > 0")
		expect(sql).toContain("trace_index.OrgId = 'org_1'")
	})
})

describe("spanLinkedFromQuery", () => {
	it("seeks span_links by the linked trace, and by the linked span when given", () => {
		const byTrace = compileUnsafe(spanLinkedFromQuery({ traceId: "t1" }), baseParams).sql
		expect(byTrace).toContain("span_links.OrgId = 'org_1'")
		expect(byTrace).toContain("span_links.LinkedTraceId = 't1'")
		expect(byTrace).not.toContain("LinkedSpanId =")
		expect(byTrace).toContain("ORDER BY timestamp DESC")
		expect(byTrace).toContain("LIMIT 50")
		const bySpan = compileUnsafe(
			spanLinkedFromQuery({ traceId: "t1", spanId: "s1", limit: 5 }),
			baseParams,
		).sql
		expect(bySpan).toContain("span_links.LinkedSpanId = 's1'")
		expect(bySpan).toContain("LIMIT 5")
	})
})

describe("traceIndexMeasuresQuery", () => {
	it("sums the page's traces from the index alone, with the marker that says a count is known", () => {
		const { sql } = compileUnsafe(traceIndexMeasuresQuery({ traceIds: ["t1", "t2"] }), baseParams)
		expect(sql).toContain("FROM trace_index")
		expect(sql).not.toContain("FROM traces")
		expect(sql).toContain("sum(trace_index.SpanCount) AS spanCount")
		expect(sql).toContain("max(trace_index.HasRoot) AS hasRoot")
		expect(sql).toContain("min(trace_index.AllSpansCounted) AS counted")
		expect(sql).toContain("trace_index.OrgId = 'org_1'")
		expect(sql).toContain("trace_index.TraceId IN ('t1', 't2')")
		expect(sql).toContain("GROUP BY traceId")
		expect(sql).toContain("LIMIT 2")
	})
})

describe("entry-span rollup routing", () => {
	const sqlOf = (opts: Partial<Parameters<typeof tracesTimeseriesQuery>[0]>, bucketSeconds = 60) =>
		compileUnsafe(
			tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				rootOnly: true,
				bucketSeconds,
				...opts,
			}),
			{ ...baseParams, bucketSeconds },
		).sql
	const count = (sql: string, text: string) => Str.split(text)(sql).length - 1

	it("applies every dimension filter on both the raw edge and the rollup", () => {
		const services = sqlOf({ serviceNames: ["api", "web"] })
		expect(services).toContain("FROM service_overview_minutely")
		expect(count(services, "ServiceName IN ('api', 'web')")).toBe(2)
		const commits = sqlOf({ excludedCommitShas: ["abc"] })
		expect(commits).toContain("FROM service_overview_minutely")
		expect(count(commits, "CommitSha NOT IN ('abc')")).toBe(2)
	})

	it("leaves the rollup for filters it has no column for", () => {
		const ok = sqlOf({ errorsOnly: false })
		expect(ok).not.toContain("service_overview_minutely")
		expect(ok).toContain("StatusCode != 'Error'")
		const named = sqlOf({ spanNames: ["get"] })
		expect(named).not.toContain("service_overview")
		expect(named).toContain("SpanName")
	})

	it("reads hourly rows only for buckets of whole hours", () => {
		expect(sqlOf({ rootOnly: false }, 7200)).toContain("traces_aggregates_hourly")
		expect(sqlOf({ rootOnly: false }, 5400)).not.toContain("_hourly")
		expect(sqlOf({}, 5400)).not.toContain("_hourly")
	})
})
