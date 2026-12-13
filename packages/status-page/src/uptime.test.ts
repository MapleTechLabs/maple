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
	it("gives each day of the window its uptime and state, newest last, and the window's total", () => {
		const json = renderUptimeJson(snapshot, PAGE_URL, { days: 3, componentId: null })
		expect(json?.page).toMatchObject({ name: "Acme", status_url: PAGE_URL, time_zone: "Etc/UTC" })
		expect(json?.components).toEqual([
			{
				id: fixtureComponentId(0),
				name: "API",
				group: "Platform",
				// 104 of 4320 checks failed or ran while down.
				uptime_percent: 97.5925,
				days: [
					{ date: "2026-10-26", uptime_percent: 99.8611, status: "operational" },
					{ date: "2026-10-27", uptime_percent: 95, status: "degraded" },
					{ date: "2026-10-28", uptime_percent: 97.9166, status: "down" },
				],
			},
		])
	})

	it("reports a day an incident or maintenance touched on the component by that, not its checks", () => {
		const withMarks = makeSnapshot({
			components: [makeComponent(0, { name: "API" })],
			incidentHistory: [
				{
					id: "db",
					title: "Database upgrade",
					kind: "maintenance",
					impact: "none",
					startedAt: Date.UTC(2026, 9, 27, 2),
					resolvedAt: Date.UTC(2026, 9, 27, 3),
					componentIds: [fixtureComponentId(0)],
				},
				{
					id: "outage",
					title: "Outage",
					kind: "incident",
					impact: "critical",
					startedAt: Date.UTC(2026, 9, 28, 2),
					resolvedAt: Date.UTC(2026, 9, 28, 3),
					componentIds: [fixtureComponentId(0)],
				},
			],
		})
		const json = renderUptimeJson(withMarks, PAGE_URL, { days: 3, componentId: null })
		expect(Arr.map(json?.components[0]?.days ?? [], (day) => day.status)).toEqual([
			"operational",
			"maintenance",
			"down",
		])
	})

	it("leaves out components the page shows no uptime for", () => {
		const json = renderUptimeJson(snapshot, PAGE_URL, { days: 90, componentId: null })
		expect(Arr.map(json?.components ?? [], (component) => component.name)).toEqual(["API"])
		expect(json?.components[0]?.days).toHaveLength(90)
	})

	it("says a day without checks has no data", () => {
		const json = renderUptimeJson(snapshot, PAGE_URL, { days: 365, componentId: null })
		expect(json?.components[0]?.days[0]).toEqual({
			date: "2025-10-29",
			uptime_percent: null,
			status: "no_data",
		})
	})

	it("narrows to one component, and finds none for a hidden or unknown id", () => {
		const one = renderUptimeJson(snapshot, PAGE_URL, { days: 1, componentId: fixtureComponentId(0) })
		expect(Arr.map(one?.components ?? [], (component) => component.name)).toEqual(["API"])
		expect(
			renderUptimeJson(snapshot, PAGE_URL, { days: 1, componentId: fixtureComponentId(1) }),
		).toBeNull()
		expect(renderUptimeJson(snapshot, PAGE_URL, { days: 1, componentId: "nope" })).toBeNull()
	})
})
