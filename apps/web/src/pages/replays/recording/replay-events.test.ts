import { it, expect } from "vitest"
import { normalizeEvents } from "./replay-events"

const ev = (timestamp: number, tag: string) => ({ timestamp, tag })

it("normalizeEvents", () => {
	{
		// drops exact duplicates from overwritten/re-presigned chunks
		const events = [ev(1000, "a"), ev(1000, "a"), ev(2000, "b")]
		expect.soft(normalizeEvents(events)).toEqual([ev(1000, "a"), ev(2000, "b")])
	}
	{
		// drops duplicates that only meet once a scrambled stream is sorted
		const events = [
			ev(12_465_000, "stale"),
			ev(1000, "start"),
			ev(12_465_000, "stale"),
			ev(42_000, "end"),
		]
		expect
			.soft(normalizeEvents(events))
			.toEqual([ev(1000, "start"), ev(42_000, "end"), ev(12_465_000, "stale")])
	}
})
