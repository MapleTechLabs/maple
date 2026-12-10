import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import { toVolumeBuckets, volumePointsOf } from "./log-volume"

const at = (iso: string) => Date.parse(iso)
const FIVE_MINUTES = 300

describe("log volume buckets", () => {
	test("a window that starts mid-bucket begins at its first full bucket, as the dashboard's read does", () => {
		const points = volumePointsOf(
			[
				{ bucketMs: at("2026-10-01T10:00:00Z"), groupName: "INFO", count: 1 },
				{ bucketMs: at("2026-10-01T10:05:00Z"), groupName: "INFO", count: 40 },
			],
			{
				startMs: at("2026-10-01T10:02:30Z"),
				endMs: at("2026-10-01T10:15:00Z"),
				bucketSeconds: FIVE_MINUTES,
			},
		)
		expect(Arr.map(points, (point) => point.bucket)).toEqual([
			"2026-10-01T10:05:00.000Z",
			"2026-10-01T10:10:00.000Z",
			"2026-10-01T10:15:00.000Z",
		])
		expect(points[0]?.series).toEqual({ INFO: 40 })
		expect(points[1]?.series).toEqual({})
	})

	test("a near-empty leading bucket before real volume is trimmed; a quiet one between busy ones stays", () => {
		const points = volumePointsOf(
			[
				{ bucketMs: at("2026-10-01T10:00:00Z"), groupName: "INFO", count: 1 },
				{ bucketMs: at("2026-10-01T10:05:00Z"), groupName: "INFO", count: 500 },
				{ bucketMs: at("2026-10-01T10:10:00Z"), groupName: "INFO", count: 2 },
				{ bucketMs: at("2026-10-01T10:15:00Z"), groupName: "INFO", count: 480 },
			],
			{
				startMs: at("2026-10-01T10:00:00Z"),
				endMs: at("2026-10-01T10:15:00Z"),
				bucketSeconds: FIVE_MINUTES,
			},
		)
		expect(Arr.map(points, (point) => point.series["INFO"])).toEqual([500, 2, 480])
	})

	test("an empty window is every bucket, zero-filled", () => {
		const points = volumePointsOf([], {
			startMs: at("2026-10-01T10:00:00Z"),
			endMs: at("2026-10-01T10:10:00Z"),
			bucketSeconds: FIVE_MINUTES,
		})
		expect(points).toHaveLength(3)
		expect(Arr.every(toVolumeBuckets(points), (bucket) => Rec.isEmptyRecord(bucket.counts))).toBe(true)
	})

	test("one severity spelled three ways folds into one count", () => {
		expect(
			toVolumeBuckets([
				{ bucket: "2026-10-01T10:00:00.000Z", series: { INFO: 3, Info: 2, info: 1, warn: 4 } },
			]),
		).toEqual([{ bucket: "2026-10-01T10:00:00.000Z", counts: { INFO: 6, WARN: 4 } }])
	})
})
