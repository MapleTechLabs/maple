import { CatalogPlan, CatalogPlanItem, CatalogPlanItemPrice } from "@maple/domain/http"
import { describe, expect, it } from "vitest"
import { SAFESIGHT_TEAM_PLAN_ID } from "@maple/domain/billing"
import { offerFor } from "./pricing-cards"
import { getFeatureRows, offeredPlans, showsEnterpriseCard } from "./pricing-plans"
import { Array as Arr } from "effect"

const item = (featureId: string, included: number) =>
	new CatalogPlanItem({
		featureId,
		included,
		price: new CatalogPlanItemPrice({ amount: 1, billingUnits: 1, interval: "month" }),
	})

describe("getFeatureRows", () => {
	it("lists only the priced features, so metering-only plan items never reach a card", () => {
		const plan = new CatalogPlan({
			id: "startup",
			name: "Startup",
			price: { amount: 39, interval: "month" },
			items: [
				item("logs", 100),
				item("ai_input_tokens", 0),
				item("some_future_feature", 5),
				item("traces", 100),
				// Billed, but off the public price list.
				item("ai_credits", 1),
			],
		})

		expect(Arr.map(getFeatureRows(plan), (row) => row.featureId)).toEqual(["logs", "traces"])
	})

	it("leaves profiles off the plan cards until they are advertised", () => {
		const plan = new CatalogPlan({
			id: "startup",
			name: "Startup",
			items: [
				new CatalogPlanItem({ featureId: "logs", included: 100 }),
				new CatalogPlanItem({
					featureId: "profiles",
					included: 10,
					display: { secondaryText: "then $0.6 per 1 profiles" },
				}),
			],
		})

		expect(Arr.map(getFeatureRows(plan), (row) => row.featureId)).toEqual(["logs"])
	})

	it("quotes an overage rate in whole cents and leaves sub-cent rates alone", () => {
		const metered = (featureId: string, secondaryText: string) =>
			new CatalogPlanItem({ featureId, included: 100, display: { secondaryText } })
		const plan = new CatalogPlan({
			id: "startup",
			name: "Startup",
			items: [
				metered("logs", "then $0.3 per 1 logs"),
				metered("browser_sessions", "then $0.002 per browser session"),
			],
		})

		expect(Arr.map(getFeatureRows(plan), (row) => row.detail)).toEqual([
			"then $0.30 per GB",
			"then $0.002 per browser session",
		])
	})
})

const safesightTeam = new CatalogPlan({
	id: SAFESIGHT_TEAM_PLAN_ID,
	name: "Safesight Team",
	price: { amount: 249, interval: "month" },
	items: [
		new CatalogPlanItem({ featureId: "security_product" }),
		new CatalogPlanItem({
			featureId: "ai_credits",
			included: 50,
			price: new CatalogPlanItemPrice({ amount: 1, billingUnits: 1, interval: "month" }),
		}),
	],
})
const startup = new CatalogPlan({ id: "startup", name: "Startup", items: [item("logs", 100)] })
const addOn = new CatalogPlan({
	id: "bringyourowncloud",
	name: "Bring Your Own Cloud",
	addOn: true,
	items: [],
})
const catalog = [startup, safesightTeam, addOn]

describe("offeredPlans", () => {
	it("shows each build only its own brand's base plans", () => {
		expect(Arr.map(offeredPlans(catalog, "maple"), (plan) => plan.id)).toEqual(["startup"])
		expect(Arr.map(offeredPlans(catalog, "safesight"), (plan) => plan.id)).toEqual([
			SAFESIGHT_TEAM_PLAN_ID,
		])
	})

	it("keeps the Enterprise card to Maple", () => {
		expect([showsEnterpriseCard("maple"), showsEnterpriseCard("safesight")]).toEqual([true, false])
	})

	it("offers Safesight's plan as a checkout, never Maple's no-card trial", () => {
		expect([offerFor("Trial", "safesight"), offerFor("Trial", "maple")]).toEqual(["Subscribe", "Trial"])
	})
})

describe("Safesight Team rows", () => {
	it("lists its team size, coverage and monthly AI credit with the rate past it", () => {
		expect(
			Arr.map(getFeatureRows(safesightTeam), (row) => [row.label, row.value, row.detail] as const),
		).toEqual([
			["Developers", "Up to 25", null],
			["Repositories", "Unlimited", null],
			["Cloud accounts", "Unlimited", null],
			["AI credit", "$50.00 a month", "then $1.00 per credit"],
		])
	})
})
