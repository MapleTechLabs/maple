// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<kind>-<state>.html`, written while both pages rendered the same markup).
import { componentHtml, firstDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	REPO_SCAN_FIXTURES,
	repoScanFixtureEnvelope,
	repoScanFixtureLayer,
	repoScanFixturePage,
} from "./fixtures"

const BASELINES: Readonly<Record<string, string>> = import.meta.glob("./__parity__/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

describe("security repo scan parity", () => {
	it.each(REPO_SCAN_FIXTURES)("draws %s", async (state, fixture) => {
		const html = await componentHtml(
			repoScanFixturePage(fixture),
			repoScanFixtureEnvelope(fixture),
			repoScanFixtureLayer(fixture),
		)
		expect(firstDifference(BASELINES[`./__parity__/${state}.html`] ?? "", html)).toBeNull()
	})
})
