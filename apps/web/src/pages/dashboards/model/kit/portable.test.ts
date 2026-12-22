import { describe, expect, test } from "vitest"
import { Effect } from "effect"
import { createPayload, isGrafanaDashboardJson, isPersesDashboardJson } from "./portable"

const grafana = { title: "Node", schemaVersion: 39, panels: [{ type: "stat" }] }

describe("which importer a dashboard file goes to", () => {
	test("not Grafana: Maple JSON, Perses, or panels without a schema version", () => {
		const maple = { name: "Maple", timeRange: { type: "relative", value: "6h" }, widgets: [] }
		const perses = { kind: "Dashboard", spec: { panels: {} } }
		expect(isGrafanaDashboardJson(maple)).toBe(false)
		expect(isGrafanaDashboardJson(perses)).toBe(false)
		expect(isGrafanaDashboardJson({ panels: [] })).toBe(false)
		expect(isGrafanaDashboardJson([grafana])).toBe(false)
		expect(isPersesDashboardJson(grafana)).toBe(false)
	})
})

test("an import or a duplicate keeps the groups and the refresh interval", async () => {
	const sections = [{ id: "s1", title: "Latency", collapsed: false, tabs: [] }]
	const payload = await Effect.runPromise(
		createPayload({
			name: "Checkout",
			timeRange: { type: "relative", value: "6h" },
			widgets: [],
			sections,
			refreshIntervalSeconds: 30,
		}),
	)
	expect(payload).toMatchObject({ sections, refreshIntervalSeconds: 30 })
})
