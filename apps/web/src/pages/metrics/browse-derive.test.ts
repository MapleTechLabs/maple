import { expect, it } from "vitest"
import { CATALOG_LIMIT, gridTotal } from "./browse-derive"

it("a catalog read that hit its cap never counts as every metric", () => {
	expect(gridTotal(40, 30, 24)).toEqual({ total: 30, isCapped: false })
	// Entries left to mount: Load more, with no total to promise.
	expect(gridTotal(CATALOG_LIMIT, 480, 24)).toEqual({ total: Number.POSITIVE_INFINITY, isCapped: true })
	// Every entry mounted: no total, so the footer reaches its capped line.
	expect(gridTotal(CATALOG_LIMIT, 480, 480)).toEqual({ total: undefined, isCapped: true })
})
