import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Array as Arr, Order, String as Str, Option } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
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
	servicePlatformIdentity,
	servicePlatformsSQL,
} from "./service-map"
import { serviceMapEdgesRollupSQL } from "./service-map-rollup"

import {
	canonicalDbSystemSql,
	DB_NAMESPACE_ATTR_SQL,
	DB_QUERY_KEY_LAZY_SQL,
	DB_SYSTEM_ATTR_SQL,
} from "@maple/domain/tinybird/db-query-shape-sql"
import { EXTERNAL_TARGET_NAME_SQL } from "@maple/domain/tinybird/external-edge-sql"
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

	it("excludes DB spans from the raw-traces branch with the same coalesce the DB edges select on", () => {
		const { sql } = Effect.runSync(serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams))
		// A span with only the legacy `db.system` is a DB edge, so it must not also be external.
		expect(sql).toContain(
			"coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = ''",
		)
		expect(sql).not.toContain("SpanAttributes['db.system.name'] = ''")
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

describe("serviceDependenciesSQL", () => {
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

	it("filters OrgId on both join sides, so the scope is derived", () => {
		const compiled = compiledRollup()
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(compiled.sql))).toHaveLength(2)
		expect(compiled.tenantScope).toBe("single-tenant")
	})
})

describe("serviceDependenciesForServiceQuery", () => {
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

	it("buckets sub-hour query activity from raw traces (rollup can't serve <1h buckets)", () => {
		const { sql } = Effect.runSync(serviceDbQueryTimeseriesSQL(params)) // bucketSeconds: 300
		expect(sql).toContain(
			"toStartOfInterval(toDateTime(traces.Timestamp), INTERVAL 300 SECOND) AS bucket",
		)
		expect(sql).not.toContain("service_map_db_query_shapes_hourly")
		expect(sql).toContain("GROUP BY bucket")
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
})

describe("servicePlatformsSQL", () => {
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
})
