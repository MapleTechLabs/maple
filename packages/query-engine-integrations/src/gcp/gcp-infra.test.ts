import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { GCP_INFRA_SERVICE_IDS, gcpInfraMetrics } from "@maple/domain/gcp-infra"
import {
	gcpCloudSqlDatabasesSQL,
	gcpCloudSqlTopQueriesSQL,
	gcpInfraMetricsSQL,
	gcpInfraPresenceSQL,
	gcpInfraSparklinesSQL,
	gcpInfraTimeseriesSQL,
} from "./gcp-infra"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}

describe("gcpInfraMetricsSQL", () => {
	it("reads counters and gauges of one service in one grouped query", () => {
		const { sql, tenantScope } = compileUnsafe(gcpInfraMetricsSQL("cloudRun"), params)
		expect(tenantScope).toBe("single-tenant")
		expect(sql).toContain(
			"FROM metrics_sum\n        WHERE metrics_sum.OrgId = 'org_1'\n          AND metrics_sum.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.container.billable_time')",
		)
		expect(sql).toContain("FROM metrics_gauge\n        WHERE metrics_gauge.OrgId = 'org_1'")
		expect(sql).toContain("'gcp.cloud_run.request.duration', 'gcp.cloud_run.container.instance.count'")
		expect(Arr.fromIterable(Str.matchAll(/TimeUnix >= '2026-07-02 00:00:00.000'/g)(sql))).toHaveLength(2)
		expect(Arr.fromIterable(Str.matchAll(/TimeUnix <= '2026-07-03 00:00:00.000'/g)(sql))).toHaveLength(2)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the identity key every row groups by
		expect(sql).toContain(
			"[metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys",
		)
		// The quantile and the metric's own label share one column.
		expect(sql).toContain(
			"arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_code_class'], metrics_gauge.Attributes['gcp.metric.labels.state']], '') AS label",
		)
	})

	it("escapes single quotes in orgId", () => {
		const { sql } = compileUnsafe(gcpInfraMetricsSQL("gke"), { ...params, orgId: OrgId.make("org'evil") })
		expect(sql).toContain("OrgId = 'org\\'evil'")
		expect(sql).not.toContain("OrgId = 'org'evil'")
	})
})

describe("gcpInfraTimeseriesSQL", () => {
	const bucketed = { ...params, bucketSeconds: 300 }

	it("buckets one workload's counters and gauges, bounded by its identity", () => {
		const { sql, tenantScope } = compileUnsafe(
			gcpInfraTimeseriesSQL("cloudRun", ["api", "acme-prod", "europe-west1"]),
			bucketed,
		)
		expect(tenantScope).toBe("single-tenant")
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(`${table}.OrgId = 'org_1'`)
			expect(sql).toContain(`${table}.ServiceName = 'api'`)
			expect(sql).toContain(`${table}.ResourceAttributes['service.name'] = 'api'`)
			expect(sql).toContain(`${table}.ResourceAttributes['cloud.account.id'] = 'acme-prod'`)
			expect(sql).toContain(`${table}.ResourceAttributes['cloud.region'] = 'europe-west1'`)
		}
		expect(sql).toContain(
			"metrics_sum.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.container.billable_time')",
		)
		expect(Arr.fromIterable(Str.matchAll(/TimeUnix >= '2026-07-02 00:00:00.000'/g)(sql))).toHaveLength(2)
		expect(Arr.fromIterable(Str.matchAll(/TimeUnix <= '2026-07-03 00:00:00.000'/g)(sql))).toHaveLength(2)
		expect(sql).toContain("toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket")
		expect(sql).toContain("GROUP BY bucket, metric, label")
		expect(sql).toContain("LIMIT 10000")
	})

	it("escapes single quotes in a key", () => {
		const { sql } = compileUnsafe(
			gcpInfraTimeseriesSQL("pubsub", ["orders' OR 1", "acme-prod"]),
			bucketed,
		)
		expect(sql).toContain("= 'orders\\' OR 1'")
		expect(sql).not.toContain("= 'orders' OR 1'")
	})
})

describe("gcpInfraSparklinesSQL", () => {
	const bucketed = { ...params, bucketSeconds: 3600 }

	it("buckets the volume of every workload of a service, every label value added up", () => {
		const { sql, tenantScope } = compileUnsafe(gcpInfraSparklinesSQL("cloudRun"), bucketed)
		expect(tenantScope).toBe("single-tenant")
		expect(sql).toContain("metrics_sum.OrgId = 'org_1'")
		expect(sql).toContain("metrics_sum.MetricName IN ('gcp.cloud_run.requests')")
		// No gauge is drawn for Cloud Run: that branch reads nothing.
		expect(sql).toContain("metrics_gauge.OrgId = 'org_1'")
		expect(sql).toContain("1 = 0")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the identity key every row groups by
		expect(sql).toContain(
			"[metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys",
		)
		expect(sql).toContain("toStartOfInterval(points.t, INTERVAL 3600 SECOND) AS bucket")
		expect(sql).toContain("GROUP BY keys, bucket, metric")
		expect(sql).not.toContain("label")
		expect(sql).toContain("LIMIT 10000")
	})
})

describe("gcpInfraPresenceSQL", () => {
	it("probes the hourly catalog for the page's metrics, flooring the start to the hour", () => {
		const { sql, tenantScope } = compileUnsafe(gcpInfraPresenceSQL(), params)
		expect(tenantScope).toBe("single-tenant")
		expect(sql).toContain("FROM metric_catalog")
		expect(sql).toContain("metric_catalog.OrgId = 'org_1'")
		for (const service of GCP_INFRA_SERVICE_IDS) {
			expect(sql, service).toContain(`'${gcpInfraMetrics(service)[0]?.name}'`)
		}
		expect(sql).toContain(
			"Hour >= toStartOfInterval(toDateTime('2026-07-02 00:00:00'), INTERVAL 3600 SECOND)",
		)
		expect(sql).toContain("Hour <= '2026-07-03 00:00:00'")
		expect(sql).toContain("GROUP BY metric")
	})
})

const INSTANCE = ["acme-prod:orders-db", "acme-prod", "us-central1"]

describe("gcpCloudSqlTopQueriesSQL", () => {
	it("reads one instance's statements, a row per poll first, then per statement", () => {
		const { sql, tenantScope } = compileUnsafe(gcpCloudSqlTopQueriesSQL(INSTANCE), params)
		expect(tenantScope).toBe("single-tenant")
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect(sql).toContain(`${table}.OrgId = 'org_1'`)
			expect(sql).toContain(`${table}.ServiceName = 'gcp/cloudsql_database'`)
			expect(sql).toContain(
				`${table}.ResourceAttributes['gcp.resource.labels.database_id'] = 'acme-prod:orders-db'`,
			)
		}
		expect(sql).toContain("metrics_gauge.MetricName IN ('gcp.cloud_sql.query.statement.duration')")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the attribute the statement text is read from
		expect(sql).toContain("metrics_sum.Attributes['db.query.text'] AS statement")
		expect(sql).toContain("GROUP BY hash, t) AS polls")
		expect(sql).toContain("GROUP BY queryHash")
		expect(sql).toContain("ORDER BY executionSeconds DESC, queryHash ASC")
		expect(sql).toContain("LIMIT 25")
	})

	it("escapes single quotes in an instance", () => {
		const { sql } = compileUnsafe(gcpCloudSqlTopQueriesSQL(["x' OR 1"]), params)
		expect(sql).toContain("= 'x\\' OR 1'")
		expect(sql).not.toContain("= 'x' OR 1'")
	})
})

describe("gcpCloudSqlDatabasesSQL", () => {
	it("lists the databases of one instance's PostgreSQL connections", () => {
		const { sql, tenantScope } = compileUnsafe(gcpCloudSqlDatabasesSQL(INSTANCE), params)
		expect(tenantScope).toBe("single-tenant")
		expect(sql).toContain("metrics_gauge.OrgId = 'org_1'")
		expect(sql).toContain("metrics_gauge.MetricName = 'gcp.cloud_sql.postgresql.connection.count'")
		expect(sql).toContain(
			"metrics_gauge.ResourceAttributes['gcp.resource.labels.database_id'] = 'acme-prod:orders-db'",
		)
		expect(sql).toContain("metrics_gauge.Attributes['gcp.metric.labels.database'] != ''")
		expect(sql).toContain("GROUP BY database")
	})
})
