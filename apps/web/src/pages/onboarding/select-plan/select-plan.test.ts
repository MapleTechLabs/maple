// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { componentHtml } from "@maple/views/testing/render"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { ListBillingPlans } from "../../../queries/settings-billing"
import { AttachOnboardingPlan, OpenCheckout, RefreshCatalogPlans, TrackCheckout } from "../pricing/messages"
import { SelectPlanPageNoDeps } from "./SelectPlanPage"
import { STARTUP } from "./test-states"

const noRequests = Layer.mergeAll(
	ListBillingPlans.toLayer(() => Effect.never),
	AttachOnboardingPlan.toLayer(() => Effect.never),
	RefreshCatalogPlans.toLayer(() => Effect.void),
	OpenCheckout.toLayer(() => Effect.void),
	TrackCheckout.toLayer(() => Effect.void),
	RefreshCustomer.toLayer(() => Effect.void),
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
)

describe("select plan page", () => {
	const baseProps = { orgId: "org_1", isReactivating: false, isPlanActive: false, isCheckoutReturn: false }

	it("renders trial heading while catalog plans are pending", async () => {
		const html = await componentHtml(SelectPlanPageNoDeps, baseProps, noRequests)
		expect(html).toContain("Start your free trial")
		expect(html).not.toContain("Confirming your subscription")
	})

	it("renders reactivation copy when the customer has a lapsed plan", async () => {
		const html = await componentHtml(
			SelectPlanPageNoDeps,
			{ ...baseProps, isReactivating: true },
			noRequests,
		)
		expect(html).toContain("Pick up where you left off")
		expect(html).toContain("Your data is still here.")
	})

	it("renders checkout confirmation state when returning from Stripe", async () => {
		const html = await componentHtml(
			SelectPlanPageNoDeps,
			{ ...baseProps, isCheckoutReturn: true },
			noRequests,
		)
		expect(html).toContain("Confirming")
	})

	it("renders loaded plans from the billing catalog", async () => {
		const layer = Layer.mergeAll(
			noRequests,
			ListBillingPlans.toLayer(() => Effect.succeed([STARTUP])),
		)
		const html = await componentHtml(SelectPlanPageNoDeps, baseProps, layer)
		expect(html).toContain(STARTUP.name)
	})
})
