// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/quick-start` state's HTML is held to the baseline the Foldkit screen draws inside the onboarding
// container (`__parity__/<state>.html`): every step (region, plan, stack, connect, live, team) and the
// variants each one branches on. The account cluster is the container's; here it is the bare label.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import * as PricingCardsView from "../../../../page/onboarding/pricing-cards-view"
import * as Foldkit from "../../../../page/onboarding/quick-start"
import * as QuickStartTeamView from "../../../../page/onboarding/quick-start-team-view"
import * as QuickStartView from "../../../../page/onboarding/quick-start-view"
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

describe("quick start parity", () => {
	it("the Foldkit screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})
})
