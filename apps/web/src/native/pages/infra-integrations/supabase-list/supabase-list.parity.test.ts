// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Supabase list drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { SUPABASE_STATES } from "./fixture-data"
import { supabaseFixtureLayer, supabaseFixtureProps } from "./fixtures"
import { SupabaseListPageNoDeps } from "./SupabaseListPage"

describe("supabase list parity", () => {
	it.each(SUPABASE_STATES)("draws %s as the Foldkit page did", async (name, answers) => {
		const html = await componentHtml(
			SupabaseListPageNoDeps,
			supabaseFixtureProps("org_acme", answers.search ?? {}),
			supabaseFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
