import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { GCP_INFRA_SERVICE_IDS, gcpInfraMetrics } from "@maple/domain/gcp-infra"
import {
	gcpCloudSqlDatabasesRawSQL,
	gcpCloudSqlTopQueriesSQL,
	gcpInfraMetricsSQL,
	gcpInfraPresenceSQL,
	gcpInfraSparklinesSQL,
	gcpInfraTimeseriesSQL,
	gcpMetricsTierFor,
} from "./gcp-infra"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}

it("gcpInfraMetricsSQL", () => {
	{
		// reads counters and gauges of one service in one grouped query
		const { sql, tenantScope } = compileUnsafe(gcpInfraMetricsSQL("cloudRun", "raw"), params)
		expect.soft(tenantScope).toBe("single-tenant")
		expect
			.soft(sql)
			.toContain(
				"FROM metrics_sum\n        WHERE metrics_sum.OrgId = 'org_1'\n          AND metrics_sum.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.container.billable_time')",
			)
		expect.soft(sql).toContain("FROM metrics_gauge\n        WHERE metrics_gauge.OrgId = 'org_1'")
		expect
			.soft(sql)
			.toContain("'gcp.cloud_run.request.duration', 'gcp.cloud_run.container.instance.count'")
		expect
			.soft(Arr.fromIterable(Str.matchAll(/TimeUnix >= toDateTime\('2026-07-02 00:00:00'\)/g)(sql)))
			.toHaveLength(2)
		expect
			.soft(Arr.fromIterable(Str.matchAll(/TimeUnix <= '2026-07-03 00:00:00.000'/g)(sql)))
			.toHaveLength(2)
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the identity key every row groups by
		expect
			.soft(sql)
			.toContain(
				"[metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys",
			)
		// The quantile and the metric's own label share one column.
		expect
			.soft(sql)
			.toContain(
				"arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_code_class'], metrics_gauge.Attributes['gcp.metric.labels.state']], '') AS label",
			)
	}
	{
		// escapes single quotes in orgId
		const { sql } = compileUnsafe(gcpInfraMetricsSQL("gke", "raw"), {
			...params,
			orgId: OrgId.make("org'evil"),
		})
		expect.soft(sql).toContain("OrgId = 'org\\'evil'")
		expect.soft(sql).not.toContain("OrgId = 'org'evil'")
	}
})

describe("gcpInfraTimeseriesSQL", () => {
	const bucketed = { ...params, bucketSeconds: 300 }

	it("buckets one workload's counters and gauges, bounded by its identity and escapes single quotes in a key", () => {
		{
			const { sql, tenantScope } = compileUnsafe(
				gcpInfraTimeseriesSQL("cloudRun", ["api", "acme-prod", "europe-west1"], "raw"),
				bucketed,
			)
			expect.soft(tenantScope).toBe("single-tenant")
			for (const table of ["metrics_sum", "metrics_gauge"]) {
				expect.soft(sql).toContain(`${table}.OrgId = 'org_1'`)
				expect.soft(sql).toContain(`${table}.ServiceName = 'api'`)
				expect.soft(sql).toContain(`${table}.ResourceAttributes['service.name'] = 'api'`)
				expect.soft(sql).toContain(`${table}.ResourceAttributes['cloud.account.id'] = 'acme-prod'`)
				expect.soft(sql).toContain(`${table}.ResourceAttributes['cloud.region'] = 'europe-west1'`)
			}
			expect
				.soft(sql)
				.toContain(
					"metrics_sum.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.container.billable_time')",
				)
			expect
				.soft(Arr.fromIterable(Str.matchAll(/TimeUnix >= toDateTime\('2026-07-02 00:00:00'\)/g)(sql)))
				.toHaveLength(2)
			expect
				.soft(Arr.fromIterable(Str.matchAll(/TimeUnix <= '2026-07-03 00:00:00.000'/g)(sql)))
				.toHaveLength(2)
			expect
				.soft(sql)
				.toContain("toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND) AS bucket")
			expect.soft(sql).toContain("GROUP BY bucket, metric, label")
			expect.soft(sql).toContain("LIMIT 10000")
		}

		{
			const { sql } = compileUnsafe(
				gcpInfraTimeseriesSQL("pubsub", ["orders' OR 1", "acme-prod"], "raw"),
				bucketed,
			)
			expect.soft(sql).toContain("= 'orders\\' OR 1'")
			expect.soft(sql).not.toContain("= 'orders' OR 1'")
		}
	})
})

describe("gcpInfraSparklinesSQL", () => {
	const bucketed = { ...params, bucketSeconds: 3600 }

	it("buckets the volume of every workload of a service, every label value added up", () => {
		const { sql, tenantScope } = compileUnsafe(gcpInfraSparklinesSQL("cloudRun", "raw"), bucketed)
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
		expect(sql).toContain("toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 3600 SECOND) AS bucket")
		expect(sql).toContain("GROUP BY keys, bucket, metric")
		expect(sql).toContain("'' AS label")
		expect(sql).toContain("LIMIT 10000")
	})
})

it("reads the hourly rollup only for whole-hour buckets", () => {
	expect.soft(gcpMetricsTierFor(3600)).toBe("hourly")
	expect.soft(gcpMetricsTierFor(25_200)).toBe("hourly")
	expect.soft(gcpMetricsTierFor(300)).toBe("raw")
	expect.soft(gcpMetricsTierFor(6300)).toBe("raw")
	const { sql } = compileUnsafe(gcpInfraMetricsSQL("gke", "hourly"), params)
	expect.soft(sql).toContain("FROM gcp_metrics_hourly")
	expect.soft(sql).toContain("gcp_metrics_hourly.OrgId = 'org_1'")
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

it("gcpCloudSqlTopQueriesSQL", () => {
	{
		// reads one instance's statements, a row per poll first, then per statement
		const { sql, tenantScope } = compileUnsafe(gcpCloudSqlTopQueriesSQL(INSTANCE), params)
		expect.soft(tenantScope).toBe("single-tenant")
		for (const table of ["metrics_sum", "metrics_gauge"]) {
			expect.soft(sql).toContain(`${table}.OrgId = 'org_1'`)
			expect.soft(sql).toContain(`${table}.ServiceName = 'gcp/cloudsql_database'`)
			expect
				.soft(sql)
				.toContain(
					`${table}.ResourceAttributes['gcp.resource.labels.database_id'] = 'acme-prod:orders-db'`,
				)
		}
		expect.soft(sql).toContain("metrics_gauge.MetricName IN ('gcp.cloud_sql.query.statement.duration')")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- the attribute the statement text is read from
		expect.soft(sql).toContain("metrics_sum.Attributes['db.query.text'] AS statement")
		expect.soft(sql).toContain("GROUP BY hash, t) AS polls")
		expect.soft(sql).toContain("GROUP BY queryHash")
		expect.soft(sql).toContain("ORDER BY executionSeconds DESC, queryHash ASC")
		expect.soft(sql).toContain("LIMIT 25")
	}
	{
		// escapes single quotes in an instance
		const { sql } = compileUnsafe(gcpCloudSqlTopQueriesSQL(["x' OR 1"]), params)
		expect.soft(sql).toContain("= 'x\\' OR 1'")
		expect.soft(sql).not.toContain("= 'x' OR 1'")
	}
})

describe("gcpCloudSqlDatabasesSQL", () => {
	it("lists the databases of one instance's PostgreSQL connections", () => {
		const { sql, tenantScope } = compileUnsafe(gcpCloudSqlDatabasesRawSQL(INSTANCE), params)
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
