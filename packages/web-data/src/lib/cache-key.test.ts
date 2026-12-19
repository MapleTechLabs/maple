import { expect, it } from "vitest"

import { encodeKey } from "./cache-key"

it("encodeKey", () => {
	// is order-insensitive across object keys
	expect.soft(encodeKey({ a: 1, b: 2 })).toBe(encodeKey({ b: 2, a: 1 }))

	// drops undefined values
	expect.soft(encodeKey({ a: 1, b: undefined })).toBe(encodeKey({ a: 1 }))

	// snaps timestamps to the 15s grid
	expect
		.soft(encodeKey({ startTime: "2026-03-08 14:30:07" }))
		.toBe(encodeKey({ startTime: "2026-03-08 14:30:00" }))
})
