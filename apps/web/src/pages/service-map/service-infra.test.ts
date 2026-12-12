// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The service panel's Infrastructure tab and the node card, rendered on their own (Effect UI), as
// the Foldkit `view-service-infra` scene tests checked them.
import { ServiceName } from "@maple/domain/http"
import type { ServiceNodeData } from "@maple/views/service-map/graph/service-map-utils"
import { ServiceMapNode } from "@maple/views/kit/service-map/MapNodes"
import { effectUiHtml } from "@maple/views/testing/render"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { ServiceRuntime } from "../../kit/service-runtimes"
import { InfrastructureTab } from "./ServiceInfra"

const CLOUD_RUN: ServiceRuntime = {
	serviceName: Schema.decodeSync(ServiceName)("payments"),
	kind: "cloudRun",
	account: "acme-prod",
	region: "europe-west1",
	cluster: "",
	railwayServiceId: "",
	railwayEnvironmentId: "",
	railwayEnvironmentName: "",
	vercelProjectId: "",
}

const tabHtml = (runtimes: ReadonlyArray<ServiceRuntime>) =>
	effectUiHtml((h) => h.div(...InfrastructureTab(h, [], runtimes, { timePreset: "1h" })))

describe("the service panel's Infrastructure tab", () => {
	it("links the Cloud Run service the selected service runs as", async () => {
		const html = await tabHtml([CLOUD_RUN])
		expect(html).toContain("Runs on")
		expect(html).toContain(
			'href="/infra/gcp/cloudRun/payments?project=acme-prod&amp;region=europe-west1&amp;timePreset=1h"',
		)
		expect(html).toContain("acme-prod · europe-west1")
		expect(html).not.toContain("Not linked to any infrastructure")
	})

	it("with no platform and no cluster, explains how either gets linked", async () => {
		const html = await tabHtml([])
		expect(html).toContain("Not linked to any infrastructure")
		expect(html).not.toContain("Runs on")
	})
})

describe("the map's service node", () => {
	const nodeHtml = (
		props: Partial<ServiceNodeData> = {},
		peak: Pick<ServiceNodeData, "kind" | "throughput" | "hasSampling"> = {
			kind: "service",
			throughput: 10,
			hasSampling: false,
		},
	) =>
		effectUiHtml((h) =>
			ServiceMapNode(
				h,
				"payments",
				{
					label: "payments",
					kind: "service",
					throughput: 1,
					tracedThroughput: 1,
					hasSampling: false,
					samplingWeight: 1,
					errorRate: 0,
					avgLatencyMs: 10,
					selected: false,
					...props,
				},
				peak,
			),
		)

	it("omits a pod count without workload data, with or without a platform", async () => {
		expect(await nodeHtml({ runsOn: "Cloud Run" })).not.toContain('title="Pods"')
		expect(await nodeHtml()).not.toContain('title="Pods"')
	})

	it("shows the pod count and a relative throughput meter when workload data is present", async () => {
		const html = await nodeHtml({ infra: { podCount: 7, workloadCount: 2 } })
		expect(html).toContain('title="Pods"')
		expect(html).toContain(">7<")
		expect(html).toContain('aria-valuemax="10"')
		expect(html).toContain('aria-valuenow="1"')
	})

	it("uses the busiest node's actual unit and sampling marker on mixed maps", async () => {
		const dbPeak = { kind: "database", throughput: 10, hasSampling: true } as const
		const service = await nodeHtml({}, dbPeak)
		expect(service).toContain('title="Throughput · busiest node on this map ~10 calls/s"')
		expect(service).toContain('aria-valuetext="1 req/s, busiest node ~10 calls/s"')
		const database = await nodeHtml({ kind: "database" }, dbPeak)
		expect(database).toContain('aria-valuetext="1 calls/s, busiest node ~10 calls/s"')
	})

	it("omits a meaningless meter only when the entire map is idle", async () => {
		const idle = { kind: "service", throughput: 0, hasSampling: false } as const
		const html = await nodeHtml(idle, idle)
		expect(html).toContain("No traffic in this window")
		expect(html).not.toContain('role="meter"')
		expect(html).not.toContain("busiest node")
		expect(await nodeHtml(idle)).toContain('aria-valuetext="0 req/s, busiest node 10 req/s"')
	})

	it("lets the collapsed namespace expand hint apply to the rate row", async () => {
		const html = await nodeHtml({ kind: "namespaceAggregate", nsMemberCount: 2 })
		expect(html).toContain('title="Collapsed namespace. Click to expand"')
		expect(html).not.toContain('title="Throughput')
		expect(html).toContain('role="meter"')
	})

	it("distinguishes a single p50 from a weighted average across environments", async () => {
		expect(await nodeHtml()).toContain(">p50<")
		const combined = await nodeHtml({ hasMultipleEnvironments: true })
		expect(combined).toContain("Throughput-weighted average of environment medians")
		expect(combined).not.toContain(">p50<")
	})
})
