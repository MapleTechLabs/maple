import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { FEATURES, tierOf, type WindowStats } from "./model.ts"

const stats = (orgs: number, repeatOrgs: number): WindowStats => ({
	orgs,
	prevOrgs: 0,
	repeatOrgs,
	payingOrgs: 0,
	events: 0,
})

describe("tierOf", () => {
	it("cuts features with three orgs or fewer, whatever the base", () => {
		expect(tierOf(stats(3, 3), 4)).toBe("cut")
		expect(tierOf(stats(0, 0), 0)).toBe("cut")
	})

	it("calls a feature core at 40% reach", () => {
		expect(tierOf(stats(22, 0), 55)).toBe("core")
	})

	it("builds out what has reach and repeat use", () => {
		expect(tierOf(stats(20, 6), 55)).toBe("build")
	})

	it("watches what people visit but do not come back to", () => {
		expect(tierOf(stats(16, 3), 55)).toBe("watch")
		expect(tierOf(stats(6, 6), 55)).toBe("watch")
	})
})

describe("FEATURES", () => {
	it("has unique keys", () => {
		const keys = Arr.map(FEATURES, (feature) => feature.key)
		expect(new Set(keys).size).toBe(keys.length)
	})
})
