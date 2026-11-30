import { Option, Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import { buildLogsVolume } from "./logs-volume"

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
			datum: { row, bucket, date: new Date(0), severity: "INFO", value: 12_345, isTop: true },
			datumIndex: 0,
			xValue: new Date(0),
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
				date: new Date(0),
				severity: "INFO",
				value: 120,
				isTop: true,
			},
			datumIndex: 0,
			xValue: new Date(0),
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
})
