import { describe, expect, it } from "vitest"
import {
	BASE_METRICS_BY_KIND,
	apiMetricRows,
	apiMetricsFor,
	clusterMetricRows,
	parseCpuCores,
	type ApiMetricBranch,
	type ApiMetricSeries,
} from "./api-metrics"
import { Array as Arr } from "effect"

const postgres: ApiMetricBranch = {
	organization: "acme",
	database: "ledger",
	kind: "postgresql",
	branch: "main",
	branchId: "br_1",
	serviceName: "PlanetScale (acme)",
}

const T0 = 1_792_797_840
const window = { fromSeconds: T0, untilSeconds: T0 + 60 }

const valuesOf = (rows: ReturnType<typeof apiMetricRows>, name: string) =>
	Arr.map(
		Arr.filter(rows, (row) => row.metric_name === name),
		(row) => row.value,
	)

describe("apiMetricRows", () => {
	it("lands Postgres branch metrics under the names the infra queries read", () => {
		const response: ApiMetricSeries = {
			series: [
				{ metric: "planetscale_pods_cpu_util_percentages", label: "CPU usage", points: [[T0, 5.1]] },
				{
					metric: "planetscale_pgbouncer_current_connections",
					label: "Connections",
					points: [[T0, 7]],
				},
				{ metric: "planetscale_replica_lag_seconds", label: "replica-a", points: [[T0, 0.4]] },
				{ metric: "planetscale_replica_lag_seconds", label: "replica-b", points: [[T0, 1.2]] },
			],
		}
		const rows = apiMetricRows(postgres, response, window)

		expect(valuesOf(rows, "planetscale_pods_cpu_util_percentages")).toEqual([5.1])
		expect(valuesOf(rows, "planetscale_api_connections")).toEqual([7])
		const lag = Arr.filter(rows, (row) => row.metric_name === "planetscale_postgres_replica_lag_seconds")
		expect(Arr.map(lag, (row) => [row.metric_attributes.planetscale_series, row.value])).toEqual([
			["replica-a", 0.4],
			["replica-b", 1.2],
		])
		expect(rows[0]?.metric_attributes).toMatchObject({
			planetscale_database_name: "ledger",
			planetscale_branch_name: "main",
			planetscale_database_branch_id: "br_1",
			planetscale_organization_name: "acme",
		})
		expect(rows[0]?.service_name).toBe("PlanetScale (acme)")
	})

	it("derives volume capacity and free space from used bytes and used percent", () => {
		// A real branch: 2507161600 bytes used at 23.3497...% of a 10 GiB volume.
		const rows = apiMetricRows(
			postgres,
			{
				series: [
					{
						metric: "planetscale_storage_usage_bytes",
						label: "Storage",
						points: [[T0, 2_507_161_600]],
					},
					{
						metric: "planetscale_volume_usage_percentages",
						label: "Disk usage",
						points: [[T0, 23.349761962890625]],
					},
				],
			},
			window,
		)

		expect(valuesOf(rows, "planetscale_volume_capacity_bytes")).toEqual([10_737_418_240])
		expect(valuesOf(rows, "planetscale_volume_available_bytes")).toEqual([10_737_418_240 - 2_507_161_600])
		expect(valuesOf(rows, "planetscale_storage_usage_bytes")).toEqual([])
	})

	it("keeps only points inside the window that carry a value", () => {
		const rows = apiMetricRows(
			{ ...postgres, kind: "mysql" },
			{
				series: [
					{
						metric: "connections",
						label: "Connections",
						points: [
							[T0 - 60, 1],
							[T0, 2],
							[T0 + 60, null],
							[T0 + 120, 4],
						],
					},
				],
			},
			window,
		)

		expect(valuesOf(rows, "planetscale_api_connections")).toEqual([2])
	})

	it("lands the dashboard's workload series under planetscale_api_* names on both products", () => {
		const response: ApiMetricSeries = {
			series: [
				{ metric: "queries", label: "Queries", points: [[T0, 42]] },
				{ metric: "rows_read", label: "Rows read", points: [[T0, 9000]] },
				{ metric: "latency_p99", label: "p99", points: [[T0, 18.2]] },
			],
		}
		for (const kind of ["postgresql", "mysql"]) {
			const rows = apiMetricRows({ ...postgres, kind }, response, window)
			expect(valuesOf(rows, "planetscale_api_queries")).toEqual([42])
			expect(valuesOf(rows, "planetscale_api_rows_read")).toEqual([9000])
			expect(valuesOf(rows, "planetscale_api_latency_p99_ms")).toEqual([18.2])
			expect(valuesOf(rows, "queries")).toEqual([])
		}
	})
})

describe("clusterMetricRows", () => {
	it("emits the SKU's vCPU and RAM with the cluster name as an attribute", () => {
		const rows = clusterMetricRows(postgres, window, { name: "PS-40", cpuCores: 0.5, ramBytes: 4e9 })
		expect(Arr.map(rows, (row) => row.metric_name)).toEqual([
			"planetscale_cluster_cpu_cores",
			"planetscale_cluster_ram_bytes",
		])
		expect(rows[0]?.value).toBe(0.5)
		expect(rows[0]?.metric_attributes["planetscale_cluster_name"]).toBe("PS-40")
		expect(rows[1]?.value).toBe(4e9)
		expect(rows[1]?.metric_unit).toBe("By")
	})

	it("covers every minute of a backfill window", () => {
		const rows = clusterMetricRows(
			postgres,
			{ fromSeconds: T0, untilSeconds: T0 + 180 },
			{
				name: "PS-40",
				cpuCores: 0.5,
				ramBytes: 4e9,
			},
		)
		expect(Arr.filter(rows, (row) => row.metric_name === "planetscale_cluster_cpu_cores")).toHaveLength(3)
	})

	it("reads nothing without a SKU or with an unusable one", () => {
		expect(clusterMetricRows(postgres, window, null)).toEqual([])
		expect(clusterMetricRows(postgres, window, { name: "?", cpuCores: null, ramBytes: null })).toEqual([])
	})
})

describe("parseCpuCores", () => {
	it("reads fractions and whole numbers, junk as null", () => {
		expect(parseCpuCores("1/8")).toBe(0.125)
		expect(parseCpuCores("1/2")).toBe(0.5)
		expect(parseCpuCores("2")).toBe(2)
		expect(parseCpuCores("")).toBe(null)
		expect(parseCpuCores("fast")).toBe(null)
		expect(parseCpuCores("0")).toBe(null)
	})
})

describe("BASE_METRICS_BY_KIND", () => {
	it("is the fallback the poll retries with: a strict subset of the full list", () => {
		for (const kind of ["postgresql", "mysql"] as const) {
			const full = apiMetricsFor(kind)
			for (const name of BASE_METRICS_BY_KIND[kind]) {
				expect(full).toContain(name)
			}
			expect(BASE_METRICS_BY_KIND[kind].length).toBeLessThan(full.length)
		}
		// The expansion names PlanetScale serves only for Postgres never reach a Vitess poll.
		expect(apiMetricsFor("mysql")).not.toContain("planetscale_pods_iops_total")
	})
})
