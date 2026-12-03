// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { TELEMETRY_STATES, telemetryFixtureLayer, telemetryFixtureProps } from "./fixtures"
import { TelemetryPageNoDeps } from "./TelemetryPage"

describe("security telemetry parity", () => {
	it.each(TELEMETRY_STATES)("draws %s", async (name, fixture) => {
		const html = await componentHtml(
			TelemetryPageNoDeps,
			telemetryFixtureProps(fixture),
			telemetryFixtureLayer(fixture),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
