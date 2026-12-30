import { describe, expect, it } from "vitest"
import {
	localCalendarDate,
	bucketTimeline,
	BUCKET_POLICIES,
	alertIntervalsFitting,
	alertRuleIntervalMinutes,
	nextSlowerAlertInterval,
	isAlertRuleDue,
	computeBucketSeconds,
	computeBucketSecondsForRange,
	computeBucketSecondsForWidth,
	computeBucketSecondsForWidthRange,
	relativeRangeSeconds,
	resolveRelativeRange,
	resolveRelativeRangeToWarehouse,
	resolveTimeRangeWindow,
	snapRangeForCache,
	isCalendarAlignedShorthand,
	isZoneDependentShorthand,
	timeZoneOffsetMs,
} from "./datetime"
import { DateTime as DT, Array as Arr, Option } from "effect"

describe("computeBucketSeconds", () => {
	it("clamps to the finest rung for windows narrower than a bucket", () => {
		expect(computeBucketSeconds(0, 30_000)).toBe(60)
		expect(computeBucketSeconds(0, 0)).toBe(60)
	})
})

it("computeBucketSecondsForRange", () => {
	// falls back rather than throwing on absent, unparseable or inverted ranges
	expect.soft(computeBucketSecondsForRange(undefined, "2026-02-01 00:00:00")).toBe(300)
	expect.soft(computeBucketSecondsForRange("2026-02-01 00:00:00", undefined)).toBe(300)
	expect.soft(computeBucketSecondsForRange("not a date", "2026-02-01 00:00:00")).toBe(300)
	// endTime <= startTime is inverted, not a zero-width window.
	expect.soft(computeBucketSecondsForRange("2026-02-01 06:00:00", "2026-02-01 00:00:00")).toBe(300)

	// honors the rawSql floor through the policy name
	expect
		.soft(computeBucketSecondsForRange("2026-02-01 00:00:00", "2026-02-01 00:30:00", "rawSql"))
		.toBe(300)
	expect
		.soft(computeBucketSecondsForRange("2026-02-01 00:00:00", "2026-02-01 06:00:00", "rawSql"))
		.toBe(900)
})

it("computeBucketSecondsForWidth", () => {
	// keeps at least minBuckets over a short window
	// 5 minutes at any width: 300/30 = 10s → 1m rung → 5 buckets < 6 → still 1m (the floor).
	expect.soft(computeBucketSecondsForWidth(0, 5 * 60_000, { maxDataPoints: 30 })).toBe(60)
	// 30 minutes @ 30px → 60s → 30 buckets, fine.
	expect.soft(computeBucketSecondsForWidth(0, 30 * 60_000, { maxDataPoints: 30 })).toBe(60)

	// string form falls back to the chart policy width for a bad range
	expect
		.soft(computeBucketSecondsForWidthRange(undefined, "2026-02-01 00:00:00", { maxDataPoints: 800 }))
		.toBe(BUCKET_POLICIES.chart.fallbackSeconds)
	expect
		.soft(
			computeBucketSecondsForWidthRange("2026-02-01 12:00:00", "2026-02-01 00:00:00", {
				maxDataPoints: 800,
			}),
		)
		.toBe(BUCKET_POLICIES.chart.fallbackSeconds)
	expect
		.soft(
			computeBucketSecondsForWidthRange("2026-02-01 00:00:00", "2026-02-01 12:00:00", {
				maxDataPoints: 800,
			}),
		)
		.toBe(60)
})

describe("alertRuleIntervalMinutes", () => {
	it("uses the picked interval over the window's fifth", () => {
		expect(alertRuleIntervalMinutes({ windowMinutes: 60, evaluationIntervalMinutes: 1 })).toBe(1)
		expect(alertRuleIntervalMinutes({ windowMinutes: 60, evaluationIntervalMinutes: 30 })).toBe(30)
		expect(alertRuleIntervalMinutes({ windowMinutes: 15, evaluationIntervalMinutes: null })).toBe(3)
	})
})

describe("alertIntervalsFitting", () => {
	it("keeps a fifth of each limit spare", () => {
		expect(alertIntervalsFitting(900)).toEqual([1, 5, 10, 15, 30, 60])
		expect(alertIntervalsFitting(4_500)).toEqual([5, 10, 15, 30, 60])
		expect(alertIntervalsFitting(7_800)).toEqual([5, 10, 15, 30, 60])
		expect(alertIntervalsFitting(15_000)).toEqual([10, 15, 30, 60])
		expect(alertIntervalsFitting(21_000)).toEqual([])
	})
})

describe("nextSlowerAlertInterval", () => {
	it("stops at the window, so slowing down never skips data", () => {
		expect(nextSlowerAlertInterval(1, 5, "time")).toBe(5)
		expect(nextSlowerAlertInterval(5, 5, "time")).toBeNull()
		expect(nextSlowerAlertInterval(1, 4, "time")).toBeNull()
	})
})

describe("isAlertRuleDue", () => {
	const minute = (n: number) => n * 60_000
	const base = { ruleId: "rule-a", intervalMinutes: 3, updatedAt: 0 }

	it("does not run a rule twice for one window, or again for an older one", () => {
		const claimed = { ...base, intervalMinutes: 1, lastClaimedAt: minute(1000) + 2_000 }
		expect(isAlertRuleDue({ ...claimed, windowEndMs: minute(999) })).toBe(false)
		expect(isAlertRuleDue({ ...claimed, windowEndMs: minute(1000) })).toBe(false)
		expect(isAlertRuleDue({ ...claimed, windowEndMs: minute(1001) })).toBe(true)
	})

	it("runs a rule edited since its last claim on the next tick", () => {
		const notDue = Option.getOrThrow(
			Arr.findFirst(
				[1001, 1002, 1003],
				(n) => !isAlertRuleDue({ ...base, lastClaimedAt: minute(1000), windowEndMs: minute(n) }),
			),
		)
		expect(
			isAlertRuleDue({
				...base,
				updatedAt: minute(1000) + 1,
				lastClaimedAt: minute(1000),
				windowEndMs: minute(notDue),
			}),
		).toBe(true)
	})
})

describe("bucketTimeline", () => {
	it("keeps the trailing partial bucket (floors the end)", () => {
		expect(bucketTimeline(Date.UTC(2026, 1, 1, 0, 0, 0), Date.UTC(2026, 1, 1, 0, 12, 30), 300)).toEqual([
			"2026-02-01T00:00:00.000Z",
			"2026-02-01T00:05:00.000Z",
			"2026-02-01T00:10:00.000Z",
		])
	})
})

describe("relativeRangeSeconds", () => {
	it("rejects malformed shorthand", () => {
		for (const bad of ["", "d", "7", "7x", "-7d", "0d", "7 d", "last week"]) {
			expect(relativeRangeSeconds(bad)).toBeNull()
		}
	})
})

describe("resolveRelativeRange", () => {
	it("clamps across a year boundary too", () => {
		const march31 = localCalendarDate(2026, 2, 31, 12, 0, 0).getTime()
		const start = DT.toDateUtc(DT.makeUnsafe(resolveRelativeRange("13mo", march31)!.startMs))
		expect(start.getFullYear()).toBe(2025)
		expect(start.getMonth()).toBe(1)
		expect(start.getDate()).toBe(28)
	})
})

describe("resolveRelativeRangeToWarehouse", () => {
	it("propagates null for invalid shorthand", () => {
		expect(resolveRelativeRangeToWarehouse("nope")).toBeNull()
	})
})

describe("calendar arithmetic in an IANA zone", () => {
	it("reports the offset with its sign and across DST", () => {
		expect.soft(timeZoneOffsetMs("Asia/Tokyo", Date.parse("2026-03-08T14:30:00Z"))).toBe(9 * 3_600_000)
		expect
			.soft(timeZoneOffsetMs("America/New_York", Date.parse("2026-01-15T12:00:00Z")))
			.toBe(-5 * 3_600_000)
		expect
			.soft(timeZoneOffsetMs("America/New_York", Date.parse("2026-07-15T12:00:00Z")))
			.toBe(-4 * 3_600_000)
		expect.soft(timeZoneOffsetMs("UTC", Date.parse("2026-07-15T12:00:00.750Z"))).toBe(0)

		{
			// counts day presets on the calendar across a DST change
			// 00:30 EDT on Mar 14 (04:30Z); six 24h steps back is 23:30 EST on Mar 7,
			// which would have made "7d" eight calendar days.
			const now = Date.parse("2026-03-14T04:30:00Z")
			expect
				.soft(resolveRelativeRange("7d", now, "America/New_York")!.startMs)
				.toBe(Date.parse("2026-03-08T05:00:00Z"))
		}
		{
			// keeps a calendar-aligned start when snapping for the cache
			const now = Date.parse("2026-03-10T12:07:00Z")
			const resolved = resolveRelativeRangeToWarehouse("7d", now, "Asia/Tokyo")!
			const snapped = snapRangeForCache(resolved, { anchoredStart: true })
			expect.soft(snapped.startTime).toBe(resolved.startTime)
			expect.soft(snapped.endTime).not.toBe(resolved.endTime)
			expect.soft(isCalendarAlignedShorthand("7d")).toBe(true)
			expect.soft(isCalendarAlignedShorthand("2w")).toBe(true)
			expect.soft(isCalendarAlignedShorthand("today")).toBe(true)
			expect.soft(isCalendarAlignedShorthand("12h")).toBe(false)
			// A month start keeps the time of day, so it must slide with the snapped end.
			expect.soft(isCalendarAlignedShorthand("1mo")).toBe(false)
		}
	})

	it("flags a shorthand as zone-dependent exactly when its window differs across zones", () => {
		for (const shorthand of ["today", "7d", "2w", "1mo", "15m", "12h"] as const) {
			// Nov 10 2026, after LA's DST change, so a month start differs by an hour too.
			const now = Date.parse("2026-11-10T18:00:00Z")
			const la = resolveRelativeRange(shorthand, now, "America/Los_Angeles")
			const tokyo = resolveRelativeRange(shorthand, now, "Asia/Tokyo")
			expect
				.soft(isZoneDependentShorthand(shorthand), String(shorthand))
				.toBe(la?.startMs !== tokyo?.startMs)
		}
	})
})

describe("query window boundaries", () => {
	it.each(["7d", "1w"])("keeps %s within the list limit on the long autumn day", (preset) => {
		const now = Date.parse("2026-10-25T22:30:00Z")
		const range = resolveRelativeRange(preset, now, "Europe/Berlin")
		expect(range).toEqual({ startMs: Date.parse("2026-10-18T22:30:00Z"), endMs: now })
	})
	it("keeps a positive anchored window before the first snap boundary", () => {
		const range = { startTime: "2026-12-01 00:00:00", endTime: "2026-12-01 00:00:01" }
		expect(snapRangeForCache(range, { anchoredStart: true })).toEqual(range)
	})
	it("preserves fractional durations when flooring a rolling window", () => {
		expect(
			snapRangeForCache({
				startTime: "2026-02-01 10:00:00.000",
				endTime: "2026-02-01 10:01:00.500",
			}),
		).toEqual({ startTime: "2026-02-01 09:59:59.500", endTime: "2026-02-01 10:01:00" })
	})
	it.each(["today", "1d", "7d", "1w"])("keeps a stable capped %s key across clock rollback", (value) => {
		const nowMs = Date.parse("2026-10-25T22:30:01Z")
		const range = { type: "relative", value } as const
		const timeZone = "Europe/Berlin"
		const first = resolveTimeRangeWindow(range, { nowMs, timeZone })
		expect(first).toEqual({
			startTime: value === "today" || value === "1d" ? "2026-10-24 22:30:00" : "2026-10-18 22:30:00",
			endTime: "2026-10-25 22:30:00",
		})
		expect(resolveTimeRangeWindow(range, { nowMs: nowMs + 1000, timeZone })).toEqual(first)
		expect(resolveTimeRangeWindow(range, { nowMs, timeZone, snap: false })?.endTime).toBe(
			"2026-10-25 22:30:01",
		)
	})
	it("covers a positive subsecond interval without widening an empty one", () => {
		const startTime = "2026-12-01T00:00:00.100Z"
		const endTime = "2026-12-01T00:00:00.800Z"
		const second = { startTime: "2026-12-01 00:00:00", endTime: "2026-12-01 00:00:01" }
		expect(resolveTimeRangeWindow({ type: "absolute", startTime, endTime })).toEqual(second)
		expect(resolveTimeRangeWindow({ type: "absolute", startTime, endTime: startTime })?.endTime).toBe(
			second.startTime,
		)
		for (const snap of [true, false]) {
			expect(
				resolveTimeRangeWindow(
					{ type: "relative", value: "today" },
					{
						nowMs: Date.parse(startTime),
						timeZone: "UTC",
						snap,
					},
				),
			).toEqual(second)
		}
	})
	it("reserves the engine's partial leading bucket as well as the inclusive endpoint", () => {
		const options = { maxDataPoints: 1000 }
		const bucket = computeBucketSecondsForWidth(0, 60_000_000, options)
		expect(bucketTimeline(0, 60_000_000, bucket).length).toBeLessThanOrEqual(1000)
		expect(computeBucketSecondsForWidth(1, 60_000_001, options)).toBe(120)
		expect(computeBucketSecondsForWidth(1000, 60_000_000, options)).toBe(120)
		expect(computeBucketSecondsForWidth(1000, 59_941_000, options)).toBe(60)
	})
})
