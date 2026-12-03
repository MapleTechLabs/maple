// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { securityFixtureEnvelope } from "../fixtures"
import { CompliancePageNoDeps } from "./CompliancePage"
import { COMPLIANCE_STATES, complianceFixtureLayer } from "./fixtures"

describe("security compliance parity", () => {
	it.each(COMPLIANCE_STATES)("draws %s", async (name, fixture) => {
		const html = await componentHtml(
			CompliancePageNoDeps,
			{ search: {}, ...securityFixtureEnvelope("org_lab") },
			complianceFixtureLayer(fixture),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
