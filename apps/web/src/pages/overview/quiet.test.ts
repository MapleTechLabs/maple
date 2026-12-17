import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { quietOf, reachesLastData } from "./Quiet"

const DAY = 86_400_000
const NOW = 100 * DAY
const START = NOW - DAY

describe("quietOf", () => {
	it("waits for presence: an unread or unknown probe never hides the cards", () => {
		expect(quietOf(null, START)).toBeNull()
		expect(
			quietOf(
				{
					traces: { status: "unknown", lastSeenMs: null },
					logs: { status: "absent", lastSeenMs: null },
				},
				START,
			),
		).toBeNull()
	})

	it("is Never when no signal ever arrived", () => {
		const quiet = quietOf(
			{ traces: { status: "absent", lastSeenMs: null }, logs: { status: "absent", lastSeenMs: null } },
			START,
		)
		expect(quiet?._tag).toBe("Never")
		expect(Arr.map(quiet?.rows ?? [], (row) => row.signal)).toEqual(["traces", "logs", "metrics"])
	})

	it("is Stopped at the latest signal when every signal predates the window", () => {
		const quiet = quietOf(
			{
				traces: { status: "present", lastSeenMs: NOW - 9 * DAY },
				logs: { status: "present", lastSeenMs: NOW - 10 * DAY },
			},
			START,
		)
		expect(quiet).toMatchObject({ _tag: "Stopped", lastSeenMs: NOW - 9 * DAY })
	})

	it("stays out of the way when any signal arrived inside the window", () => {
		expect(
			quietOf(
				{
					traces: { status: "present", lastSeenMs: NOW - 9 * DAY },
					logs: { status: "present", lastSeenMs: NOW - 60_000 },
				},
				START,
			),
		).toBeNull()
	})
})

describe("reachesLastData", () => {
	it("offers the range only while the picker's longest window covers the last data", () => {
		expect(reachesLastData(NOW - 9 * DAY, NOW)).toBe(true)
		expect(reachesLastData(NOW - 45 * DAY, NOW)).toBe(false)
	})
})
