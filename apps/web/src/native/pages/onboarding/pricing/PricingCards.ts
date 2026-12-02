// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Onboarding's pricing cards as a child component: `/select-plan` mounts it, and quick start's plan
 * step will. It asks the app to re-read the customer, toast and drop the checkout marker itself.
 */
import { Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { CatalogPlan } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema, Stream } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { getScenario } from "../../../../page/onboarding/pricing-plans"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { ListBillingPlans } from "../../../queries/settings-billing"
import { failureOf, valueOf } from "../../settings/billing/model"
import {
	AttachOnboardingPlan,
	Offer,
	OpenCheckout,
	PricingMessage,
	PricingModel,
	RefreshCatalogPlans,
	TrackCheckout,
	WaitCheckoutPoll,
	WaitCheckoutTimeout,
} from "./messages"
import { type Catalog, PricingCardsView } from "./PricingCardsView"

export const PricingCardsProps = Schema.Struct({
	orgId: Schema.String,
	offer: Offer,
	/** Opened with `?checkout=complete`: the cards wait on the Autumn sync. */
	isCheckoutReturn: Schema.Boolean,
	/** The customer the root holds carries a live subscription; ends a wait on the Stripe return. */
	isPlanActive: Schema.Boolean,
	/** This page's URL without `checkout=complete`, replaced in once the wait ends. */
	clearCheckoutUrl: Schema.String,
})
export type PricingCardsProps = typeof PricingCardsProps.Type

/** The catalog query's state, as the view draws it. */
export const catalogOf = (
	result: AsyncResult.AsyncResult<ReadonlyArray<CatalogPlan>, LoadFailure>,
): Catalog => {
	const failure = failureOf(result)
	if (failure !== null) return { _tag: "Failed", failure }
	const plans = valueOf(result)
	return plans === null ? { _tag: "Loading" } : { _tag: "Loaded", plans }
}

/** An upgrade or downgrade previews the change first; only a planless org reaches these cards. */
const isPlanChange = (plans: ReadonlyArray<CatalogPlan>, planId: string) =>
	Option.exists(
		Arr.findFirst(plans, (plan) => plan.id === planId),
		(plan) => getScenario(plan) === "upgrade" || getScenario(plan) === "downgrade",
	)

const PricingCardsDef = Html.component({
	name: "PricingCards",
	props: PricingCardsProps,
	model: PricingModel,
	message: PricingMessage,
	queries: {
		plans: { query: ListBillingPlans, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

const clearMarker = (url: string) => Navigate.make({ url, isReplace: true })

export const PricingCards = PricingCardsDef.make({
	// Back from Stripe while the customer is still planless, the cards wait on the sync.
	init: ($) =>
		$.props.isCheckoutReturn
			? $.set({ loadingPlanId: null, checkoutReturn: "Confirming" }).run(
					WaitCheckoutPoll.make({}),
					WaitCheckoutTimeout.make({}),
				)
			: $.set({ loadingPlanId: null, checkoutReturn: "Idle" }),
	update: {
		ClickedPlan: ($, { planId }) =>
			$.model.loadingPlanId !== null || isPlanChange(valueOf($.queries.plans) ?? [], planId)
				? $.model
				: $.evolve({ loadingPlanId: planId }).run(AttachOnboardingPlan.make({ planId })),
		// The button keeps spinning while the page leaves for Stripe: a second click would 409.
		SucceededAttach: ($, { paymentUrl }) =>
			paymentUrl === null
				? $.evolve({ loadingPlanId: null }).run(
						RefreshCatalogPlans.make(),
						RefreshCustomer.make({
							toast: { type: "success", title: "Plan updated successfully", description: "" },
						}),
					)
				: $.run(
						RefreshCatalogPlans.make(),
						RefreshCustomer.make({}),
						...($.model.loadingPlanId === null
							? []
							: [
									TrackCheckout.make({
										event: "plan_checkout_started",
										props: { plan_id: $.model.loadingPlanId },
									}),
								]),
						OpenCheckout.make({ url: paymentUrl }),
					),
		FailedAttach: ($, { message }) =>
			$.evolve({ loadingPlanId: null }).run(
				ShowToast.make({ type: "error", title: "Couldn't update your plan", description: message }),
			),
		ElapsedPoll: ($) =>
			$.model.checkoutReturn === "Confirming"
				? $.run(RefreshCustomer.make({}), WaitCheckoutPoll.make({}))
				: $.model,
		ElapsedTimeout: ($) =>
			$.model.checkoutReturn === "Confirming"
				? $.evolve({ checkoutReturn: "TimedOut" }).run(
						TrackCheckout.make({ event: "plan_checkout_returned", props: { confirmed: false } }),
						clearMarker($.props.clearCheckoutUrl),
					)
				: $.model,
		ConfirmedCheckout: ($) =>
			$.model.checkoutReturn === "Confirming"
				? $.evolve({ checkoutReturn: "Idle" }).run(
						TrackCheckout.make({ event: "plan_checkout_returned", props: { confirmed: true } }),
						clearMarker($.props.clearCheckoutUrl),
					)
				: $.model,
	},
	subscriptions: ($) => [
		$.model.checkoutReturn === "Confirming" &&
			$.props.isPlanActive &&
			Subscription.make("checkout-confirmed", true, () =>
				Stream.make(PricingMessage.ConfirmedCheckout()),
			),
	],
	view: (h, model) => PricingCardsView(h, model, catalogOf(h.queries.plans), h.props.offer),
})
