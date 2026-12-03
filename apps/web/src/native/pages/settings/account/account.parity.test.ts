// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit /account page drew (`__parity__/<state>.html`).
// Intended difference, baselines updated: Foldkit reached its 18 open-dialog states by a click, so
// their popups still carried `data-starting-style`; the native page is seeded, so they are drawn settled.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { accountFixtureLayer, accountFixturePage, accountFixtureProps } from "./fixtures"
import { NOW } from "./fixture-account"
import { ACCOUNT_STATES, ORG } from "./states"

describe("/account parity", () => {
	it.each(ACCOUNT_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			accountFixturePage(answers, NOW),
			accountFixtureProps(ORG, answers),
			accountFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
