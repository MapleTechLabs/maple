import { describe, expect, test } from "vitest"
import { classifyDiagnosis } from "./AlertFlowRunner"

describe("classifyDiagnosis", () => {
	const choices = ["upstream_provider", "our_code"]

	test("reads the choice the headline names", () => {
		expect(classifyDiagnosis(choices, "Our code: the pool is exhausted", null)).toBe("our_code")
	})

	test("prefers the choice the headline starts with over one it mentions later", () => {
		expect(
			classifyDiagnosis(
				choices,
				"Our code: the upstream provider errors followed our pool failure",
				null,
			),
		).toBe("our_code")
	})

	test("prefers the longest choice the headline starts with", () => {
		expect(
			classifyDiagnosis(
				["network", "network_timeout"],
				"network_timeout: upstream stopped responding",
				null,
			),
		).toBe("network_timeout")
	})

	test("falls back to the suspected cause when the headline names no choice", () => {
		expect(classifyDiagnosis(choices, "Checkout is failing", "An upstream provider returns 502s")).toBe(
			"upstream_provider",
		)
	})

	test("is null when neither names a choice", () => {
		expect(classifyDiagnosis(choices, "Checkout is failing", "Unclear")).toBeNull()
	})
})
