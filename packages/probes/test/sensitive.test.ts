import { expect, it } from "vitest"
import shared from "../protocol/sensitive-names.json" with { type: "json" }
import { contains, sensitiveParameter, wordAffixes, words } from "../src/sensitive.ts"

it("uses the lists every SDK shares", () => {
	const { examples: _, ...lists } = shared
	expect({ contains, words, wordAffixes }).toEqual(lists)
})

it.each(shared.examples.refused)("never offers %s for capture", (name) => {
	expect(sensitiveParameter(name)).toBe(true)
})

it.each(shared.examples.allowed)("leaves %s to the application", (name) => {
	expect(sensitiveParameter(name)).toBe(false)
})
