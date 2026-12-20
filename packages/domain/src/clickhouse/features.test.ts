import { describe, expect, it } from "vitest"
import { clickHouseSchemaFeatures, featureSupportedByVersion } from "./features"
import { Array as Arr, Option } from "effect"

describe("ClickHouse schema features", () => {
	it("keeps text indexes version-gated without automatic legacy backfills", () => {
		const text = Option.getOrUndefined(
			Arr.findFirst(clickHouseSchemaFeatures, (feature) => feature.id === "search_text_v1"),
		)!

		expect(featureSupportedByVersion(text, "24.8.12")).toBe(false)
		expect(featureSupportedByVersion(text, "26.2.0")).toBe(true)
		expect(Arr.join(text.statements, "\n")).toContain("TYPE text(tokenizer = 'array')")
		expect(Arr.join(text.statements, "\n")).not.toContain("MATERIALIZE")
		expect(
			Arr.some(clickHouseSchemaFeatures, (feature) => feature.id === "logs_time_projection_v1"),
		).toBe(false)
	})
})
