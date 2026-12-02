// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/org-required` state's HTML is held to the baseline the Foldkit form draws inside the onboarding
// container (`__parity__/<state>.html`). This file runs with one region; the region cards are in
// `create-org-regions.parity.test.ts`.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import type * as Foldkit from "../../../../page/onboarding/create-org"
import * as FoldkitView from "../../../../page/onboarding/create-org-view"
import { type State, STATES } from "./parity-states"

export const foldkit = (state: State) =>
	foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "onboarding:OrgRequired",
			model: state.model,
			view: Submodel.defineView<Foldkit.Model, Foldkit.Message>((model, inner) =>
				FoldkitView.view(inner, model, state.email, state.memberships),
			),
			toParentMessage: Onboarding.toCreateOrg,
		}),
	)

describe("org required parity", () => {
	it("the Foldkit form draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})
})
