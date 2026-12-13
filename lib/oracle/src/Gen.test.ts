import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Result } from "effect"
import * as Gen from "./Gen"

describe("property checks", () => {
	it("shrinks a thrown assertion and replays the same counterexample", () => {
		const input = Gen.int(0, 100)
		const property = (n: number) => expect(n).toBeLessThan(4)
		const result = Result.try(() => Gen.assert(input, property, { seed: 42 }))
		const message = Result.isFailure(result) ? String(result.failure) : ""
		expect(message).toContain("Shrunk input: 4")
		const replay = /Replay: (.+)/.exec(message)?.[1]
		expect(replay).toBeDefined()
		expect(() => Gen.assert(input, property, { replay })).toThrow("Shrunk input: 4")
	})

	it("awaits and shrinks rejected assertions", async () => {
		await expect(
			Gen.assertAsync(Gen.int(0, 100), async (n) => expect(n).toBeLessThan(4), { seed: 42 }),
		).rejects.toThrow("Shrunk input: 4")
	})

	it("rejects false and honors the run budget for passing checks", () => {
		expect(() => Gen.assert(Gen.boolean, () => false)).toThrow("Replay:")
		let runs = 0
		Gen.assert(
			Gen.boolean,
			() => {
				runs++
			},
			{ runs: 15 },
		)
		expect(runs).toBe(15)
	})
})

describe("generators", () => {
	const options = { seed: 42, count: 100 }
	it("can draw long histories and reproduce them from a seed", () => {
		const histories = Gen.array(Gen.boolean, { minLength: 2, maxLength: 80 })
		const samples = Gen.sample(histories, options)
		expect(Arr.some(samples, (xs) => xs.length > 10)).toBe(true)
		expect(Arr.every(samples, (xs) => xs.length >= 2 && xs.length <= 80)).toBe(true)
		expect(Gen.sample(histories, options)).toEqual(samples)
	})

	it("distinguishes omitted keys from present undefined while retaining required keys", () => {
		const row = Gen.partial({ id: Gen.integer, key: Gen.Constant(undefined) }, ["id"])
		const rows = Gen.sample(row, options)
		expect(Arr.every(rows, (r) => "id" in r)).toBe(true)
		expect(Arr.some(rows, (r) => "key" in r)).toBe(true)
		expect(Arr.some(rows, (r) => !("key" in r))).toBe(true)
	})

	it("generates lone surrogates only when requested", () => {
		const malformed = (text: string) => /\p{Surrogate}/u.test(text)
		expect(Arr.some(Gen.sample(Gen.binaryText(), options), malformed)).toBe(true)
		expect(Arr.some(Gen.sample(Gen.unicodeText(), options), malformed)).toBe(false)
	})

	it("rejects an empty set of choices before sampling", () => {
		expect(() => Gen.pick([])).toThrow(RangeError)
	})

	it("never picks a zero-weight branch and honors fractional weights", () => {
		const branch = (name: string) => Gen.Constant(name)
		const picks = Gen.sample(
			Gen.weighted(
				{ weight: 0, arbitrary: branch("never") },
				{ weight: 0.25, arbitrary: branch("rare") },
				{ weight: 0, arbitrary: branch("never") },
				{ weight: 0.75, arbitrary: branch("common") },
			),
			{ seed: 42, count: 400 },
		)
		expect(Arr.contains(picks, "never")).toBe(false)
		const rare = Arr.filter(picks, (p) => p === "rare").length
		expect(rare).toBeGreaterThan(40)
		expect(rare).toBeLessThan(200)
	})

	it("keeps the middle of a 1:98:1 split, and tiny equal weights even", () => {
		const branch = (name: string) => Gen.Constant(name)
		const count = (picks: ReadonlyArray<string>, name: string) =>
			Arr.filter(picks, (p) => p === name).length
		const split = Gen.sample(
			Gen.weighted(
				{ weight: 1, arbitrary: branch("low") },
				{ weight: 98, arbitrary: branch("middle") },
				{ weight: 1, arbitrary: branch("high") },
			),
			{ seed: 42, count: 10_000 },
		)
		expect(count(split, "middle")).toBeGreaterThan(9_400)
		const tiny = Gen.sample(
			Gen.weighted(
				{ weight: Number.MIN_VALUE, arbitrary: branch("a") },
				{ weight: Number.MIN_VALUE, arbitrary: branch("b") },
			),
			{ seed: 42, count: 4_000 },
		)
		expect(count(tiny, "a")).toBeGreaterThan(1_600)
		expect(count(tiny, "a")).toBeLessThan(2_400)
		const swamped = Gen.sample(
			Gen.weighted(...Arr.makeBy(10, () => ({ weight: 1, arbitrary: branch("tiny") })), {
				weight: 1_000_000,
				arbitrary: branch("huge"),
			}),
			{ seed: 42, count: 10_000 },
		)
		expect(count(swamped, "tiny")).toBeLessThan(20)
	})

	it("rejects invalid weights before sampling", () => {
		const one = { weight: 1, arbitrary: Gen.boolean }
		expect(() => Gen.weighted({ ...one, weight: 0 })).toThrow(RangeError)
		expect(() => Gen.weighted(one, { ...one, weight: -1 })).toThrow(RangeError)
		expect(() => Gen.weighted(one, { ...one, weight: Number.NaN })).toThrow(RangeError)
		expect(() => Gen.weighted(one, { ...one, weight: Number.POSITIVE_INFINITY })).toThrow(RangeError)
		expect(() =>
			Gen.weighted({ ...one, weight: Number.MAX_VALUE }, { ...one, weight: Number.MAX_VALUE }),
		).toThrow(RangeError)
	})
})
