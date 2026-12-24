import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import { featureSlugs } from "./features"
import { featureNav, useCaseNav } from "./nav-entries"
import { useCaseSlugs } from "./use-cases"

describe("header entries", () => {
	it("list every feature and use case that has a page, in the registry's order", () => {
		expect(Rec.keys(featureNav)).toEqual(Arr.fromIterable(featureSlugs))
		expect(Rec.keys(useCaseNav)).toEqual(Arr.fromIterable(useCaseSlugs))
	})
})
