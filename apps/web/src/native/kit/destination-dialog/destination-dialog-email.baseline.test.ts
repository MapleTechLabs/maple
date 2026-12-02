// The Foldkit destination dialog's email recipient states, drawn with Clerk on (email members
// need it), as baselines for the Effect UI port. Deleted with the Foldkit dialog.
import { foldkitHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import type * as Dialog from "../../../page/alerts/destination/dialog"
import { view } from "../../../page/alerts/destination/view"
import { foldkitModel } from "./baseline-model"
import { DIALOG_ID, EMAIL_STATES, ENGINEER } from "./states"

describe("destination dialog email baselines (Foldkit, Clerk on)", () => {
	it.each(EMAIL_STATES)("draws %s", async (name, state) => {
		const html = await foldkitHtml<Dialog.Message>((h) =>
			view(foldkitModel(state), { id: DIALOG_ID, grants: ENGINEER, isEmailAvailable: true }, h),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
