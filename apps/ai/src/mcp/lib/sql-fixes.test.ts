import { describe, expect, it } from "vitest"
import { rawSqlIssue } from "@maple/domain/raw-sql"
import {
	addMissingOrgFilter,
	fixFromError,
	fixMacroTypos,
	fixOrgFilterOr,
	guardSelectStar,
	rewritePrewhere,
} from "./sql-fixes"

const unknown = (name: string) => `Unknown expression or function identifier \`${name}\` in scope SELECT`
const SYNTAX = "DB::Exception: Syntax error: failed at position 96 (FROM)"
const NO_SUPERTYPE =
	"There is no supertype for types String, UInt16 because some of them are String/FixedString/Enum and some of them are not"

// Each SQL is a production run_sql failure (MCP self-traces, 2026-10-31..11-07), trimmed.
it("fixFromError", () => {
	{
		// reads trace_list_mv's extracted columns instead of attribute maps
		const fix = fixFromError(
			"SELECT SpanAttributes['http.route'] AS route, SpanAttributes['http.request.method'] m, count() AS n FROM trace_list_mv " +
				"WHERE $__orgFilter AND ServiceName='subscriptions-api' GROUP BY route, m",
			unknown("SpanAttributes"),
		)
		expect
			.soft(fix?.sql)
			.toBe(
				"SELECT HttpRoute AS route, HttpMethod m, count() AS n FROM trace_list_mv " +
					"WHERE $__orgFilter AND ServiceName='subscriptions-api' GROUP BY route, m",
			)
		expect.soft(fix?.rewrites).toEqual([
			{ from: "SpanAttributes['http.route']", to: "HttpRoute" },
			{ from: "SpanAttributes['http.request.method']", to: "HttpMethod" },
		])
	}
	{
		// drops the root-span filter trace_list_mv cannot have
		const fix = fixFromError(
			"SELECT ServiceName, count() AS n FROM trace_list_mv WHERE $__orgFilter AND ServiceName = 'api' AND ParentSpanId = '' GROUP BY ServiceName",
			unknown("ParentSpanId"),
		)
		expect
			.soft(fix?.sql)
			.toBe(
				"SELECT ServiceName, count() AS n FROM trace_list_mv WHERE $__orgFilter AND ServiceName = 'api' AND 1 = 1 GROUP BY ServiceName",
			)
	}

	// keeps ParentSpanId on trace_list_mv when it is selected, not filtered
	expect
		.soft(
			fixFromError(
				"SELECT ParentSpanId FROM trace_list_mv WHERE $__orgFilter",
				unknown("ParentSpanId"),
			),
		)
		.toBeUndefined()

	// quotes keywords used as aliases
	for (const [sql, expected] of [
		[
			"SELECT ServiceName, count() n, any(substring(Body,1,200)) sample FROM logs WHERE $__orgFilter",
			"SELECT ServiceName, count() n, any(substring(Body,1,200)) AS `sample` FROM logs WHERE $__orgFilter",
		],
		[
			"SELECT mapKeys(ResourceAttributes) k, any(ResourceAttributes) sample, count() FROM session_replays WHERE $__orgFilter",
			"SELECT mapKeys(ResourceAttributes) k, any(ResourceAttributes) AS `sample`, count() FROM session_replays WHERE $__orgFilter",
		],
		[
			"SELECT multiIf(SpanName != 'x', '-', 'home') where, count() n FROM traces WHERE $__orgFilter",
			"SELECT multiIf(SpanName != 'x', '-', 'home') AS `where`, count() n FROM traces WHERE $__orgFilter",
		],
	] as const) {
		expect.soft(fixFromError(sql, SYNTAX)?.sql, sql).toBe(expected)
	}

	// fixes comparisons between strings and numbers
	for (const [sql, expected] of [
		[
			"SELECT count() FROM trace_list_mv WHERE $__orgFilter AND HttpStatusCode >= 500",
			"SELECT count() FROM trace_list_mv WHERE $__orgFilter AND toFloat64OrNull(HttpStatusCode) >= 500",
		],
		[
			"SELECT count() FROM traces WHERE $__orgFilter AND SpanAttributes['http.response.status_code'] BETWEEN 500 AND 599",
			"SELECT count() FROM traces WHERE $__orgFilter AND toFloat64OrNull(SpanAttributes['http.response.status_code']) BETWEEN 500 AND 599",
		],
	] as const) {
		expect.soft(fixFromError(sql, NO_SUPERTYPE)?.sql, sql).toBe(expected)
	}

	// does not wrap a number column or a string inside a literal
	expect
		.soft(
			fixFromError(
				"SELECT count() FROM traces WHERE $__orgFilter AND Duration > 5 AND Body = 'HttpStatusCode >= 500'",
				NO_SUPERTYPE,
			),
		)
		.toBeUndefined()

	// replaces invented rollup columns
	for (const [sql, from, to] of [
		[
			"SELECT ServiceName, sum(Count) c FROM service_operations_hourly WHERE $__orgFilter GROUP BY ServiceName",
			"Count",
			"SpanCount",
		],
		[
			"SELECT toStartOfHour(Timestamp) h FROM service_operations_minutely WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			"Timestamp",
			"Minute",
		],
		["SELECT max(Timestamp) FROM metrics_gauge WHERE $__orgFilter", "Timestamp", "TimeUnix"],
		[
			"SELECT substring(StackTrace, 1, 200) FROM error_events WHERE $__orgFilter",
			"StackTrace",
			"ExceptionStacktrace",
		],
	] as const) {
		const fix = fixFromError(sql, unknown(from))
		expect.soft(fix?.rewrites, sql).toEqual([{ from, to }])
		expect.soft(fix?.sql, sql).not.toMatch(new RegExp(`\\b${from}\\b`))
	}

	// reads DeploymentEnv from the resource attributes on a cluster whose traces predates the column
	expect
		.soft(
			fixFromError(
				"SELECT DeploymentEnv, count() FROM traces WHERE $__orgFilter GROUP BY DeploymentEnv",
				unknown("DeploymentEnv"),
			)?.sql,
		)
		.toContain("ResourceAttributes['deployment.environment.name']")
	// in one pass from an alias or a qualified name, and never ambiguous with a joined table's column
	const attributes = (of: string) =>
		`coalesce(nullIf(${of}ResourceAttributes['deployment.environment.name'], ''), ${of}ResourceAttributes['deployment.environment'])`
	const join = "traces t JOIN service_map_spans s ON t.SpanId = s.SpanId"
	for (const [from, written, to] of [
		["traces", "environment", attributes("")],
		["traces t", "t.DeploymentEnv", attributes("t.")],
		["logs", "environment", attributes("")],
		["logs l", "l.DeploymentEnv", attributes("l.")],
		["traces t", "t.deployment_env", attributes("t.")],
		[join, "t.DeploymentEnv", attributes("t.")],
		[join, "environment", "s.DeploymentEnv"],
		["traces JOIN service_map_spans USING (SpanId)", "environment", "service_map_spans.DeploymentEnv"],
	] as const)
		expect
			.soft(
				fixFromError(
					`SELECT count() FROM ${from} WHERE $__orgFilter AND ${written} = 'production'`,
					unknown(written),
				)?.rewrites,
				`${written} on ${from}`,
			)
			.toEqual([{ from: written, to }])
})

it("guardSelectStar", () => {
	// leaves aggregate states out of SELECT * on a rollup
	const fix = guardSelectStar("SELECT * FROM service_operations_hourly WHERE $__orgFilter LIMIT 5")
	expect
		.soft(fix?.sql)
		.toBe("SELECT * EXCEPT (DurationQuantiles) FROM service_operations_hourly WHERE $__orgFilter LIMIT 5")

	// leaves unrelated queries alone
	for (const sql of [
		"SELECT * FROM traces WHERE $__orgFilter LIMIT 5",
		"SELECT ServiceName FROM service_operations_hourly WHERE $__orgFilter",
		"SELECT * FROM service_operations_hourly s JOIN service_overview_hourly o USING ServiceName WHERE $__orgFilter(s)",
	]) {
		expect.soft(guardSelectStar(sql), sql).toBeUndefined()
	}
})

it("fixOrgFilterOr", () => {
	// moves the organization filter outside the OR
	for (const [sql, expected] of [
		[
			"SELECT count() FROM logs WHERE $__orgFilter AND SeverityText = 'ERROR' OR Body ILIKE '%error%' LIMIT 5",
			"SELECT count() FROM logs WHERE $__orgFilter AND (SeverityText = 'ERROR' OR Body ILIKE '%error%') LIMIT 5",
		],
		[
			"SELECT count() FROM logs WHERE a = 1 OR b = 2 AND $__orgFilter GROUP BY x",
			"SELECT count() FROM logs WHERE $__orgFilter AND (a = 1 OR b = 2) GROUP BY x",
		],
		[
			"SELECT count() FROM logs WHERE $__orgFilter AND a = 1 OR b = 2;",
			"SELECT count() FROM logs WHERE $__orgFilter AND (a = 1 OR b = 2);",
		],
		[
			"SELECT count() FROM traces WHERE $__orgFilter AND a = 1 OR ($__orgFilter AND b IN (SELECT x FROM logs WHERE $__orgFilter AND c = 1 OR d = 2)) GROUP BY y",
			"SELECT count() FROM traces WHERE $__orgFilter AND (a = 1 OR (b IN (SELECT x FROM logs WHERE $__orgFilter AND (c = 1 OR d = 2)))) GROUP BY y",
		],
	] as const) {
		const fixed = fixOrgFilterOr(sql)?.sql
		expect.soft(fixed, sql).toBe(expected)
		expect.soft(rawSqlIssue(sql)?.code, sql).toBe("InvalidMacro")
		expect.soft(rawSqlIssue(fixed ?? ""), sql).toBeNull()
	}

	// keeps queries inside the organization
	for (const [sql, expected] of [
		[
			"SELECT count() FROM logs WHERE $__orgFilter OR a = 1",
			"SELECT count() FROM logs WHERE $__orgFilter AND (true OR a = 1)",
		],
		[
			"SELECT count() FROM logs WHERE a = 1 AND ($__orgFilter OR b = 2)",
			"SELECT count() FROM logs WHERE $__orgFilter AND (a = 1 AND (true OR b = 2))",
		],
		[
			"SELECT count() FROM logs WHERE NOT $__orgFilter",
			"SELECT count() FROM logs WHERE $__orgFilter AND (NOT true)",
		],
	] as const) {
		const fixed = fixOrgFilterOr(sql)?.sql
		expect.soft(fixed, sql).toBe(expected)
		expect.soft(rawSqlIssue(fixed ?? ""), sql).toBeNull()
	}

	// preserves precedence and comments
	for (const [sql, expected] of [
		[
			"SELECT count() FROM logs WHERE a = 1 OR NOT $__orgFilter AND b = 2",
			"SELECT count() FROM logs WHERE $__orgFilter AND (a = 1 OR NOT true AND b = 2)",
		],
		[
			"SELECT count() FROM logs WHERE $__orgFilter AND a = 1 OR b = 2 -- note\nLIMIT 5",
			"SELECT count() FROM logs WHERE $__orgFilter AND (a = 1 OR b = 2) -- note\nLIMIT 5",
		],
		[
			"SELECT count() FROM logs WHERE $__orgFilter AND Body = '/' OR LEFT(Body, 3) = 'x' LIMIT 5",
			"SELECT count() FROM logs WHERE $__orgFilter AND (Body = '/' OR LEFT(Body, 3) = 'x') LIMIT 5",
		],
	] as const) {
		expect.soft(fixOrgFilterOr(sql)?.sql, sql).toBe(expected)
		expect.soft(rawSqlIssue(expected), sql).toBeNull()
	}
})

const gate = (sql: string) => rawSqlIssue(sql, { workload: "interactive" })

// Prod 2026-11-23..29: 42 run_sql calls from 12 users left out the org filter.
it("addMissingOrgFilter", () => {
	// adds a missing organization filter
	for (const [sql, fixed] of [
		[
			"SELECT count() FROM traces WHERE ServiceName = 'api' OR StatusCode = 'Error' GROUP BY SpanName",
			"SELECT count() FROM traces WHERE $__orgFilter AND (ServiceName = 'api' OR StatusCode = 'Error') GROUP BY SpanName",
		],
		[
			"SELECT SpanName, count() c FROM traces t GROUP BY SpanName ORDER BY c DESC LIMIT 5;",
			"SELECT SpanName, count() c FROM traces t WHERE $__orgFilter GROUP BY SpanName ORDER BY c DESC LIMIT 5;",
		],
		["SELECT count() FROM logs", "SELECT count() FROM logs WHERE $__orgFilter"],
		[
			"SELECT count() FROM logs WHERE $__timeFilter(Timestamp) -- recent\nLIMIT 1",
			"SELECT count() FROM logs WHERE $__orgFilter AND ($__timeFilter(Timestamp)) -- recent\nLIMIT 1",
		],
		[
			"SELECT from_service, count() AS format FROM traces GROUP BY from_service",
			"SELECT from_service, count() AS format FROM traces WHERE $__orgFilter GROUP BY from_service",
		],
	] as const) {
		const fix = addMissingOrgFilter(sql)
		expect.soft(fix?.sql, sql).toBe(fixed)
		expect.soft(fix?.rewrites[0]?.reason, sql).toContain("it was added for you")
		expect.soft(gate(fixed), sql).toBeNull()
	}

	// skips complex queries, unknown tables and existing filters
	for (const [label, sql] of [
		["a join", "SELECT count() FROM traces t JOIN logs l ON l.TraceId = t.TraceId"],
		["a comma join", "SELECT count() FROM traces t, logs l WHERE t.TraceId = l.TraceId"],
		["a subquery", "SELECT count() FROM (SELECT TraceId FROM traces) WHERE TraceId != ''"],
		["a CTE", "WITH x AS (SELECT 1 FROM traces) SELECT count() FROM x"],
		["a union", "SELECT 1 FROM traces UNION ALL SELECT 1 FROM logs"],
		["an unknown table", "SELECT count() FROM spans"],
		["SAMPLE", "SELECT count() FROM traces SAMPLE 0.1"],
		["the filter already there", "SELECT count() FROM traces WHERE $__orgFilter"],
	] as const) {
		expect.soft(addMissingOrgFilter(sql), label).toBeUndefined()
	}
})

describe("fixMacroTypos", () => {
	it("fixes misspelled macros", () => {
		for (const [sql, fixed] of [
			[
				"SELECT count() FROM traces WHERE OrgId = $__orgFilterValue AND $__timeFilter(Timestamp)",
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			],
			[
				"SELECT count() FROM traces t WHERE t.OrgId = $__orgFilter AND SpanName = 'x'",
				"SELECT count() FROM traces t WHERE $__orgFilter AND SpanName = 'x'",
			],
			[
				"SELECT count() FROM logs WHERE $__org_filter AND $__timeFilter",
				"SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			],
			[
				"SELECT count() FROM metrics_gauge WHERE $__orgFilter() AND $__timeFilter",
				"SELECT count() FROM metrics_gauge WHERE $__orgFilter AND $__timeFilter(TimeUnix)",
			],
		] as const) {
			expect(fixMacroTypos(sql)?.sql, sql).toBe(fixed)
			expect(gate(fixed), sql).toBeNull()
		}
	})
})

describe("rewritePrewhere", () => {
	it("rewrites standalone PREWHERE and merges PREWHERE + WHERE while preserving precedence and comments", () => {
		for (const [sql, expected] of [
			[
				"SELECT count() FROM traces PREWHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY ServiceName",
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) GROUP BY ServiceName",
			],
			[
				"SELECT count() FROM traces PREWHERE $__orgFilter AND $__timeFilter(Timestamp) WHERE ServiceName = 'api' OR StatusCode = 'Error' GROUP BY SpanName",
				"SELECT count() FROM traces WHERE ($__orgFilter AND $__timeFilter(Timestamp)) AND (ServiceName = 'api' OR StatusCode = 'Error') GROUP BY SpanName",
			],
			[
				"SELECT count() FROM traces PREWHERE $__orgFilter WHERE ServiceName = 'api';",
				"SELECT count() FROM traces WHERE ($__orgFilter) AND (ServiceName = 'api');",
			],
			[
				"SELECT count() FROM traces\nPREWHERE $__orgFilter -- org scope\nWHERE ServiceName = 'api'",
				"SELECT count() FROM traces\nWHERE ($__orgFilter) -- org scope\nAND (ServiceName = 'api')",
			],
			[
				"SELECT count() FROM traces PREWHERE $__orgFilter WHERE (ServiceName = 'api' OR StatusCode = 'Error')",
				"SELECT count() FROM traces WHERE ($__orgFilter) AND ((ServiceName = 'api' OR StatusCode = 'Error'))",
			],
			[
				"SELECT count() FROM traces PREWHERE ($__orgFilter)WHERE (ServiceName = 'api')",
				"SELECT count() FROM traces WHERE (($__orgFilter)) AND ((ServiceName = 'api'))",
			],
			[
				"WITH recent AS (SELECT TraceId FROM traces PREWHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM logs PREWHERE $__orgFilter WHERE TraceId IN (SELECT TraceId FROM recent)",
				"WITH recent AS (SELECT TraceId FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)) SELECT count() FROM logs WHERE ($__orgFilter) AND (TraceId IN (SELECT TraceId FROM recent))",
			],
			[
				'SELECT count() FROM logs AS "l" PREWHERE $__orgFilter',
				'SELECT count() FROM logs AS "l" WHERE $__orgFilter',
			],
			[
				"SELECT Body FROM logs PREWHERE $__orgFilter WHERE SeverityNumber >= 17 OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
				"SELECT Body FROM logs WHERE ($__orgFilter) AND (SeverityNumber >= 17) OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
			],
			[
				"SELECT Body FROM logs PREWHERE $__orgFilter WHERE SeverityNumber >= 17 FETCH FIRST 5 ROWS ONLY",
				"SELECT Body FROM logs WHERE ($__orgFilter) AND (SeverityNumber >= 17) FETCH FIRST 5 ROWS ONLY",
			],
			[
				"SELECT count() FROM traces PREWHERE $__orgFilter AND TraceId IN (SELECT TraceId FROM logs PREWHERE $__orgFilter WHERE SeverityText = 'ERROR') WHERE ServiceName = 'api'",
				"SELECT count() FROM traces WHERE ($__orgFilter AND TraceId IN (SELECT TraceId FROM logs WHERE ($__orgFilter) AND (SeverityText = 'ERROR'))) AND (ServiceName = 'api')",
			],
			[
				"SELECT count() FROM logs PREWHERE 1 = 1 WHERE $__orgFilter",
				"SELECT count() FROM logs WHERE (1 = 1) AND ($__orgFilter)",
			],
			[
				'SELECT SeverityNumber AS "x--y" FROM logs PREWHERE $__orgFilter WHERE "x--y" >= 17',
				'SELECT SeverityNumber AS "x--y" FROM logs WHERE ($__orgFilter) AND ("x--y" >= 17)',
			],
			[
				"SELECT SeverityNumber AS `x--y` FROM logs PREWHERE $__orgFilter WHERE `x--y` >= 17",
				"SELECT SeverityNumber AS `x--y` FROM logs WHERE ($__orgFilter) AND (`x--y` >= 17)",
			],
			[
				"SELECT l.TraceId FROM logs l JOIN traces t ON t.TraceId = CASE WHEN 1 THEN l.TraceId ELSE '' END PREWHERE $__orgFilter(l) WHERE $__orgFilter(t)",
				"SELECT l.TraceId FROM logs l JOIN traces t ON t.TraceId = CASE WHEN 1 THEN l.TraceId ELSE '' END WHERE ($__orgFilter(l)) AND ($__orgFilter(t))",
			],
			[
				"SELECT count() FROM logs PREWHERE -SeverityNumber < 0 WHERE $__orgFilter",
				"SELECT count() FROM logs WHERE (-SeverityNumber < 0) AND ($__orgFilter)",
			],
			[
				"SELECT q.limit FROM (SELECT SeverityNumber AS limit FROM logs WHERE $__orgFilter) q PREWHERE q.limit > 0 WHERE q.limit >= 17 LIMIT 5",
				"SELECT q.limit FROM (SELECT SeverityNumber AS limit FROM logs WHERE $__orgFilter) q WHERE (q.limit > 0) AND (q.limit >= 17) LIMIT 5",
			],
			[
				"SELECT ServiceName, count() FROM logs PREWHERE $__orgFilter WHERE SeverityNumber >= 17 GROUP BY ServiceName HAVING (count() > 0)",
				"SELECT ServiceName, count() FROM logs WHERE ($__orgFilter) AND (SeverityNumber >= 17) GROUP BY ServiceName HAVING (count() > 0)",
			],
			[
				"SELECT count() FROM logs PREWHERE $__orgFilter WHERE SeverityNumber >= 17 HAVING (count() > 0)",
				"SELECT count() FROM logs WHERE ($__orgFilter) AND (SeverityNumber >= 17) HAVING (count() > 0)",
			],
		] as const) {
			const fix = rewritePrewhere(sql)
			expect.soft(fix?.sql, sql).toBe(expected)
			expect.soft(fix?.rewrites, sql).toEqual([
				{
					from: "PREWHERE",
					to: "WHERE",
					reason: "Maple wraps tables in org-scoped subqueries where ClickHouse does not allow PREWHERE",
				},
			])
			expect.soft(gate(fix?.sql ?? ""), sql).toBeNull()
		}
	})

	it("leaves queries without a PREWHERE clause alone", () => {
		for (const sql of [
			"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			"SELECT count() FROM logs WHERE $__orgFilter AND Body = 'PREWHERE Timestamp > 0'",
			"SELECT count() FROM logs WHERE $__orgFilter -- PREWHERE Timestamp > 0\nLIMIT 5",
			"SELECT `prewhere` FROM traces WHERE $__orgFilter",
			"SELECT 1 AS prewhere FROM traces WHERE $__orgFilter",
			"SELECT SeverityNumber AS prewhere FROM logs WHERE $__orgFilter ORDER BY prewhere DESC LIMIT 5",
			"SELECT SeverityNumber AS prewhere FROM logs WHERE $__orgFilter GROUP BY prewhere",
			"SELECT t.prewhere FROM traces t WHERE $__orgFilter(t)",
			"SELECT count() prewhere FROM traces WHERE $__orgFilter",
			"SELECT count() FROM traces t JOIN logs l ON prewhere = 1 WHERE $__orgFilter(t)",
			"SELECT l.prewhere FROM (SELECT TraceId AS prewhere FROM logs WHERE $__orgFilter) l JOIN traces t ON t.TraceId = CASE WHEN 1 THEN prewhere ELSE '' END WHERE $__orgFilter(t)",
		]) {
			expect.soft(rewritePrewhere(sql), sql).toBeUndefined()
		}
	})
})
