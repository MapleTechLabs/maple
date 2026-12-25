import { describe, expect, it } from "vitest"
import { Array as Arr, Number as Num } from "effect"
import { isProbeDue } from "./FirstDataSweepService"
import { firstDataTimestamp } from "./first-data"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const HOUR = 3_600_000
const DAY = 24 * HOUR
const WINDOW_START = NOW - 30 * DAY

const seenAt = (firstSeenMs: number | null) => ({
	signals: ["traces"],
	firstSeenMs,
	windowStartMs: WINDOW_START,
})

it("firstDataTimestamp", () => {
	// never dates it before the org existed, since the data hour is floored
	expect.soft(firstDataTimestamp(seenAt(NOW - 5 * HOUR), NOW - 4.5 * HOUR, NOW)).toBe(NOW - 4.5 * HOUR)

	// uses now when the data may predate the window or ingest would refuse it as too old
	expect.soft(firstDataTimestamp(seenAt(WINDOW_START), null, NOW)).toBe(NOW)
	expect.soft(firstDataTimestamp(seenAt(NOW - 29.5 * DAY), null, NOW)).toBe(NOW)
	expect.soft(firstDataTimestamp(seenAt(null), null, NOW)).toBe(NOW)
})

describe("isProbeDue", () => {
	const FIRE = HOUR / 12
	const SIX_HOURS = 72
	/** The fires at which an org is probed in six hours of fires, each `lateMs` after its slot starts. */
	const probes = (orgId: string, sinceMs: number, lateMs = 0) =>
		Arr.filter(
			Arr.makeBy(SIX_HOURS, (fire) => fire),
			(fire) => isProbeDue(orgId, sinceMs, NOW + fire * FIRE + lateMs),
		)
	const orgs = Arr.makeBy(720, (index) => `org_${(index * 7919).toString(36)}`)

	it("probes a young org on every five-minute fire", () => {
		expect(probes("org_probe", NOW - DAY)).toHaveLength(SIX_HOURS)
	})

	it("probes an older org exactly once in six hours, also when fires are late", () => {
		const counts = (lateMs: number) =>
			Arr.dedupe(Arr.map(orgs, (orgId) => probes(orgId, NOW - 10 * DAY, lateMs).length))
		expect(counts(0)).toEqual([1])
		expect(counts(FIRE - 1)).toEqual([1])
	})

	it("spreads older orgs over the fires instead of the top of the hour", () => {
		const perFire = Arr.map(
			Arr.makeBy(SIX_HOURS, (fire) => fire),
			(fire) =>
				Arr.filter(orgs, (orgId) => isProbeDue(orgId, NOW - 10 * DAY, NOW + fire * FIRE)).length,
		)
		// 720 orgs over 72 fires is 10 each.
		expect(Arr.reduce(perFire, 0, Num.ReducerMax.combine)).toBeLessThan(30)
	})
})
