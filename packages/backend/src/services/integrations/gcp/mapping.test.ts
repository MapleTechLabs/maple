import { describe, expect, it } from "vitest"

import { GCP_METRIC_GROUPS, type GcpMetric, type GcpMetricGroup } from "@maple/domain/gcp-metrics"
import type { GcpTimeSeries } from "./api"
import { distributionQuantile, GCP_SCOPE_NAME, gcpResourceAttributes, mapGcpTimeSeries } from "./mapping"
import { DateTime, Array as Arr, Option } from "effect"

const startMs = Date.UTC(2026, 9, 8, 12, 0, 0)
const endMs = startMs + 5 * 60_000
const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(startMs + minutes * 60_000))

const find = (type: string): { readonly group: GcpMetricGroup; readonly metric: GcpMetric } => {
	for (const group of GCP_METRIC_GROUPS) {
		const metric = Arr.findFirst(group.metrics, (candidate) => candidate.type === type)
		if (Option.isSome(metric)) return { group, metric: metric.value }
	}
	throw new Error(`${type} is not a curated metric`)
}

const map = (type: string, series: ReadonlyArray<GcpTimeSeries>) =>
	mapGcpTimeSeries({ ...find(type), startMs, endMs }, series)

const cloudRun = {
	labels: { project_id: "acme-prod", service_name: "checkout", location: "europe-west4" },
}

describe("mapGcpTimeSeries", () => {
	it("stores a counter as one delta sum per minute, with only the allowlisted labels", () => {
		const { sumRows, gaugeRows } = map("run.googleapis.com/request_count", [
			{
				metric: { labels: { response_code_class: "5xx", response_code: "503" } },
				resource: cloudRun,
				points: [
					{ interval: { endTime: at(2) }, value: { int64Value: "7" } },
					{ interval: { endTime: at(1) }, value: { int64Value: "0" } },
				],
			},
		])
		expect(gaugeRows).toEqual([])
		// The idle minute is not stored.
		expect(sumRows).toHaveLength(1)
		expect(sumRows[0]).toMatchObject({
			metric_name: "gcp.cloud_run.requests",
			metric_unit: "{request}",
			metric_attributes: { "gcp.metric.labels.response_code_class": "5xx" },
			service_name: "checkout",
			scope_name: GCP_SCOPE_NAME,
			value: 7,
			aggregation_temporality: 1,
			is_monotonic: true,
			start_timestamp: "2026-10-08 12:01:00.000",
			timestamp: "2026-10-08 12:02:00.000",
		})
	})
})

describe("distributionQuantile", () => {
	it("reads exponential and explicit buckets, closing the open-ended ones at their bound", () => {
		// Bucket i covers [scale * growth^(i-1), scale * growth^i): 1-2, 2-4, 4-8.
		const exponential = {
			bucketOptions: { exponentialBuckets: { numFiniteBuckets: 3, growthFactor: 2, scale: 1 } },
			bucketCounts: ["0", "0", "10", "0", "10"],
		}
		expect(distributionQuantile(exponential, 0.25)).toBe(3)
		// The upper half sits in the overflow bucket, which starts at 8.
		expect(distributionQuantile(exponential, 0.99)).toBe(8)

		const explicit = {
			bucketOptions: { explicitBuckets: { bounds: [10, 20] } },
			bucketCounts: ["4", "4"],
		}
		// Underflow bucket: everything below 10.
		expect(distributionQuantile(explicit, 0.5)).toBe(10)
		expect(distributionQuantile(explicit, 0.75)).toBe(15)
		expect(distributionQuantile({}, 0.5)).toBeUndefined()
	})

	it("reads the underflow bucket from zero, as Cloud Monitoring does", () => {
		// A real `run.googleapis.com/request_latencies` point: 25 requests of about 3 ms, all below
		// the first bound of 10 ms. Google's REDUCE_PERCENTILE_50/95/99 answered 5, 9.5 and 9.9.
		const fast = {
			bucketOptions: { exponentialBuckets: { numFiniteBuckets: 135, growthFactor: 1.1, scale: 10 } },
			bucketCounts: ["25"],
		}
		expect(distributionQuantile(fast, 0.5)).toBe(5)
		expect(distributionQuantile(fast, 0.95)).toBe(9.5)
		expect(distributionQuantile(fast, 0.99)).toBeCloseTo(9.9, 10)
	})
})

describe("gcpResourceAttributes", () => {
	it("names compute workloads after the workload, as the log receiver does", () => {
		// The project comes from the series, so a folder or organization scope attributes each one.
		expect(gcpResourceAttributes("cloud_run_revision", cloudRun.labels, {})).toEqual({
			"cloud.provider": "gcp",
			"cloud.account.id": "acme-prod",
			"cloud.platform": "gcp_cloud_run",
			"cloud.region": "europe-west4",
			"gcp.resource.type": "cloud_run_revision",
			"faas.name": "checkout",
			"service.name": "checkout",
			"gcp.resource.labels.project_id": "acme-prod",
			"gcp.resource.labels.service_name": "checkout",
			"gcp.resource.labels.location": "europe-west4",
		})

		const container = gcpResourceAttributes(
			"k8s_container",
			{
				cluster_name: "prod",
				location: "us-central1-a",
				namespace_name: "payments",
				container_name: "api",
			},
			{},
		)
		expect(container).toMatchObject({
			"service.name": "api",
			"cloud.platform": "gcp_kubernetes_engine",
			"cloud.region": "us-central1",
			"cloud.availability_zone": "us-central1-a",
			"k8s.cluster.name": "prod",
			"k8s.namespace.name": "payments",
			"k8s.container.name": "api",
		})

		// The instance name is a metric label on Compute Engine metrics.
		const instance = gcpResourceAttributes(
			"gce_instance",
			{ instance_id: "8123456789", zone: "europe-west1-b" },
			{ instance_name: "web-1" },
		)
		expect(instance).toMatchObject({
			"service.name": "web-1",
			"host.name": "web-1",
			"gcp.gce.instance.name": "web-1",
			"host.id": "8123456789",
			"cloud.platform": "gcp_compute_engine",
			"cloud.availability_zone": "europe-west1-b",
		})
	})

	it("names managed services gcp/<resource type>", () => {
		const database = gcpResourceAttributes(
			"cloudsql_database",
			{ database_id: "acme-prod:main", region: "us-central1" },
			{},
		)
		expect(database["service.name"]).toBe("gcp/cloudsql_database")
		expect(database["cloud.region"]).toBe("us-central1")
		expect(database).not.toHaveProperty("cloud.platform")

		const nodes = gcpResourceAttributes("k8s_node", { cluster_name: "prod" }, {})
		expect(nodes).toMatchObject({ "service.name": "gcp/k8s_node", "k8s.cluster.name": "prod" })
		expect(gcpResourceAttributes("pubsub_topic", { topic_id: "orders" }, {})["service.name"]).toBe(
			"gcp/pubsub_topic",
		)
	})
})
