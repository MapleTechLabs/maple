import * as Gen from "@maple/oracle/gen"
import { describe, expect, it } from "vitest"
import { randomnessValue, rejectionThreshold, sampleSession, sessionRoll } from "./sampling"

const MAX_56 = 2 ** 56
const rate = Gen.between(0, 1)
const sessionId = Gen.text({ minLength: 1 })

describe("sampleSession", () => {
	it("keeps every session at rate 1 and none at rate 0, with no tracestate at 1", () => {
		Gen.assert(Gen.optional(sessionId), (id) => {
			expect(sampleSession(id, 1)).toEqual({ sampled: true })
			expect(sampleSession(id, 0)).toEqual({ sampled: false })
		})
	})

	it("decides the same way for the same session every time", () => {
		Gen.assert(Gen.all([sessionId, rate]), ([id, r]) => {
			expect(sampleSession(id, r)).toEqual(sampleSession(id, r))
		})
	})

	it("is monotone in the rate: a session kept at one rate is kept at every higher rate", () => {
		Gen.assert(Gen.all([sessionId, rate, rate]), ([id, a, b]) => {
			const [low, high] = a <= b ? [a, b] : [b, a]
			if (sampleSession(id, low).sampled) expect(sampleSession(id, high).sampled).toBe(true)
		})
	})

	// Without this, dropping every session below rate 1 satisfies every other property here.
	it("keeps a session exactly when its roll falls under the rate, away from 56-bit rounding", () => {
		const evenRate = Gen.map(Gen.int(1, 9999), (n) => n / 10_000)
		const cases = Gen.sample(Gen.all([sessionId, evenRate]), { seed: 7, count: 400 })
		const decided = cases.filter(([id, r]) => Math.abs(sessionRoll(id) - r) > 2 ** -40)
		expect(decided.length).toBeGreaterThan(300)
		for (const [id, r] of decided) expect(sampleSession(id, r).sampled).toBe(sessionRoll(id) < r)
		const kept = decided.filter(([id, r]) => sampleSession(id, r).sampled).length
		expect(kept).toBeGreaterThan(50)
		expect(kept).toBeLessThan(decided.length - 50)
	})

	// Rolls are FNV-1a of the id over 2^32, computed outside this code; thresholds are exact for dyadic rates.
	it.each([
		["a", 0.8908105595037341, 0.89, false],
		["a", 0.8908105595037341, 0.9, true],
		["b", 0.9025295909959823, 0.9, false],
		["b", 0.9025295909959823, 0.91, true],
		["session-7", 0.4274029943626374, 0.42, false],
		["session-7", 0.4274029943626374, 0.43, true],
		["3b0e7f4c-5a8e-4d0a-9b61-0c5a5d1e2f3a", 0.3580446795094758, 0.35, false],
		["3b0e7f4c-5a8e-4d0a-9b61-0c5a5d1e2f3a", 0.3580446795094758, 0.375, true],
	] as const)("decides %s (roll %d) at rate %d as kept=%s", (id, roll, r, kept) => {
		expect(sessionRoll(id)).toBe(roll)
		expect(sampleSession(id, r).sampled).toBe(kept)
	})

	it("stamps a kept session below rate 1 with the threshold and randomness it was decided on", () => {
		Gen.assert(Gen.all([sessionId, Gen.between(0, 1, { excludeMax: true })]), ([id, r]) => {
			const decision = sampleSession(id, r)
			if (!decision.sampled) return
			const match = decision.traceState?.match(/^ot=th:([0-9a-f]+);rv:([0-9a-f]{14})$/)
			expect(match).not.toBeNull()
			expect(match?.[1]).toBe(rejectionThreshold(r))
			// The W3C rule a downstream sampler applies: kept when rv >= th.
			const threshold = Number.parseInt((match?.[1] ?? "").padEnd(14, "0"), 16)
			expect(Number.parseInt(match?.[2] ?? "", 16)).toBeGreaterThanOrEqual(threshold)
		})
	})
})

describe("rejectionThreshold", () => {
	it("is 56 bits of hex with no trailing zeros, falling as the rate rises", () => {
		Gen.assert(Gen.all([rate, rate]), ([a, b]) => {
			const th = rejectionThreshold(a)
			expect(th).toMatch(/^(0|[0-9a-f]{0,13}[1-9a-f])$/)
			const value = (t: string) => Number.parseInt(t.padEnd(14, "0"), 16)
			if (a <= b)
				expect(value(rejectionThreshold(a))).toBeGreaterThanOrEqual(value(rejectionThreshold(b)))
		})
		expect(rejectionThreshold(1)).toBe("0")
	})

	// round((1 - p) * 2^56) in exact integers, trailing zeros dropped.
	it.each([
		[0.5, "8"],
		[0.25, "c"],
		[0.75, "4"],
		[0.125, "e"],
		[0.375, "a"],
		[2 ** -20, "fffff"],
	])("encodes rate %d as th:%s", (p, th) => {
		expect(rejectionThreshold(p)).toBe(th)
	})
})

describe("randomnessValue", () => {
	it("maps every roll in [0, 1) into the 56-bit range, falling as the roll rises", () => {
		const roll = Gen.between(0, 1, { excludeMax: true })
		Gen.assert(Gen.all([roll, roll]), ([a, b]) => {
			const rv = randomnessValue(a)
			expect(Number.isInteger(rv)).toBe(true)
			expect(rv).toBeGreaterThanOrEqual(0)
			expect(rv).toBeLessThan(MAX_56)
			if (a <= b) expect(randomnessValue(a)).toBeGreaterThanOrEqual(randomnessValue(b))
		})
	})

	it("rolls every session id into [0, 1)", () => {
		Gen.assert(Gen.binaryText(), (id) => {
			const roll = sessionRoll(id)
			expect(roll).toBeGreaterThanOrEqual(0)
			expect(roll).toBeLessThan(1)
		})
	})
})
