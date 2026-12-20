import { describe, expect, it } from "vitest"

import { patternSearchTerm, rankCounts, splitTemplate } from "@maple/views/logs/explorer/log-patterns"
import { Array as Arr } from "effect"

describe("splitTemplate", () => {
	it("leaves angle-bracketed text that is not a mask as a literal", () => {
		expect(splitTemplate("<html> <*>")).toEqual([
			{ text: "<html> ", variable: false },
			{ text: "<*>", variable: true },
		])
	})
})

describe("patternSearchTerm", () => {
	it("picks the longest single literal token", () => {
		expect(patternSearchTerm("user <*> logged in from <ip>")).toBe("logged")
	})
})

describe("rankCounts", () => {
	it("orders by count, then name", () => {
		expect(Arr.map(rankCounts({ web: 2, api: 5, auth: 2 }), (e) => e.name)).toEqual([
			"api",
			"auth",
			"web",
		])
	})
})
