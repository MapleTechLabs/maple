import { describe, expect, test } from "vitest"
import { classifyDiagnosis } from "./AlertFlowRunner"

describe("classifyDiagnosis", () => {
	const choices = ["upstream_provider", "our_code"]

	test("falls back to the suspected cause when the headline names no choice", () => {
		expect(classifyDiagnosis(choices, "Checkout is failing", "An upstream provider returns 502s")).toBe(
			"upstream_provider",
		)
	})
})
