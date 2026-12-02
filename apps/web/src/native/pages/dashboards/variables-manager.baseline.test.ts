// Baselines: the Foldkit variables manager's HTML per state, written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { Message } from "../../../page/dashboards/kit/variables-manager/model"
import { init, open, update } from "../../../page/dashboards/kit/variables-manager/update"
import { view } from "../../../page/dashboards/kit/variables-manager/view"
import { MANAGER_ID, MANAGER_STATES, type ManagerCase } from "./variables-manager-states"

// The dialog is drawn settled open, as the kit's baselines draw it.
const modelOf = (c: ManagerCase) => {
	const opened = open(init(MANAGER_ID), c.variables).model
	const edited =
		c.editing === undefined ? opened : update(opened, Message.ClickedEdit({ index: c.editing })).model
	return { ...edited, dialog: FoldkitDialog.init(MANAGER_ID, "dialog", { isOpen: true }) }
}

describe("dashboard variables manager baselines", () => {
	it.each(MANAGER_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml((h: HtmlBuilder<unknown>) =>
			h.submodel({
				slotId: "manager",
				model: modelOf(c),
				view,
				viewInputs: { slotId: "manager" },
				toParentMessage: (m) => m,
			}),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`__parity__/variables-${name}.html`)
	})
})
