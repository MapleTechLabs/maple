import { DateTime, Array as Arr, String as Str, Option } from "effect"
import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	slowTracesQuery,
	spanLinkedFromQuery,
	spanSearchQuery,
	traceListQuery,
	traceListReadsIndex,
	traceListRootOnlyFilters,
	traceIndexMeasuresQuery,
	traceRootFacetQuery,
	traceServicesByTraceIdsQuery,
	traceSpanStatsByTraceIdsQuery,
	traceSummariesQuery,
	tracesBreakdownQuery,
	tracesListQuery,
	tracesRootListQuery,
	tracesTimeseriesQuery,
} from "./traces"
import { canUseTracesAggregatesMv } from "./query-helpers"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

describe("traceSummariesQuery", () => {
	it("matches any span through a filtered semi-join and paginates root summaries deterministically", () => {
		const { sql } = compileUnsafe(
			traceSummariesQuery({
				serviceName: "api",
				hasError: true,
				limit: 21,
				cursor: { timestamp: DateTime.makeUnsafe("2024-01-01T12:00:00Z"), traceId: "trace123" },
			}),
			baseParams,
		)
		expect(sql).toContain("GROUP BY traceId")
		expect(sql).toContain("ORDER BY startTime DESC, traceId DESC")
		expect(sql).toContain("LIMIT 21")
		expect(sql).toContain("Timestamp < '2024-01-01 12:00:00'")
		expect(sql).toContain("TraceId < 'trace123'")
	})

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

	it("pages an unfiltered search over trace_list_mv instead of grouping the window", () => {
		const { sql } = compileUnsafe(traceSummariesQuery({ limit: 51 }), baseParams)
		expect(sql).not.toContain("FROM traces")
		expect(sql).toMatch(/ORDER BY ts DESC, traceId DESC\s+LIMIT 51\)\)/)
	})

	it.each([
		["a raw HTTP server span name", { spanName: "http.server GET" }],
		["an http.route the MV cannot express", { httpRoute: "/users" }],
	])("pages true roots in raw traces for %s", (_, filter) => {
		const { sql } = compileUnsafe(
			traceSummariesQuery({ ...filter, spanScope: "root", limit: 51 }),
			baseParams,
		)
		expect(sql).toMatch(
			/\(Timestamp, TraceId\) IN \(SELECT ts, traceId FROM \(SELECT\s+toDateTime\(traces\.Timestamp\) AS ts/,
		)
		expect(sql).toContain("traces.ParentSpanId = ''")
		expect(sql).not.toContain("SpanKind IN ('Server', 'Consumer')")
		expect(sql).toMatch(/ORDER BY ts DESC, traceId DESC\s+LIMIT 51\)\)/)
	})

	it("forwards contains match modes into the span filters", () => {
		const { sql } = compileUnsafe(
			traceSummariesQuery({ spanName: "checkout", matchModes: { spanName: "contains" } }),
			baseParams,
		)
		expect(sql).toContain("positionCaseInsensitive(traces.SpanName, 'checkout') > 0")
		expect(sql).not.toContain("SpanName = 'checkout'")
	})

	it("does not add the span semi-join for match modes alone", () => {
		const { sql } = compileUnsafe(
			traceSummariesQuery({ matchModes: { spanName: "contains" } }),
			baseParams,
		)
		expect(sql).not.toContain("FROM traces")
	})
})

describe("traceSpanStatsByTraceIdsQuery", () => {
	it("counts every span of the paged traces, seeked through trace_index", () => {
		const { sql } = compileUnsafe(traceSpanStatsByTraceIdsQuery({ traceIds: ["t1", "t2"] }), baseParams)
		expect(sql).toContain("count() AS spanCount")
		expect(sql).toContain("GROUP BY traceId")
	})
})

describe("tracesListQuery", () => {
	it("defaults to 25 rows from raw traces", () => {
		const q = tracesListQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ORDER BY timestamp DESC")
		expect(sql).toContain("LIMIT 25")
	})

	it("keeps the timestamp cutoff untouched when sorting explicitly by timestamp desc", () => {
		const explicit = compileUnsafe(
			tracesListQuery({ sortBy: "timestamp", sortDir: "desc" }),
			baseParams,
		).sql
		expect(explicit).toBe(compileUnsafe(tracesListQuery({}), baseParams).sql)
		expect(explicit).toContain("SELECT minOrNull(ts) FROM")
	})

	it("moves the cutoff onto the (Duration, Timestamp) tuple with empty-window guard when sorting by duration", () => {
		const { sql } = compileUnsafe(tracesListQuery({ sortBy: "durationMs", limit: 50 }), baseParams)
		// Stage 1 ranks by the sort column, not by recency.
		expect(sql).toContain("ORDER BY d DESC, ts DESC")
		expect(sql).toContain(
			"(Duration, Timestamp) >= (SELECT if(count() = 0, (toUInt64(18446744073709551615), toDateTime64('2200-01-01 00:00:00', 9, 'UTC')), min((d, ts))) FROM",
		)
		expect(sql).not.toContain("minOrNull((d, ts))")
		expect(sql).toContain("ORDER BY durationMs DESC, timestamp DESC")
		expect(sql).not.toContain("SELECT minOrNull(ts) FROM")
	})

	it("flips the cutoff aggregate and comparison for an ascending duration sort", () => {
		const { sql } = compileUnsafe(tracesListQuery({ sortBy: "durationMs", sortDir: "asc" }), baseParams)
		expect(sql).toContain("ORDER BY d ASC, ts ASC")
		expect(sql).toContain(
			"(Duration, Timestamp) <= (SELECT if(count() = 0, (toUInt64(0), toDateTime64(0, 9, 'UTC')), max((d, ts))) FROM",
		)
		expect(sql).toContain("ORDER BY durationMs ASC, timestamp ASC")
	})

	it("uses maxOrNull for ascending timestamp sort", () => {
		const { sql } = compileUnsafe(tracesListQuery({ sortDir: "asc", limit: 50 }), baseParams)
		expect(sql).toContain("ORDER BY ts ASC")
		expect(sql).toContain("Timestamp <= (SELECT maxOrNull(ts) FROM (")
	})

	it("covers limit + offset rows in the duration cutoff so deep pages stay correct", () => {
		const { sql } = compileUnsafe(
			tracesListQuery({ sortBy: "durationMs", limit: 50, offset: 100 }),
			baseParams,
		)
		expect(sql).toContain("LIMIT 150")
		expect(sql).toContain("OFFSET 100")
	})

	it("applies cursor pagination", () => {
		const q = tracesListQuery({ cursor: DateTime.makeUnsafe("2024-01-01T12:00:00.250Z") })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Timestamp < '2024-01-01 12:00:00.250'")
	})

	it("handles prototype property names like constructor in attribute filters without throwing", () => {
		const q = tracesListQuery({
			attributeFilters: [{ key: "constructor", mode: "equals", value: "foo" }],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("SpanAttributes['constructor']")
	})

	it("applies custom limit", () => {
		const q = tracesListQuery({ limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 100")
	})

	it("applies offset", () => {
		const q = tracesListQuery({ limit: 50, offset: 20 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 50")
		expect(sql).toContain("OFFSET 20")
	})

	it("applies all filters simultaneously", () => {
		const q = tracesListQuery({
			serviceName: "api",
			spanName: "GET /users",
			errorsOnly: true,
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("SpanName = 'GET /users'")
		expect(sql).toContain("StatusCode = 'Error'")
	})

	it("projects only requested attribute keys when columns are specified", () => {
		const q = tracesListQuery({
			columns: ["spanAttributes.http.method", "resourceAttributes.service.version"],
		})
		const { sql } = compileUnsafe(q, baseParams)
		// Projected map literal uses map(...) instead of the bare column.
		expect(sql).toContain("'http.method'")
		expect(sql).toContain("'service.version'")
	})

	it("gates the heavy column scan on a cheap cutoff subquery", () => {
		const q = tracesListQuery({ limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)

		// Cutoff subquery reads only Timestamp — no Map columns, no Duration math.
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT minOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect(cutoffMatch).not.toBeNull()
		const inner = cutoffMatch[1]
		expect(inner).toContain("Timestamp AS ts")
		expect(inner).not.toContain("SpanAttributes")
		expect(inner).not.toContain("ResourceAttributes")
		expect(inner).not.toContain("Duration")
		expect(inner).toContain("ORDER BY ts DESC")
		expect(inner).toContain("LIMIT 100")

		// Outer query gates on the cutoff.
		expect(sql).toContain("Timestamp >= (SELECT minOrNull(ts) FROM (")
	})

	it("extends the cutoff limit by offset so the cutoff covers all skipped rows", () => {
		const q = tracesListQuery({ limit: 25, offset: 100 })
		const { sql } = compileUnsafe(q, baseParams)
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT minOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect(cutoffMatch).not.toBeNull()
		const inner = cutoffMatch[1]
		// Stage 1 must look at limit+offset rows so the cutoff isn't above the
		// rows the outer OFFSET will skip past.
		expect(inner).toContain("LIMIT 125")
	})

	it("applies the same filters to both the cutoff and outer stages", () => {
		const q = tracesListQuery({ serviceName: "api", errorsOnly: true })
		const { sql } = compileUnsafe(q, baseParams)
		// Each filter appears twice — once per stage.
		expect(Arr.fromIterable(Str.matchAll(/ServiceName = 'api'/g)(sql))).toHaveLength(2)
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
		// `StatusCode = 'Error'` shows up in the WHERE of both stages (errorsOnly)
		// plus once in the outer SELECT's `hasError` expression — 3 total.
		expect(Arr.fromIterable(Str.matchAll(/StatusCode = 'Error'/g)(sql))).toHaveLength(3)
	})

	it("includes the cursor in the cutoff subquery so pagination narrows the cheap scan too", () => {
		const q = tracesListQuery({ cursor: DateTime.makeUnsafe("2024-01-01T12:00:00Z") })
		const { sql } = compileUnsafe(q, baseParams)
		// Cursor predicate applies in both stages.
		expect(Arr.fromIterable(Str.matchAll(/Timestamp < '2024-01-01 12:00:00'/g)(sql))).toHaveLength(2)
	})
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

describe("tracesRootListQuery", () => {
	it("defaults to 25 root rows from raw traces", () => {
		const q = tracesRootListQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ORDER BY startTime DESC")
		expect(sql).toContain("LIMIT 25")
	})

	it("projects env, service.version and the URL/host keys the trace list renders", () => {
		const q = tracesRootListQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the trace list's env/version columns
		expect(sql).toContain("AS rootDeploymentEnv")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the trace list's env/version columns
		expect(sql).toContain("ResourceAttributes['service.version'] AS rootServiceVersion")
		// These keys (omitted by the flat rootHttp* columns) let getHttpInfo build
		// a client destination instead of falling back to "http.client GET".
		expect(sql).toContain("'url.full'")
		expect(sql).toContain("'server.address'")
		expect(sql).toContain("'url.path'")
	})

	it("applies cursor pagination", () => {
		const q = tracesRootListQuery({ cursor: DateTime.makeUnsafe("2024-01-01T12:00:00.250Z") })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Timestamp < '2024-01-01 12:00:00.250'")
	})

	it("applies offset", () => {
		const q = tracesRootListQuery({ limit: 50, offset: 20 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 50")
		expect(sql).toContain("OFFSET 20")
	})

	it("pages an any-span search in one order, so traces sharing a timestamp do not swap pages", () => {
		const q = tracesRootListQuery({
			limit: 50,
			offset: 50,
			anySpanFilters: [
				{ scope: "span", filter: { key: "db.system", value: "postgres", mode: "equals" } },
			],
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toMatch(/ORDER BY ts DESC, traceId DESC, spanId DESC\s+LIMIT 50\s+OFFSET 50/)
	})

	it("gates the heavy column scan on a cheap cutoff subquery", () => {
		const q = tracesRootListQuery({ limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)

		// Cutoff subquery reads only Timestamp.
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT minOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect(cutoffMatch).not.toBeNull()
		const inner = cutoffMatch[1]
		expect(inner).toContain("Timestamp AS ts")
		expect(inner).not.toContain("SpanAttributes")
		expect(inner).not.toContain("Duration")
		expect(inner).toContain("ORDER BY ts DESC")
		expect(inner).toContain("LIMIT 100")

		// The rootOnly predicate still applies inside the cheap scan so
		// the cutoff matches the same population as the outer query.
		expect(inner).toContain("traces.SpanKind IN ('Server', 'Consumer') OR traces.ParentSpanId = ''")

		// Outer query gates on the cutoff.
		expect(sql).toContain("Timestamp >= (SELECT minOrNull(ts) FROM (")
	})

	it("extends the cutoff limit by offset", () => {
		const q = tracesRootListQuery({ limit: 25, offset: 75 })
		const { sql } = compileUnsafe(q, baseParams)
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT minOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect(cutoffMatch).not.toBeNull()
		const inner = cutoffMatch[1]
		expect(inner).toContain("LIMIT 100")
	})

	it("applies the same filters to both stages", () => {
		const q = tracesRootListQuery({ serviceName: "api", errorsOnly: true })
		const { sql } = compileUnsafe(q, baseParams)
		expect(Arr.fromIterable(Str.matchAll(/ServiceName = 'api'/g)(sql))).toHaveLength(2)
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
		// `StatusCode = 'Error'` shows up in the WHERE of both stages (errorsOnly)
		// plus once in the outer SELECT's `hasError` expression — 3 total.
		expect(Arr.fromIterable(Str.matchAll(/StatusCode = 'Error'/g)(sql))).toHaveLength(3)
	})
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
	it("returns one aggregated row per trace, keyed on TraceId", () => {
		const { sql } = compileUnsafe(traceListQuery({}), baseParams)

		// Bounded to the padded window: unbounded, the lookup probes every retained partition.
		expect(sql).toContain(
			"trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64(subtractHours(toDateTime('2024-01-01 00:00:00'), 1), 9))",
		)
		expect(sql).toContain(
			"trace_index.Bucket <= toDateTime64(addHours(toDateTime('2024-01-02 00:00:00'), 1), 9)",
		)
		expect(sql).toContain("GROUP BY traceId")
		expect(sql).toContain("count() AS spanCount")
		expect(sql).toContain("ORDER BY startSecond DESC, traceId DESC")
		expect(sql).toContain("LIMIT 25")
	})

	it("orders the raw-traces page by the ns start time stage 1 pages by", () => {
		const { sql } = compileUnsafe(
			traceListQuery({ attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }] }),
			baseParams,
		)
		expect(sql).toContain("ORDER BY startTime DESC, traceId DESC")
	})

	it("pages a kind or status code filter over trace_list_mv, and a status message over raw spans", () => {
		const listSql = (filter: Parameters<typeof traceListQuery>[0]["attributeFilters"]) =>
			compileUnsafe(traceListQuery({ attributeFilters: filter }), baseParams).sql
		const kind = listSql([{ key: "span.kind", value: "client", mode: "equals" }])
		expect(kind).toContain("FROM trace_list_mv")
		expect(kind).toContain("SpanKind = 'Client'")
		const status = listSql([{ key: "status.code", values: ["ERROR", "ok"], mode: "in" }])
		expect(status).toContain("FROM trace_list_mv")
		expect(status).toContain("StatusCode IN ('Error', 'Ok')")
		const message = listSql([{ key: "status.message", value: "timeout", mode: "contains" }])
		expect(message).toContain("positionCaseInsensitive(StatusMessage, 'timeout') > 0")
		expect(message).not.toContain("FROM trace_list_mv")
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

	it("the default page needs no span-kind root predicate, the MV holds roots only", () => {
		const inner = pageSubquery(compileUnsafe(traceListQuery({}), baseParams).sql)

		// trace_list_mv stores true roots only, sorted (OrgId, Timestamp,
		// TraceId) — no ParentSpanId predicate needed, and "newest N" pages
		// without scanning the window like raw `traces` would.
		expect(inner).not.toContain("SpanKind IN ('Server', 'Consumer')")
	})

	it("falls back to raw traces paging when a filter the MV lacks is present", () => {
		const { sql } = compileUnsafe(
			traceListQuery({ attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }] }),
			baseParams,
		)
		const inner = pageSubquery(sql)

		expect(inner).toContain("FROM traces")
		expect(inner).toContain("ParentSpanId = ''")
		// NOT the entry-point predicate tracesRootListQuery uses — that matches
		// one span per service and would re-introduce duplicate rows per trace.
		expect(inner).not.toContain("SpanKind IN ('Server', 'Consumer')")
		expect(inner).toContain(
			"if(SpanAttributes['user.id'] != '', SpanAttributes['user.id'], SpanAttributes['enduser.id']) = 'u1'",
		)
	})

	it("maps HTTP method/status attribute filters onto the MV's pre-extracted columns", () => {
		const inner = pageSubquery(
			compileUnsafe(
				traceListQuery({
					attributeFilters: [
						{ key: "http.method", value: "GET", mode: "equals" },
						{ key: "http.status_code", values: ["500", "502"], mode: "in" },
					],
				}),
				baseParams,
			).sql,
		)

		expect(inner).toContain("FROM trace_list_mv")
		expect(inner).toContain("HttpMethod = 'GET'")
		expect(inner).toContain("HttpStatusCode IN ('500', '502')")
	})

	it("truncates the cursor to the MV's second-granularity Timestamp", () => {
		const inner = pageSubquery(
			compileUnsafe(
				traceListQuery({
					cursor: {
						timestamp: DateTime.makeUnsafe("2024-01-01T12:00:00.123Z"),
						traceId: "trace123",
					},
				}),
				baseParams,
			).sql,
		)

		expect(inner).toContain("Timestamp < '2024-01-01 12:00:00'")
		expect(inner).not.toContain("12:00:00.123")
		expect(inner).toContain("TraceId < 'trace123'")
	})

	it("the paging stage reads no attribute maps and keeps the tie-break order", () => {
		const inner = pageSubquery(compileUnsafe(traceListQuery({}), baseParams).sql)

		expect(inner).not.toContain("toJSONString")
		expect(inner).toContain("ORDER BY ts DESC, traceId DESC")
	})

	it("measures the whole trace's wall clock, not the root span's Duration", () => {
		const { sql } = compileUnsafe(traceListQuery({}), baseParams)

		expect(sql).toContain(
			"intDiv(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) - min(toUnixTimestamp64Nano(traces.Timestamp)), 1000) AS durationMicros",
		)
	})

	it("picks root-span fields with a root-first tuple ordering", () => {
		const { sql } = compileUnsafe(traceListQuery({}), baseParams)

		expect(sql).toContain(
			"argMin(traces.SpanName, (if(ParentSpanId = '', 0, 1), Timestamp)) AS rootSpanName",
		)
		// hasError stays root-scoped — same population the errorsOnly filter and
		// the sidebar's trace_list_mv error count describe.
		expect(sql).toContain(
			"if(argMin(traces.StatusCode, (if(ParentSpanId = '', 0, 1), Timestamp)) = 'Error', 1, 0) AS hasError",
		)
	})

	it("lists the root service first, then the rest sorted", () => {
		const { sql } = compileUnsafe(traceListQuery({}), baseParams)

		expect(sql).toContain(
			"arrayDistinct(arrayPushFront(arraySort(groupUniqArray(traces.ServiceName)), argMin(traces.ServiceName, (if(ParentSpanId = '', 0, 1), Timestamp)))) AS services",
		)
	})

	it("breaks cursor ties on TraceId so same-timestamp traces are not skipped", () => {
		const inner = pageSubquery(
			compileUnsafe(
				traceListQuery({
					cursor: { timestamp: DateTime.makeUnsafe("2024-01-01T12:00:00Z"), traceId: "trace123" },
				}),
				baseParams,
			).sql,
		)

		expect(inner).toContain(
			"(trace_list_mv.Timestamp < '2024-01-01 12:00:00' OR (trace_list_mv.Timestamp = '2024-01-01 12:00:00' AND trace_list_mv.TraceId < 'trace123'))",
		)
	})

	it("applies limit and offset to the paging stage only", () => {
		const { sql } = compileUnsafe(traceListQuery({ limit: 50, offset: 20 }), baseParams)
		const inner = pageSubquery(sql)

		expect(inner).toContain("LIMIT 50")
		expect(inner).toContain("OFFSET 20")
		// The outer aggregate re-caps at `limit` but must never re-apply the
		// offset — that would skip the first 20 traces of the page.
		expect(Str.slice(Option.getOrThrow(Str.indexOf("GROUP BY traceId")(sql)))(sql)).not.toContain(
			"OFFSET",
		)
	})

	it("filters traces in the paging stage, and never re-filters the aggregate", () => {
		const { sql } = compileUnsafe(
			traceListQuery({ serviceName: "api", errorsOnly: true, minDurationMs: 250 }),
			baseParams,
		)
		const inner = pageSubquery(sql)

		expect(inner).toContain("ServiceName = 'api'")
		expect(inner).toContain("StatusCode = 'Error'")
		expect(inner).toContain("Duration >= 250000000")
		expect(inner).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(inner).toContain("Timestamp <= '2024-01-02 00:00:00'")

		// The aggregate is scoped by OrgId + TraceId + a PADDED window: re-applying
		// the span filters there would drop the very children spanCount has to
		// count, and an exact time bound would clip children that outlive the
		// window — but a completely unbounded aggregate defeats partition pruning
		// and times out on prod retention, hence the ±1h pad.
		const outer = Str.replace(
			inner,
			"",
		)(Str.slice(Option.getOrThrow(Str.indexOf("FROM traces")(sql)))(sql))
		expect(outer).toContain("OrgId = 'org_1'")
		expect(outer).not.toContain("ServiceName = 'api'")
		expect(outer).toContain("Timestamp >= subtractHours(toDateTime('2024-01-01 00:00:00'), 1)")
		expect(outer).toContain("Timestamp <= addHours(toDateTime('2024-01-02 00:00:00'), 1)")
	})
})

describe("slowTracesQuery", () => {
	it("reads slow root spans from the pre-extracted trace list MV", () => {
		const q = slowTracesQuery({ service: "api", environment: "prod", limit: 5 })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).toContain("ORDER BY durationMs DESC")
		expect(sql).toContain("LIMIT 5")
		expect(sql).not.toContain("ParentSpanId")
		expect(sql).not.toContain("ResourceAttributes")
	})
})

describe("spanSearchQuery", () => {
	it("seeks the trace through trace_index when a trace id is provided", () => {
		const q = spanSearchQuery({ traceId: "trace_123", spanName: "GET /users", limit: 50, offset: 10 })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).toContain("FROM traces")
		expect(sql).toContain(
			"(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT",
		)
		expect(sql).toMatch(
			/FROM trace_index\s+WHERE trace_index\.OrgId = 'org_1'\s+AND trace_index\.TraceId = 'trace_123'\s+AND trace_index\.Bucket >= toStartOfFiveMinutes\(toDateTime64\('2024-01-01 00:00:00', 9\)\)\s+AND trace_index\.Bucket <= toDateTime64\('2024-01-02 00:00:00', 9\)\)/,
		)
		expect(sql).toContain("TraceId = 'trace_123'")
		expect(sql).toContain("SpanName = 'GET /users'")
		expect(sql).toContain("LIMIT 50")
		expect(sql).toContain("OFFSET 10")
	})

	it("keeps broad span searches on the raw traces table", () => {
		const q = spanSearchQuery({ spanName: "GET /users", limit: 20 })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).toContain("FROM traces")
		expect(sql).not.toContain("FROM trace_index")
		expect(sql).toContain("SpanName = 'GET /users'")
	})

	it("two-stages the raw-traces path so the attribute Maps are read after a cutoff", () => {
		const q = spanSearchQuery({ spanName: "GET /users", limit: 20, offset: 5 })
		const { sql } = compileUnsafe(q, baseParams)

		// `traces` is sorted (OrgId, ServiceName, SpanName, toDateTime(Timestamp)),
		// so `ORDER BY Timestamp DESC` cannot read in order — single-stage meant
		// materializing SpanAttributes and ResourceAttributes for every matching
		// row in range before LIMIT discarded all but N.
		expect(sql).toContain("Timestamp >= (SELECT minOrNull(ts) FROM (")
		// The cutoff must cover every row the outer query can examine.
		expect(sql).toContain("LIMIT 25")
	})

	it("does not add a cutoff on the trace id path", () => {
		const q = spanSearchQuery({ traceId: "trace_123", limit: 50 })
		const { sql } = compileUnsafe(q, baseParams)

		expect(sql).not.toContain("SELECT minOrNull(ts)")
	})
})

describe("commit-sha exclusion", () => {
	it("routes off the hourly MV, which carries no CommitSha", () => {
		// The inclusion already bails here. The exclusion has to bail for the same reason: the MV
		// cannot answer a question about a column it does not store, and silently serving it would
		// return rows the filter was meant to drop.
		expect(canUseTracesAggregatesMv({ rootOnly: true }, undefined, 3600)).toBe(true)
		expect(canUseTracesAggregatesMv({ rootOnly: true, commitShas: ["abc"] }, undefined, 3600)).toBe(false)
		expect(
			canUseTracesAggregatesMv({ rootOnly: true, excludedCommitShas: ["abc"] }, undefined, 3600),
		).toBe(false)
	})
})

describe("resource-attribute group-by", () => {
	it("breaks traces down by a ResourceAttributes key", () => {
		const { sql } = compileUnsafe(
			tracesBreakdownQuery({
				metric: "count",
				groupBy: "attribute",
				groupByResourceAttributeKey: "deployment.environment",
			}),
			baseParams,
		)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- group key must come from ResourceAttributes, not SpanAttributes
		expect(sql).toContain("ResourceAttributes['deployment.environment'] AS name")
		expect(sql).not.toContain("ServiceName AS name")
	})

	it("groups a timeseries by a ResourceAttributes key", () => {
		const { sql } = compileUnsafe(
			tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: ["attribute"],
				groupByResourceAttributeKey: "k8s.pod.name",
			}),
			baseParams,
		)
		expect(sql).toContain("ResourceAttributes['k8s.pod.name']")
	})

	it("joins the resource key and the span attribute keys into one group name", () => {
		const { sql } = compileUnsafe(
			tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: ["attribute"],
				groupByResourceAttributeKey: "k8s.pod.name",
				groupByAttributeKeys: ["http.route"],
			}),
			baseParams,
		)
		expect(sql).toContain(
			"arrayFilter(x -> x != '', [toString(traces.ResourceAttributes['k8s.pod.name']), toString(traces.SpanAttributes['http.route'])])",
		)
	})

	it("names a breakdown by the same keys as the timeseries", () => {
		const { sql } = compileUnsafe(
			tracesBreakdownQuery({
				metric: "count",
				groupBy: "attribute",
				groupByResourceAttributeKey: "k8s.pod.name",
				groupByAttributeKeys: ["http.route"],
			}),
			baseParams,
		)
		expect(sql).toContain(
			"arrayFilter(x -> x != '', [traces.ResourceAttributes['k8s.pod.name'], traces.SpanAttributes['http.route']]), ' \u00b7 ') AS name",
		)
	})

	it("span search filters by deployment environment", () => {
		const { sql } = compileUnsafe(
			spanSearchQuery({ spanName: "x", environments: ["production"] }),
			baseParams,
		)
		expect(sql).toContain("'production'")
	})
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

	it("emits StatusCode = 'Ok' on service_overview_spans timeseries", () => {
		const { sql } = compileUnsafe(
			tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				rootOnly: true,
				statusCode: "Ok",
				bucketSeconds: 60,
			}),
			{ ...baseParams, bucketSeconds: 60 },
		)
		expect(sql).toContain("FROM service_overview_spans")
		expect(sql).toContain("service_overview_spans.StatusCode = 'Ok'")
	})

	it("emits StatusCode = 'Ok' on service_overview_spans breakdown", () => {
		const { sql } = compileUnsafe(
			tracesBreakdownQuery({
				metric: "count",
				groupBy: "service",
				rootOnly: true,
				statusCode: "Ok",
			}),
			baseParams,
		)
		expect(sql).toContain("FROM service_overview_spans")
		expect(sql).toContain("service_overview_spans.StatusCode = 'Ok'")
	})
})

describe("traceListQuery over trace_index", () => {
	const sqlOf = (opts: Parameters<typeof traceListQuery>[0]) =>
		compileUnsafe(traceListQuery(opts), baseParams).sql

	it("pages over root spans unless a root state, a span count bound or the span count sort asks", () => {
		expect(traceListReadsIndex({})).toBe(false)
		expect(traceListReadsIndex({ root: "stored", sortBy: "durationMs" })).toBe(false)
		expect(traceListReadsIndex({ root: "missing" })).toBe(true)
		expect(traceListReadsIndex({ root: "any" })).toBe(true)
		expect(traceListReadsIndex({ minSpanCount: 0 })).toBe(true)
		expect(traceListReadsIndex({ maxSpanCount: 10 })).toBe(true)
		expect(traceListReadsIndex({ sortBy: "spanCount" })).toBe(true)
		// The default list reads neither new column, so it runs on a store that lacks them.
		expect(sqlOf({ serviceName: "api" })).not.toMatch(/SpanCount|HasRoot/)
	})

	it("lists rootless traces from the index, counted once, in first-span order", () => {
		const sql = sqlOf({ root: "missing" })
		expect(sql).toContain("min(trace_index.MinTimestamp) AS ts")
		expect(sql).toContain("HAVING min(trace_index.MinTimestamp) >= '2024-01-01 00:00:00'")
		expect(sql).toContain("max(trace_index.HasRoot) = 0")
		expect(sql).toContain("min(trace_index.AllSpansCounted) = 1")
		expect(sql).not.toContain("trace_list_mv")
		// Stage 2 reports the instant stage 1 ordered by.
		expect(sql).toContain("min(traces.Timestamp) AS startTime")
		expect(sql).toContain("if(countIf(traces.ParentSpanId = '') = 0, 1, 0) AS rootless")
		expect(sql).toContain("ORDER BY startTime DESC, traceId DESC")
	})

	it("lists every trace in time order without needing a recorded count", () => {
		const sql = sqlOf({ root: "any" })
		expect(sql).not.toContain("min(trace_index.AllSpansCounted) = 1")
		expect(sql).not.toContain("HasRoot")
		// A span count bound or sort does need one.
		expect(sqlOf({ root: "any", minSpanCount: 2 })).toContain("min(trace_index.AllSpansCounted) = 1")
		expect(sqlOf({ root: "any", sortBy: "spanCount" })).toContain("min(trace_index.AllSpansCounted) = 1")
	})

	it("sorts and bounds by span count, with the root filters narrowing the index page", () => {
		const sql = sqlOf({
			sortBy: "spanCount",
			sortDir: "asc",
			minSpanCount: 5,
			maxSpanCount: 50,
			serviceName: "api",
			errorsOnly: true,
			offset: 25,
		})
		expect(sql).toContain("TraceId IN (SELECT traceId FROM (SELECT")
		expect(sql).toContain("trace_list_mv.ServiceName = 'api'")
		expect(sql).toContain("max(trace_index.HasRoot) = 1")
		expect(sql).toContain("sum(trace_index.SpanCount) >= 5")
		expect(sql).toContain("sum(trace_index.SpanCount) <= 50")
		expect(sql).toContain("ORDER BY spans ASC, ts DESC, traceId DESC")
		expect(sql).toContain("OFFSET 25")
		expect(sql).toContain("ORDER BY spanCount ASC, startTime DESC, traceId DESC")
		// No root filter, no root subquery.
		expect(sqlOf({ sortBy: "spanCount" })).not.toContain("trace_list_mv")
		// `errorsOnly: false` is a filter too: it keeps the roots that did not error.
		expect(sqlOf({ minSpanCount: 1, errorsOnly: false })).toContain("trace_list_mv.StatusCode != 'Error'")
	})

	it("matches a service on any span when the trace may have no root", () => {
		const sql = sqlOf({
			root: "any",
			serviceNames: ["api", "worker"],
			excludedServiceNames: ["cron"],
		})
		expect(sql).toContain("countIf(trace_index.ServiceName IN ('api', 'worker')) > 0")
		expect(sql).toContain("countIf(trace_index.ServiceName IN ('cron')) = 0")
		expect(sql).not.toContain("trace_list_mv")
	})

	it("names the root-scoped filters a list of rootless traces cannot apply", () => {
		expect(traceListRootOnlyFilters({ root: "missing", serviceName: "api" })).toEqual([])
		expect(
			traceListRootOnlyFilters({
				root: "any",
				statusCode: "Error",
				minDurationMs: 10,
				attributeFilters: [{ key: "user.id", value: "u1", mode: "equals" }],
			}),
		).toEqual(["statusCode", "minDurationMs", "attributeFilters"])
		expect(traceListRootOnlyFilters({ root: "missing", errorsOnly: false })).toEqual(["errorsOnly"])
		// Stored roots answer every filter.
		expect(traceListRootOnlyFilters({ minSpanCount: 5, statusCode: "Error" })).toEqual([])
	})

	it("pages the index list by offset, not by the root cursor", () => {
		const sql = sqlOf({
			root: "any",
			offset: 50,
			cursor: { timestamp: DateTime.makeUnsafe("2024-01-01T12:00:00.250Z"), traceId: "t3" },
		})
		expect(sql).toContain("OFFSET 50")
		expect(sql).not.toContain("'t3'")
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

	it("returns one row per linking span, grouped before the limit", () => {
		const { sql } = compileUnsafe(spanLinkedFromQuery({ traceId: "t1", limit: 5 }), baseParams)
		expect(sql).toContain("min(span_links.LinkedSpanId) AS linkedSpanId")
		expect(sql).toMatch(/GROUP BY traceId, spanId\s+ORDER BY timestamp DESC[^]*LIMIT 5/)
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
