// @effect-diagnostics experimentalApiUsage:off
import * as Chart from "@maple/views/charts/chart"
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { metricStripLoading, selectableTile } from "../../page/kit/tools/metric-strip"
import { toolSpark, volumeSparkCell } from "../../page/kit/tools/spark"
import { toolPlotView } from "../../page/kit/tools/series-chart"
import { errorTone, shareCell } from "../../page/kit/tools/table"
import { MetricStripLoading, SelectableTile } from "./MetricStrip"
import { ToolSpark, VolumeSparkCell } from "./ToolSpark"
import { ToolPlot } from "./ToolPlot"
import { ShareCell } from "./ToolTable"

const ignore = () => "ignored"

describe("tool spark parity", () => {
	it.each([
		["a series", [1, 4, 2, 8]],
		["an empty row", []],
		["more than 24 buckets", Arr.range(1, 30)],
	] as const)("the Volume cell over %s", async (_, values) => {
		const options = { chartId: "spark-1", values, color: "rgb(1, 2, 3)" }
		expect(
			await parityDifference(
				(h) => volumeSparkCell(h, { ...options, toMessage: ignore }),
				(h) => VolumeSparkCell(h, { ...options, onMessage: ignore }),
			),
		).toBeNull()
	})

	it("a bare spark, unframed when empty", async () => {
		const options = {
			chartId: "spark-2",
			values: [],
			color: "red",
			className: "h-4",
			fillOpacity: [0.3, 0] as const,
		}
		expect(
			await parityDifference(
				(h) => toolSpark(h, { ...options, toMessage: ignore }),
				(h) => ToolSpark(h, { ...options, onMessage: ignore }),
			),
		).toBeNull()
	})
})

describe("metric strip parity", () => {
	it("the loading strip", async () => {
		expect(
			await parityDifference(
				(h) => metricStripLoading(h),
				(h) => MetricStripLoading(h),
			),
		).toBeNull()
	})

	it.each([
		["selected, with a subline and label", true, "p90 120ms", "P90 duration"],
		["unselected, no subline", false, null, undefined],
	] as const)("a selectable tile, %s", async (_, isSelected, subline, ariaLabel) => {
		const options = {
			eyebrow: "Duration",
			value: "360ms",
			spark: [1, 3, 2, 5],
			isSelected,
			onSelect: "pick",
			ariaLabel,
			className: "h-full",
		}
		expect(
			await parityDifference(
				(h) => selectableTile(h, { ...options, subline }),
				(h) => SelectableTile(h, { ...options, subline }),
			),
		).toBeNull()
	})
})

describe("share cell parity", () => {
	it.each([0, 0.004, 0.08, 0.4])("an error rate of %s", async (rate) => {
		const options = { ratio: rate, max: 0.4, label: `${rate * 100}%`, tone: errorTone(rate) }
		expect(
			await parityDifference(
				(h) => shareCell(h, options),
				(h) => ShareCell(h, options),
			),
		).toBeNull()
	})
})

describe("tool plot parity", () => {
	it.each([
		["one series", [{ key: "calls", label: "Calls", token: "--primary" }]],
		[
			"two series",
			[
				{ key: "calls", label: "Calls", token: "--primary" },
				{ key: "failed", label: "Failed", token: "--color-severity-error" },
			],
		],
	] as const)("%s", async (_, series) => {
		const inputs = {
			chartId: "mcp-plot",
			ariaLabel: "Tool calls",
			height: 220,
			rows: [
				{ bucket: "2026-11-01 09:30:00", calls: 3, failed: 1 },
				{ bucket: "2026-11-01 09:45:00", calls: 5, failed: 0 },
			],
			series,
			format: "number" as const,
			tickCount: 3,
			marginTop: 6,
			theme: { "--primary": "rgb(1, 2, 3)" },
			timeZone: "UTC",
		}
		expect(
			await parityDifference(
				(h) =>
					h.submodel({
						slotId: "mcp-plot",
						model: Chart.init(),
						view: toolPlotView,
						viewInputs: inputs,
						toParentMessage: ignore,
					}),
				(h) => ToolPlot(h, { ...inputs, model: Chart.init(), onMessage: ignore }),
			),
		).toBeNull()
	})
})
