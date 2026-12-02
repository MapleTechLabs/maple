// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit manager drew (`__parity__/variables-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Layer } from "effect"
import { describe, expect, it } from "vitest"
import { seededVariablesManager, VariablesManager } from "./kit/variables-manager/VariablesManager"
import { MANAGER_ID, MANAGER_STATES } from "./variables-manager-states"

describe("dashboard variables manager parity", () => {
	it.each(MANAGER_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(
			c.editing === undefined ? VariablesManager : seededVariablesManager(c.editing),
			{ id: MANAGER_ID, open: true, variables: c.variables },
			Layer.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/variables-${name}.html`)
	})
})
