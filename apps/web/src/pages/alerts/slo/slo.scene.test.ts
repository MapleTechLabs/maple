import { HtmlLocator } from "effect/ui/html/testing"

import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { budgetIncidentRow, burnIncidentRow } from "../model/shared/slo-test-fixtures"
import { callout, given, inside, region, run, text } from "./scene"

const burnPanel = region("Burn rate")
const incidentsPanel = region("Incidents")
const heading = HtmlLocator.role("heading", { name: /Checkout API/u })

describe("SLO page", () => {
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
})
