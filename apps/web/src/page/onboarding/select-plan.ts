import type { BillingCustomer } from "@maple/domain/http"
import { hasLapsedPlan } from "../kit/billing/plan-gating"
import { TRIAL_DURATION_DAYS, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { Schema } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import type { Resources } from "../../platform/resources"
import { badge } from "@maple/views/ui/display"
import { heading } from "@maple/views/ui/heading"
import { icon } from "@maple/views/ui/icon"
import * as PricingCards from "./pricing-cards"
import * as PricingCardsView from "./pricing-cards-view"
import { layer } from "@maple/views/ui/layer"
import { hstack, vstack } from "@maple/views/ui/stack"

// `/select-plan`: the trial pitch, or for a returning subscriber whose plan lapsed, the reactivation framing,
// over the same pricing cards.

export const Model = Schema.TaggedStruct("SelectPlan", { pricing: PricingCards.Model })
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotPricingMessage: { message: PricingCards.Message },
	/** Sent by the root once the customer read settles; `isPlanActive`: it holds a live subscription. */
	SettledPlan: { isPlanActive: Schema.Boolean },
})
export type Message = typeof Message.Type

export type UpdateReturn = Update.ReturnWithOutMessage<Model, Message, PricingCards.OutMessage, Resources>

const toPricing = (message: PricingCards.Message) => Message.GotPricingMessage({ message })

/** `isCheckoutReturn`: back from Stripe (`?checkout=complete`), the cards wait on the sync. */
export const init = (isCheckoutReturn: boolean): UpdateReturn => {
	const pricing = PricingCards.initReturning(isCheckoutReturn)
	return {
		model: { _tag: "SelectPlan", pricing: pricing.model },
		commands: Command.mapMessages(pricing.commands, toPricing),
	}
}

/** Once a live subscription shows, a wait on the Stripe return ends. */
export const update = (model: Model, message: Message): UpdateReturn => {
	const child = Message.match(message, {
		GotPricingMessage: ({ message: pricing }) => pricing,
		SettledPlan: ({ isPlanActive }) =>
			isPlanActive ? PricingCards.Message.SawPlan({ isReturnUnwaited: false }) : null,
	})
	if (child === null) return { model }
	const next = PricingCards.update(model.pricing, child)
	return {
		model: { ...model, pricing: next.model },
		commands: Command.mapMessages(next.commands ?? [], toPricing),
		...(next.outMessage !== undefined && { outMessage: next.outMessage }),
	}
}

type H = HtmlBuilder<Message>

const planHeading = (h: H, isReactivating: boolean): Html =>
	vstack(h, { align: "center", className: "text-center" }, [
		...(isReactivating
			? []
			: [
					badge(
						h,
						{
							variant: "live-outline",
							pill: true,
							size: "dense",
							caps: true,
							className: "mb-6 h-6.5 gap-2 px-3 sm:h-5.5",
						},
						[
							icon(h, "RocketIcon", { size: 14, className: "size-3.5" }),
							String(TRIAL_DURATION_DAYS),
							"-day free trial",
						],
					),
				]),
		heading(h, { level: 1, variant: "display", className: "text-balance" }, [
			isReactivating ? "Pick up where you left off" : "Start your free trial",
		]),
		h.p(
			[
				h.Class(
					"font-display text-muted-foreground mt-4 text-sm md:text-base leading-relaxed max-w-lg mx-auto [text-wrap:balance]",
				),
			],
			[
				isReactivating
					? "Your data is still here. Choose a plan to start ingesting again. Cancel anytime."
					: `Try Maple free for ${TRIAL_DURATION_DAYS} days, no credit card needed. ${TRIAL_SIGNAL_GB} GB each of logs, traces and metrics included.`,
			],
		),
	])

export const view = (h: H, model: Model, customer: BillingCustomer | undefined): Html =>
	h.main(
		[
			h.Class(
				"relative min-h-screen overflow-hidden bg-background flex flex-col items-center justify-center py-12",
			),
		],
		[
			hstack(
				h,
				{
					align: "center",
					justify: "center",
					className:
						"pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_center,transparent_20%,black)]",
				},
				[
					h.div(
						[
							h.Class(
								"absolute inset-0 bg-[linear-gradient(to_right,#80808012_1px,transparent_1px),linear-gradient(to_bottom,#80808012_1px,transparent_1px)] bg-[size:24px_24px]",
							),
						],
						[],
					),
				],
			),
			layer(h, {}, [
				h.div(
					[
						h.Class(
							"absolute top-[20%] left-[50%] -translate-x-1/2 -translate-y-1/2 size-[40rem] rounded-full bg-primary-a1 blur-[100px]",
						),
					],
					[],
				),
			]),
			vstack(
				h,
				{ as: "section", className: "relative mx-auto w-full max-w-5xl gap-10 px-6 md:px-8 z-10" },
				[
					planHeading(h, hasLapsedPlan(customer)),
					h.div(
						[h.Class("mt-4")],
						[
							h.submodel({
								slotId: "pricing-cards",
								model: model.pricing,
								view: PricingCardsView.view,
								// An org that never held a plan gets the no-card trial here too.
								viewInputs: { offer: hasLapsedPlan(customer) ? "Subscribe" : "Trial" },
								toParentMessage: toPricing,
							}),
						],
					),
				],
			),
		],
	)
