// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	budgetIncidentRow,
	burnIncidentRow,
	checkoutSlo,
	lowTargetSlo,
	sloHistory,
	sloStatus,
} from "../../../../page/alerts/shared/slo-test-fixtures"
import { callout, given, inside, region, run, text } from "./scene"

const burnPanel = region("Burn rate")
const incidentsPanel = region("Incidents")
const heading = HtmlLocator.role("heading", { name: /Checkout API/u })
const down = toLoadFailure(new Error("warehouse down"))

describe("SLO page", () => {
	it("a burning SLO leads with the critical tier, its rates and the incident it opened", async () => {
		const incident = burnIncidentRow()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ scenario: "burning", incidents: [incident] })
					s.expect(inside(callout, text("Burning the error budget at 16x over 1h"))).toExist()
					s.expect(
						inside(callout, HtmlLocator.role("link", { name: "Open incident" })),
					).toHaveAttribute("href", `/alerts/incidents/${incident.id}`)
					// 1h at 16.1x and 5m at 18.2x both reach 14.4x.
					s.expect(
						inside(
							burnPanel,
							text("1h at 16x, 5m at 18x. Critical pages when both reach 14.4x."),
						),
					).toExist()
					s.expect(inside(burnPanel, text("Would fire"))).toExist()
					s.expect(inside(heading, text("Critical"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an outage holds the fast tiers: the open incident still leads and its severity stays", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ scenario: "holding", incidents: [burnIncidentRow()] })
					s.expect(
						inside(callout, text("Holding: no events in 5m, an open incident stays open")),
					).toExist()
					s.expect(inside(heading, text("Critical"))).toExist()
					s.expect(inside(burnPanel, text("Would fire"))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		// Without an open incident, holding shows in the burn panel only.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ scenario: "holding" })
					s.expect(callout).toBeAbsent()
					s.expect(
						inside(burnPanel, text("Holding: no events in 5m, an open incident stays open.")),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a low target fires at the burn it can reach, and says what capped it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ slo: lowTargetSlo(), scenario: "capped" })
					s.expect(
						inside(callout, text("The critical tier fires at 8x over both 1h and 5m.")),
					).toExist()
					s.expect(inside(burnPanel, text("14.4x over 1h and 5m"))).toBeAbsent()
					s.expect(
						inside(
							burnPanel,
							text(
								"1h at 8.3x, 5m at 8.6x. Critical pages when both reach 8x, not 14.4x: a target of 90% can burn at most 10x.",
							),
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a burn and a spent budget open at once each lead with their own incident", async () => {
		const burn = burnIncidentRow()
		const budget = budgetIncidentRow()
		await expect(
			run(
				Effect.gen(function* () {
					// The budget incident synced first: the burn callout must still link the burn incident.
					const s = yield* given({ scenario: "spent-burning", incidents: [budget, burn] })
					s.expect(HtmlLocator.role("link", { name: "Open incident" })).toHaveAttribute(
						"href",
						`/alerts/incidents/${burn.id}`,
					)
					s.expect(HtmlLocator.role("link", { name: "Open budget incident" })).toHaveAttribute(
						"href",
						`/alerts/incidents/${budget.id}`,
					)
					s.expect(inside(heading, text("Critical"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
		// A spent budget alone: its calm callout, no burn, no severity in the header.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ scenario: "exhausted", incidents: [budget] })
					s.expect(inside(callout, text("Error budget spent"))).toExist()
					s.expect(HtmlLocator.role("link", { name: "Open incident" })).toBeAbsent()
					s.expect(inside(heading, text("Warning"))).toBeAbsent()
					s.expect(
						inside(incidentsPanel, HtmlLocator.role("link", { name: /Budget spent/u })),
					).toHaveAttribute("href", `/alerts/incidents/${budget.id}`)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an SLO that counted no events reads No data, never a full budget; one spent to zero reads fully spent", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						slo: checkoutSlo({ environments: ["prod"] }),
						scenario: "no-data",
					})
					s.expect(text("No data")).toExist()
					s.expect(text("Of the 30-day budget")).toBeAbsent()
					s.expect(
						inside(
							callout,
							text("environments are free text, so prod does not match production"),
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ...sloStatus("exhausted"), budget_remaining: 0 } })
					s.expect(text("Fully spent")).toExist()
					s.expect(text("0% over budget")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window with no events says so in each chart, and a failed history names its own chart", async () => {
		const history = sloHistory("healthy")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						history: {
							...history,
							points: Arr.map(history.points, (point) => ({
								...point,
								sli: null,
								budget_remaining: 1,
								burn_rate: 0,
							})),
						},
					})
					s.expect(inside(region("SLI"), text("No events in this window"))).toExist()
					s.expect(inside(region("Error budget"), text("No events in this window"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ history: down })
					s.expect(
						inside(region("Error budget"), text("Couldn't load the budget history")),
					).toExist()
					s.expect(inside(region("SLI"), text("Couldn't load the SLI history"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window that counted one event says 1 event", async () => {
		const status = sloStatus("healthy")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						status: {
							...status,
							burn_windows: Arr.map(status.burn_windows, (entry) =>
								entry.window_minutes === 5 ? { ...entry, total_events: 1 } : entry,
							),
						},
					})
					s.expect(inside(burnPanel, Locator.text("1 event", { exact: true }))).toExist()
					s.expect(inside(burnPanel, Locator.text("1 events", { exact: true }))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the description scrolls with the body, out of the pinned header", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(
						inside(
							Locator.attr("data-slot", "page-scroll-area"),
							text("Checkout requests succeed."),
						),
					).toExist()
					s.expect(
						inside(
							Locator.attr("data-slot", "page-sticky-area"),
							text("Checkout requests succeed."),
						),
					).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
