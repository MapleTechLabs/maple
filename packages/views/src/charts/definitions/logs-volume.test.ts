import { DateTime, Option, Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { buildLogsVolume, volumeTickLabel } from "./logs-volume"

const bucket = "2026-10-01 11:00:00"
const row = { bucket, INFO: 12_345 }

describe("logs volume tooltip", () => {
	test("prints counts compactly, as the y axis does", () => {
		const built = buildLogsVolume({
			_tag: "LogsVolume",
			buckets: [{ bucket, counts: { INFO: 12_345 } }],
			seriesKeys: ["INFO"],
			colors: { INFO: "#00f" },
			border: "#ccc",
			selection: null,
			isSelecting: false,
			timeZone: "UTC",
		})
		const point = {
			key: "INFO",
			markId: "bar",
			group: null,
			groupLabel: "",
			datum: {
				row,
				bucket,
				date: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
				severity: "INFO",
				value: 12_345,
				isTop: true,
			},
			datumIndex: 0,
			xValue: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
			yValue: 12_345,
			x: 0,
			y: 0,
			color: "#00f",
		}
		const tooltip = Option.getOrUndefined(built.tooltipOf([point]))
		expect(tooltip?._tag === "Bucket" ? Arr.map(tooltip.rows, (r) => r.value) : []).toEqual(["12.3K"])
	})

	test("lists the severities top slice first, then their total", () => {
		const counts = { ERROR: 3, WARN: 8, INFO: 120 }
		const built = buildLogsVolume({
			_tag: "LogsVolume",
			buckets: [{ bucket, counts }],
			seriesKeys: ["ERROR", "WARN", "INFO"],
			colors: {},
			border: "#ccc",
			selection: null,
			isSelecting: false,
			timeZone: "UTC",
		})
		const point = {
			key: "INFO",
			markId: "bar",
			group: null,
			groupLabel: "",
			datum: {
				row: { bucket, ...counts },
				bucket,
				date: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
				severity: "INFO",
				value: 120,
				isTop: true,
			},
			datumIndex: 0,
			xValue: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
			yValue: 120,
			x: 0,
			y: 0,
			color: "#00f",
		}
		const tooltip = Option.getOrUndefined(built.tooltipOf([point]))
		expect(
			tooltip?._tag === "Bucket"
				? { labels: Arr.map(tooltip.rows, (r) => r.label), total: tooltip.total }
				: null,
		).toEqual({ labels: ["INFO", "WARN", "ERROR"], total: "131" })
	})

	test("on a window of a day or more only the midnight tick names the day", () => {
		const context = {
			rangeMs: 2 * 24 * 60 * 60 * 1000,
			bucketSeconds: 3600,
			timeZone: "UTC",
			locale: "en-US",
		}
		const label = volumeTickLabel(context)
		expect([
			label(DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-01T21:00:00Z"))),
			label(DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-02T00:00:00Z"))),
			label(DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-02T03:00:00Z"))),
		]).toEqual(["9 PM", "Oct 2", "3 AM"])
	})

	test("daily buckets keep their dates", () => {
		const label = volumeTickLabel({
			rangeMs: 7 * 24 * 60 * 60 * 1000,
			bucketSeconds: 86_400,
			timeZone: "UTC",
			locale: "en-US",
		})
		expect(label(DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-02T00:00:00Z")))).toBe("Oct 2")
	})
})
