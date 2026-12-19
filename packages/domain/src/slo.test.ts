import { describe, expect, it } from "vitest"
import { Number as Num, Array as Arr, Option } from "effect"
import {
	budgetHistory,
	budgetRemaining,
	burnRate,
	burnWindows,
	budgetState,
	severityState,
	SLO_BURN_TIERS,
	sliRatio,
	tierBreached,
	type SloBucket,
} from "./slo"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const [critical, warning, slow] = SLO_BURN_TIERS

describe("SLO math", () => {
	it("reads a 99.9% target's budget from the bad share", () => {
		// 2 bad in 1000 at 99.9%: twice the allowed rate, the whole budget and as much again.
		expect(burnRate({ total: 1000, good: 998 }, 99.9)).toBeCloseTo(2)
		expect(budgetRemaining({ total: 1000, good: 998 }, 99.9)).toBeCloseTo(-1)
		expect(budgetRemaining({ total: 10_000, good: 9_995 }, 99.9)).toBeCloseTo(0.5)
		expect(sliRatio({ total: 1000, good: 998 })).toBeCloseTo(0.998)
	})
})

/** One bucket per minute over the last `minutes` before `endMs`, `bad` of 1000 bad in each. */
const minuteBuckets = (endMs: number, minutes: number, bad: (minutesAgo: number) => number) =>
	Arr.makeBy(minutes, (index): SloBucket => {
		const minutesAgo = index + 1
		return { startMs: endMs - minutesAgo * MINUTE, total: 1000, good: 1000 - bad(minutesAgo) }
	})

describe("burn windows and tiers", () => {
	const endMs = Date.UTC(2026, 10, 6, 12, 0)

	it("tickets a 4x burn that lasts a day, which the faster tiers never see", () => {
		const windows = burnWindows(
			minuteBuckets(endMs, 1440, () => 4),
			endMs,
			99.9,
		)
		expect(tierBreached(critical, windows, 99.9)).toBe(false)
		expect(tierBreached(warning, windows, 99.9)).toBe(false)
		expect(tierBreached(slow, windows, 99.9)).toBe(true)
		expect(severityState("warning", windows, 99.9)).toBe("breach")
		expect(severityState("critical", windows, 99.9)).toBe("clear")
	})
})

describe("budgetHistory", () => {
	it("reads the trailing window at each hour, ending on the partial current hour", () => {
		const windowMs = 24 * HOUR
		const endMs = Date.UTC(2026, 10, 6, 12, 30)
		// Two days of hourly buckets; one bad hour 30h ago (in the first window only) and one 2h ago.
		const firstBucket = Date.UTC(2026, 10, 4, 13)
		const buckets = Arr.makeBy(48, (index): SloBucket => {
			const startMs = firstBucket + index * HOUR
			const bad = startMs === Date.UTC(2026, 10, 5, 6) || startMs === Date.UTC(2026, 10, 6, 10) ? 50 : 0
			return { startMs, total: 1000, good: 1000 - bad }
		})
		const points = budgetHistory({ buckets, bucketMs: HOUR, windowMs, endMs, targetPercent: 99 })

		expect(points).toHaveLength(24)
		expect(points[points.length - 1]?.atMs).toBe(endMs)
		expect(points[0]?.atMs).toBe(Date.UTC(2026, 10, 5, 14))
		// 24 000 events allow 240 bad at 99%. The window ending at 14:00 on day 5 still holds
		// the 06:00 bad hour: 50/240 spent.
		expect(points[0]?.budgetRemaining).toBeCloseTo(1 - 50 / 240)
		// The latest window holds only the 10:00 bad hour.
		expect(points[points.length - 1]?.budgetRemaining).toBeCloseTo(1 - 50 / 240)
		// The bad hour's own point burns 5% / 1% = 5x.
		const badPoint = Arr.findFirst(points, (point) => point.atMs === Date.UTC(2026, 10, 6, 11))
		expect(
			Option.map(badPoint, (point) => [Num.round(point.burnRate * 100, 0) / 100, point.sli]),
		).toEqual(Option.some([5, 0.95]))
	})
})

describe("budgetState", () => {
	it("holds a spent budget's warning until the budget is back by a margin", () => {
		expect(budgetState({ total: 1_000_000, good: 998_000 }, 99.9)).toBe("breach")
		// 99.5% used: back above zero, not yet by 2%.
		expect(budgetState({ total: 1_000_000, good: 999_005 }, 99.9)).toBe("hold")
		expect(budgetState({ total: 1_000_000, good: 999_500 }, 99.9)).toBe("clear")
		// The failures that spent it aged out down to one, which still overspends: not recovered,
		// so an open warning stays open, and one failure alone still opens nothing.
		expect(budgetState({ total: 500, good: 499 }, 99.9)).toBe("hold")
		expect(budgetState({ total: 0, good: 0 }, 99.9)).toBe("clear")
	})
})
