import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Array as Arr, String as Str, Option } from "effect"
import { compile, compileUnsafe, compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	canUseLogsAggregatesHourly,
	logsTimeseriesQuery,
	logsBreakdownQuery,
	logsCountQuery,
	logsListQuery,
	getLogByKeyQuery,
	errorRateByServiceQuery,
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
	it("compiles a multi-value service selection to IN, not just its first value", () => {
		// The logs sidebar has rendered multi-select checkboxes since it shipped, but the list only
		// ever received `services[0]` — every other ticked service was silently dropped.
		const { sql } = compileUnsafe(logsListQuery({ serviceNames: ["api", "web"] }), baseParams)
		expect(sql).toContain("ServiceName IN ('api', 'web')")
	})

	it("keeps `=` for a single value, so the query fingerprint does not move", () => {
		const { sql } = compileUnsafe(logsListQuery({ serviceNames: ["api"] }), baseParams)
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).not.toContain("ServiceName IN")
	})

	it("lets the array spelling win over the scalar", () => {
		const { sql } = compileUnsafe(
			logsListQuery({ serviceName: "api", serviceNames: ["web", "worker"] }),
			baseParams,
		)
		expect(sql).toContain("ServiceName IN ('web', 'worker')")
		expect(sql).not.toContain("ServiceName = 'api'")
	})

	it("emits NOT IN for every excluded dimension on the raw table", () => {
		const { sql } = compileUnsafe(
			logsListQuery({
				excludedServiceNames: ["noisy"],
				excludedSeverities: ["DEBUG"],
				excludedEnvironments: ["staging"],
				excludedNamespaces: ["internal"],
			}),
			baseParams,
		)
		expect(sql).toContain("ServiceName NOT IN ('noisy')")
		expect(sql).toContain("SeverityText NOT IN ('DEBUG')")
		expect(sql).toContain("NOT IN ('staging')")
		expect(sql).toContain("NOT IN ('internal')")
	})

	it("excludes on the hourly MV too, so exclusion costs no fast path", () => {
		// Every excluded dimension is a top-level column on logs_aggregates_hourly. A `contains`
		// match is what forces the raw scan; an exclusion is not.
		const opts = { excludedServiceNames: ["noisy"], excludedEnvironments: ["staging"] }
		expect(canUseLogsAggregatesHourly(opts, 3600)).toBe(true)
		const { sql } = compileUnsafe(logsTimeseriesQuery({ ...opts, bucketSeconds: 3600 }), baseParams)
		expect(sql).toContain("FROM logs_aggregates_hourly")
		expect(sql).toContain("ServiceName NOT IN ('noisy')")
		expect(sql).toContain("DeploymentEnv NOT IN ('staging')")
	})
})

describe("logsTimeseriesQuery", () => {
	it("compiles basic timeseries with no groupBy", () => {
		const q = logsTimeseriesQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).toContain("toStartOfInterval")
		expect(sql).toContain("INTERVAL 3600 SECOND")
		expect(sql).toContain("count() AS count")
		expect(sql).toContain("GROUP BY bucket, groupName")
		expect(sql).toContain("ORDER BY bucket ASC, groupName ASC")
	})

	it("groups by service", () => {
		const q = logsTimeseriesQuery({ groupBy: ["service"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("toString(logs.ServiceName)")
		expect(sql).not.toContain("'all' AS groupName")
	})

	it("groups by service and severity", () => {
		const q = logsTimeseriesQuery({ groupBy: ["service", "severity"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("arrayFilter")
		expect(sql).toContain("arrayStringConcat")
	})

	it("applies serviceName filter", () => {
		const q = logsTimeseriesQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
	})

	it("applies severity filter", () => {
		const q = logsTimeseriesQuery({ severity: "ERROR" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("SeverityText IN ('ERROR', 'Error', 'error')")
	})

	it("matches a severity level across SDK spellings, but exact facet values as given", () => {
		const level = logsTimeseriesQuery({ severity: "error" })
		expect(compileUnsafe(level, baseParams).sql).toContain("SeverityText IN ('ERROR', 'Error', 'error')")
		const exact = logsTimeseriesQuery({ severities: ["Error"] })
		expect(compileUnsafe(exact, baseParams).sql).toContain("SeverityText = 'Error'")
	})

	it("uses text-index candidates for interior body-search words and retains exact semantics", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({
				search: "failed to connect to upstream",
				bodySearchMode: "text",
			}),
			baseParams,
		)

		expect(sql).toContain("hasAllTokens(lower(logs.Body), 'to connect to')")
		expect(sql).toContain("Body ILIKE '%failed to connect to upstream%'")
	})

	it("indexes only interior words, since the first and last can be partial words in the body", () => {
		const indexed = compileUnsafe(
			logsCountQuery({ search: "failed to connect upstream", bodySearchMode: "tokenbf" }),
			baseParams,
		).sql
		expect(indexed).toContain("hasToken(lower(logs.Body), 'to')")
		expect(indexed).toContain("hasToken(lower(logs.Body), 'connect')")
		expect(indexed).not.toContain("hasToken(lower(Body), 'failed')")
		expect(indexed).not.toContain("hasToken(lower(Body), 'upstream')")
		expect(indexed).toContain("Body ILIKE '%failed to connect upstream%'")

		// `Reconnection timeouts` contains `connection timeout`; a whole-token
		// check on either word would drop it.
		for (const [search, pattern] of [
			["Connection Timeout", "%Connection Timeout%"],
			["time", "%time%"],
			["foo_bar", "%foo\\\\_bar%"],
		] as const) {
			const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "tokenbf" }), baseParams).sql
			expect(sql).not.toContain("hasToken(")
			expect(sql).toContain(`Body ILIKE '${pattern}'`)
		}
		for (const search of ["Connection Timeout", "foo_bar"]) {
			const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "text" }), baseParams).sql
			expect(sql).not.toContain("hasAllTokens(")
		}

		// Separators at the edges bound the neighbouring word.
		const bounded = compileUnsafe(
			logsCountQuery({ search: " timeout ", bodySearchMode: "tokenbf" }),
			baseParams,
		).sql
		expect(bounded).toContain("hasToken(lower(logs.Body), 'timeout')")

		const punctuation = compileUnsafe(
			logsCountQuery({ search: "a foo.bar-baz qux", bodySearchMode: "tokenbf" }),
			baseParams,
		).sql
		expect(punctuation).toContain("hasToken(lower(logs.Body), 'foo')")
		expect(punctuation).toContain("hasToken(lower(logs.Body), 'bar')")
		expect(punctuation).toContain("hasToken(lower(logs.Body), 'baz')")
		expect(punctuation).not.toContain("hasToken(lower(Body), 'qux')")

		// `_` and `%` are ILIKE wildcards, not literal boundaries: `a_foo_b`
		// matches `axfooYb`, where `foo` is no token. Words touching them skip.
		for (const search of ["a_foo_b", "a foo_bar baz", "x foo% y", "x %foo y"]) {
			const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "tokenbf" }), baseParams).sql
			expect(sql).not.toContain("hasToken(")
		}
		const wildcardNeighbour = compileUnsafe(
			logsCountQuery({ search: "a_b foo c", bodySearchMode: "tokenbf" }),
			baseParams,
		).sql
		expect(wildcardNeighbour).toContain("hasToken(lower(logs.Body), 'foo')")

		// ClickHouse lower() folds ASCII only, so non-ASCII words never pre-filter,
		// including the Kelvin sign that JS lowercases to an ASCII `k`.
		for (const search of ["x Café y", "x \u212A y"]) {
			const sql = compileUnsafe(logsCountQuery({ search, bodySearchMode: "tokenbf" }), baseParams).sql
			expect(sql).not.toContain("hasToken(")
		}
	})

	it("uses exact KV item candidates for text indexes and exact confirmation", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({
				attributeIndexMode: "text",
				attributeFilters: [{ key: "request.id", mode: "equals", value: "req_123" }],
			}),
			baseParams,
		)

		expect(sql).toContain("has(LogAttributeItems, concat('request.id', char(31), 'req_123'))")
		expect(sql).toContain("LogAttributes['request.id'] = 'req_123'")
	})

	it("uses independent bloom candidates with exact map confirmation", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({
				attributeIndexMode: "bloom",
				attributeFilters: [{ key: "request.id", mode: "equals", value: "req_123" }],
			}),
			baseParams,
		)

		expect(sql).toContain("has(mapKeys(LogAttributes), 'request.id')")
		expect(sql).toContain("has(mapValues(LogAttributes), 'req_123')")
		expect(sql).toContain("LogAttributes['request.id'] = 'req_123'")
	})
})

describe("canUseLogsAggregatesHourly", () => {
	it("accepts hour-aligned bucket sizes", () => {
		expect(canUseLogsAggregatesHourly({}, 3600)).toBe(true)
		expect(canUseLogsAggregatesHourly({}, 7200)).toBe(true)
		expect(canUseLogsAggregatesHourly({}, 86400)).toBe(true)
	})

	it("rejects sub-hour and non-hour-aligned buckets", () => {
		expect(canUseLogsAggregatesHourly({}, 60)).toBe(false)
		expect(canUseLogsAggregatesHourly({}, 600)).toBe(false)
		expect(canUseLogsAggregatesHourly({}, 1800)).toBe(false)
		expect(canUseLogsAggregatesHourly({}, 5400)).toBe(false) // 1.5h
		expect(canUseLogsAggregatesHourly({}, undefined)).toBe(false)
	})

	it("rejects when filters need raw columns the MV doesn't carry", () => {
		expect(canUseLogsAggregatesHourly({ traceId: "abc" }, 3600)).toBe(false)
		expect(canUseLogsAggregatesHourly({ search: "boom" }, 3600)).toBe(false)
		expect(
			canUseLogsAggregatesHourly({ attributeFilters: [{ key: "request.id", mode: "exists" }] }, 3600),
		).toBe(false)
		expect(
			canUseLogsAggregatesHourly(
				{ environments: ["prod"], matchModes: { deploymentEnv: "contains" } },
				3600,
			),
		).toBe(false)
	})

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

describe("logsTimeseriesQuery MV routing", () => {
	it("routes to logs_aggregates_hourly at bucketSeconds=3600", () => {
		const q = logsTimeseriesQuery({ bucketSeconds: 3600 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("FROM logs\n")
		expect(sql).toContain("sum(logs_aggregates_hourly.Count) AS count")
		// Hour column is the partition + ORDER BY prefix.
		expect(sql).toContain("Hour >= '2024-01-01 00:00:00'")
		// Trailing partial hour clamp — strict-less-than at the floored upper bound.
		// `toDateTime(...)` wraps the literal so `toStartOfHour` gets a DateTime, not a String.
		expect(sql).toContain("Hour < toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
	})

	it("falls back to raw `logs` at sub-hour buckets", () => {
		const q = logsTimeseriesQuery({ bucketSeconds: 60 })
		const { sql } = compileUnsafe(q, { ...baseParams, bucketSeconds: 60 })
		expect(sql).not.toContain("logs_aggregates_hourly")
	})

	it("falls back to raw `logs` when traceId is filtered", () => {
		const q = logsTimeseriesQuery({ bucketSeconds: 3600, traceId: "abc" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
	})

	it("falls back to raw `logs` when search is set", () => {
		const q = logsTimeseriesQuery({ bucketSeconds: 3600, search: "boom" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
	})

	it("uses DeploymentEnv column on the MV branch (not the resource-attr map)", () => {
		const q = logsTimeseriesQuery({ bucketSeconds: 3600, environments: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs_aggregates_hourly")
		expect(sql).toContain("DeploymentEnv IN ('production')")
		expect(sql).not.toContain("ResourceAttributes")
	})

	it("falls back to raw `logs` for `contains`-mode environment match", () => {
		const q = logsTimeseriesQuery({
			bucketSeconds: 3600,
			environments: ["prod"],
			matchModes: { deploymentEnv: "contains" },
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain(
			"positionCaseInsensitive(coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']), 'prod')",
		)
	})
})

describe("logsTimeseriesQuery attribute group-by", () => {
	it("groups by a LogAttributes key on raw logs, never the hourly rollup", () => {
		const opts = { groupBy: ["attribute"], groupByAttributeKey: "http.route", bucketSeconds: 3600 }
		expect(canUseLogsAggregatesHourly(opts, 3600)).toBe(false)
		const { sql } = compileUnsafe(logsTimeseriesQuery(opts), baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain("LogAttributes['http.route']")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("GROUP BY bucket, groupName")
	})

	it("groups by a ResourceAttributes key beside a built-in dimension", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({
				groupBy: ["service", "resource_attribute"],
				groupByResourceAttributeKey: "k8s.pod.name",
			}),
			baseParams,
		)
		expect(sql).toContain("toString(logs.ServiceName)")
		expect(sql).toContain("ResourceAttributes['k8s.pod.name']")
		expect(sql).toContain("arrayStringConcat")
	})

	it("reads no map for a key whose dimension is not grouped", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({ groupBy: ["service"], groupByAttributeKey: "http.route" }),
			baseParams,
		)
		expect(sql).not.toContain("LogAttributes['http.route']")
	})

	it("caps an attribute group-by to the top series", () => {
		const { sql } = compileUnsafe(
			logsTimeseriesQuery({ groupBy: ["attribute"], groupByAttributeKey: "tenantId", seriesLimit: 5 }),
			baseParams,
		)
		expect(sql).toContain("dense_rank()")
		expect(sql).toContain("LogAttributes['tenantId']")
	})
})

describe("logsBreakdownQuery", () => {
	it("uses the hourly aggregate for full interior hours when grouping by service", () => {
		const q = logsBreakdownQuery({ groupBy: "service" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs_aggregates_hourly")
		expect(sql).toContain("FROM logs")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the breakdown's group key
		expect(sql).toContain("ServiceName AS name")
		expect(sql).toContain("sum(logs_aggregates_hourly.Count) AS count")
		expect(sql).toContain("count() AS count")
		expect(sql).toContain("GROUP BY name")
		expect(sql).toContain("ORDER BY count DESC")
		expect(sql).toContain("LIMIT 10")
	})

	it("applies optional filters", () => {
		const q = logsBreakdownQuery({ groupBy: "service", serviceName: "api", severity: "ERROR" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("SeverityText IN ('ERROR', 'Error', 'error')")
	})

	it("falls back to raw logs for contains-mode environment match", () => {
		const q = logsBreakdownQuery({
			groupBy: "service",
			environments: ["prod"],
			matchModes: { deploymentEnv: "contains" },
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain(
			"positionCaseInsensitive(coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']), 'prod')",
		)
	})

	// The list query splices a cheap stage-1 scan into its WHERE. Compiling that
	// scan while BUILDING the query put the failure outside any Effect, so a
	// cursor the Timestamp column cannot encode threw synchronously out of
	// `logsListQuery` — before `compile` was ever entered.
	it("reports an unencodable cursor as a typed failure, not a throw", () => {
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
	})

	it("groups by a LogAttributes key on raw logs only", () => {
		const q = logsBreakdownQuery({ groupBy: "attribute", groupByAttributeKey: "http.route" })
		const { sql } = compileUnsafe(q, baseParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the breakdown's group key
		expect(sql).toContain("logs.LogAttributes['http.route'] AS name")
		expect(sql).toContain("GROUP BY name")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).not.toContain("logs_aggregates_hourly")
	})

	it("groups by a ResourceAttributes key on raw logs only", () => {
		const q = logsBreakdownQuery({
			groupBy: "resource_attribute",
			groupByResourceAttributeKey: "k8s.pod.name",
			serviceName: "api",
		})
		const { sql } = compileUnsafe(q, baseParams)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the breakdown's group key
		expect(sql).toContain("logs.ResourceAttributes['k8s.pod.name'] AS name")
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).not.toContain("logs_aggregates_hourly")
	})

	it("applies custom limit", () => {
		const q = logsBreakdownQuery({ groupBy: "service", limit: 25 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 25")
	})

	it("can force an unbounded exact raw scan for retention-aligned service membership", () => {
		const { sql } = compileUnsafe(
			logsBreakdownQuery({ groupBy: "service", limit: null, source: "raw" }),
			{
				...baseParams,
				startTime: "2024-01-01 13:05:00",
				endTime: "2024-01-01 14:05:00",
			},
		)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain("TimestampTime >= '2024-01-01 13:05:00'")
		expect(sql).toContain("TimestampTime <= '2024-01-01 14:05:00'")
		expect(sql).toContain("Timestamp >= '2024-01-01 13:05:00'")
		expect(sql).toContain("Timestamp <= '2024-01-01 14:05:00'")
		expect(sql).not.toContain("LIMIT")
	})
})

describe("logsCountQuery", () => {
	it("uses the hourly aggregate for full interior hours and raw logs for exact edges", () => {
		const q = logsCountQuery({})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs_aggregates_hourly")
		expect(sql).toContain("FROM logs")
		expect(sql).toContain("sum(logs_aggregates_hourly.Count) AS total")
		expect(sql).toContain("count() AS total")
		expect(sql).toContain("sum(counts.total) AS total")
		expect(sql).toContain("Hour >= if(")
		expect(sql).toContain("Hour < toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
		expect(sql).toContain("TimestampTime < if(")
		expect(sql).toContain("TimestampTime >= toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
		expect(sql).not.toContain("GROUP BY")
		expect(sql).not.toContain("ORDER BY")
	})

	it("applies search filter", () => {
		const q = logsCountQuery({ search: "exception" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).not.toContain("logs_aggregates_hourly")
	})

	it("applies traceId filter", () => {
		const q = logsCountQuery({ traceId: "abc123" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain("TraceId = 'abc123'")
	})

	it("applies all filters simultaneously", () => {
		const q = logsCountQuery({ serviceName: "api", severity: "ERROR", search: "timeout" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("SeverityText IN ('ERROR', 'Error', 'error')")
		expect(sql).toContain("Body ILIKE '%timeout%'")
	})
})

describe("logsListQuery", () => {
	it("applies filter-in and filter-out attribute predicates with escaped user input", () => {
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
		expect(sql).toContain("LogAttributes['http.route'] = '/a'")
		expect(sql).toContain("NOT (LogAttributes['o\\'k'] = 'x\\' OR 1=1')")
		expect(sql).toContain("ResourceAttributes['k8s.pod.name'] = 'p1'")
	})

	it("applies cursor pagination", () => {
		const q = logsListQuery({ cursor: "2024-01-01 12:00:00.123456789" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("Timestamp < '2024-01-01 12:00:00.123456789'")
	})

	// `timestamp` decodes to a millisecond `DateTime.Utc`; the cursor rides on
	// `exactTimestamp`, so a page boundary inside one millisecond stays exact.
	it.effect("round-trips a row's exactTimestamp into the next page's cursor", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(logsListQuery({ limit: 1 }), baseParams)
			expect(compiled.rowSchemaSource).toBe("derived")
			const [row] = yield* compiled.decodeRows([
				{
					timestamp: "2024-01-01 12:00:00.123456789",
					exactTimestamp: "2024-01-01 12:00:00.123456789",
					severityText: "INFO",
					severityNumber: 9,
					serviceName: "api",
					body: "hello",
					traceId: "",
					spanId: "",
					scopeName: "",
					scopeVersion: "",
					recordIdentity: "00112233445566778899AABBCCDDEEFF",
					logAttributes: "{}",
					resourceAttributes: "{}",
				},
			])
			assert.isDefined(row)
			expect(DateTime.formatIso(row.timestamp)).toBe("2024-01-01T12:00:00.123Z")
			const next = yield* compile(
				logsListQuery({
					limit: 1,
					cursorIdentity: {
						timestamp: row.exactTimestamp,
						serviceName: row.serviceName,
						traceId: row.traceId,
						spanId: row.spanId,
						recordIdentity: row.recordIdentity,
					},
				}),
				baseParams,
			)
			expect(next.sql).toContain("logs.Timestamp < '2024-01-01 12:00:00.123456789'")
			expect(next.sql).toContain("logs.Timestamp = '2024-01-01 12:00:00.123456789'")
		}),
	)

	it("uses the full composite identity for deterministic keyset continuation", () => {
		const { sql } = compileUnsafe(
			logsListQuery({
				limit: 21,
				cursorIdentity: {
					timestamp: "2024-01-01 12:00:00.123",
					serviceName: "api",
					traceId: "trace123",
					spanId: "span456",
					recordIdentity: "00112233445566778899AABBCCDDEEFF",
				},
			}),
			baseParams,
		)
		expect(sql).toContain(
			"ORDER BY timestamp DESC, serviceName ASC, traceId ASC, spanId ASC, recordIdentity ASC",
		)
		expect(sql).toContain("Timestamp < '2024-01-01 12:00:00.123'")
		expect(sql).toContain("ServiceName > 'api'")
		expect(sql).toContain("TraceId > 'trace123'")
		expect(sql).toContain("SpanId > 'span456'")
		expect(sql).toContain("hex(MD5(toJSONString(tuple(")
		expect(sql).toContain("> '00112233445566778899AABBCCDDEEFF'")
	})

	it("applies custom limit", () => {
		const q = logsListQuery({ limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 100")
	})

	it("applies all filters simultaneously", () => {
		const q = logsListQuery({
			serviceName: "api",
			severity: "ERROR",
			traceId: "trace123",
			spanId: "span456",
			search: "timeout",
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("SeverityText IN ('ERROR', 'Error', 'error')")
		expect(sql).toContain("TraceId = 'trace123'")
		expect(sql).toContain("SpanId = 'span456'")
		expect(sql).toContain("Body ILIKE '%timeout%'")
	})

	it("applies minSeverity filter", () => {
		const q = logsListQuery({ minSeverity: 9 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("SeverityNumber >= 9")
	})

	it("gates the heavy column scan on a cheap cutoff subquery", () => {
		const q = logsListQuery({ limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)

		// Cutoff subquery reads only Timestamp — no Body, no toJSONString.
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT minOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect(cutoffMatch).not.toBeNull()
		const inner = cutoffMatch[1]
		expect(inner).not.toContain("Body")
		expect(inner).not.toContain("toJSONString")
		expect(inner).toContain("ORDER BY ts DESC")
		expect(inner).toContain("LIMIT 100")
		expect(sql).not.toContain("coalesce((SELECT minOrNull")
	})

	it("omits logRecordIdentity MD5 from stage 1 and coalesces cutoff when cursorIdentity is set", () => {
		const { sql } = compileUnsafe(
			logsListQuery({
				limit: 50,
				cursorIdentity: {
					timestamp: "2024-01-01 12:00:00.123456789",
					serviceName: "api",
					traceId: "trace123",
					spanId: "span456",
					recordIdentity: "00112233445566778899AABBCCDDEEFF",
				},
			}),
			baseParams,
		)
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT minOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		const stage1 = cutoffMatch[1]
		expect(stage1).not.toContain("MD5(")
		expect(stage1).not.toContain("toJSONString")
		expect(stage1).toContain("logs.Timestamp < '2024-01-01 12:00:00.123456789'")
		expect(sql).toContain("coalesce((SELECT minOrNull(ts) FROM (")
		expect(sql).toContain("toDateTime64('2024-01-01 12:00:00.123456789', 9))")
		// Stage 2 still applies the full composite tie-breaker.
		expect(sql).toContain("hex(MD5(toJSONString(tuple(")
	})

	it("supports lightweight patternSample projection without MD5 or attribute maps", () => {
		const compiled = compileUnsafe(
			logsListQuery({ projection: "patternSample", limit: 1000, serviceName: "api" }),
			baseParams,
		)
		const { sql } = compiled
		expect(sql).not.toContain("MD5(")
		expect(sql).not.toContain("LogAttributes")
		expect(sql).not.toContain("ResourceAttributes")
		expect(sql).toContain("SELECT minOrNull(ts) FROM (")
		const rows = Effect.runSync(
			compiled.decodeRows([
				{
					timestamp: "2024-01-01 12:00:00.000",
					severityText: "ERROR",
					severityNumber: 17,
					serviceName: "api",
					body: "connection reset",
				},
			]),
		)
		expect(rows).toHaveLength(1)
		expect(rows[0]).toMatchObject({
			severityText: "ERROR",
			severityNumber: 17,
			serviceName: "api",
			body: "connection reset",
		})
	})

	it("applies the same filters to both the cutoff and outer stages", () => {
		const q = logsListQuery({ serviceName: "api", severity: "ERROR" })
		const { sql } = compileUnsafe(q, baseParams)
		// Each filter appears twice — once per stage.
		expect(Arr.fromIterable(Str.matchAll(/ServiceName = 'api'/g)(sql))).toHaveLength(2)
		expect(
			Arr.fromIterable(Str.matchAll(/SeverityText IN \('ERROR', 'Error', 'error'\)/g)(sql)),
		).toHaveLength(2)
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
	})

	it("reads oldest-first with a maxOrNull cutoff when order is asc", () => {
		const { sql } = compileUnsafe(logsListQuery({ limit: 25, order: "asc" }), baseParams)
		const cutoffMatch = Option.getOrThrow(Str.match(/SELECT maxOrNull\(ts\) FROM \(([\s\S]*?)\)\)/)(sql))
		expect(cutoffMatch).not.toBeNull()
		expect(cutoffMatch[1]).toContain("ORDER BY ts ASC")
		expect(cutoffMatch[1]).toContain("LIMIT 25")
		expect(sql).toContain("Timestamp <= (SELECT maxOrNull(ts) FROM (")
		expect(sql).toContain(
			"ORDER BY timestamp ASC, serviceName ASC, traceId ASC, spanId ASC, recordIdentity ASC",
		)
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
	})

	it("continues an asc page past its cursor, not behind it", () => {
		const cursor = "2026-10-08 14:30:00.123456789"
		const asc = compileUnsafe(logsListQuery({ limit: 25, order: "asc", cursor }), baseParams).sql
		expect(asc).toMatch(/Timestamp > '2026-10-08 14:30:00\.123456789'/)
		expect(asc).not.toMatch(/Timestamp < '2026-10-08 14:30:00\.123456789'/)
		const desc = compileUnsafe(logsListQuery({ limit: 25, cursor }), baseParams).sql
		expect(desc).toMatch(/Timestamp < '2026-10-08 14:30:00\.123456789'/)
	})

	it("keeps the desc query unchanged when order is explicit", () => {
		const implicit = compileUnsafe(logsListQuery({ limit: 25 }), baseParams).sql
		const explicit = compileUnsafe(logsListQuery({ limit: 25, order: "desc" }), baseParams).sql
		expect(explicit).toBe(implicit)
		expect(explicit).not.toContain("max(ts)")
	})

	it("scopes to one instance through a resource attribute filter", () => {
		const { sql } = compileUnsafe(
			logsListQuery({
				serviceName: "api",
				resourceAttributeFilters: [{ key: "k8s.pod.name", value: "api-7f9", mode: "equals" }],
			}),
			baseParams,
		)
		expect(Arr.fromIterable(Str.matchAll(/'k8s\.pod\.name'/g)(sql)).length).toBeGreaterThanOrEqual(2)
		expect(sql).toContain("'api-7f9'")
	})
})

describe("logs event name filter", () => {
	const names = ["checkout.failed", "cart.add"]
	const fromAttribute = "LogAttributes['event.name'] IN ('checkout.failed', 'cart.add')"
	const fromColumn = "EventName IN ('checkout.failed', 'cart.add')"

	it("reads the attribute unless the warehouse is known to have the column", () => {
		const { sql } = compileUnsafe(logsListQuery({ eventNames: names }), baseParams)
		expect(sql).toContain(fromAttribute)
		// A cluster below migration 0085 has no such column to name.
		expect(sql).not.toContain("EventName")
	})

	it("reads the column where the warehouse has it", () => {
		const { sql } = compileUnsafe(
			logsListQuery({ eventNames: names, eventNameSource: "column" }),
			baseParams,
		)
		expect(sql).toContain(fromColumn)
		expect(sql).not.toContain("event.name")
	})

	it("leaves a query with no event names as it was", () => {
		const plain = compileUnsafe(logsListQuery({ serviceName: "api" }), baseParams).sql
		const empty = compileUnsafe(
			logsListQuery({ serviceName: "api", eventNames: [], eventNameSource: "column" }),
			baseParams,
		).sql
		expect(empty).toBe(plain)
		expect(plain).not.toContain("EventName")
	})

	// The hourly rollup carries no event name: every shape that could read it reads raw `logs`.
	it("filters the count, the series, the breakdown and the facets on raw logs", () => {
		const opts = { eventNames: names, eventNameSource: "column" } as const
		const statements = [
			compileUnsafe(logsCountQuery(opts), baseParams).sql,
			compileUnsafe(logsTimeseriesQuery({ ...opts, groupBy: ["service"] }), baseParams).sql,
			compileUnsafe(logsBreakdownQuery({ ...opts, groupBy: "service" }), baseParams).sql,
			compileUnionUnsafe(logsFacetsQuery(opts), baseParams).sql,
		]
		for (const sql of statements) {
			expect(sql).toContain(fromColumn)
			expect(sql).not.toContain("logs_aggregates_hourly")
		}
		expect(canUseLogsAggregatesHourly(opts, 3600)).toBe(false)
	})
})

describe("getLogByKeyQuery", () => {
	const keyParams = { ...baseParams, timestamp: "2024-01-01 12:00:00.123456" }

	it("reads the observed time, event name column and dropped count only when asked", () => {
		const plain = compileUnsafe(getLogByKeyQuery({ serviceName: "api" }), keyParams).sql
		// What a warehouse below migration 0085 can answer: no new column is named.
		expect(plain).toContain("NULL AS observedTimestamp")
		expect(plain).toContain("LogAttributes['event.name'] AS eventName")
		expect(plain).toContain("NULL AS droppedAttributesCount")
		expect(plain).not.toMatch(/ObservedTimestamp|EventName|DroppedAttributesCount/)

		const full = compileUnsafe(getLogByKeyQuery({ serviceName: "api", fidelity: true }), keyParams).sql
		expect(full).toContain("toString(logs.ObservedTimestamp) AS observedTimestamp")
		expect(full).toContain("logs.EventName AS eventName")
		expect(full).toContain("logs.DroppedAttributesCount AS droppedAttributesCount")
	})

	it("omits traceId and spanId filters when not provided", () => {
		const q = getLogByKeyQuery({ serviceName: "api" })
		const { sql } = compileUnsafe(q, keyParams)
		expect(sql).not.toContain("TraceId =")
		expect(sql).not.toContain("SpanId =")
	})
})

describe("errorRateByServiceQuery", () => {
	it("uses the hourly aggregate for full interior hours and raw logs for exact edges", () => {
		const q = errorRateByServiceQuery()
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("sum(logs_aggregates_hourly.Count) AS bucketTotalLogs")
		expect(sql).toContain(
			"sumIf(logs_aggregates_hourly.Count, logs_aggregates_hourly.SeverityText IN ('ERROR', 'FATAL')) AS bucketErrorLogs",
		)
		expect(sql).toContain("sum(rates.bucketTotalLogs) AS totalLogs")
		expect(sql).toContain("sum(rates.bucketErrorLogs) AS errorLogs")
		expect(sql).toContain("count() AS bucketTotalLogs")
		expect(sql).toContain("countIf(")
		expect(sql).toContain("IN ('ERROR', 'FATAL')")
		expect(sql).toContain("round(")
		expect(sql).toContain("GROUP BY serviceName")
		expect(sql).toContain("ORDER BY errorRate DESC")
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

	it("counts whole hours from the rollup and never a partial one", () => {
		const { sql } = compileUnionUnsafe(logsFacetsQuery({}), midHourParams)
		const { rollup } = facetHalves(sql)
		expect(rollup).toHaveLength(4)
		for (const read of rollup) {
			// First whole hour: the start's own hour only when the start is aligned.
			expect(read).toContain(
				"Hour >= if(toDateTime('2024-01-01 10:55:00') = toStartOfHour(toDateTime('2024-01-01 10:55:00'))",
			)
			expect(read).toContain("+ INTERVAL 1 HOUR)")
			// Half-open: the hour the window ends in belongs to the raw edge.
			expect(read).toContain("Hour < toStartOfHour(toDateTime('2024-01-01 13:05:00'))")
			expect(read).not.toContain("Hour <=")
		}
	})

	it("reads the partial hours at both ends from raw logs, inside the exact window", () => {
		const { sql } = compileUnionUnsafe(logsFacetsQuery({}), midHourParams)
		const { rawEdges } = facetHalves(sql)
		expect(rawEdges).toHaveLength(4)
		for (const read of rawEdges) {
			expect(read).toContain("logs.TimestampTime >= '2024-01-01 10:55:00'")
			expect(read).toContain("logs.TimestampTime <= '2024-01-01 13:05:00'")
			expect(read).toContain("(TimestampTime < if(toDateTime('2024-01-01 10:55:00') = ")
			expect(read).toContain("OR TimestampTime >= toStartOfHour(toDateTime('2024-01-01 13:05:00')))")
		}
	})

	it("scopes every read to the org", () => {
		const { sql } = compileUnionUnsafe(logsFacetsQuery({}), midHourParams)
		const { rollup, rawEdges } = facetHalves(sql)
		expect(rollup.length + rawEdges.length).toBe(8)
		for (const read of rollup) expect(read).toContain("logs_aggregates_hourly.OrgId = 'org_1'")
		for (const read of rawEdges) expect(read).toContain("logs.OrgId = 'org_1'")
	})

	it("falls back to raw `logs` for `contains`-mode environment match", () => {
		const q = logsFacetsQuery({
			environments: ["prod"],
			matchModes: { deploymentEnv: "contains" },
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).toContain("FROM logs")
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain(
			"positionCaseInsensitive(coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']), 'prod')",
		)
	})

	it("applies a filter to both halves of the splice", () => {
		const q = logsFacetsQuery({
			serviceName: "api",
			severity: "ERROR",
			environments: ["production"],
			namespaces: ["payments"],
		})
		const { sql } = compileUnionUnsafe(q, midHourParams)
		const { rollup, rawEdges } = facetHalves(sql)
		expect(rollup).toHaveLength(4)
		expect(rawEdges).toHaveLength(4)
		for (const read of rollup) {
			expect(read).toContain("logs_aggregates_hourly.ServiceName = 'api'")
			expect(read).toContain("logs_aggregates_hourly.SeverityText IN ('ERROR', 'Error', 'error')")
			expect(read).toContain("logs_aggregates_hourly.DeploymentEnv IN ('production')")
			expect(read).toContain("logs_aggregates_hourly.ServiceNamespace IN ('payments')")
		}
		for (const read of rawEdges) {
			expect(read).toContain("logs.ServiceName = 'api'")
			expect(read).toContain("logs.SeverityText IN ('ERROR', 'Error', 'error')")
			expect(read).toContain("logs.ResourceAttributes['deployment.environment']) IN ('production')")
			expect(read).toContain("logs.ResourceAttributes['service.namespace'] IN ('payments')")
		}
	})

	it("leaves the unset value out of the environment and namespace facets on both halves", () => {
		const env = facetHalves(compileUnionUnsafe(logsFacetsQuery({}, "deploymentEnv"), midHourParams).sql)
		expect(env.rollup[0]).toContain("logs_aggregates_hourly.DeploymentEnv != ''")
		expect(env.rawEdges[0]).toContain("logs.ResourceAttributes['deployment.environment']) != ''")
		const ns = facetHalves(compileUnionUnsafe(logsFacetsQuery({}, "namespace"), midHourParams).sql)
		expect(ns.rollup[0]).toContain("logs_aggregates_hourly.ServiceNamespace != ''")
		expect(ns.rawEdges[0]).toContain("logs.ResourceAttributes['service.namespace'] != ''")
	})

	it("compiles only the requested dimension when facet is set", () => {
		const q = logsFacetsQuery({}, "severity")
		const { sql } = compileUnionUnsafe(q, baseParams)
		// One splice (a raw edge and a rollup interior), not four.
		const { rollup, rawEdges } = facetHalves(sql)
		expect(rollup).toHaveLength(1)
		expect(rawEdges).toHaveLength(1)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the facet label proves which branch compiled
		expect(sql).toContain("'severity' AS facetType")
		expect(sql).not.toContain("'service' AS facetType")
		expect(sql).not.toContain("ResourceAttributes")
		// Same outer shape as the full union: count-desc, limit 500.
		expect(sql).toContain("ORDER BY count DESC")
		expect(sql).toContain("LIMIT 500")
	})

	it("takes the raw-`logs` path and applies attribute filters when they are set", () => {
		const q = logsFacetsQuery({
			attributeFilters: [{ key: "http.route", value: "/a", mode: "equals" }],
			resourceAttributeFilters: [{ key: "k8s.pod.name", value: "p1", mode: "equals", negated: true }],
		})
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).not.toContain("logs_aggregates_hourly")
		expect(sql).toContain("LogAttributes['http.route'] = '/a'")
		expect(sql).toContain("NOT (ResourceAttributes['k8s.pod.name'] = 'p1')")
	})

	it("facet scoping follows the raw-`logs` fallback path", () => {
		const q = logsFacetsQuery(
			{ environments: ["prod"], matchModes: { deploymentEnv: "contains" } },
			"severity",
		)
		const { sql } = compileUnionUnsafe(q, baseParams)
		expect(sql).not.toContain("UNION ALL")
		expect(sql).toContain("FROM logs")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the facet label proves which branch compiled
		expect(sql).toContain("'severity' AS facetType")
		expect(sql).not.toContain("'namespace' AS facetType")
	})

	it("bounds each facet branch before the outer LIMIT 500 on both spliced and raw paths", () => {
		for (const q of [
			logsFacetsQuery({}),
			logsFacetsQuery({ environments: ["prod"], matchModes: { deploymentEnv: "contains" } }),
		]) {
			const { sql } = compileUnionUnsafe(q, baseParams)
			expect(Arr.fromIterable(Str.matchAll(/LIMIT 200\b/g)(sql))).toHaveLength(1)
			expect(Arr.fromIterable(Str.matchAll(/LIMIT 100\b/g)(sql))).toHaveLength(2)
			expect(Arr.fromIterable(Str.matchAll(/LIMIT 20\b/g)(sql))).toHaveLength(1)
			expect(sql).toContain("LIMIT 500")
		}
	})
})

describe("environments filter", () => {
	it("logsListQuery filters by a single environment", () => {
		const q = logsListQuery({ environments: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']) IN ('production')",
		)
	})

	it("logsListQuery filters by multiple environments", () => {
		const q = logsListQuery({ environments: ["production", "staging"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']) IN ('production', 'staging')",
		)
	})

	it("logsListQuery uses positionCaseInsensitive for single-value contains mode", () => {
		const q = logsListQuery({ environments: ["prod"], matchModes: { deploymentEnv: "contains" } })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"positionCaseInsensitive(coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']), 'prod')",
		)
	})

	it("logsCountQuery applies environments filter", () => {
		const q = logsCountQuery({ environments: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']) IN ('production')",
		)
	})

	it("logsTimeseriesQuery applies environments filter", () => {
		const q = logsTimeseriesQuery({ environments: ["production"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"coalesce(nullIf(logs.ResourceAttributes['deployment.environment.name'], ''), logs.ResourceAttributes['deployment.environment']) IN ('production')",
		)
	})

	it("logsFacetsQuery applies environments filter to every dimension, on the MV column and the raw map", () => {
		const q = logsFacetsQuery({ environments: ["production"] })
		const { sql } = compileUnionUnsafe(q, baseParams)
		const onRollup = Arr.fromIterable(Str.matchAll(/DeploymentEnv IN \('production'\)/g)(sql))
		expect(onRollup.length).toBe(4)
		const onRaw = Arr.fromIterable(
			Str.matchAll(/ResourceAttributes\['deployment\.environment'\]\) IN \('production'\)/g)(sql),
		)
		expect(onRaw.length).toBe(4)
	})

	it("logsListQuery patternSample adds a deterministic secondary ORDER BY for timestamp ties without MD5", () => {
		const q = logsListQuery({ projection: "patternSample", limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain(
			"ORDER BY timestamp DESC, serviceName ASC, severityNumber ASC, severityText ASC, body ASC",
		)
		expect(sql).not.toContain("MD5")
		expect(sql).not.toContain("LogAttributes")
	})
})
