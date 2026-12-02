// The Foldkit rule templates dialog's HTML, open, as the baseline its Effect UI port is held to
// (`__parity__/rule-templates.html`). Deleted with the Foldkit rule editor.
import { foldkitHtml } from "@maple/views/parity/render"
import * as Dialog from "@maple/views/ui/dialog"
import { describe, expect, it } from "vitest"
import type { Message } from "../../page/alerts/editor/message"
import { templatesDialog } from "../../page/alerts/editor/view-templates"

describe("rule templates dialog baseline (Foldkit)", () => {
	it("draws the open picker", async () => {
		const opened = Dialog.init("alert-rule-templates", "dialog", { isOpen: true })
		const settled = { ...opened, animation: { ...opened.animation, transitionState: "Idle" as const } }
		const html = await foldkitHtml<Message>((h) => templatesDialog(h, settled))
		await expect(html).toMatchFileSnapshot("__parity__/rule-templates.html")
	})
})
