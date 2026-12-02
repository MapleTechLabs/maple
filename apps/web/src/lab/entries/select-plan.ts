import {
	SAFESIGHT_TEAM_AI_CREDITS_USD,
	SAFESIGHT_TEAM_PLAN_ID,
	SAFESIGHT_TEAM_PRICE_USD,
	SECURITY_PRODUCT_FEATURE_ID,
} from "@maple/domain/billing"
import { CatalogPlan, CatalogPlanItem, CatalogPlanItemPrice, CatalogPlansResponse } from "@maple/domain/http"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as PricingCards from "../../page/onboarding/pricing-cards"
import * as SelectPlan from "../../page/onboarding/select-plan"
import { defineLab } from "../define"

// `/lab/select-plan`: the plan page over a catalog holding both brands' plans, so a Maple build
// shows Startup and Enterprise and a Safesight build (`VITE_BRAND=safesight`) only Safesight Team.
// Clicking a plan does nothing: there is no checkout here.

const monthly = (amount: number, billingUnits: number) =>
	new CatalogPlanItemPrice({ amount, billingUnits, interval: "month" })

const CATALOG = CatalogPlansResponse.make({
	plans: [
		new CatalogPlan({
			id: "startup",
			name: "Startup",
			price: { amount: 39, interval: "month" },
			items: [
				new CatalogPlanItem({ featureId: "logs", included: 100, price: monthly(0.3, 1) }),
				new CatalogPlanItem({ featureId: "traces", included: 100, price: monthly(0.3, 1) }),
				new CatalogPlanItem({ featureId: "metrics", included: 100, price: monthly(0.3, 1) }),
				new CatalogPlanItem({
					featureId: "browser_sessions",
					included: 5000,
					price: monthly(0.002, 1),
				}),
				new CatalogPlanItem({
					featureId: "product_events",
					included: 1_000_000,
					price: monthly(0.005, 1000),
				}),
			],
		}),
		new CatalogPlan({
			id: SAFESIGHT_TEAM_PLAN_ID,
			name: "Safesight Team",
			price: { amount: SAFESIGHT_TEAM_PRICE_USD, interval: "month" },
			items: [
				new CatalogPlanItem({ featureId: SECURITY_PRODUCT_FEATURE_ID }),
				new CatalogPlanItem({
					featureId: "ai_credits",
					included: SAFESIGHT_TEAM_AI_CREDITS_USD,
					price: monthly(1, 1),
				}),
			],
		}),
	],
})

const init = (): SelectPlan.Model => {
	const model = SelectPlan.init(false).model
	return {
		...model,
		pricing: { ...model.pricing, plans: PricingCards.PlansData.Success({ data: CATALOG }) },
	}
}

const view = (model: SelectPlan.Model, h: HtmlBuilder<SelectPlan.Message>): Html =>
	SelectPlan.view(h, model, undefined)

export const lab = defineLab("Select plan", {
	Model: SelectPlan.Model,
	init: () => ({ model: init() }),
	update: (model) => ({ model }),
	view,
})
