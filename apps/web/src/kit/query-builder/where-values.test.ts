import * as AsyncData from "@maple/views/data/async-data"
import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import type { AutocompleteLookup } from "../autocomplete-lookups"
import { type AutocompleteSlots, whereValuesOf } from "./where-values"

/** Lookup slots answered with one key each, named after the lookup. */
const slotsOf = (lookups: ReadonlyArray<AutocompleteLookup>): AutocompleteSlots =>
	Rec.fromEntries(
		Arr.map(lookups, (lookup) => [
			lookup,
			{ key: null, data: AsyncData.Success({ data: { keys: [lookup] } }) },
		]),
	)

const sourcesOf = (slots: AutocompleteSlots) => ({
	slots,
	traceFacets: () => ({
		services: [],
		spanNames: [],
		environments: [],
		httpMethods: [],
		httpStatusCodes: [],
	}),
	metricAttributeKeys: () => [],
	metricServices: [],
})

const ALL = slotsOf([
	"spanAttributeKeys",
	"resourceAttributeKeys",
	"logAttributeKeys",
	"logResourceAttributeKeys",
])

describe("where editor suggestions", () => {
	test("a logs query suggests log record keys and log resource keys, not a span's", () => {
		const values = whereValuesOf("logs", sourcesOf(ALL))
		expect(values.attributeKeys).toEqual(["logAttributeKeys"])
		expect(values.resourceAttributeKeys).toEqual(["logResourceAttributeKeys"])
	})

	test("a traces query keeps the span and trace resource keys", () => {
		const values = whereValuesOf("traces", sourcesOf(ALL))
		expect(values.attributeKeys).toEqual(["spanAttributeKeys"])
		expect(values.resourceAttributeKeys).toEqual(["resourceAttributeKeys"])
	})
})
