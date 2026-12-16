import { describe, expect, it } from "vitest"
import {
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
	organizationFeatureFlagsFrom,
} from "./organization-feature-flags"

describe("managed Smart Alerts shadow pilot", () => {
	it("requires explicit opt-in and stays off on self-hosted builds", () => {
		expect(ENABLED_ORGANIZATION_FEATURE_FLAGS.smartAlertsShadow).not.toBe(true)
		expect(organizationFeatureFlagsFrom({}).smartAlertsShadow).not.toBe(true)
		expect(organizationFeatureFlagsFrom({ smartalertsshadow: true }).smartAlertsShadow).toBe(true)
		for (const value of ["true", 1, null, false, {}]) {
			const flags = organizationFeatureFlagsFrom({ smartalertsshadow: value, alertflows: true })
			expect(flags.smartAlertsShadow).not.toBe(true)
			expect(flags.alertFlows).toBe(true)
		}
	})
})
