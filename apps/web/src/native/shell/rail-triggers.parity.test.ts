// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The top bar's rail triggers, held to what the Foldkit shell draws (`shell/view-page-sheets`):
// `__parity__/rail-trigger-<state>.html`.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import type { Message as ShellMessage } from "../../shell/message"
import { init } from "../../shell/model"
import { filterSheetTrigger, rightSheetTrigger } from "../../shell/view-page-sheets"
import { FilterSheetTrigger, RightSheetTrigger } from "./RailTriggers"

const shell = init({ isMobile: true, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] })

const filterRail = (label: Option.Option<string>) => ({ children: [], label, isNative: true })

describe("rail trigger parity", () => {
	it("filters: the Foldkit baseline, held by the Effect UI trigger", async () => {
		const want = await foldkitHtml<ShellMessage>((h) =>
			filterSheetTrigger(h, shell, filterRail(Option.none())),
		)
		await expect(want).toMatchFileSnapshot("__parity__/rail-trigger-filters.html")
		await expect(await effectUiHtml((h) => FilterSheetTrigger(h, null, "open"))).toMatchFileSnapshot(
			"__parity__/rail-trigger-filters.html",
		)
	})

	it("a named filter rail: the Foldkit baseline, held by the Effect UI trigger", async () => {
		const want = await foldkitHtml<ShellMessage>((h) =>
			filterSheetTrigger(h, shell, filterRail(Option.some("Attributes"))),
		)
		await expect(want).toMatchFileSnapshot("__parity__/rail-trigger-named.html")
		await expect(
			await effectUiHtml((h) => FilterSheetTrigger(h, "Attributes", "open")),
		).toMatchFileSnapshot("__parity__/rail-trigger-named.html")
	})

	it("context: the Foldkit baseline, held by the Effect UI trigger", async () => {
		const want = await foldkitHtml<ShellMessage>((h) => rightSheetTrigger(h, shell))
		await expect(want).toMatchFileSnapshot("__parity__/rail-trigger-context.html")
		await expect(await effectUiHtml((h) => RightSheetTrigger(h, "open"))).toMatchFileSnapshot(
			"__parity__/rail-trigger-context.html",
		)
	})
})
