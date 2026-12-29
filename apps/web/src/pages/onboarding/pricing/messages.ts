/**
 * Onboarding's pricing cards: a planless org's catalog, a plan's trial or subscribe button (attach,
 * then Autumn's checkout link to Stripe), and the wait on the Autumn sync after a Stripe return.
 */
import { APP } from "@/app"
import { Command, UiSchema } from "effect/ui"
import { AttachRequest } from "@maple/domain/http"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Duration, Effect, Schema } from "effect"
import type { DashboardPlans } from "../../../app-definition"
import { trackProduct } from "../../../data/analytics"
import {
	buildCheckoutSuccessUrl,
	CHECKOUT_CONFIRM_POLL_MS,
	CHECKOUT_CONFIRM_TIMEOUT_MS,
} from "../../../kit/billing/checkout-return"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { BillingPlansTag } from "../../../queries/settings-billing"

/**
 * What a new plan's card offers: `Trial`, the no-card trial (a new org); `Checkout`, a first plan in
 * an app with no trial; `Subscribe`, a checkout for an org whose plan lapsed.
 */
export const Offer = Schema.Literals(["Trial", "Checkout", "Subscribe"])
export type Offer = typeof Offer.Type

/** The offer for an org with no plan: lapsed ones subscribe again, new ones get the app's trial if it has one. */
export const offerOf = (isLapsed: boolean, plans: Pick<DashboardPlans, "hasTrial"> = APP.plans): Offer =>
	isLapsed ? "Subscribe" : plans.hasTrial ? "Trial" : "Checkout"

/** Back from Stripe (`?checkout=complete`): waiting on the Autumn sync, or given up on it. */
export const CheckoutReturn = Schema.Literals(["Idle", "Confirming", "TimedOut"])
export type CheckoutReturn = typeof CheckoutReturn.Type

export const PricingModel = Schema.Struct({
	/** The plan whose button spins; kept while the page leaves for Stripe. */
	loadingPlanId: Schema.NullOr(Schema.String),
	checkoutReturn: CheckoutReturn,
})
export type PricingModel = typeof PricingModel.Type

export const PricingMessage = UiSchema.TaggedEnum({
	ClickedPlan: { planId: Schema.String },
	ClickedRetryPlans: {},
	SucceededAttach: { paymentUrl: Schema.NullOr(Schema.String) },
	FailedAttach: { message: Schema.String },
	ElapsedPoll: {},
	ElapsedTimeout: {},
	/** The customer the root holds now carries a plan: the wait on the Stripe return is over. */
	ConfirmedCheckout: {},
})
export type PricingMessage = typeof PricingMessage.Type

/** `attach({ planId, successUrl })`: Stripe returns to this page with the checkout marker. */
export class AttachOnboardingPlan extends Command.Service<AttachOnboardingPlan>()("onboarding/AttachPlan", {
	args: { planId: Schema.String },
	success: PricingMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ planId }) =>
					Effect.sync(() => buildCheckoutSuccessUrl(window.location.href)).pipe(
						Effect.flatMap((successUrl) =>
							client.billing.attach({ payload: new AttachRequest({ planId, successUrl }) }),
						),
						Effect.match({
							onSuccess: (result) =>
								PricingMessage.SucceededAttach({ paymentUrl: result.paymentUrl ?? null }),
							onFailure: (error) =>
								PricingMessage.FailedAttach({ message: displayError(error).message }),
						}),
					),
		),
	)
}

/** The catalog again: an attach changes each plan's eligibility. */
export class RefreshCatalogPlans extends Command.Service<RefreshCatalogPlans>()(
	"onboarding/RefreshCatalogPlans",
	{ invalidates: () => [BillingPlansTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A full page load to Stripe's checkout. */
export class OpenCheckout extends Command.Service<OpenCheckout>()("onboarding/OpenCheckout", {
	args: { url: Schema.String },
}) {
	static readonly layer = this.toLayer(({ url }) =>
		Effect.sync(() => {
			window.location.href = url
		}),
	)
}

/** Checkout intent before the tab leaves for Stripe, and the return's outcome after. */
export class TrackCheckout extends Command.Service<TrackCheckout>()("onboarding/TrackCheckout", {
	args: {
		event: Schema.Literals(["plan_checkout_started", "plan_checkout_returned"]),
		props: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
	},
}) {
	static readonly layer = this.toLayer(({ event, props }) => trackProduct(event, props))
}

/** `CHECKOUT_CONFIRM_POLL_MS`: the customer is re-read this often while confirming. */
export const WaitCheckoutPoll = Command.make("onboarding/WaitCheckoutPoll", {}, () =>
	Effect.sleep(Duration.millis(CHECKOUT_CONFIRM_POLL_MS)).pipe(Effect.as(PricingMessage.ElapsedPoll())),
)

/** `CHECKOUT_CONFIRM_TIMEOUT_MS`: then the wait gives up with the timed-out notice. */
export const WaitCheckoutTimeout = Command.make("onboarding/WaitCheckoutTimeout", {}, () =>
	Effect.sleep(Duration.millis(CHECKOUT_CONFIRM_TIMEOUT_MS)).pipe(
		Effect.as(PricingMessage.ElapsedTimeout()),
	),
)
