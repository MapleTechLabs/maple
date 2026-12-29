/**
 * The plan step: the trial (or, for a lapsed org, the subscribe) pitch over the pricing cards. First step, so no Back.
 * A new org normally never sees it: its trial starts by itself.
 */
import { APP } from "@/app"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { TRIAL_DURATION_DAYS, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { Heading } from "@maple/views/kit/Heading"
import { Spinner } from "@maple/views/kit/Spinner"
import { VStack } from "@maple/views/kit/Stack"
import { StepLede } from "../../../kit/OnboardingParts"
import type { Offer } from "../pricing/messages"

/** The step's title and lede for what the cards offer. */
const PITCH = {
	Trial: {
		title: `Start your ${TRIAL_DURATION_DAYS}-day free trial`,
		lede: `No credit card needed. Everything is on, with ${TRIAL_SIGNAL_GB} GB each of logs, traces and metrics. Add a card whenever you're ready to keep going.`,
	},
	Checkout: {
		title: `Get started with ${APP.name}`,
		lede: "Choose a plan to continue to checkout. Cancel anytime.",
	},
	Subscribe: {
		title: "Pick up where you left off",
		lede: "Your data is still here. Subscribe to start ingesting again. Cancel anytime.",
	},
} satisfies Record<Offer, { readonly title: string; readonly lede: string }>

/** While the trial starts, about a second: no question to answer, so no cards. */
export const StartingTrial = <M>(h: Html.H<M>, orgName: string) =>
	VStack(h, {
		align: "center",
		justify: "center",
		grow: true,
		gap: "4",
		className: "px-6 pb-24 text-center",
	})
		.attr("role", "status")
		.children(
			Spinner(h, "text-muted-foreground", 20),
			VStack(h, { gap: "2.5", align: "center" }).children(
				Heading(h, { level: 1, variant: "display" }).children(`Setting up ${orgName}`),
				StepLede(h).children(
					`Starting your ${TRIAL_DURATION_DAYS}-day free trial. No credit card needed.`,
				),
			),
		)

export const PlanStep = <M, R>(h: Html.H<M>, offer: Offer, pricing: View.Input<M, R>) =>
	VStack(h, { align: "center", grow: true, className: "px-6 pb-12 pt-4 sm:px-12 lg:px-16" }).children(
		h.div
			.class("w-full max-w-5xl")
			.children(
				VStack(h, { gap: "2.5", align: "center", className: "mb-10 text-center" }).children(
					Heading(h, { level: 1, variant: "display" }).children(PITCH[offer].title),
					h.p
						.class("max-w-lg text-title leading-relaxed text-muted-foreground")
						.children(PITCH[offer].lede),
				),
				pricing,
			),
	)
