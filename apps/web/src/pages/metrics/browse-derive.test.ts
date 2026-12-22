import { expect, it } from "vitest"
import { CATALOG_LIMIT, gridTotal } from "./browse-derive"

it("a catalog read that hit its cap never counts as every metric", () => {
	expect(gridTotal(40, 30)).toEqual({ total: 30, isCapped: false })
	expect(gridTotal(CATALOG_LIMIT, 480)).toEqual({ total: Number.POSITIVE_INFINITY, isCapped: true })
})
