import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Array as Arr } from "effect"
import { serviceRuntimeResources, type ServiceRuntimesOutput, serviceWorkloadsSQL } from "./service-infra"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

describe("serviceWorkloadsSQL", () => {
	it.effect("fails decoding unknown workload kinds", () =>
		Effect.gen(function* () {
			const compiled = yield* serviceWorkloadsSQL({ services: ["checkout-api"] }, baseParams)

			const exit = yield* Effect.exit(
				compiled.decodeRows([
					{
						serviceName: "checkout-api",
						workloadKind: "cronjob",
						workloadName: "checkout-api",
						namespace: "default",
						clusterName: "prod",
						podCount: 4,
						avgCpuLimitUtilization: 0.42,
						avgMemoryLimitUtilization: 0.5,
					},
				]),
			)

			expect(Exit.isFailure(exit)).toBe(true)
		}),
	)

	it("reads the workload of one environment when asked", () => {
		const sqlOf = (environment?: string) =>
			Effect.runSync(serviceWorkloadsSQL({ services: ["checkout-api"], environment }, baseParams)).sql
		expect(sqlOf("staging")).toContain("DeploymentEnv = 'staging'")
		expect(sqlOf()).not.toContain("DeploymentEnv")
	})

	it("does not join workloads on clusterName and probes pods via cpu.usage", () => {
		const { sql } = Effect.runSync(serviceWorkloadsSQL({ services: ["checkout-api"] }, baseParams))

		// Regression: spans never carry k8s.cluster.name, so joining on it dropped
		// every row and pod counts always read 0. The identity side must not
		// project a cluster column and the JOIN must not key on it.
		expect(sql).not.toContain("swm.clusterName")
		expect(sql).not.toContain("K8sCluster")

		// cluster is sourced from the metrics side for display only.

		// pods are counted via the always-emitted usage metric, not only the
		// limit-utilization gauges (which require limits to be set).
		expect(sql).toContain("'k8s.pod.cpu.usage'")
	})
})

describe("serviceRuntimeResources", () => {
	const row = (overrides: Partial<ServiceRuntimesOutput>): ServiceRuntimesOutput => ({
		metricServiceName: "fleet-api",
		metricName: "gcp.cloud_run.container.instance.count",
		account: "",
		region: "",
		cluster: "",
		railwayServiceId: "",
		railwayEnvironmentId: "",
		railwayEnvironmentName: "",
		vercelProjectId: "",
		...overrides,
	})

	it("answers a Worker's series for its script name, never for a service named with the prefix", () => {
		const worker = row({
			metricServiceName: "cloudflare-worker/edge",
			metricName: "cloudflare.worker.cpu_time",
		})
		expect(Arr.map(serviceRuntimeResources([worker], ["edge"]), (r) => [r.serviceName, r.kind])).toEqual([
			["edge", "cloudflareWorker"],
		])
		expect(serviceRuntimeResources([worker], ["cloudflare-worker/edge"])).toEqual([])
	})
})
