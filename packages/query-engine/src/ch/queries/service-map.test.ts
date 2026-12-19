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
		{
			const compiled = Effect.runSync(
				serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams),
			)
			// The outer query carries no OrgId predicate of its own — both branches do.
			// The `NOT IN (…)` subquery is scoped too, but a subquery never confines
			// its outer scan, so it must not be what makes this pass.
			expect.soft(compiled.tenantScope).toBe("single-tenant")
		}
		{
			// excludes DB spans from the raw-traces branch with the same coalesce the DB edges select on
			const { sql } = Effect.runSync(
				serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams),
			)
			// A span with only the legacy `db.system` is a DB edge, so it must not also be external.
			expect
				.soft(sql)
				.toContain(
					"coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = ''",
				)
			expect.soft(sql).not.toContain("SpanAttributes['db.system.name'] = ''")
		}
		{
			// names an http target in host order, with peer.service last
			const keys = [
				"server.address",
				"net.peer.name",
				"http.host",
				"url.full",
				"http.url",
				"url.authority",
				"peer.service",
			]
			const hostChain = Str.slice(
				Option.getOrThrow(Str.lastIndexOf("multiIf(")(EXTERNAL_TARGET_NAME_SQL)),
			)(EXTERNAL_TARGET_NAME_SQL)
			const positions = Arr.map(keys, (key) => Option.getOrThrow(Str.indexOf(`['${key}']`)(hostChain)))
			expect.soft(positions).toEqual(Arr.sort(positions, Order.Number))
		}
		{
			// drops an http target named like a service this one has a traced edge to
			const { sql } = Effect.runSync(
				serviceExternalEdgesSQL({ serviceName: "artifacts-api" }, baseParams),
			)
			expect
				.soft(sql)
				.toMatch(
					/edges\.targetName IN \(SELECT\s+service_map_edges_hourly\.TargetService AS TargetService\s+FROM service_map_edges_hourly/,
				)
			expect.soft(sql).toContain("service_map_edges_hourly.SourceService = 'artifacts-api'")
		}
		{
			// escapes single quotes in serviceName / orgId to prevent SQL injection
			const { sql } = Effect.runSync(
				serviceExternalEdgesSQL(
					{ serviceName: "weird'service" },
					{ ...baseParams, orgId: OrgId.make("org'attack") },
				),
			)
			expect.soft(sql).toContain("ServiceName = 'weird\\'service'")
			expect.soft(sql).toContain("OrgId = 'org\\'attack'")
		}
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
		{
			const { sql } = Effect.runSync(serviceDbEdgesSQL({}, baseParams))
			// hourly branch reads the rollup's stored dimension, re-collapsing pre-migration hex…
			expect.soft(sql).toContain(SEALED_DB_EDGES)
			// …the raw branch derives the SAME identity via the shared write-side fragment
			expect.soft(sql).toContain(RAW_NAMESPACE)
			// …and every GROUP BY carries it so distinct databases stay distinct rows
			const matches = Arr.fromIterable(
				Str.matchAll(/GROUP BY sourceService, dbSystem, dbNamespace/g)(sql),
			)
			expect.soft(matches.length).toBe(4)
		}
		{
			// bounds the minute-tier coverage lookup to the day before the window, not the org's 30 days
			const { sql } = Effect.runSync(serviceDbEdgesSQL({}, baseParams))
			const afterLookup = Str.split("FirstInsertedAt AS insertedAt")(sql)[1] ?? ""
			const lookup = Str.split("GROUP BY")(afterLookup)[0]
			expect.soft(lookup).toContain("Minute >= toStartOfMinute(")
			expect.soft(lookup).toContain("- INTERVAL 1 DAY")
		}
		{
			// without the minute tier (no migration 0049), reads the partial hours from raw traces only
			const { sql } = Effect.runSync(serviceDbEdgesSQL({ minuteTier: false }, baseParams))
			expect.soft(sql).not.toContain("service_map_db_edges_minutely")
			expect.soft(sql).toContain("FROM service_map_db_edges_hourly")
			expect.soft(sql).toContain("FROM traces")
		}
		{
			// escapes single quotes in serviceName to prevent SQL injection
			const { sql } = compileUnsafe(
				serviceDbEdgesForServiceQuery({ serviceName: "weird'service" }),
				baseParams,
			)
			expect.soft(sql).toContain("ServiceName = 'weird\\'service'")
		}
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
		{
			const { sql } = Effect.runSync(serviceDbQuerySummarySQL(params))
			// sealed rollup branch — complete hours only
			expect.soft(sql).toContain("FROM service_map_db_query_shapes_hourly")
			// Canonical on read: a row sealed as `postgres` is the same database.
			expect.soft(sql).toContain(`${canonicalDbSystemSql("DbSystem")} = 'postgresql'`)
			expect.soft(sql).toContain("DeploymentEnv = 'production'")
			// `baseParams` is hour-aligned, so the first whole hour IS the start hour.
			expect.soft(sql).toContain("Hour >= if(toDateTime('2024-01-01 00:00:00') = ")
			expect.soft(sql).toContain("Hour < toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
			// raw branch — the two partial hours, bounded by the requested window
			expect.soft(sql).toContain("FROM traces")
			expect.soft(sql).toContain("Timestamp >= toDateTime('2024-01-01 00:00:00')")
			expect.soft(sql).toContain("Timestamp <= toDateTime('2024-01-02 00:00:00')")
			expect.soft(sql).toContain("OR Timestamp >= toStartOfHour(toDateTime('2024-01-02 00:00:00'))")
			expect.soft(sql).toContain("OrgId = 'org_1'")
			expect.soft(sql).toContain("ServiceName = 'artifacts-api'")
			expect
				.soft(sql)
				.toContain(
					"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) = 'production'",
				)
			expect.soft(sql).toContain(`${DB_SYSTEM_ATTR_SQL} = 'postgresql'`)
		}
		{
			// buckets sub-hour query activity from raw traces (rollup can't serve <1h buckets)
			const { sql } = Effect.runSync(serviceDbQueryTimeseriesSQL(params)) // bucketSeconds: 300
			expect
				.soft(sql)
				.toContain("toStartOfInterval(toDateTime(traces.Timestamp), INTERVAL 300 SECOND) AS bucket")
			expect.soft(sql).not.toContain("service_map_db_query_shapes_hourly")
			expect.soft(sql).toContain("GROUP BY bucket")
		}
		{
			// clamps untrusted bucket and limit values
			const timeseries = Effect.runSync(
				serviceDbQueryTimeseriesSQL({ ...params, bucketSeconds: 1 }),
			).sql
			const topQueries = Effect.runSync(serviceDbTopQueriesSQL({ ...params, topN: 500 })).sql
			expect.soft(timeseries).toContain("INTERVAL 60 SECOND")
			expect.soft(topQueries).toContain("LIMIT 50")
		}
		{
			// scopes to one database identity when dbNamespace is set (rollup + raw branches)
			const { sql } = Effect.runSync(serviceDbQuerySummarySQL({ ...params, dbNamespace: "orders" }))
			// sealed rollup branch filters the stored dimension (re-collapsed)…
			expect.soft(sql).toContain(`${SEALED_DB_QUERIES} = 'orders'`)
			// …the raw branch filters via the shared identity fragment
			expect.soft(sql).toContain(`${RAW_NAMESPACE} = 'orders'`)
		}
		{
			// treats dbNamespace='' as the legacy/unknown node and undefined as unscoped
			const scoped = Effect.runSync(serviceDbQuerySummarySQL({ ...params, dbNamespace: "" })).sql
			expect.soft(scoped).toContain(`${SEALED_DB_QUERIES} = ''`)
			const unscoped = Effect.runSync(serviceDbQuerySummarySQL(params)).sql
			expect.soft(unscoped).not.toContain(`${SEALED_DB_QUERIES} = `)
		}
		{
			// scopes hour-aligned timeseries and top-queries to dbNamespace on both branches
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
			const topQueries = Effect.runSync(
				serviceDbTopQueriesSQL({ ...params, dbNamespace: "orders" }),
			).sql
			for (const sql of [timeseries, topQueries]) {
				expect.soft(sql).toContain(`${SEALED_DB_QUERIES} = 'orders'`) // sealed rollup branch
				expect.soft(sql).toContain(namespaceCoalesce) // raw in-progress-hour branch
			}
		}
	})

	it("scopes sub-hour timeseries to dbNamespace via the raw identity fragment", () => {
		{
			// The <1h path reads raw traces only (rollup can't serve sub-hour buckets),
			// so it filters on the coalesced identity, not the stored DbNamespace column.
			const { sql } = Effect.runSync(
				serviceDbQueryTimeseriesSQL({ ...params, dbNamespace: "orders", bucketSeconds: 300 }),
			)
			expect.soft(sql).not.toContain("service_map_db_query_shapes_hourly")
			expect.soft(sql).toContain(`${RAW_NAMESPACE} = 'orders'`)
		}
		{
			// escapes raw params in summary SQL
			const { sql } = Effect.runSync(
				serviceDbQuerySummarySQL({
					...baseParams,
					dbSystem: "post'gres",
					sourceService: "svc'one",
					deploymentEnv: "prod'west",
				}),
			)
			expect.soft(sql).toContain("= 'post\\'gres'")
			expect.soft(sql).toContain("ServiceName = 'svc\\'one'")
			expect
				.soft(sql)
				.toContain(
					"coalesce(nullIf(traces.ResourceAttributes['deployment.environment.name'], ''), traces.ResourceAttributes['deployment.environment']) = 'prod\\'west'",
				)
		}
	})
})

it.effect("servicePlatformsSQL", () =>
	Effect.gen(function* () {
		{
			// reads platforms without identity columns on a cluster before migration 0074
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
		}
		{
			// fails decoding when a platform string column is missing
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
		}
	}),
)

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
