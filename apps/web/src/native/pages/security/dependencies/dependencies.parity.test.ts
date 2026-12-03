// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	DEPENDENCIES_STATES,
	dependenciesFixtureLayer,
	dependenciesFixturePage,
	dependenciesFixtureProps,
} from "./fixtures"

describe("security dependencies parity", () => {
	it.each(DEPENDENCIES_STATES)("draws %s", async (name, fixture) => {
		const html = await componentHtml(
			dependenciesFixturePage(fixture),
			dependenciesFixtureProps(fixture),
			dependenciesFixtureLayer(fixture),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
