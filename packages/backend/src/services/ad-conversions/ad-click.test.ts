import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { decodeAdClick } from "./ad-click"

const NOW = 1_764_000_000_000
const DAY = 86_400_000
const click = { type: "gclid", id: "Cj0K_x-9", clickTime: NOW - DAY }

describe("decodeAdClick", () => {
	it("rejects forged or stale input with a reason and keeps none of it", () => {
		const unreadable = { _tag: "Invalid", reason: "invalid_shape" }
		const expired = { _tag: "Invalid", reason: "outside_window" }
		expect(decodeAdClick({ adClick: { ...click, id: `=cmd|${Str.repeat(1000)("x")}` } }, NOW)).toEqual(
			unreadable,
		)
		expect(decodeAdClick({ adClick: { ...click, type: "fbclid" } }, NOW)).toEqual(unreadable)
		expect(decodeAdClick({ adClick: { ...click, clickTime: NOW - 91 * DAY } }, NOW)).toEqual(expired)
		expect(decodeAdClick({ adClick: { ...click, clickTime: NOW + DAY } }, NOW)).toEqual(expired)
	})
})
