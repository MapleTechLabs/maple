import { describe, it, expect } from "vitest"
import { normalizeEvents } from "./replay-events"

const ev = (timestamp: number, tag: string) => ({ timestamp, tag })

describe("normalizeEvents", () => {
	it("drops exact duplicates from overwritten/re-presigned chunks", () => {
		const events = [ev(1000, "a"), ev(1000, "a"), ev(2000, "b")]
		expect(normalizeEvents(events)).toEqual([ev(1000, "a"), ev(2000, "b")])
	})

	it("drops duplicates that only meet once a scrambled stream is sorted", () => {
		const events = [
			ev(12_465_000, "stale"),
			ev(1000, "start"),
			ev(12_465_000, "stale"),
			ev(42_000, "end"),
		]
		expect(normalizeEvents(events)).toEqual([
			ev(1000, "start"),
			ev(42_000, "end"),
			ev(12_465_000, "stale"),
		])
	})
})
