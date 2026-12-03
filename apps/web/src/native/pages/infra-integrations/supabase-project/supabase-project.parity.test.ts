// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Supabase project page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { PROJECT_STATES } from "./fixture-data"
import { projectFixtureLayer, projectFixtureProps } from "./fixtures"
import { SupabaseProjectPageNoDeps } from "./SupabaseProjectPage"

describe("supabase project parity", () => {
	it.each(PROJECT_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			SupabaseProjectPageNoDeps,
			projectFixtureProps("org_acme", answers),
			projectFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
