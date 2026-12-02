// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit Settings tab drew (`__parity__/<state>.html`).
// The five repo-dialog baselines were updated once: the Foldkit render caught the dialog in its first
// entry frame (`data-starting-style` on the backdrop, viewport and popup); the native page draws it settled open.
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../fixture-data"
import { seededSettingsPage, settingsFixtureLayer, settingsFixtureProps, settingsSeed } from "./fixtures"
import { SETTINGS_STATES } from "./states"

describe("code review settings parity", () => {
	it.each(SETTINGS_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededSettingsPage(settingsSeed(answers)),
			settingsFixtureProps(ORG),
			settingsFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
