import { describe, expect, it } from "vitest"
import { resolveSampleRate, sampleSession } from "./sampling"

describe("sampleSession", () => {
	it("adds no tracestate at rate 1 and keeps nothing at 0", () => {
		expect(sampleSession("any", 1)).toEqual({ sampled: true })
		expect(sampleSession("any", 0)).toEqual({ sampled: false })
	})
})

describe("resolveSampleRate", () => {
	it("defaults, clamps and rejects non-numbers", () => {
		expect(resolveSampleRate("x", undefined)).toBe(1)
		expect(resolveSampleRate("x", undefined, 0)).toBe(0)
		expect(resolveSampleRate("x", 0.3)).toBe(0.3)
		expect(resolveSampleRate("x", 2)).toBe(1)
		expect(resolveSampleRate("x", Number.NaN)).toBe(1)
	})
})
