/** `/select-plan` parity states: each one as a Foldkit Model and the customer the root holds. */
import {
	BillingCustomer,
	BillingTrialUse,
	CatalogPlan,
	CatalogPlanEligibility,
	CatalogPlanItem,
	CatalogPlanItemPrice,
	CatalogPlanPrice,
	CatalogPlansResponse,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Foldkit from "../../../../page/onboarding/select-plan"
import { init as initPricing, PlansData } from "../../../../page/onboarding/pricing-cards"

const item = (featureId: string, included: number, amount: number, secondaryText: string) =>
	new CatalogPlanItem({
		featureId,
		included,
		price: new CatalogPlanItemPrice({ amount, billingUnits: 1, interval: "month" }),
		display: { secondaryText },
	})

const plan = (
	id: string,
	name: string,
	amount: number,
	eligibility?: CatalogPlanEligibility,
	addOn = false,
): CatalogPlan =>
	new CatalogPlan({
		id,
		name,
		description: null,
		addOn,
		autoEnable: false,
		price: new CatalogPlanPrice({ amount, interval: "month" }),
		items: [
			item("logs", 100, 0.3, "then $0.3 per Logs"),
			item("traces", 100, 0.3, "then $0.3 per Traces"),
			item("metrics", 100, 0.3, "then $0.3 per Metrics"),
		],
		archived: false,
		customerEligibility: eligibility ?? null,
	})

export const STARTUP = plan("startup", "Startup", 39, new CatalogPlanEligibility({ trialAvailable: true }))

/** Every scenario a card draws: the active plan, an upgrade, a downgrade, a scheduled one. */
export const MIXED = [
	plan("hobby", "Hobby", 0, new CatalogPlanEligibility({ status: "active" })),
	plan("startup", "Startup", 39, new CatalogPlanEligibility({ attachAction: "upgrade" })),
	plan("growth", "Growth", 199, new CatalogPlanEligibility({ attachAction: "downgrade" })),
	plan("scale", "Scale", 499, new CatalogPlanEligibility({ status: "scheduled" })),
	// Add-ons are not offered here.
	plan("addon", "Add-on", 10, undefined, true),
]

/** An org whose no-card trial ended: the reactivation framing and the Subscribe offer. */
export const LAPSED = new BillingCustomer({
	id: "cus_1",
	subscriptions: [],
	balances: {},
	flags: {},
	trialsUsed: [new BillingTrialUse({ planId: "trial" })],
})

const FAILURE = toLoadFailure(new Error("Billing is unreachable"))

export interface State {
	readonly name: string
	readonly model: Foldkit.Model
	readonly customer: BillingCustomer | undefined
}

const loaded = (plans: ReadonlyArray<CatalogPlan>) =>
	PlansData.Success({ data: CatalogPlansResponse.make({ plans }) })

const state = (
	name: string,
	pricing: Partial<Foldkit.Model["pricing"]>,
	customer?: BillingCustomer,
): State => {
	const base: Foldkit.Model = { _tag: "SelectPlan", pricing: initPricing() }
	return { name, model: { ...base, pricing: { ...base.pricing, ...pricing } }, customer }
}

export const STATES: ReadonlyArray<State> = [
	state("loading", {}),
	state("failed", { plans: PlansData.Failure({ error: FAILURE }) }),
	state("trial", { plans: loaded([STARTUP]) }),
	state("trial-starting", { plans: loaded([STARTUP]), loadingPlanId: "trial" }),
	state("reactivating", { plans: loaded([STARTUP]) }, LAPSED),
	state("reactivating-subscribing", { plans: loaded([STARTUP]), loadingPlanId: "startup" }, LAPSED),
	state("mixed", { plans: loaded(MIXED) }, LAPSED),
	state("confirming", { plans: loaded([STARTUP]), checkoutReturn: "Confirming" }),
	state("timed-out", { plans: loaded([STARTUP]), checkoutReturn: "TimedOut" }, LAPSED),
]
