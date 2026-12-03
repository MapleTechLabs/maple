// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The plan step: the trial (or, for a lapsed org, the subscribe) pitch over the pricing cards. First step, so no Back. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { TRIAL_DURATION_DAYS, TRIAL_SIGNAL_GB } from "@maple/domain/billing"
import { Heading } from "@maple/views/kit/Heading"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import type { Offer } from "../pricing/messages"
import { isSafesight } from "../../../../platform/brand"

// Safesight has one plan and no trial, so it skips both of Maple's pitches.
const planHeadline = (offer: Offer): string =>
	isSafesight()
		? "Start Safesight Team"
		: offer === "Trial"
			? `Start your ${TRIAL_DURATION_DAYS}-day free trial`
			: "Pick up where you left off"

const planPitch = (offer: Offer): string =>
	isSafesight()
		? "One flat price for your whole team, with AI credit for code audits each month. Cancel anytime."
		: offer === "Trial"
			? `No credit card needed. Everything is on, with ${TRIAL_SIGNAL_GB} GB each of logs, traces and metrics. Add a card whenever you're ready to keep going.`
			: "Your data is still here. Subscribe to start ingesting again. Cancel anytime."

/** Drawn while the customer is still loading. */
const PricingSkeleton = <M>(h: Html.H<M>) =>
	h.div
		.attrs({
			role: "status",
			"aria-label": "Loading plans",
			class: "grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-3xl mx-auto",
		})
		.children(
			...Arr.map([0, 1], () =>
				Panel(h, { className: "gap-4 p-6" }).children(
					Skeleton(h, { className: "h-5 w-24" }),
					Skeleton(h, { className: "h-8 w-32" }),
					h.div
						.class("space-y-2 pt-2")
						.children(
							Skeleton(h, { className: "h-3 w-full" }),
							Skeleton(h, { className: "h-3 w-5/6" }),
							Skeleton(h, { className: "h-3 w-4/6" }),
							Skeleton(h, { className: "h-3 w-3/6" }),
						),
					Skeleton(h, { className: "h-10 w-full rounded-md" }),
				),
			),
		)

export const PlanStep = <M, R>(
	h: Html.H<M>,
	isCustomerLoading: boolean,
	offer: Offer,
	pricing: View.Input<M, R>,
) =>
	VStack(h, { align: "center", grow: true, className: "px-6 pb-12 pt-4 sm:px-12 lg:px-16" }).children(
		h.div
			.class("w-full max-w-5xl")
			.children(
				VStack(h, { gap: "2.5", align: "center", className: "mb-10 text-center" }).children(
					Heading(h, { level: 1, variant: "display" }).children(planHeadline(offer)),
					h.p
						.class("max-w-lg text-title leading-relaxed text-muted-foreground")
						.children(planPitch(offer)),
				),
				isCustomerLoading ? PricingSkeleton(h) : pricing,
			),
	)
