// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	FINDINGS_STATES,
	findingsFixtureEnvelope,
	findingsFixtureLayer,
	findingsFixturePage,
} from "./fixtures"

const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

describe("security all findings parity", () => {
	it.each(FINDINGS_STATES)("draws %s", async (state, fixture) => {
		const html = await componentHtml(
			findingsFixturePage(fixture),
			findingsFixtureEnvelope(fixture),
			findingsFixtureLayer(fixture),
		)
		expect(firstDifference(BASELINES[`./__parity__/${state}.html`] ?? "", html)).toBeNull()
	})
})
