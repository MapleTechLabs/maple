import { describe, expect, it } from "@effect/vitest"
import { Effect, Array as Arr, String as Str, Option } from "effect"
import { compile, compileUnsafe, compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	logsTimeseriesQuery,
	logsBreakdownQuery,
	logsCountQuery,
	logsListQuery,
	getLogByKeyQuery,
	logsFacetsQuery,
} from "./logs"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

describe("logs facet filters", () => {
	it("excludes on the hourly MV too, so exclusion costs no fast path", () => {
		// Every excluded dimension is a top-level column on logs_aggregates_hourly. A `contains`
		// match is what forces the raw scan; an exclusion is not.
		const opts = { excludedServiceNames: ["noisy"], excludedEnvironments: ["staging"] }
		const { sql } = compileUnsafe(logsTimeseriesQuery({ ...opts, bucketSeconds: 3600 }), baseParams)
		expect(sql).toContain("FROM logs_aggregates_hourly")
		expect(sql).toContain("ServiceName NOT IN ('noisy')")
		expect(sql).toContain("DeploymentEnv NOT IN ('staging')")
	})
})

it("logsTimeseriesQuery", () => {
	// uses text-index candidates for interior body-search words and retains exact semantics
	const { sql } = compileUnsafe(
		logsTimeseriesQuery({
			search: "failed to connect to upstream",
			bodySearchMode: "text",
		}),
		baseParams,
	)

	expect.soft(sql).toContain("hasAllTokens(lower(logs.Body), 'to connect to')")
	expect.soft(sql).toContain("Body ILIKE '%failed to connect to upstream%'")

	// indexes only interior words, since the first and last can be partial words in the body
	const indexed = compileUnsafe(
		logsCountQuery({ search: "failed to connect upstream", bodySearchMode: "tokenbf" }),
		baseParams,
	).sql
	expect.soft(indexed).toContain("hasToken(lower(logs.Body), 'to')")
	expect.soft(indexed).toContain("hasToken(lower(logs.Body), 'connect')")
	expect.soft(indexed).not.toContain("hasToken(lower(Body), 'failed')")
	expect.soft(indexed).not.toContain("hasToken(lower(Body), 'upstream')")
	expect.soft(indexed).toContain("Body ILIKE '%failed to connect upstream%'")

	// `Reconnection timeouts` contains `connection timeout`; a whole-token
	// check on either word would drop it.
	for (const [search, pattern] of [
		["Connection Timeout", "%Connection Timeout%"],
		["time", "%time%"],
		["foo_bar", "%foo\\\\_bar%"],
	] as const) {
		const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "tokenbf" }), baseParams).sql
		expect.soft(sql).not.toContain("hasToken(")
		expect.soft(sql).toContain(`Body ILIKE '${pattern}'`)
	}
	for (const search of ["Connection Timeout", "foo_bar"]) {
		const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "text" }), baseParams).sql
		expect.soft(sql).not.toContain("hasAllTokens(")
	}

	// Separators at the edges bound the neighbouring word.
	const bounded = compileUnsafe(
		logsCountQuery({ search: " timeout ", bodySearchMode: "tokenbf" }),
		baseParams,
	).sql
	expect.soft(bounded).toContain("hasToken(lower(logs.Body), 'timeout')")

	const punctuation = compileUnsafe(
		logsCountQuery({ search: "a foo.bar-baz qux", bodySearchMode: "tokenbf" }),
		baseParams,
	).sql
	expect.soft(punctuation).toContain("hasToken(lower(logs.Body), 'foo')")
	expect.soft(punctuation).toContain("hasToken(lower(logs.Body), 'bar')")
	expect.soft(punctuation).toContain("hasToken(lower(logs.Body), 'baz')")
	expect.soft(punctuation).not.toContain("hasToken(lower(Body), 'qux')")

	// `_` and `%` are ILIKE wildcards, not literal boundaries: `a_foo_b`
	// matches `axfooYb`, where `foo` is no token. Words touching them skip.
	for (const search of ["a_foo_b", "a foo_bar baz", "x foo% y", "x %foo y"]) {
		const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "tokenbf" }), baseParams).sql
		expect.soft(sql).not.toContain("hasToken(")
	}
	const wildcardNeighbour = compileUnsafe(
		logsCountQuery({ search: "a_b foo c", bodySearchMode: "tokenbf" }),
		baseParams,
	).sql
	expect.soft(wildcardNeighbour).toContain("hasToken(lower(logs.Body), 'foo')")

	// ClickHouse lower() folds ASCII only, so non-ASCII words never pre-filter,
	// including the Kelvin sign that JS lowercases to an ASCII `k`.
	for (const search of ["x Café y", "x \u212A y"]) {
		const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "tokenbf" }), baseParams).sql
		expect.soft(sql).not.toContain("hasToken(")
	}
})

describe("logsTimeseriesQuery MV routing", () => {
	it("applies log and resource attribute filters on the raw table with tenant/time pruning", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({
				bucketSeconds: 3600,
				attributeFilters: [{ key: "request.id", mode: "equals", value: "req_123" }],
				resourceAttributeFilters: [{ key: "cloud.region", mode: "exists" }],
			}),
			baseParams,
		)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("FROM logs_aggregates_hourly")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("TimestampTime >= '2024-01-01 00:00:00'")
		expect(sql).toContain("LogAttributes['request.id'] = 'req_123'")
		expect(sql).toContain("mapContains(ResourceAttributes, 'cloud.region')")
	})
})

it("logsTimeseriesQuery attribute group-by", () => {
	{
		// groups by a LogAttributes key on raw logs, never the hourly rollup
		const opts = { groupBy: ["attribute"], groupByAttributeKey: "http.route", bucketSeconds: 3600 }
		const { sql } = compileUnsafe(logsTimeseriesQuery(opts), baseParams)
		expect.soft(sql).toContain("FROM logs")
		expect.soft(sql).not.toContain("logs_aggregates_hourly")
		expect.soft(sql).toContain("LogAttributes['http.route']")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		expect.soft(sql).toContain("GROUP BY bucket, groupName")
	}
	{
		// caps an attribute group-by to the top series
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({ groupBy: ["attribute"], groupByAttributeKey: "tenantId", seriesLimit: 5 }),
			baseParams,
		)
		expect.soft(sql).toContain("dense_rank()")
		expect.soft(sql).toContain("LogAttributes['tenantId']")
	}
})

it("logsBreakdownQuery", () => {
	// The list query splices a cheap stage-1 scan into its WHERE. Compiling that
	// scan while BUILDING the query put the failure outside any Effect, so a
	// cursor the Timestamp column cannot encode threw synchronously out of
	// `logsListQuery` — before `compile` was ever entered.
	// reports an unencodable cursor as a typed failure, not a throw
	const build = () =>
		logsListQuery({
			limit: 10,
			cursorIdentity: {
				timestamp: "not-a-date",
				serviceName: "s",
				traceId: "t",
				spanId: "p",
				recordIdentity: "r",
			},
		})

	expect(build).not.toThrow()

	const error = Effect.runSync(Effect.flip(compile(build(), baseParams)))
	expect(error._tag).toBe("@maple-dev/effect-orm/QueryBuilderError")
	expect(error.message).toContain("Timestamp")

	// groups by a LogAttributes key on raw logs only
	const q = logsBreakdownQuery({ groupBy: "attribute", groupByAttributeKey: "http.route" })
	const { sql } = compileUnsafe(q, baseParams)
	// oxlint-disable-next-line test-slop/no-sql-text-pin -- the breakdown's group key
	expect.soft(sql).toContain("logs.LogAttributes['http.route'] AS name")
	expect.soft(sql).toContain("GROUP BY name")
	expect.soft(sql).toContain("OrgId = 'org_1'")
	expect.soft(sql).not.toContain("logs_aggregates_hourly")
})

it("logsListQuery", () => {
	{
		// applies filter-in and filter-out attribute predicates with escaped user input
		const { sql } = compileUnsafe(
			logsListQuery({
				attributeFilters: [
					{ key: "http.route", value: "/a", mode: "equals" },
					{ key: "o'k", value: "x' OR 1=1", mode: "equals", negated: true },
				],
				resourceAttributeFilters: [{ key: "k8s.pod.name", value: "p1", mode: "equals" }],
			}),
			baseParams,
		)
		expect.soft(sql).toContain("LogAttributes['http.route'] = '/a'")
		expect.soft(sql).toContain("NOT (LogAttributes['o\\'k'] = 'x\\' OR 1=1')")
		expect.soft(sql).toContain("ResourceAttributes['k8s.pod.name'] = 'p1'")
	}
	{
		// applies the same filters to both the cutoff and outer stages
		const q = logsListQuery({ serviceName: "api", severity: "ERROR" })
		const { sql } = compileUnsafe(q, baseParams)
		// Once per stage, and once in each of the two probes that narrow the cutoff scan.
		expect.soft(Arr.fromIterable(Str.matchAll(/ServiceName = 'api'/g)(sql))).toHaveLength(4)
		expect
			.soft(Arr.fromIterable(Str.matchAll(/SeverityText IN \('ERROR', 'Error', 'error'\)/g)(sql)))
			.toHaveLength(4)
		expect.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(4)
	}
	{
		// reads oldest-first with a maxOrNull cutoff when order is asc
		const { sql } = compileUnsafe(logsListQuery({ limit: 25, order: "asc" }), baseParams)
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT maxOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect.soft(cutoffMatch[1]).toContain("ORDER BY ts ASC")
		expect.soft(cutoffMatch[1]).toContain("LIMIT 25")
		expect.soft(sql).toContain("Timestamp <= (SELECT maxOrNull(ts) FROM (")
		expect
			.soft(sql)
			.toContain("ORDER BY timestamp ASC, serviceName ASC, traceId ASC, spanId ASC, recordIdentity ASC")
		expect.soft(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
	}
	{
		// scopes to one instance through a resource attribute filter
		const { sql } = compileUnsafe(
			logsListQuery({
				serviceName: "api",
				resourceAttributeFilters: [{ key: "k8s.pod.name", value: "api-7f9", mode: "equals" }],
			}),
			baseParams,
		)
		expect.soft(Arr.fromIterable(Str.matchAll(/'k8s\.pod\.name'/g)(sql)).length).toBeGreaterThanOrEqual(2)
		expect.soft(sql).toContain("'api-7f9'")
	}
})

describe("logs event name filter", () => {
	const names = ["checkout.failed", "cart.add"]

	const fromColumn = "EventName IN ('checkout.failed', 'cart.add')"

	// The hourly rollup carries no event name: every shape that could read it reads raw `logs`.
	it("filters the count, the series, the breakdown and the facets on raw logs", () => {
		const opts = { eventNames: names, eventNameSource: "column" } as const
		const statements = [
			compileUnsafe(logsCountQuery(opts), baseParams).sql,
			compileUnsafe(
				logsTimeseriesQuery({ ...opts, bucketSeconds: 3600, groupBy: ["service"] }),
				baseParams,
			).sql,
			compileUnsafe(logsBreakdownQuery({ ...opts, groupBy: "service" }), baseParams).sql,
			compileUnionUnsafe(logsFacetsQuery(opts), baseParams).sql,
		]
		for (const sql of statements) {
			expect(sql).toContain(fromColumn)
			expect(sql).not.toContain("logs_aggregates_hourly")
		}
	})
})

describe("getLogByKeyQuery", () => {
	const keyParams = { ...baseParams, timestamp: "2024-01-01 12:00:00.123456" }

	it("omits traceId and spanId filters when not provided", () => {
		const q = getLogByKeyQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, keyParams)
		expect(sql).not.toContain("TraceId =")
		expect(sql).not.toContain("SpanId =")
	})
})

describe("logsFacetsQuery", () => {
	// A window that starts and ends mid-hour, so both edges are partial hours.
	const midHourParams = {
		...baseParams,
		startTime: "2024-01-01 10:55:00",
		endTime: "2024-01-01 13:05:00",
	}

	/** The innermost reads of a spliced facets query, by the table each one scans. */
	const facetHalves = (compiled: string) => {
		const reads = Str.split("UNION ALL")(compiled)
		const readsRollup = Str.includes("FROM logs_aggregates_hourly")
		return {
			rollup: Arr.filter(reads, readsRollup),
			rawEdges: Arr.filter(reads, (read) => !readsRollup(read)),
		}
	}

	it("scopes every read to the org", () => {
		{
			const { sql } = compileUnionUnsafe(logsFacetsQuery({}), midHourParams)
			const { rollup, rawEdges } = facetHalves(sql)
			expect.soft(rollup.length + rawEdges.length).toBe(8)
			for (const read of rollup) expect.soft(read).toContain("logs_aggregates_hourly.OrgId = 'org_1'")
			for (const read of rawEdges) expect.soft(read).toContain("logs.OrgId = 'org_1'")
		}
		{
			// applies a filter to both halves of the splice
			const q = logsFacetsQuery({
				serviceName: "api",
				severity: "ERROR",
				environments: ["production"],
				namespaces: ["payments"],
			})
			const { sql } = compileUnionUnsafe(q, midHourParams)
			const { rollup, rawEdges } = facetHalves(sql)
			expect.soft(rollup).toHaveLength(4)
			expect.soft(rawEdges).toHaveLength(4)
			for (const read of rollup) {
				expect.soft(read).toContain("logs_aggregates_hourly.ServiceName = 'api'")
				expect
					.soft(read)
					.toContain("logs_aggregates_hourly.SeverityText IN ('ERROR', 'Error', 'error')")
				expect.soft(read).toContain("logs_aggregates_hourly.DeploymentEnv IN ('production')")
				expect.soft(read).toContain("logs_aggregates_hourly.ServiceNamespace IN ('payments')")
			}
			for (const read of rawEdges) {
				expect.soft(read).toContain("logs.ServiceName = 'api'")
				expect.soft(read).toContain("logs.SeverityText IN ('ERROR', 'Error', 'error')")
				expect
					.soft(read)
					.toContain("logs.ResourceAttributes['deployment.environment']) IN ('production')")
				expect.soft(read).toContain("logs.ResourceAttributes['service.namespace'] IN ('payments')")
			}
		}
		{
			// facet scoping follows the raw-`logs` fallback path
			const q = logsFacetsQuery(
				{ environments: ["prod"], matchModes: { deploymentEnv: "contains" } },
				"severity",
			)
			const { sql } = compileUnionUnsafe(q, baseParams)
			expect.soft(sql).not.toContain("UNION ALL")
			expect.soft(sql).toContain("FROM logs")
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- the facet label proves which branch compiled
			expect.soft(sql).toContain("'severity' AS facetType")
			expect.soft(sql).not.toContain("'namespace' AS facetType")
		}
	})
})

describe("environments filter", () => {
	it("logsListQuery uses positionCaseInsensitive for single-value contains mode", () => {
		const q = logsListQuery({ environments: ["prod"], matchModes: { deploymentEnv: "contains" } })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"positionCaseInsensitive(coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']), 'prod')",
		)
	})

	// An event name keeps every shape on raw `logs`, where the two sources differ.
	it("reads the column where the store has it, and only the attributes elsewhere", () => {
		const statements = (environmentSource: "column" | "attribute") => {
			const opts = {
				environments: ["production"],
				eventNames: ["cart.add"],
				eventNameSource: "column",
				environmentSource,
			} as const
			return [
				compileUnsafe(logsListQuery(opts), baseParams).sql,
				compileUnsafe(logsCountQuery(opts), baseParams).sql,
				compileUnsafe(logsTimeseriesQuery({ ...opts, groupBy: ["service"] }), baseParams).sql,
				compileUnsafe(logsBreakdownQuery({ ...opts, groupBy: "service" }), baseParams).sql,
				compileUnionUnsafe(logsFacetsQuery(opts), baseParams).sql,
			]
		}
		for (const sql of statements("column")) {
			expect.soft(sql).toContain("DeploymentEnv IN ('production')")
			expect.soft(sql).not.toContain("'deployment.environment")
		}
		for (const sql of statements("attribute")) {
			expect.soft(sql).toContain("'deployment.environment.name'")
			expect.soft(sql).not.toMatch(/\bDeploymentEnv\b/)
		}

		const excluded = { excludedEnvironments: ["staging"], environmentSource: "column" } as const
		expect(compileUnsafe(logsListQuery(excluded), baseParams).sql).toContain(
			"DeploymentEnv NOT IN ('staging')",
		)
	})
})
