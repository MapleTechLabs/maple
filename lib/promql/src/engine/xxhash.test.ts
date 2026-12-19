import { describe, expect, it } from "vitest"
import { labelsHash, xxhash64 } from "./xxhash"

describe("xxhash64", () => {
	it("hashes labels in name order, each string length-prefixed, as Prometheus' stringlabels does", () => {
		const bytes = new Uint8Array([1, 0x61, 1, 0x31, 1, 0x62, 1, 0x32])
		expect(labelsHash({ b: "2", a: "1" })).toBe(xxhash64(bytes))
		const long = "x".repeat(200)
		const prefixed = new Uint8Array([1, 0x6b, 200, ...new TextEncoder().encode(long)])
		expect(labelsHash({ k: long })).toBe(xxhash64(prefixed))
		const longer = "y".repeat(300)
		const wide = new Uint8Array([1, 0x6b, 255, 44, 1, 0, ...new TextEncoder().encode(longer)])
		expect(labelsHash({ k: longer })).toBe(xxhash64(wide))
	})
})
