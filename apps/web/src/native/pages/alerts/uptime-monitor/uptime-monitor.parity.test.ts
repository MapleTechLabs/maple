// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit uptime monitor page drew (`__parity__/<state>.html`).
import { componentHtml, withStableNumbers } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../model/kit/alert-test-rows"
import {
	seededUptimeMonitorPage,
	uptimeMonitorFixtureLayer,
	uptimeMonitorFixtureProps,
	uptimeMonitorSeed,
} from "./fixtures"
import { UPTIME_STATES } from "./states"

describe("uptime monitor page parity", () => {
	it.each(UPTIME_STATES)("draws %s", async (name, answers) => {
		const html = await componentHtml(
			seededUptimeMonitorPage(uptimeMonitorSeed(answers)),
			uptimeMonitorFixtureProps(ORG, answers),
			uptimeMonitorFixtureLayer(answers),
		)
		await expect(withStableNumbers(html)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
