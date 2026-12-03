// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit builder drew before it was removed
// (`../__parity__/builder-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { BUILDER_STATES } from "../builder-states"
import { ENGINEER } from "../list-states"
import { seededBuilderPage } from "./BuilderPage"
import { builderFixtureLayer, builderFixtureProps, builderSeedOf, monitorsOfCase, setupOf } from "./fixtures"

describe("status page builder parity", () => {
	it.each(BUILDER_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			seededBuilderPage(builderSeedOf(c)),
			builderFixtureProps("org_parity", setupOf(c)),
			builderFixtureLayer(monitorsOfCase(c), c.grants ?? ENGINEER),
		).then(Str.replaceAll(' data-starting-style=""', ""))
		await expect(html).toMatchFileSnapshot(`../__parity__/builder-${name}.html`)
	})
})
