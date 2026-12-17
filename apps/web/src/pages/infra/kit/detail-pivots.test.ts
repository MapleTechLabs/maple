import { describe, expect, it } from "vitest"
import { metricExplorerHref } from "./DetailPivots"

describe("metricExplorerHref", () => {
	it("builds a Metrics Explorer URL with qualified groupBy, extra clauses, and omitted type", () => {
		const href = metricExplorerHref({
			metricName: "system.cpu.utilization",
			attributes: [["host.name", "prod-1"]],
			extraClauses: ['attr.state != "idle"'],
			groupBy: "attr.state",
			timeSearch: { timePreset: "1h" },
		})
		const url = new URL(href, "https://app.maple.dev")
		expect(url.pathname).toBe("/metrics/system.cpu.utilization")
		expect(url.searchParams.get("type")).toBeNull()
		expect(url.searchParams.get("where")).toBe('resource.host.name = "prod-1" AND attr.state != "idle"')
		expect(url.searchParams.get("groupBy")).toBe("attr.state")
		expect(url.searchParams.get("timePreset")).toBe("1h")
	})

	it("quotes resource values containing double quotes safely and preserves custom time bounds", () => {
		const href = metricExplorerHref({
			metricName: "k8s.pod.cpu.usage",
			attributes: [
				["k8s.deployment.name", 'api-"canary"'],
				["k8s.namespace.name", undefined],
			],
			groupBy: "resource.k8s.pod.name",
			timeSearch: {
				startTime: "2026-10-01T09:00:00.000Z",
				endTime: "2026-10-01T10:00:00.000Z",
			},
		})
		const url = new URL(href, "https://app.maple.dev")
		expect(url.pathname).toBe("/metrics/k8s.pod.cpu.usage")
		expect(url.searchParams.get("where")).toBe("resource.k8s.deployment.name = 'api-\"canary\"'")
		expect(url.searchParams.get("groupBy")).toBe("resource.k8s.pod.name")
		expect(url.searchParams.get("startTime")).toBe("2026-10-01T09:00:00.000Z")
		expect(url.searchParams.get("endTime")).toBe("2026-10-01T10:00:00.000Z")
	})
})
