// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/select-plan` over fake requests, for the lab: nothing is attached, the lab never leaves for Stripe. */
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { ListBillingPlans } from "../../../queries/settings-billing"
import {
	AttachOnboardingPlan,
	OpenCheckout,
	PricingMessage,
	RefreshCatalogPlans,
	TrackCheckout,
} from "../pricing/messages"
import { MIXED, STARTUP } from "./parity-states"
import { SelectPlanPageNoDeps } from "./SelectPlanPage"

/** The catalog read never answers, finds the startup plan, every card scenario, or fails. */
export type FixtureCatalog = "loading" | "startup" | "mixed" | "failed"

const catalogOf = (catalog: FixtureCatalog) => {
	switch (catalog) {
		case "loading":
			return Effect.never
		case "startup":
			return Effect.succeed([STARTUP])
		case "mixed":
			return Effect.succeed(MIXED)
		case "failed":
			return Effect.fail(toLoadFailure(new Error("Billing is unreachable")))
	}
}

/** An attach is refused (`isRefused`) or stays pending, so the button keeps spinning. */
export const selectPlanFixturePage = (catalog: FixtureCatalog, isRefused: boolean) =>
	SelectPlanPageNoDeps.pipe(
		Component.provide([
			ListBillingPlans.toLayer(() => catalogOf(catalog)),
			AttachOnboardingPlan.toLayer(() =>
				isRefused
					? Effect.succeed(PricingMessage.FailedAttach({ message: "Card declined" }))
					: Effect.never,
			),
			RefreshCatalogPlans.toLayer(() => Effect.void),
			OpenCheckout.toLayer(() => Effect.void),
			TrackCheckout.toLayer(() => Effect.void),
			RefreshCustomer.toLayer(() => Effect.void),
			ShowToast.toLayer(() => Effect.void),
			Navigate.toLayer(() => Effect.void),
		]),
	)
