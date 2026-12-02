// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/org-required` on a deployment with two regions: the region cards and the preview's flag show.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import { describe, expect, it, vi } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import type * as Foldkit from "../../../../page/onboarding/create-org"
import * as FoldkitView from "../../../../page/onboarding/create-org-view"
import { REGION_STATES, type State } from "./parity-states"

vi.mock("../../../../platform/region", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../../platform/region")>()),
	hasMultipleRegions: true,
}))

const foldkit = (state: State) =>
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

describe("org required parity, two regions", () => {
	it("the Foldkit form draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(REGION_STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})
})
