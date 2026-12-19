import { describe, expect, it } from "vitest"
import { visitorHistory } from "./replay-window"

describe("visitorHistory", () => {
	it("calls a cookieless visitor's history unknown rather than returning", () => {
		const cookieless = JSON.stringify({ "maple.visitor.mode": "cookieless" })
		expect(visitorHistory(cookieless, false)).toBe("Unknown, cookieless")
	})
})
