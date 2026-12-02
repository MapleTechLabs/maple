// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit review sheet drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { sheetFixtureLayer, sheetFixtureProps } from "./fixtures"
import { ReviewSheet } from "./ReviewSheet"
import { SHEET_STATES } from "./states"

describe("code review sheet parity", () => {
	it.each(SHEET_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(ReviewSheet, sheetFixtureProps(answers), sheetFixtureLayer(answers))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
