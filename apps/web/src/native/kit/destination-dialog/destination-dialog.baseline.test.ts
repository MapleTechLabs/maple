// The Foldkit destination dialog's HTML per state, the baselines its Effect UI port is held to
// (`__parity__/<state>.html`). Deleted with the Foldkit dialog; the baselines stay.
import { foldkitHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import type * as Dialog from "../../../page/alerts/destination/dialog"
import { view } from "../../../page/alerts/destination/view"
import { foldkitModel } from "./baseline-model"
import { DESTINATION_STATES, DIALOG_ID, ENGINEER } from "./states"

describe("destination dialog baselines (Foldkit)", () => {
	it.each(DESTINATION_STATES)("draws %s", async (name, state) => {
		const html = await foldkitHtml<Dialog.Message>((h) =>
			view(foldkitModel(state), { id: DIALOG_ID, grants: state.grants ?? ENGINEER }, h),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
