// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/select-plan` state's HTML is held to the baseline the Foldkit screen draws inside the onboarding
// container (`__parity__/<state>.html`): the catalog loading or failed, the trial and reactivation
// offers, a card attaching, every card scenario, and the Stripe return's wait.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import * as Foldkit from "../../../../page/onboarding/select-plan"
import { type State, STATES } from "./parity-states"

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

describe("select plan parity", () => {
	it("the Foldkit screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})
})
