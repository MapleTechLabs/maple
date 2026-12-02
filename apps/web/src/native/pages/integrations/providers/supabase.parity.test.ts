// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the supabase card held to the baseline the Foldkit card drew (`__parity__/supabase-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { supabaseLayer, supabaseProps, seededSupabaseCard } from "./supabase-fixtures"
import { SUPABASE_STATES } from "./supabase-states"

describe("supabase card parity", () => {
	it.each(SUPABASE_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededSupabaseCard(c), supabaseProps(c), supabaseLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/supabase-${name}.html`)
	})
})
