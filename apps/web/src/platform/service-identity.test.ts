import { describe, expect, it } from "vitest"
import { serviceNamesOf } from "./service-identity"

describe("serviceNamesOf", () => {
	it("keeps Maple's names for a Maple build, whatever the setting's spelling", () => {
		for (const brand of [undefined, "", "maple"])
			expect(serviceNamesOf(brand)).toEqual({ browser: "maple-web", worker: "maple-web-worker" })
	})

	it("reports a Safesight build apart from Maple's services", () => {
		const maple = serviceNamesOf("maple")
		const safesight = serviceNamesOf(" Safesight ")
		expect(safesight.browser).not.toBe(maple.browser)
		expect(safesight.worker).not.toBe(maple.worker)
		expect(safesight).toEqual({ browser: "safesight-web", worker: "safesight-web-worker" })
	})
})
