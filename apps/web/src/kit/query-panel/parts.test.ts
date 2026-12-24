import { createQueryDraft } from "@maple/query-client/query-builder"
import { Array as Arr } from "effect"
import { expect, test } from "vitest"
import { addOnKeysOf, ignoredAddOnsOf } from "./parts"

const draft = createQueryDraft(0)
const stored = { ...draft, addOns: { ...draft.addOns, having: true, limit: true } }
const keysOf = (query: typeof draft, isBreakdown: boolean) =>
	Arr.map(addOnKeysOf({ query, isBreakdown }), ({ key }) => key)

test("offers only add-ons that change the results, and names a stored one that does not", () => {
	expect(keysOf(draft, false)).toEqual(["groupBy", "legend"])
	expect(keysOf(draft, true)).toEqual(["groupBy", "limit", "legend"])
	expect(ignoredAddOnsOf({ query: draft, isBreakdown: false })).toEqual([])
	// still offered, so it can be turned off
	expect(keysOf(stored, false)).toEqual(["groupBy", "having", "limit", "legend"])
	expect(ignoredAddOnsOf({ query: stored, isBreakdown: false })).toEqual([
		"Having is not applied to the results.",
		"Limit is not applied to the results.",
	])
	expect(ignoredAddOnsOf({ query: stored, isBreakdown: true })).toEqual([
		"Having is not applied to the results.",
	])
})
