import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { parseAttrFilter } from "./traces"

describe("parseAttrFilter", () => {
	test("parses key=value as an equals filter and trims whitespace around both sides", async () => {
		const parsed = await Effect.runPromise(parseAttrFilter(" error.type = rate_limited "))
		expect(parsed).toEqual({ key: "error.type", value: "rate_limited", mode: "equals" })
		const emptyValue = await Effect.runPromise(parseAttrFilter("error.type="))
		expect(emptyValue).toEqual({ key: "error.type", value: "", mode: "equals" })
	})

	test("parses bare key as an exists filter", async () => {
		const parsed = await Effect.runPromise(parseAttrFilter(" error.type "))
		expect(parsed).toEqual({ key: "error.type", value: "", mode: "exists" })
	})

	test("rejects empty attribute keys with a usage error", async () => {
		const emptyEq = await Effect.runPromise(Effect.flip(parseAttrFilter("=rate_limited")))
		expect(emptyEq._tag).toBe("@maple/cli/UsageError")
		const blank = await Effect.runPromise(Effect.flip(parseAttrFilter("   ")))
		expect(blank._tag).toBe("@maple/cli/UsageError")
	})
})
