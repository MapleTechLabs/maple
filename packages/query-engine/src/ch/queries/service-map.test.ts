import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Array as Arr, Order, Record as Rec, String as Str, Option } from "effect"
import { compileUnsafe, param, toDateTime } from "@maple-dev/effect-orm/clickhouse"
import {
	serviceDbEdgesSQL,
	serviceDbEdgesForServiceQuery,
	serviceDbQuerySpansQuery,
	serviceDbQuerySummarySQL,
	serviceDbQueryTimeseriesSQL,
	serviceDbTopQueriesSQL,
	serviceDependenciesSQL,
	serviceDependenciesForServiceQuery,
	serviceExternalEdgesSQL,
	serviceMapEdgeJoinQuery,
	servicePlatformIdentity,
	servicePlatformsSQL,
} from "./service-map"
import { serviceMapEdgesRollupSQL, serviceMapResolutionsRollupSQL } from "./service-map-rollup"
import * as Datasources from "@maple/domain/tinybird/datasources"
import {
	canonicalDbSystemSql,
	DB_NAMESPACE_ATTR_SQL,
	DB_QUERY_KEY_LAZY_SQL,
	DB_SYSTEM_ATTR_SQL,
} from "@maple/domain/tinybird/db-query-shape-sql"
import {
	EXTERNAL_TARGET_HOST_SQL,
	EXTERNAL_TARGET_NAME_SQL,
	EXTERNAL_TARGET_PRESENT_SQL,
	EXTERNAL_TARGET_SYSTEM_SQL,
	EXTERNAL_TARGET_TYPE_SQL,
} from "@maple/domain/tinybird/external-edge-sql"
import { OrgId } from "@maple/domain"

// The read side must derive `DbNamespace` byte-identically to the write side's
// `DB_NAMESPACE_ATTR_SQL` (Hyperdrive-collapsing coalesce) or the sealed-hour and
// raw-fallback branches won't merge. Assertions below reference these directly so
// a drift in either surface fails the build.
//
// Sealed rows already store the collapsed value, but pre-migration rows still hold
// the raw Hyperdrive hex, so the sealed column is re-collapsed on read too:
const sealedNamespaceCollapse = (table: string) =>
	`if(match(${table}.DbNamespace, '^([0-9a-fA-F]{32}|.*[.]hyperdrive[.]local)$'), 'hyperdrive', ${table}.DbNamespace)`
const SEALED_DB_EDGES = sealedNamespaceCollapse("service_map_db_edges_hourly")
const SEALED_DB_QUERIES = sealedNamespaceCollapse("service_map_db_query_shapes_hourly")

// The builder qualifies source columns; the shared write-side fragment does not.
const RAW_NAMESPACE = Str.replace(
	/(?<![\w.])SpanAttributes\b/g,
	"traces.SpanAttributes",
)(DB_NAMESPACE_ATTR_SQL)

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

describe("serviceExternalEdgesSQL", () => {
	it("derives tenant scope from its union branches, not from the anti-join", () => {
		const compiled = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		// The outer query carries no OrgId predicate of its own — both branches do.
		// The `NOT IN (…)` subquery is scoped too, but a subquery never confines
		// its outer scan, so it must not be what makes this pass.
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it("filters the computed targetName in HAVING, after the GROUP BY", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		expect(sql).toContain("HAVING targetName != ''")
		expect(Option.getOrThrow(Str.indexOf("HAVING")(sql))).toBeGreaterThan(
			Option.getOrThrow(Str.indexOf("GROUP BY")(sql)),
		)
	})

	it("excludes DB spans from the raw-traces branch with the same coalesce the DB edges select on", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		// A span with only the legacy `db.system` is a DB edge, so it must not also be external.
		expect(sql).toContain(
			"coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = ''",
		)
		expect(sql).not.toContain("SpanAttributes['db.system.name'] = ''")
	})

	it("applies messaging > rpc > http precedence in the multiIf", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		// First branch of multiIf must be the messaging predicate.
		const multiIfIdx = Option.getOrThrow(Str.indexOf("multiIf(")(sql))
		expect(multiIfIdx).toBeGreaterThan(-1)
		const after = Str.slice(multiIfIdx, multiIfIdx + 400)(sql)
		const msgIdx = Option.getOrThrow(Str.indexOf("'messaging'")(after))
		const rpcIdx = Option.getOrThrow(Str.indexOf("'rpc'")(after))
		const httpIdx = Option.getOrThrow(Str.indexOf("'http'")(after))
		expect(msgIdx).toBeGreaterThan(-1)
		expect(rpcIdx).toBeGreaterThan(-1)
		expect(httpIdx).toBeGreaterThan(-1)
		expect(msgIdx).toBeLessThan(rpcIdx)
		expect(rpcIdx).toBeLessThan(httpIdx)
	})

	it("derives a raw span's target with the view's own SQL, so both tiers name it alike", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		for (const fragment of [
			EXTERNAL_TARGET_TYPE_SQL,
			EXTERNAL_TARGET_SYSTEM_SQL,
			EXTERNAL_TARGET_NAME_SQL,
			EXTERNAL_TARGET_PRESENT_SQL,
		]) {
			expect(sql).toContain(fragment)
		}
	})

	it("names an http target in host order, with peer.service last", () => {
		const keys = [
			"server.address",
			"net.peer.name",
			"http.host",
			"url.full",
			"http.url",
			"url.authority",
			"peer.service",
		]
		const hostChain = Str.slice(Option.getOrThrow(Str.lastIndexOf("multiIf(")(EXTERNAL_TARGET_NAME_SQL)))(
			EXTERNAL_TARGET_NAME_SQL,
		)
		const positions = Arr.map(keys, (key) => Option.getOrThrow(Str.indexOf(`['${key}']`)(hostChain)))
		expect(positions).toEqual(Arr.sort(positions, Order.Number))
	})

	it("drops an http target named like a service this one has a traced edge to", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		expect(sql).toMatch(
			/edges\.targetName IN \(SELECT\s+service_map_edges_hourly\.TargetService AS TargetService\s+FROM service_map_edges_hourly/,
		)
		expect(sql).toContain("service_map_edges_hourly.SourceService = 'artifacts-api'")
	})

	// A window ending 14:15 must read the 14:00 bucket: a call traced at 14:05 is in it.
	it("bounds both presence lookups by every hour the window touches, the last one included", () => {
		const { sql } = Effect.runSync(
			serviceExternalEdgesSQL(
				{ serviceName: "artifacts-api" },
				{ ...baseParams, startTime: "2024-01-01 13:40:00", endTime: "2024-01-01 14:15:00" },
			),
		)
		for (const table of ["service_address_resolutions_hourly", "service_map_edges_hourly"]) {
			expect(sql).toContain(`${table}.Hour >= toStartOfHour(toDateTime('2024-01-01 13:40:00'))`)
			expect(sql).toContain(
				`${table}.Hour < toStartOfHour(addSeconds(toDateTime('2024-01-01 14:15:00'), 3599))`,
			)
		}
	})

	it("groups by target identity and orders by callCount desc", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		expect(sql).toContain("GROUP BY sourceService, targetType, targetSystem, targetName")
		expect(sql).toContain("ORDER BY callCount DESC")
		expect(sql).toContain("LIMIT 200")
	})

	it("escapes single quotes in serviceName / orgId to prevent SQL injection", () => {
		const { sql } = Effect.runSync(
			serviceExternalEdgesSQL(
				{ serviceName: "weird'service" },
				{ ...baseParams, orgId: OrgId.make("org'attack") },
			),
		)
		expect(sql).toContain("ServiceName = 'weird\\'service'")
		expect(sql).toContain("OrgId = 'org\\'attack'")
	})

	it.effect("decodes external edge rows and validates targetType", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams)

			const rows = yield* compiled.decodeRows([
				{
					sourceService: "artifacts-api",
					targetType: "http",
					targetSystem: "",
					targetName: "checkout.internal",
					callCount: "11",
					errorCount: "1",
					avgDurationMs: "12.5",
					maxDurationMs: "40",
					p95DurationMs: "18",
					estimatedSpanCount: "22",
				},
			])
			expect(rows).toEqual([
				{
					sourceService: "artifacts-api",
					targetType: "http",
					targetSystem: "",
					targetName: "checkout.internal",
					callCount: 11,
					errorCount: 1,
					avgDurationMs: 12.5,
					maxDurationMs: 40,
					p95DurationMs: 18,
					estimatedSpanCount: 22,
				},
			])

			const invalid = yield* Effect.exit(
				compiled.decodeRows([
					{
						sourceService: "artifacts-api",
						targetType: "database",
						targetSystem: "",
						targetName: "postgres",
						callCount: 1,
						errorCount: 0,
						avgDurationMs: 1,
						maxDurationMs: 1,
						p95DurationMs: 1,
						estimatedSpanCount: 1,
					},
				]),
			)
			expect(Exit.isFailure(invalid)).toBe(true)
		}),
	)
})

describe("serviceMapResolutionsRollupSQL", () => {
	const hourParams = {
		orgId: OrgId.make("org_1"),
		hourStart: "2024-01-01 00:00:00",
		hourEnd: "2024-01-01 01:00:00",
	}

	it("bounds the join to a single hour on both sides", () => {
		const { sql } = Effect.runSync(serviceMapResolutionsRollupSQL(hourParams))
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Timestamp < '2024-01-01 01:00:00'")
		// Both branches must enforce the hour bound — count occurrences.
		const matches = Arr.fromIterable(Str.matchAll(/Timestamp >= '2024-01-01 00:00:00'/g)(sql))
		expect(matches.length).toBe(2)
	})

	// One text for both: a call named by `net.peer.name` or a URL resolves under the name it is
	// listed under, or the external list shows it beside its service edge.
	it("resolves the host with the SQL that names an http target", () => {
		const { sql } = Effect.runSync(serviceMapResolutionsRollupSQL(hourParams))
		expect(sql).toContain(`${EXTERNAL_TARGET_HOST_SQL} != ''`)
		const hostBranches = Str.slice(
			0,
			Option.getOrThrow(Str.lastIndexOf(",")(EXTERNAL_TARGET_HOST_SQL)),
		)(EXTERNAL_TARGET_HOST_SQL)
		expect(EXTERNAL_TARGET_NAME_SQL).toContain(hostBranches)
	})

	it("groups by the resolution key tuple", () => {
		const { sql } = Effect.runSync(serviceMapResolutionsRollupSQL(hourParams))
		expect(sql).toContain(
			"GROUP BY OrgId, Hour, SourceService, ParentServerAddress, ResolvedTargetService, DeploymentEnv",
		)
	})
})

// The splice fragments `./rollup-splice` emits for the 10:15 → 12:30 window the
// boundary tests use. Spelled out rather than imported: a test that derived them
// from the helper would pass even if the helper itself inverted an inequality.
const START_FLOOR = "toStartOfHour(toDateTime('2024-01-01 10:15:00'))"
const FIRST_FULL_HOUR = `if(toDateTime('2024-01-01 10:15:00') = ${START_FLOOR}, ${START_FLOOR}, ${START_FLOOR} + INTERVAL 1 HOUR)`
const END_FLOOR = "toStartOfHour(toDateTime('2024-01-01 12:30:00'))"

describe("serviceDependenciesSQL", () => {
	it("reads partial boundary hours from raw spans without widening the start", () => {
		const { sql } = Effect.runSync(
			serviceDependenciesSQL(
				{},
				{
					orgId: OrgId.make("org_1"),
					startTime: "2024-01-01 10:15:00",
					endTime: "2024-01-01 12:30:00",
				},
			),
		)
		// The raw branch is bounded by the REQUESTED start, never the hour floor —
		// the whole point of the splice.
		expect(sql).toContain("Timestamp >= toDateTime('2024-01-01 10:15:00')")
		expect(sql).not.toContain("Timestamp >= toStartOfHour(toDateTime('2024-01-01 10:15:00'))")
		// ...and it is restricted to the two partial hours, the exact complement
		// of the hourly interior below.
		expect(sql).toContain(`(Timestamp < ${FIRST_FULL_HOUR} OR Timestamp >= ${END_FLOOR})`)
		// Hourly interior: half-open, starting at the first WHOLE hour.
		expect(sql).toContain(`Hour >= ${FIRST_FULL_HOUR}`)
		expect(sql).toContain(`Hour < ${END_FLOOR}`)
	})

	it.effect("decodes service dependency rows with numeric strings from ClickHouse JSON", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceDependenciesSQL({ deploymentEnv: "production" }, baseParams)

			const rows = yield* compiled.decodeRows([
				{
					sourceService: "artifacts-api",
					targetService: "checkout-api",
					callCount: "12",
					errorCount: "2",
					avgDurationMs: "8.5",
					maxDurationMs: "30",
					estimatedSpanCount: "18",
				},
			])

			expect(rows).toEqual([
				{
					sourceService: "artifacts-api",
					targetService: "checkout-api",
					callCount: 12,
					errorCount: 2,
					avgDurationMs: 8.5,
					maxDurationMs: 30,
					estimatedSpanCount: 18,
				},
			])
		}),
	)

	// The outer SELECT re-aggregates over a UNION ALL. If an inner branch reused
	// an outer alias, ClickHouse's UNION-ALL + GROUP-BY optimizer rewrites the
	// outer as `sum(sum(CallCount))` and rejects the query outright. The `bucket*`
	// prefix on every inner aggregate is what keeps the two alias sets disjoint.
	it("never nests an aggregate inside another aggregate", () => {
		for (const opts of [{}, { deploymentEnv: "production" }]) {
			const { sql } = Effect.runSync(serviceDependenciesSQL(opts, baseParams))
			expect(sql).not.toContain("sum(sum(")
			expect(sql).not.toContain("max(max(")
			expect(sql).not.toContain("count(count(")
		}
	})

	it("keeps the union branches' aliases disjoint from the outer aggregates", () => {
		const { sql } = Effect.runSync(serviceDependenciesSQL({}, baseParams))
		// Inner branches project `bucket*`; the outer projects the public names.
		for (const outerAlias of ["callCount", "errorCount", "maxDurationMs", "estimatedSpanCount"]) {
			expect(sql).toContain(`AS ${outerAlias}`)
			expect(sql).not.toContain(`AS bucket${outerAlias}`)
		}
		for (const innerAlias of [
			"bucketCallCount",
			"bucketErrorCount",
			"bucketDurationSumMs",
			"bucketMaxDurationMs",
			"bucketEstimatedSpanCount",
		]) {
			expect(sql).toContain(`AS ${innerAlias}`)
		}
	})

	it("derives tenant scope from its branches rather than asserting it", () => {
		// The outer query has no OrgId predicate — every union branch carries one.
		expect(Effect.runSync(serviceDependenciesSQL({}, baseParams)).tenantScope).toBe("single-tenant")
	})
})

describe("serviceMapEdgeJoinQuery", () => {
	const compiledRollup = () =>
		Effect.runSync(
			serviceMapEdgesRollupSQL({
				orgId: OrgId.make("org_1"),
				hourStart: "2024-01-01 10:00:00",
				hourEnd: "2024-01-01 11:00:00",
			}),
		)

	// These rows are `ingest`ed into service_map_edges_hourly verbatim. A renamed
	// or dropped output column corrupts the rollup table, and nothing downstream
	// would notice — the ingest just writes defaults.
	it("projects exactly the service_map_edges_hourly column set", () => {
		const { sql } = compiledRollup()
		const selectClause = Str.slice(0, Option.getOrThrow(Str.indexOf("FROM (")(sql)))(sql)
		const aliases = Arr.map(Arr.fromIterable(Str.matchAll(/ AS (\w+)/g)(selectClause)), (m) => m[1])

		expect(new Set(aliases)).toEqual(new Set(Rec.keys(Datasources.serviceMapEdgesHourly.columns)))
	})

	it("filters OrgId on both join sides, so the scope is derived", () => {
		const compiled = compiledRollup()
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(compiled.sql))).toHaveLength(2)
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it("pushes a source-service filter into the parent subquery, not the outer WHERE", () => {
		const { sql } = compileUnsafe(
			serviceMapEdgeJoinQuery({
				rangeStart: toDateTime(param.dateTime("hourStart")),
				rangeEnd: toDateTime(param.dateTime("hourEnd")),
				parentServiceName: "web",
			}),
			{ orgId: OrgId.make("org_1"), hourStart: "2024-01-01 10:00:00", hourEnd: "2024-01-01 11:00:00" },
		)
		// Inside the parent subquery — before the JOIN — so ClickHouse can skip
		// the full Client/Producer scan rather than filtering after the join.
		expect(Option.getOrThrow(Str.indexOf("ServiceName = 'web'")(sql))).toBeLessThan(
			Option.getOrThrow(Str.indexOf("INNER JOIN")(sql)),
		)
	})
})

describe("serviceDependenciesForServiceQuery", () => {
	it("keeps partial start and end hours outside the hourly rollup", () => {
		const { sql } = compileUnsafe(serviceDependenciesForServiceQuery({ serviceName: "artifacts-api" }), {
			orgId: OrgId.make("org_1"),
			startTime: "2024-01-01 10:15:00",
			endTime: "2024-01-01 12:30:00",
		})
		expect(sql).toContain("Timestamp >= toDateTime('2024-01-01 10:15:00')")
		expect(sql).toContain(`(Timestamp < ${FIRST_FULL_HOUR} OR Timestamp >= ${END_FLOOR})`)
		expect(sql).toContain(`Hour >= ${FIRST_FULL_HOUR}`)
		expect(sql).toContain(`Hour < ${END_FLOOR}`)
	})

	it("threads deploymentEnv through both branches (hourly + parent + child)", () => {
		const { sql } = compileUnsafe(
			serviceDependenciesForServiceQuery({
				serviceName: "artifacts-api",
				deploymentEnv: "production",
			}),
			baseParams,
		)
		const matches = Arr.fromIterable(Str.matchAll(/DeploymentEnv = 'production'/g)(sql))
		// hourly branch + parent subquery + child subquery in the live join.
		expect(matches.length >= 3).toBe(true)
	})

	it("orders by callCount desc, limits to 200", () => {
		const { sql } = compileUnsafe(
			serviceDependenciesForServiceQuery({ serviceName: "artifacts-api" }),
			baseParams,
		)
		expect(sql).toContain("ORDER BY callCount DESC")
		expect(sql).toContain("LIMIT 200")
	})

	it("escapes single quotes in serviceName to prevent SQL injection", () => {
		const { sql } = compileUnsafe(
			serviceDependenciesForServiceQuery({ serviceName: "weird'service" }),
			baseParams,
		)
		expect(sql).toContain("ServiceName = 'weird\\'service'")
		expect(sql).toContain("SourceService = 'weird\\'service'")
	})
})

describe("serviceDbEdgesForServiceQuery", () => {
	it.effect("decodes org-wide database edge rows with numeric strings from ClickHouse JSON", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceDbEdgesSQL({ deploymentEnv: "production" }, baseParams)

			const rows = yield* compiled.decodeRows([
				{
					sourceService: "artifacts-api",
					dbSystem: "postgresql",
					dbNamespace: "orders",
					callCount: "42",
					errorCount: "3",
					avgDurationMs: "14.25",
					maxDurationMs: "88",
					p95DurationMs: "31",
					estimatedSpanCount: "63",
				},
			])

			expect(rows).toEqual([
				{
					sourceService: "artifacts-api",
					dbSystem: "postgresql",
					dbNamespace: "orders",
					callCount: 42,
					errorCount: 3,
					avgDurationMs: 14.25,
					maxDurationMs: 88,
					p95DurationMs: 31,
					estimatedSpanCount: 63,
				},
			])
		}),
	)

	it("splits database nodes by namespace on both branches, collapsing Hyperdrive (org-wide SQL)", () => {
		const { sql } = Effect.runSync(serviceDbEdgesSQL({}, baseParams))
		// hourly branch reads the rollup's stored dimension, re-collapsing pre-migration hex…
		expect(sql).toContain(SEALED_DB_EDGES)
		// …the raw branch derives the SAME identity via the shared write-side fragment
		expect(sql).toContain(RAW_NAMESPACE)
		// …and every GROUP BY carries it so distinct databases stay distinct rows
		const matches = Arr.fromIterable(Str.matchAll(/GROUP BY sourceService, dbSystem, dbNamespace/g)(sql))
		expect(matches.length).toBe(4)
	})

	it("bounds the minute-tier coverage lookup to the day before the window, not the org's 30 days", () => {
		const { sql } = Effect.runSync(serviceDbEdgesSQL({}, baseParams))
		const afterLookup = Str.split("FirstInsertedAt AS insertedAt")(sql)[1] ?? ""
		const lookup = Str.split("GROUP BY")(afterLookup)[0]
		expect(lookup).toContain("Minute >= toStartOfMinute(")
		expect(lookup).toContain("- INTERVAL 1 DAY")
	})

	it("without the minute tier (no migration 0049), reads the partial hours from raw traces only", () => {
		const { sql } = Effect.runSync(serviceDbEdgesSQL({ minuteTier: false }, baseParams))
		expect(sql).not.toContain("service_map_db_edges_minutely")
		expect(sql).toContain("FROM service_map_db_edges_hourly")
		expect(sql).toContain("FROM traces")
	})

	it("threads deploymentEnv through both branches", () => {
		const { sql } = compileUnsafe(
			serviceDbEdgesForServiceQuery({
				serviceName: "artifacts-api",
				deploymentEnv: "production",
			}),
			baseParams,
		)
		expect(sql).toContain("DeploymentEnv = 'production'")
		expect(sql).toContain(
			"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) = 'production'",
		)
	})

	it("orders by callCount desc, limits to 200", () => {
		const { sql } = compileUnsafe(
			serviceDbEdgesForServiceQuery({ serviceName: "artifacts-api" }),
			baseParams,
		)
		expect(sql).toContain("ORDER BY callCount DESC")
		expect(sql).toContain("LIMIT 200")
	})

	it("escapes single quotes in serviceName to prevent SQL injection", () => {
		const { sql } = compileUnsafe(
			serviceDbEdgesForServiceQuery({ serviceName: "weird'service" }),
			baseParams,
		)
		expect(sql).toContain("ServiceName = 'weird\\'service'")
	})
})

describe("service-map database query summaries", () => {
	const params = {
		...baseParams,
		dbSystem: "postgresql",
		sourceService: "artifacts-api",
		deploymentEnv: "production",
		bucketSeconds: 300,
		topN: 5,
	}

	it("reads the sealed rollup for complete hours and raw traces for the in-progress hour", () => {
		const { sql } = Effect.runSync(serviceDbQuerySummarySQL(params))
		// sealed rollup branch — complete hours only
		expect(sql).toContain("FROM service_map_db_query_shapes_hourly")
		// Canonical on read: a row sealed as `postgres` is the same database.
		expect(sql).toContain(`${canonicalDbSystemSql("DbSystem")} = 'postgresql'`)
		expect(sql).toContain("DeploymentEnv = 'production'")
		// `baseParams` is hour-aligned, so the first whole hour IS the start hour.
		expect(sql).toContain("Hour >= if(toDateTime('2024-01-01 00:00:00') = ")
		expect(sql).toContain("Hour < toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
		// raw branch — the two partial hours, bounded by the requested window
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("Timestamp >= toDateTime('2024-01-01 00:00:00')")
		expect(sql).toContain("Timestamp <= toDateTime('2024-01-02 00:00:00')")
		expect(sql).toContain("OR Timestamp >= toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("ServiceName = 'artifacts-api'")
		expect(sql).toContain(
			"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) = 'production'",
		)
		expect(sql).toContain(`${DB_SYSTEM_ATTR_SQL} = 'postgresql'`)
	})

	it("reads a caller's alias as the canonical system in both branches", () => {
		const { sql } = Effect.runSync(serviceDbQuerySummarySQL({ ...params, dbSystem: "MSSQL" }))
		expect(sql).toContain(`${canonicalDbSystemSql("DbSystem")} = 'microsoft.sql_server'`)
		expect(sql).toContain(`${DB_SYSTEM_ATTR_SQL} = 'microsoft.sql_server'`)
		expect(sql).not.toContain("'MSSQL'")
	})

	it("merges sample-weighted TDigest states across the rollup + raw branches for P50/P95", () => {
		const { sql } = Effect.runSync(serviceDbQuerySummarySQL(params))
		// rollup stores a t-digest state; raw branch builds the matching state…
		expect(sql).toContain("quantilesTDigestWeightedMergeState(0.5, 0.95)(DurationQuantiles)")
		expect(sql).toContain(
			"quantilesTDigestWeightedState(0.5, 0.95)(Duration, toUInt32(greatest(SampleRate, 1.0)))",
		)
		// …and the outer query merges both into final quantiles
		expect(sql).toContain("quantilesTDigestWeightedMerge(0.5, 0.95)(bQ)")
	})

	it("buckets sub-hour query activity from raw traces (rollup can't serve <1h buckets)", () => {
		const { sql } = Effect.runSync(serviceDbQueryTimeseriesSQL(params)) // bucketSeconds: 300
		expect(sql).toContain(
			"toStartOfInterval(toDateTime(traces.Timestamp), INTERVAL 300 SECOND) AS bucket",
		)
		expect(sql).not.toContain("service_map_db_query_shapes_hourly")
		expect(sql).toContain("GROUP BY bucket")
	})

	it("serves hour-aligned query activity from the rollup + raw traces", () => {
		const { sql } = Effect.runSync(serviceDbQueryTimeseriesSQL({ ...params, bucketSeconds: 3600 }))
		expect(sql).toContain(
			"toStartOfInterval(service_map_db_query_shapes_hourly.Hour, INTERVAL 3600 SECOND) AS bucket",
		)
		expect(sql).toContain("quantilesTDigestWeightedMergeState(0.5, 0.95)(DurationQuantiles)")
	})

	it("groups top queries by the rollup key and the shared fingerprint fallback", () => {
		const { sql } = Effect.runSync(serviceDbTopQueriesSQL(params))
		// sealed branch reads the rollup's pre-computed key…
		expect(sql).toContain("FROM service_map_db_query_shapes_hourly")
		// …the raw branch derives the SAME key via the shared SQL fragments
		expect(sql).toContain("SpanAttributes['db.statement.fingerprint']")
		expect(sql).toContain("SpanAttributes['db.query.summary']")
		expect(sql).toContain("cityHash64")
		expect(sql).toContain("GROUP BY queryKey")
		expect(sql).toContain("ORDER BY estimatedQueryCount DESC")
		expect(sql).toContain("LIMIT 5")
	})

	it("normalizes literals into the shape key and prefers db.query.summary over the span name", () => {
		const { sql } = Effect.runSync(serviceDbTopQueriesSQL(params))
		// literal-normalized fingerprint fallback collapses per-literal variants
		expect(sql).toContain("replaceRegexpAll")
		expect(sql).toContain("in (?)")
		// OTEL label precedence: db.query.summary is consulted before SpanName
		expect(Option.getOrThrow(Str.indexOf("db.query.summary")(sql))).toBeLessThan(
			Option.getOrThrow(Str.indexOf("SpanName")(sql)),
		)
	})

	it("labels top queries from the literal-stripped sample statement, falling back to the derived label", () => {
		const { sql } = Effect.runSync(serviceDbTopQueriesSQL(params))
		// distinct co-located shapes (same op/collection, different SQL) get their
		// own statement-based label instead of one indistinct summary row…
		expect(sql).toContain("if(sampleStatement != ''")
		// …derived by stripping literals from the sample statement (preserving case)
		expect(sql).toContain("replaceRegexpAll")
		// …and falls back to the rollup's derived label when there's no statement
		expect(sql).toContain("fallbackLabel")
	})

	it("clamps untrusted bucket and limit values", () => {
		const timeseries = Effect.runSync(serviceDbQueryTimeseriesSQL({ ...params, bucketSeconds: 1 })).sql
		const topQueries = Effect.runSync(serviceDbTopQueriesSQL({ ...params, topN: 500 })).sql
		expect(timeseries).toContain("INTERVAL 60 SECOND")
		expect(topQueries).toContain("LIMIT 50")
	})

	it("scopes to one database identity when dbNamespace is set (rollup + raw branches)", () => {
		const { sql } = Effect.runSync(serviceDbQuerySummarySQL({ ...params, dbNamespace: "orders" }))
		// sealed rollup branch filters the stored dimension (re-collapsed)…
		expect(sql).toContain(`${SEALED_DB_QUERIES} = 'orders'`)
		// …the raw branch filters via the shared identity fragment
		expect(sql).toContain(`${RAW_NAMESPACE} = 'orders'`)
	})

	it("treats dbNamespace='' as the legacy/unknown node and undefined as unscoped", () => {
		const scoped = Effect.runSync(serviceDbQuerySummarySQL({ ...params, dbNamespace: "" })).sql
		expect(scoped).toContain(`${SEALED_DB_QUERIES} = ''`)
		const unscoped = Effect.runSync(serviceDbQuerySummarySQL(params)).sql
		expect(unscoped).not.toContain(`${SEALED_DB_QUERIES} = `)
	})

	it("scopes hour-aligned timeseries and top-queries to dbNamespace on both branches", () => {
		// Both sibling builders must thread the same filter as the summary — a
		// regression here silently widens the panel to every database of the system.
		// (Sub-hour timeseries is raw-only, covered separately below.)
		const namespaceCoalesce = `${RAW_NAMESPACE} = 'orders'`
		const timeseries = Effect.runSync(
			serviceDbQueryTimeseriesSQL({
				...params,
				dbNamespace: "orders",
				bucketSeconds: 3600,
			}),
		).sql
		const topQueries = Effect.runSync(serviceDbTopQueriesSQL({ ...params, dbNamespace: "orders" })).sql
		for (const sql of [timeseries, topQueries]) {
			expect(sql).toContain(`${SEALED_DB_QUERIES} = 'orders'`) // sealed rollup branch
			expect(sql).toContain(namespaceCoalesce) // raw in-progress-hour branch
		}
	})

	it("scopes sub-hour timeseries to dbNamespace via the raw identity fragment", () => {
		// The <1h path reads raw traces only (rollup can't serve sub-hour buckets),
		// so it filters on the coalesced identity, not the stored DbNamespace column.
		const { sql } = Effect.runSync(
			serviceDbQueryTimeseriesSQL({ ...params, dbNamespace: "orders", bucketSeconds: 300 }),
		)
		expect(sql).not.toContain("service_map_db_query_shapes_hourly")
		expect(sql).toContain(`${RAW_NAMESPACE} = 'orders'`)
	})

	it("escapes raw params in summary SQL", () => {
		const { sql } = Effect.runSync(
			serviceDbQuerySummarySQL({
				...baseParams,
				dbSystem: "post'gres",
				sourceService: "svc'one",
				deploymentEnv: "prod'west",
			}),
		)
		expect(sql).toContain("= 'post\\'gres'")
		expect(sql).toContain("ServiceName = 'svc\\'one'")
		expect(sql).toContain(
			"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) = 'prod\\'west'",
		)
	})

	it.effect("decodes summary rows with numeric strings from ClickHouse JSON", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceDbQuerySummarySQL(params)

			const rows = yield* compiled.decodeRows([
				{
					queryCount: "10",
					estimatedQueryCount: "14.5",
					errorCount: "2",
					estimatedErrorCount: "3.5",
					errorRate: "0.2",
					avgDurationMs: "12.25",
					p50DurationMs: "9",
					p95DurationMs: "30",
					activeServiceCount: "4",
				},
			])

			expect(rows).toEqual([
				{
					queryCount: 10,
					estimatedQueryCount: 14.5,
					errorCount: 2,
					estimatedErrorCount: 3.5,
					errorRate: 0.2,
					avgDurationMs: 12.25,
					p50DurationMs: 9,
					p95DurationMs: 30,
					activeServiceCount: 4,
				},
			])
		}),
	)

	it.effect("decodes timeseries rows with numeric strings from ClickHouse JSON", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceDbQueryTimeseriesSQL(params)

			const rows = yield* compiled.decodeRows([
				{
					bucket: "2024-01-01 00:05:00",
					queryCount: "12",
					estimatedQueryCount: "16",
					errorCount: "1",
					errorRate: "0.0625",
					avgDurationMs: "7.5",
					p50DurationMs: "4",
					p95DurationMs: "20",
				},
			])

			expect(Arr.map(rows, (row) => ({ ...row, bucket: DateTime.formatIso(row.bucket) }))).toEqual([
				{
					bucket: "2024-01-01T00:05:00.000Z",
					queryCount: 12,
					estimatedQueryCount: 16,
					errorCount: 1,
					errorRate: 0.0625,
					avgDurationMs: 7.5,
					p50DurationMs: 4,
					p95DurationMs: 20,
				},
			])
		}),
	)

	it.effect("decodes top-query rows with numeric strings from ClickHouse JSON", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceDbTopQueriesSQL(params)

			const rows = yield* compiled.decodeRows([
				{
					queryKey: "abc",
					queryLabel: "SELECT users",
					sampleStatement: "SELECT * FROM users WHERE id = ?",
					sampleService: "artifacts-api",
					serviceCount: "1",
					queryCount: "50",
					estimatedQueryCount: "75",
					errorCount: "3",
					errorRate: "0.06",
					avgDurationMs: "12.5",
					p50DurationMs: "8",
					p95DurationMs: "44",
					lastSeen: "2024-01-01 00:05:00",
				},
			])

			expect(rows[0]).toMatchObject({
				queryKey: "abc",
				serviceCount: 1,
				queryCount: 50,
				estimatedQueryCount: 75,
				errorRate: 0.06,
			})
		}),
	)
})

describe("servicePlatformsSQL", () => {
	it.effect("decodes platform rows with the declared string columns", () =>
		Effect.gen(function* () {
			const compiled = yield* servicePlatformsSQL({ deploymentEnv: "production" }, baseParams)

			const rows = yield* compiled.decodeRows([
				{
					serviceName: "artifacts-api",
					k8sCluster: "prod",
					k8sPodName: "artifacts-api-123",
					k8sDeploymentName: "artifacts-api",
					cloudPlatform: "",
					cloudProvider: "aws",
					faasName: "",
					mapleSdkType: "node",
					processRuntimeName: "nodejs",
					scopeNames: ["@opentelemetry/instrumentation-express"],
					telemetrySdkName: "opentelemetry",
					telemetrySdkLanguage: "nodejs",
					osName: "",
					// UInt64 sums arrive as JSON strings.
					classifiedSpanCount: "120",
					serverSpanCount: "80",
					consumerSpanCount: "0",
					rootSpanCount: "80",
				},
			])

			expect(rows[0]).toMatchObject({
				serviceName: "artifacts-api",
				k8sDeploymentName: "artifacts-api",
				cloudProvider: "aws",
				mapleSdkType: "node",
				scopeNames: ["@opentelemetry/instrumentation-express"],
				serverSpanCount: 80,
			})
			expect(servicePlatformIdentity(rows[0]!)).toMatchObject({ kind: "api", framework: "express" })
		}),
	)

	it.effect("reads platforms without identity columns on a cluster before migration 0074", () =>
		Effect.gen(function* () {
			const compiled = yield* servicePlatformsSQL({ identity: false }, baseParams)
			expect(compiled.sql).not.toMatch(/ScopeNames|ServerSpanCount|TelemetrySdkName/)

			const rows = yield* compiled.decodeRows([
				{
					serviceName: "artifacts-api",
					k8sCluster: "",
					k8sPodName: "",
					k8sDeploymentName: "",
					cloudPlatform: "",
					cloudProvider: "",
					faasName: "",
					mapleSdkType: "",
					processRuntimeName: "nodejs",
					scopeNames: [],
					telemetrySdkName: "",
					telemetrySdkLanguage: "",
					osName: "",
					classifiedSpanCount: "0",
					serverSpanCount: "0",
					consumerSpanCount: "0",
					rootSpanCount: "0",
				},
			])
			expect(rows[0]).toMatchObject({ scopeNames: [], classifiedSpanCount: 0, serverSpanCount: 0 })
			// No signals were read, so no identity is claimed.
			expect(servicePlatformIdentity(rows[0]!)).toBeUndefined()
		}),
	)

	it.effect("fails decoding when a platform string column is missing", () =>
		Effect.gen(function* () {
			const compiled = yield* servicePlatformsSQL({}, baseParams)

			const exit = yield* Effect.exit(
				compiled.decodeRows([
					{
						serviceName: "artifacts-api",
						k8sCluster: "prod",
						k8sPodName: "artifacts-api-123",
						k8sDeploymentName: "artifacts-api",
						cloudPlatform: "",
						cloudProvider: "aws",
						faasName: "",
						mapleSdkType: "node",
					},
				]),
			)

			expect(Exit.isFailure(exit)).toBe(true)
		}),
	)
})

describe("serviceDbQuerySpansQuery", () => {
	const spans = () =>
		serviceDbQuerySpansQuery({
			dbSystem: "postgresql",
			dbNamespaces: ["orders", "o'brien"],
			queryKeys: ["123", "456"],
			limit: 5,
		})

	it("reads one org's client spans of the given keys and databases over the whole window", () => {
		const { sql, tenantScope } = compileUnsafe(spans(), baseParams)
		expect(tenantScope).toBe("single-tenant")
		expect(sql).toContain("traces.OrgId = 'org_1'")
		expect(sql).toContain("traces.Timestamp >= toDateTime('2024-01-01 00:00:00')")
		expect(sql).toContain("traces.Timestamp <= toDateTime('2024-01-02 00:00:00')")
		expect(sql).not.toContain("toStartOfHour")
		expect(sql).toContain("traces.SpanKind IN ('Client', 'Producer')")
		expect(sql).toContain(`${DB_SYSTEM_ATTR_SQL} = 'postgresql'`)
		expect(sql).toContain("'hyperdrive', coalesce(")
		expect(sql).toContain(") IN ('orders', 'o\\'brien')")
		// The key top queries group by, so a listed key finds its spans.
		expect(sql).toContain(`${DB_QUERY_KEY_LAZY_SQL} IN ('123', '456')`)
	})

	it("returns the slowest first", () => {
		expect(compileUnsafe(spans(), baseParams).sql).toContain(
			"ORDER BY durationMs DESC, traceId ASC, spanId ASC\n        LIMIT 5\n",
		)
	})

	it("decodes the span's start to UTC and its duration to milliseconds", () => {
		const rows = Effect.runSync(
			compileUnsafe(spans(), baseParams).decodeRows([
				{
					traceId: "t1",
					spanId: "s1",
					serviceName: "orders-api",
					timestamp: "2024-01-01 10:00:00.123456789",
					durationMs: "812.5",
				},
			]),
		)
		expect(rows[0]).toMatchObject({
			traceId: "t1",
			spanId: "s1",
			serviceName: "orders-api",
			durationMs: 812.5,
		})
		expect(DateTime.formatIso(Arr.getUnsafe(rows, 0).timestamp)).toBe("2024-01-01T10:00:00.123Z")
	})
})
