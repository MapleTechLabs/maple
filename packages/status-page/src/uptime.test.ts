import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { FIXTURE_NOW, fixtureComponentId, makeComponent, makeDays, makeSnapshot } from "./fixtures"
import { renderUptimeJson } from "./uptime"

const PAGE_URL = "https://status.acme.example"

const snapshot = makeSnapshot({
	components: [
		makeComponent(0, {
			name: "API",
			group: "Platform",
			days: makeDays(FIXTURE_NOW, { 0: "none", 363: "degraded", 364: "down" }, 365),
		}),
		makeComponent(1, { name: "Hidden", showUptime: false, days: [] }),
		makeComponent(2, { name: "Manual", monitored: false, days: [] }),
	],
})

describe("renderUptimeJson", () => {
	it("narrows to one component, and finds none for a hidden or unknown id", () => {
		const one = renderUptimeJson(snapshot, PAGE_URL, { days: 1, componentId: fixtureComponentId(0) })
		expect(Arr.map(one?.components ?? [], (component) => component.name)).toEqual(["API"])
		expect(
			renderUptimeJson(snapshot, PAGE_URL, { days: 1, componentId: fixtureComponentId(1) }),
		).toBeNull()
		expect(renderUptimeJson(snapshot, PAGE_URL, { days: 1, componentId: "nope" })).toBeNull()
	})
})
