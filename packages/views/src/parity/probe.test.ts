import { describe, expect, it } from "vitest"
import { effectUiHtml, foldkitHtml } from "./render"

describe("parity render", () => {
	it("reads the same element the same from both frameworks", async () => {
		const foldkit = await foldkitHtml((h) =>
			h.div([h.Class("flex gap-2"), h.DataAttribute("slot", "x")], ["Hi", h.span([], ["there"])]),
		)
		const effectUi = await effectUiHtml((h) =>
			h.div.class("flex gap-2").attr("data-slot", "x").children("Hi", h.span("there")),
		)
		expect(foldkit).toBe(`<div class="flex gap-2" data-slot="x">Hi<span>there</span></div>`)
		expect(effectUi).toBe(foldkit)
	})
})
