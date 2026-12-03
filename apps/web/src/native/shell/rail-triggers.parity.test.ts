// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The top bar's rail triggers, held to what the Foldkit shell draws (`shell/view-page-sheets`):
// `__parity__/rail-trigger-<state>.html`.
import { effectUiHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { FilterSheetTrigger, RightSheetTrigger } from "./RailTriggers"

describe("rail trigger parity", () => {
	it("filters: the Effect UI trigger holds the Foldkit baseline", async () => {
		await expect(await effectUiHtml((h) => FilterSheetTrigger(h, null, "open"))).toMatchFileSnapshot(
			"__parity__/rail-trigger-filters.html",
		)
	})

	it("a named filter rail: the Effect UI trigger holds the Foldkit baseline", async () => {
		await expect(
			await effectUiHtml((h) => FilterSheetTrigger(h, "Attributes", "open")),
		).toMatchFileSnapshot("__parity__/rail-trigger-named.html")
	})

	it("context: the Effect UI trigger holds the Foldkit baseline", async () => {
		await expect(await effectUiHtml((h) => RightSheetTrigger(h, "open"))).toMatchFileSnapshot(
			"__parity__/rail-trigger-context.html",
		)
	})
})
