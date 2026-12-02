import { AttachRequest, CatalogPlansResponse } from "@maple/domain/http"
import { buildCheckoutSuccessUrl } from "../kit/billing/checkout-return"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Effect, Schema, Array as Arr, Option } from "effect"
import { Command, type Update } from "foldkit"
import * as AsyncData from "@maple/views/data/async-data"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { load } from "foldkit/navigation"
import { MapleApiClient, MapleInternalApiClient } from "../../platform/api-clients"
import type { Resources } from "../../platform/resources"
import { trackProduct } from "../../data/analytics"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as CheckoutReturn from "../kit/checkout-return"
import { getScenario } from "./pricing-plans"

// `PricingCards` for a planless org: the catalog, and a plan's trial or subscribe
// button, which attaches it and follows Autumn's checkout link to Stripe.

export const PlansData = AsyncData.Schema(CatalogPlansResponse, LoadFailure)

/** What a new plan's card offers: `Trial`, the no-card trial (a new org); `Subscribe`, a checkout. */
export const Offer = Schema.Literals(["Trial", "Subscribe"])
export type Offer = typeof Offer.Type

export const Model = Schema.Struct({
	plans: PlansData.schema,
	/** The plan whose button spins; kept while the page leaves for Stripe. */
	loadingPlanId: Schema.NullOr(Schema.String),
	/** Back from Stripe (`?checkout=complete`), waiting on the Autumn sync. */
	checkoutReturn: CheckoutReturn.Model,
})
export type Model = typeof Model.Type

export const init = (): Model => ({ plans: PlansData.Loading(), loadingPlanId: null, checkoutReturn: "Idle" })

export const Message = defineMessageUnion({
	SucceededLoadPlans: { response: CatalogPlansResponse },
	FailedLoadPlans: { failure: LoadFailure },
	ClickedPlan: { planId: Schema.String },
	SucceededAttach: { paymentUrl: Schema.NullOr(Schema.String) },
	FailedAttach: { message: Schema.String },
	CompletedOpenCheckout: {},
	CompletedTrackCheckoutStarted: {},
	GotCheckoutReturnMessage: { message: CheckoutReturn.Message },
	/**
	 * The customer read shows a plan: a wait on the Stripe return is over. `isReturnUnwaited`: back
	 * from Stripe with the plan already synced, so no wait ran; the return is recorded all the same.
	 */
	SawPlan: { isReturnUnwaited: Schema.Boolean },
})
export type Message = typeof Message.Type

/** What the page does with the outcome: refresh the customer, or toast. */
export const OutMessage = defineMessageUnion({
	/** Leaving for Stripe: the customer is re-read, but nothing is toasted. */
	ChangedPlan: { isLeavingForCheckout: Schema.Boolean },
	FailedChangePlan: { message: Schema.String },
	/** Waiting on the Stripe to Autumn sync: read the customer again. */
	RequestedCustomerRefresh: {},
	/** The wait ended (the plan showed up, or it gave up): drop `checkout=complete` from the URL (replace). */
	RequestedClearCheckoutMarker: {},
})
export type OutMessage = typeof OutMessage.Type

export const LoadPlans = Command.define("LoadPlans", {
	messages: [Message.SucceededLoadPlans, Message.FailedLoadPlans],
	execute: Effect.gen(function* () {
		const client = yield* MapleApiClient
		const response = yield* client.billingPublic.listPlans()
		return Message.SucceededLoadPlans({ response })
	}).pipe(
		Effect.catch((error) => Effect.succeed(Message.FailedLoadPlans({ failure: toLoadFailure(error) }))),
	),
})

/** `attach({ planId, successUrl })`: Stripe returns to this page with the checkout marker. */
export const AttachPlan = Command.define("AttachPlan", {
	args: { planId: Schema.String },
	messages: [Message.SucceededAttach, Message.FailedAttach],
	execute: ({ planId }) =>
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			const successUrl = yield* Effect.sync(() => buildCheckoutSuccessUrl(window.location.href))
			const result = yield* client.billing.attach({
				payload: new AttachRequest({ planId, successUrl }),
			})
			return Message.SucceededAttach({ paymentUrl: result.paymentUrl ?? null })
		}).pipe(
			Effect.catch((error) =>
				Effect.succeed(Message.FailedAttach({ message: displayError(error).message })),
			),
		),
})

export const OpenCheckout = Command.define("OpenCheckout", {
	args: { url: Schema.String },
	messages: [Message.CompletedOpenCheckout],
	execute: ({ url }) => load(url).pipe(Effect.as(Message.CompletedOpenCheckout())),
})

/** Checkout intent, recorded before the tab leaves for Stripe. */
export const TrackCheckoutStarted = Command.define("TrackCheckoutStarted", {
	args: { planId: Schema.String },
	messages: [Message.CompletedTrackCheckoutStarted],
	execute: ({ planId }) =>
		trackProduct("plan_checkout_started", { plan_id: planId }).pipe(
			Effect.as(Message.CompletedTrackCheckoutStarted()),
		),
})

/** The founder's booking page, the Enterprise card's link. */
export const ENTERPRISE_CONTACT_URL = "https://cal.com/david-granzin/30min?overlayCalendar=true"

/**
 * A return from Stripe while the customer is still planless waits on the sync. Once the plan
 * shows up, the root's plan gate takes the page away (the plan picker and the wizard both leave).
 */
export const initReturning = (
	isReturning: boolean,
): {
	readonly model: Model
	readonly commands: ReadonlyArray<Command.Command<Message, never, Resources>>
} => {
	const wait = CheckoutReturn.init(isReturning)
	return {
		model: { ...init(), checkoutReturn: wait.model },
		commands: [LoadPlans(), ...Command.mapMessages(wait.commands, checkoutReturnMessage)],
	}
}

const checkoutReturnMessage = (message: CheckoutReturn.Message): Message =>
	Message.GotCheckoutReturnMessage({ message })

export type UpdateReturn = Update.ReturnWithOutMessage<Model, Message, OutMessage, Resources>

export const update = (model: Model, message: Message): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		SucceededLoadPlans: ({ response }) => ({
			model: { ...model, plans: PlansData.Success({ data: response }) },
		}),
		FailedLoadPlans: ({ failure }) => ({
			model: { ...model, plans: PlansData.Failure({ error: failure }) },
		}),
		// TODO(plan-change): an upgrade or downgrade previews the change in a ConfirmDialog first;
		// only a planless org reaches these screens, where every plan is a new subscription.
		ClickedPlan: ({ planId }) => {
			const plan = Arr.findFirst(
				AsyncData.getOrElse(model.plans, () => ({ plans: [] })).plans,
				(found) => found.id === planId,
			)
			const isChange = Option.exists(
				plan,
				(found) => getScenario(found) === "upgrade" || getScenario(found) === "downgrade",
			)
			return model.loadingPlanId !== null || isChange
				? { model }
				: { model: { ...model, loadingPlanId: planId }, commands: [AttachPlan({ planId })] }
		},
		// The button keeps spinning while the page leaves for Stripe: a second click would 409.
		// The mutation's reactivity keys re-read the catalog and the customer either way.
		SucceededAttach: ({ paymentUrl }) =>
			paymentUrl === null
				? {
						model: { ...model, loadingPlanId: null },
						commands: [LoadPlans()],
						outMessage: OutMessage.ChangedPlan({ isLeavingForCheckout: false }),
					}
				: {
						model,
						commands: [
							LoadPlans(),
							...(model.loadingPlanId === null
								? []
								: [TrackCheckoutStarted({ planId: model.loadingPlanId })]),
							OpenCheckout({ url: paymentUrl }),
						],
						outMessage: OutMessage.ChangedPlan({ isLeavingForCheckout: true }),
					},
		FailedAttach: ({ message: failure }) => ({
			model: { ...model, loadingPlanId: null },
			outMessage: OutMessage.FailedChangePlan({ message: failure }),
		}),
		CompletedOpenCheckout: () => ({ model }),
		CompletedTrackCheckoutStarted: () => ({ model }),
		SawPlan: ({ isReturnUnwaited }) => {
			const wait = isReturnUnwaited
				? CheckoutReturn.arrivedConfirmed()
				: CheckoutReturn.confirmed(model.checkoutReturn)
			return wait === null
				? { model }
				: {
						model: { ...model, checkoutReturn: wait.model },
						commands: Command.mapMessages(wait.commands, checkoutReturnMessage),
						outMessage: OutMessage.RequestedClearCheckoutMarker(),
					}
		},
		GotCheckoutReturnMessage: ({ message: child }) => {
			const wait = CheckoutReturn.update(model.checkoutReturn, child)
			return {
				model: { ...model, checkoutReturn: wait.model },
				commands: Command.mapMessages(wait.commands, checkoutReturnMessage),
				...(wait.outcome === "Polled"
					? { outMessage: OutMessage.RequestedCustomerRefresh() }
					: wait.outcome === "TimedOut"
						? { outMessage: OutMessage.RequestedClearCheckoutMarker() }
						: {}),
			}
		},
	})
