// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/quick-start` state's HTML is held to the baseline the Foldkit screen draws inside the onboarding
// container (`__parity__/<state>.html`): every step (region, plan, stack, connect, live, team) and the
// variants each one branches on. The account cluster is the container's; here it is the bare label.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { AsyncData } from "foldkit"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import * as PricingCardsView from "../../../../page/onboarding/pricing-cards-view"
import * as Foldkit from "../../../../page/onboarding/quick-start"
import * as QuickStartTeamView from "../../../../page/onboarding/quick-start-team-view"
import * as QuickStartView from "../../../../page/onboarding/quick-start-view"
import {
	DEFAULT_QUICK_START_STATE as DEFAULT_STATE,
	QuickStartState,
	resolveQuickStartStep,
} from "../../../../page/onboarding/quick-start-state"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { ListBillingPlans } from "../../../queries/settings-billing"
import {
	AttachOnboardingPlan,
	Offer,
	OpenCheckout,
	RefreshCatalogPlans,
	TrackCheckout,
} from "../pricing/messages"
import { PricingCards } from "../pricing/PricingCards"
import { QuickStartMessage, RegionChoice } from "./messages"
import { PlanStep } from "./PlanStep"
import { QuickStartScreen } from "./QuickStartView"
import { type State, STATES } from "./parity-states"

const foldkit = (state: State) =>
	foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "onboarding:QuickStart",
			model: state.model,
			view: Submodel.defineView<Foldkit.Model, Foldkit.Message>(
				(model, inner) =>
					QuickStartView.view(inner, model, {
						accountCluster: (label) => QuickStartView.accountClusterOf(inner, [label]),
						needsRegion: state.needsRegion,
						hasPlan: state.hasPlan,
						timeZone: "UTC",
						orgName: state.orgName,
						teamStep: (orgName) => QuickStartTeamView.teamStep(inner, model.team, orgName),
						planStep: QuickStartTeamView.planStep(
							inner,
							state.isCustomerLoading,
							state.offer,
							inner.submodel({
								slotId: "quick-start-pricing",
								model: model.pricing,
								view: PricingCardsView.view,
								viewInputs: { offer: state.offer },
								toParentMessage: (message) => Foldkit.Message.GotPricingMessage({ message }),
							}),
						),
					}) ?? inner.empty,
			),
			toParentMessage: Onboarding.toQuickStart,
		}),
	)

const ProbeProps = Schema.Struct({
	state: QuickStartState,
	needsRegion: Schema.Boolean,
	hasPlan: Schema.Boolean,
	region: RegionChoice,
	languageQuery: Schema.String,
	orgName: Schema.String,
	isCustomerLoading: Schema.Boolean,
	offer: Offer,
})

const Probe = Html.component({
	name: "QuickStartProbe",
	props: ProbeProps,
	model: Schema.Struct({}),
	message: QuickStartMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const { props } = h
		return QuickStartScreen(h, {
			state: props.state,
			step: props.needsRegion ? "region" : resolveQuickStartStep(props.state, props.hasPlan),
			region: props.region,
			languageQuery: props.languageQuery,
			orgName: props.orgName,
			hasPlan: props.hasPlan,
			account: undefined,
			planStep: PlanStep(
				h,
				props.isCustomerLoading,
				props.offer,
				PricingCards(h, {
					props: {
						orgId: "org_acme",
						offer: props.offer,
						isCheckoutReturn: false,
						isPlanActive: false,
						clearCheckoutUrl: "/quick-start",
					},
				}),
			),
		})
	},
})

/** The states whose step is ported; the rest stay held by the Foldkit screen alone until their step lands. */
const PORTED = new Set([
	"region",
	"region-saving",
	"region-refused",
	"plan-customer-loading",
	"plan",
	"plan-subscribe",
	"stack-empty",
	"stack-picked",
	"stack-searching",
])

const native = (state: State) =>
	componentHtml(
		Probe,
		{
			state: state.model.state ?? DEFAULT_STATE,
			needsRegion: state.needsRegion,
			hasPlan: state.hasPlan,
			region: state.model.region,
			languageQuery: state.model.languageQuery,
			orgName: state.orgName,
			isCustomerLoading: state.isCustomerLoading,
			offer: state.offer,
		},
		Layer.mergeAll(
			// The catalog the state's cards hold, or a read still out.
			ListBillingPlans.toLayer(() =>
				AsyncData.match(state.model.pricing.plans, {
					onIdle: () => Effect.never,
					onLoading: () => Effect.never,
					onRefreshing: (response) => Effect.succeed(response.plans),
					onStale: ({ data }) => Effect.succeed(data.plans),
					onSuccess: (response) => Effect.succeed(response.plans),
					onFailure: (failure) => Effect.fail(failure),
				}),
			),
			AttachOnboardingPlan.toLayer(() => Effect.never),
			RefreshCatalogPlans.toLayer(() => Effect.void),
			OpenCheckout.toLayer(() => Effect.void),
			TrackCheckout.toLayer(() => Effect.void),
			RefreshCustomer.toLayer(() => Effect.void),
			ShowToast.toLayer(() => Effect.void),
			Navigate.toLayer(() => Effect.void),
		),
	)

describe("quick start parity", () => {
	it("the Foldkit screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI screen draws each ported state's baseline", async () => {
		await Promise.all(
			Arr.map(
				Arr.filter(STATES, (state) => PORTED.has(state.name)),
				async (state) =>
					expect(await native(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})
})
