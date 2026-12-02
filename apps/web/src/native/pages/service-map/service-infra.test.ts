// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The service panel's Infrastructure tab and the node card, rendered on their own (Effect UI), as
// the Foldkit `view-service-infra` scene tests checked them.
import { ServiceName } from "@maple/domain/http"
import { ServiceMapNode } from "@maple/views/kit/service-map/MapNodes"
import { effectUiHtml } from "@maple/views/parity/render"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { ServiceRuntime } from "../../../page/kit/service-runtimes"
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
	const nodeHtml = (runsOn: string | undefined) =>
		effectUiHtml((h) =>
			ServiceMapNode(h, "payments", {
				label: "payments",
				kind: "service",
				throughput: 1,
				tracedThroughput: 1,
				hasSampling: false,
				samplingWeight: 1,
				errorRate: 0,
				avgLatencyMs: 10,
				selected: false,
				...(runsOn !== undefined && { runsOn }),
			}),
		)

	it("drops the empty pods cell when it runs on a platform", async () => {
		expect(await nodeHtml("Cloud Run")).not.toContain(">pods<")
	})

	it("keeps the pods cell when it runs on no platform", async () => {
		expect(await nodeHtml(undefined)).toContain(">pods<")
	})
})
