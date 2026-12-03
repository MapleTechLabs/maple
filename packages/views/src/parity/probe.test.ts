import { describe, expect, it } from "vitest"
import { effectUiHtml, firstDifference } from "./render"

describe("parity render", () => {
	it("reads an element as the stored baselines hold it: attributes sorted, no render markers", async () => {
		const html = await effectUiHtml((h) =>
			h.div.attr("data-slot", "x").class("flex gap-2").children("Hi", h.span("there")),
		)
		expect(html).toBe(`<div class="flex gap-2" data-slot="x">Hi<span>there</span></div>`)
	})

	it("names where two renders first differ, and nothing when they are equal", () => {
		expect(firstDifference("<b>a</b>", "<b>a</b>")).toBeNull()
		expect(firstDifference("<b>a</b>", "<b>c</b>")).toContain("at 3")
	})
})
