// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { methodChoice } from "../../../../page/status-pages/builder/setup-choice"
import { MethodChoice } from "./SetupChoice"

describe("status page setup choice parity", () => {
	it("the two method cards and what both end with", async () => {
		expect(
			await parityDifference(
				(h) => methodChoice(h),
				(h) => MethodChoice(h),
			),
		).toBeNull()
	})
})
