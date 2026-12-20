import { describe, expect, it } from "vitest"
import { mapleBill, guideExamples, type Workload } from "./maple-bill"

describe("Maple estimate at steady monthly usage", () => {
	const examples: [string, Workload, number][] = [
		["Datadog", guideExamples["datadog"], 545.55],
		["Grafana Cloud", guideExamples["grafana-cloud"], 230.05],
		["Honeycomb", guideExamples["honeycomb"], 172.81],
		["PostHog", guideExamples["posthog"], 313.57],
		["included", { logs: 100, traces: 100, metrics: 100, sessions: 5000, events: 1000000 }, 39],
		["metrics only", { logs: 0, traces: 0, metrics: 200 }, 97.71],
	]
	it.each(examples)("%s", (_, usage, expected) => {
		expect(mapleBill(usage).total).toBeCloseTo(expected, 2)
	})
	it("charges for extended retention even without extra ingest", () => {
		const bill = mapleBill({ logs: 100, traces: 0, metrics: 0, days: { logs: 90 }, events: 1000001 })
		expect(bill.ingest).toBe(0)
		expect(bill.storage).toBeCloseTo(29.35, 2)
		expect(bill.events).toBe(0.005)
	})
})
