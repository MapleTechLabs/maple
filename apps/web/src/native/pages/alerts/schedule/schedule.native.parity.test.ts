// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit schedule page drew (`__parity__/<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { scheduleFixtureLayer, scheduleFixtureProps, scheduleSeed, seededSchedulePage } from "./fixtures"
import { SCHEDULE_STATES } from "./states"

describe("schedule page parity", () => {
	it.each(SCHEDULE_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededSchedulePage(scheduleSeed(answers)),
			scheduleFixtureProps(ORG, answers),
			scheduleFixtureLayer(answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
