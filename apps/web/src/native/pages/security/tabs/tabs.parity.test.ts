// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { TABS_STATES, tabsFixtureLayer, tabsFixturePage, tabsFixtureProps } from "./fixtures"

const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

/**
 * Intended difference: the dialog baselines froze the dialog on its first enter frame
 * (`data-starting-style`); a server render draws it open and settled.
 */
const STARTING_STYLE = / data-starting-style=""/g

const baseline = (state: string) =>
	Str.replace(STARTING_STYLE, "")(BASELINES[`./__parity__/${state}.html`] ?? "")

describe("security code tabs parity", () => {
	it.each(TABS_STATES)("draws %s", async (state, fixture) => {
		const html = await componentHtml(
			tabsFixturePage(fixture),
			tabsFixtureProps(fixture),
			tabsFixtureLayer(fixture),
		)
		expect(firstDifference(baseline(state), html)).toBeNull()
	})
})
