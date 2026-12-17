import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { genAiModelLabel, TRACE_GENAI_MAX_NAMES } from "./trace-genai"

const models = (count: number) => Arr.makeBy(count, (index) => `model-${index}`)

describe("genAiModelLabel", () => {
	it("names the one model and counts several", () => {
		expect(genAiModelLabel([])).toBe("")
		expect(genAiModelLabel(["gpt-4.1-mini"])).toBe("gpt-4.1-mini")
		expect(genAiModelLabel(models(3))).toBe("3 models")
		expect(genAiModelLabel(models(TRACE_GENAI_MAX_NAMES - 1))).toBe("19 models")
	})

	it("says the count is a floor once the list is as long as the read keeps", () => {
		expect(genAiModelLabel(models(TRACE_GENAI_MAX_NAMES))).toBe("20+ models")
	})
})
