/**
 * `/select-plan`: the trial pitch, or for a returning subscriber whose plan lapsed, the reactivation
 * framing, over the pricing cards. The root draws it outside the shell (its splash until the customer
 * is known).
 */
import { APP } from "@/app"
import { Component, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { TRIAL_DURATION_DAYS, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Layer } from "@maple/views/kit/Layer"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Schema } from "effect"
import { AppRoute } from "../../../route/app-route"
import { hrefOf } from "../../../route/routers"
import { ListBillingPlans } from "../../../queries/settings-billing"
import {
	AttachOnboardingPlan,
	type Offer,
	offerOf,
	OpenCheckout,
	RefreshCatalogPlans,
	TrackCheckout,
} from "../pricing/messages"
import { PricingCards } from "../pricing/PricingCards"

export const SelectPlanProps = Schema.Struct({
	orgId: Schema.String,
	/** The org held a plan that lapsed (`hasLapsedPlan`): reactivate through checkout, no trial. */
	isReactivating: Schema.Boolean,
	/** Opened with `?checkout=complete`. */
	isCheckoutReturn: Schema.Boolean,
	/** The customer carries a live subscription (`hasSelectedPlan`). */
	isPlanActive: Schema.Boolean,
	/** The route's `redirect_url`, kept when the checkout marker is dropped. */
	redirectUrl: Schema.optional(Schema.String),
})
export type SelectPlanProps = typeof SelectPlanProps.Type

const HEADING = {
	Trial: {
		title: "Start your free trial",
		lede: `Try Maple free for ${TRIAL_DURATION_DAYS} days, no credit card needed. ${TRIAL_SIGNAL_GB} GB each of logs, traces and metrics included.`,
	},
	Checkout: {
		title: `Get started with ${APP.name}`,
		lede: "Choose a plan to continue to checkout. Cancel anytime.",
	},
	Subscribe: {
		title: "Pick up where you left off",
		lede: "Your data is still here. Choose a plan to start ingesting again. Cancel anytime.",
	},
} satisfies Record<Offer, { readonly title: string; readonly lede: string }>

const PlanHeading = <M>(h: Html.H<M>, offer: Offer) =>
	VStack(h, { align: "center", className: "text-center" }).children(
		offer === "Trial" &&
			Badge(h, {
				variant: "live-outline",
				pill: true,
				size: "dense",
				caps: true,
				className: "mb-6 h-6.5 gap-2 px-3 sm:h-5.5",
			}).children(
				Icon(h, "RocketIcon", { size: 14, className: "size-3.5" }),
				String(TRIAL_DURATION_DAYS),
				"-day free trial",
			),
		Heading(h, { level: 1, variant: "display", className: "text-balance" }).children(
			HEADING[offer].title,
		),
		h.p
			.class(
				"font-display text-muted-foreground mt-4 text-sm md:text-base leading-relaxed max-w-lg mx-auto [text-wrap:balance]",
			)
			.children(HEADING[offer].lede),
	)

/** The backdrop grid and glow, the heading, and `cards` below it. */
export const SelectPlanView = <M, R = never>(h: Html.H<M>, offer: Offer, cards: View.Content<M, R>) =>
	h.main
		.class(
			"relative min-h-dvh overflow-hidden bg-background flex flex-col items-center justify-center py-12",
		)
		.children(
			HStack(h, {
				align: "center",
				justify: "center",
				className:
					"pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_center,transparent_20%,black)]",
			}).children(
				h.div.class(
					"absolute inset-0 bg-[linear-gradient(to_right,#80808012_1px,transparent_1px),linear-gradient(to_bottom,#80808012_1px,transparent_1px)] bg-[size:24px_24px]",
				),
			),
			Layer(h).children(
				h.div.class(
					"absolute top-[20%] left-[50%] -translate-x-1/2 -translate-y-1/2 size-[40rem] rounded-full bg-[radial-gradient(closest-side,var(--color-primary-a1),transparent)] blur-lg",
				),
			),
			VStack(h, {
				as: "section",
				className: "relative mx-auto w-full max-w-5xl gap-10 px-6 md:px-8 z-10",
			}).children(PlanHeading(h, offer), h.div.class("mt-4").children(cards)),
		)

/** This page's URL without the checkout marker. */
const clearCheckoutUrlOf = (redirectUrl: string | undefined) =>
	hrefOf(AppRoute.SelectPlan({ search: { redirect_url: redirectUrl } }))

const SelectPlanDef = Html.component({
	name: "SelectPlanPage",
	props: SelectPlanProps,
	model: Schema.Struct({}),
	message: Schema.Never,
})

/** The screen with no requests wired: tests, labs and parity renders give its Commands fakes. */
export const SelectPlanPageNoDeps = SelectPlanDef.make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		SelectPlanView(
			h,
			offerOf(h.props.isReactivating),
			PricingCards(h, {
				props: {
					orgId: h.props.orgId,
					// An org that never held a plan gets the app's no-card trial here too.
					offer: offerOf(h.props.isReactivating),
					isCheckoutReturn: h.props.isCheckoutReturn,
					isPlanActive: h.props.isPlanActive,
					clearCheckoutUrl: clearCheckoutUrlOf(h.props.redirectUrl),
				},
			}),
		),
})

/** The pricing cards' reads and writes. Their app requests (`RefreshCustomer`, `ShowToast`, `Navigate`) the root answers. */
export const pricingLayers = [
	ListBillingPlans.layer,
	AttachOnboardingPlan.layer,
	RefreshCatalogPlans.layer,
	OpenCheckout.layer,
	TrackCheckout.layer,
] as const

/** The screen with the catalog and checkout; the root provides the app requests. */
export const SelectPlanPage = SelectPlanPageNoDeps.pipe(Component.provide(pricingLayers))
