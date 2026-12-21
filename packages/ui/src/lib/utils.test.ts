import { describe, expect, it } from "vitest"

import { cn } from "./utils"

describe("cn", () => {
	it("lets a caller's radius replace an inset radius token, and the reverse", () => {
		expect(cn("rounded-md-inset", "rounded-lg")).toBe("rounded-lg")
		expect(cn("rounded-lg", "rounded-md-inset")).toBe("rounded-md-inset")
	})

	it("keeps a pseudo-element's radius apart from the element's", () => {
		expect(cn("before:rounded-md-inset", "rounded-lg")).toBe("before:rounded-md-inset rounded-lg")
	})
})
