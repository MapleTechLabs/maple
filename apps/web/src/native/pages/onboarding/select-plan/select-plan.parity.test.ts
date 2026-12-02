// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/select-plan` state's HTML is held to the baseline the Foldkit screen draws inside the onboarding
// container (`__parity__/<state>.html`): the catalog loading or failed, the trial and reactivation
// offers, a card attaching, every card scenario, and the Stripe return's wait.
import { Html } from "@effect/ui/html"
import { CatalogPlan } from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { AsyncData, Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import * as Foldkit from "../../../../page/onboarding/select-plan"
import { hasLapsedPlan } from "../../../../page/kit/billing/plan-gating"
import { ListBillingPlans } from "../../../queries/settings-billing"
import {
	AttachOnboardingPlan,
	OpenCheckout,
	PricingMessage,
	PricingModel,
	RefreshCatalogPlans,
	TrackCheckout,
} from "../pricing/messages"
import { PricingCardsView } from "../pricing/PricingCardsView"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { type State, STATES } from "./parity-states"
import { SelectPlanPageNoDeps, SelectPlanView } from "./SelectPlanPage"

const foldkit = (state: State) =>
	foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "onboarding:SelectPlan",
			model: state.model,
			view: Submodel.defineView<Foldkit.Model, Foldkit.Message>((model, inner) =>
				Foldkit.view(inner, model, state.customer),
			),
			toParentMessage: Onboarding.toSelectPlan,
		}),
	)

const CatalogState = Schema.Union([
	Schema.TaggedStruct("Loading", {}),
	Schema.TaggedStruct("Failed", { failure: LoadFailure }),
	Schema.TaggedStruct("Loaded", { plans: Schema.Array(CatalogPlan) }),
])

const catalogOf = (state: State): typeof CatalogState.Type =>
	AsyncData.match(state.model.pricing.plans, {
		onIdle: () => ({ _tag: "Loading" }),
		onLoading: () => ({ _tag: "Loading" }),
		onRefreshing: (response) => ({ _tag: "Loaded", plans: response.plans }),
		onStale: ({ data }) => ({ _tag: "Loaded", plans: data.plans }),
		onSuccess: (response) => ({ _tag: "Loaded", plans: response.plans }),
		onFailure: (failure) => ({ _tag: "Failed", failure }),
	})

const ProbeProps = Schema.Struct({
	model: PricingModel,
	catalog: CatalogState,
	isReactivating: Schema.Boolean,
})

const Probe = Html.component({
	name: "SelectPlanProbe",
	props: ProbeProps,
	model: Schema.Struct({}),
	message: PricingMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		SelectPlanView(
			h,
			h.props.isReactivating,
			PricingCardsView(
				h,
				h.props.model,
				h.props.catalog,
				h.props.isReactivating ? "Subscribe" : "Trial",
			),
		),
})

export const noRequests = Layer.mergeAll(
	ListBillingPlans.toLayer(() => Effect.never),
	AttachOnboardingPlan.toLayer(() => Effect.never),
	RefreshCatalogPlans.toLayer(() => Effect.void),
	OpenCheckout.toLayer(() => Effect.void),
	TrackCheckout.toLayer(() => Effect.void),
	RefreshCustomer.toLayer(() => Effect.void),
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
)

describe("select plan parity", () => {
	it("the Foldkit screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(
					await componentHtml(
						Probe,
						{
							model: {
								loadingPlanId: state.model.pricing.loadingPlanId,
								checkoutReturn: state.model.pricing.checkoutReturn,
							},
							catalog: catalogOf(state),
							isReactivating: hasLapsedPlan(state.customer),
						},
						noRequests,
					),
				).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the component enters with the catalog loading, or waiting on a Stripe return", async () => {
		const props = { orgId: "org_1", isReactivating: false, isPlanActive: false }
		await expect(
			await componentHtml(SelectPlanPageNoDeps, { ...props, isCheckoutReturn: false }, noRequests),
		).toMatchFileSnapshot("__parity__/loading.html")
		await expect(
			await componentHtml(SelectPlanPageNoDeps, { ...props, isCheckoutReturn: true }, noRequests),
		).toMatchFileSnapshot("__parity__/confirming.html")
	})
})
