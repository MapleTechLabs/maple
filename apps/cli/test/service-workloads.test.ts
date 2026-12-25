// A service's CPU and memory against their limits, on the real ClickHouse engine (chDB): a workload
// with no pod metrics or no limit has no figure, which is not the same as using 0%.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CH } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { OrgId } from "@maple/domain"
import { Array as Arr, Effect, Schema } from "effect"
import { describeWithChdb, recentChdbDay } from "./libchdb-test-support"

const ORG = OrgId.make("org_service_workloads")
const { day, startTime, endTime } = recentChdbDay()

/** Deployment, pod metric, value. `no-metrics` sends none, `no-limit` has no limit to measure against. */
const GAUGES: ReadonlyArray<readonly [string, string, number]> = [
	["limited", "k8s.pod.cpu.usage", 1],
	["limited", "k8s.pod.cpu_limit_utilization", 0.25],
	["limited", "k8s.pod.memory_limit_utilization", 0.5],
	["no-limit", "k8s.pod.cpu.usage", 1],
]

const decodeRows = decodeJsonEachRow(
	Schema.Struct({
		serviceName: Schema.String,
		podCount: CH.CHNumber,
		avgCpuLimitUtilization: Schema.NullOr(CH.CHNumber),
		avgMemoryLimitUtilization: Schema.NullOr(CH.CHNumber),
	}),
)

describeWithChdb("service workloads on chDB", () => {
	let root: string
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-service-workloads-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO service_platforms_hourly (OrgId, Hour, ServiceName, K8sDeploymentName, K8sNamespaceName, SpanCount) VALUES ${Arr.join(
				Arr.map(
					["limited", "no-limit", "no-metrics"],
					(name) => `('${ORG}', '${day} 10:00:00', '${name}', '${name}', 'default', 1)`,
				),
				", ",
			)}`,
		)
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, MetricName, TimeUnix, Value, ResourceAttributes) VALUES ${Arr.join(
				Arr.map(
					GAUGES,
					([name, metric, value]) =>
						`('${ORG}', '${metric}', '${day} 10:00:00', ${value}, map('k8s.deployment.name', '${name}', 'k8s.namespace.name', 'default', 'k8s.pod.uid', '${name}-pod'))`,
				),
				", ",
			)}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	test("gives no utilization where nothing measured it", () => {
		const { sql } = Effect.runSync(
			CH.serviceWorkloadsSQL(
				{ services: ["limited", "no-limit", "no-metrics"] },
				{ orgId: ORG, startTime, endTime },
			),
		)
		expect(decodeRows(db.query(normalizeSqlForClickHouseClient(sql)))).toEqual([
			{
				serviceName: "limited",
				podCount: 1,
				avgCpuLimitUtilization: 0.25,
				avgMemoryLimitUtilization: 0.5,
			},
			{
				serviceName: "no-limit",
				podCount: 1,
				avgCpuLimitUtilization: null,
				avgMemoryLimitUtilization: null,
			},
			{
				serviceName: "no-metrics",
				podCount: 0,
				avgCpuLimitUtilization: null,
				avgMemoryLimitUtilization: null,
			},
		])
	})
})
