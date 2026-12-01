// @effect-diagnostics experimentalApiUsage:off
import * as Chart from "@maple/views/charts/chart"
import { parityDifference } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { metricStripLoading, selectableTile } from "../../page/kit/tools/metric-strip"
import { toolSpark, volumeSparkCell } from "../../page/kit/tools/spark"
import { toolPlotView } from "../../page/kit/tools/series-chart"
import { errorTone, shareCell } from "../../page/kit/tools/table"
import { facetSelect, initFacetSelect, toolFilterToolbar } from "../../page/kit/tools/toolbar"
import type { HtmlBuilder } from "foldkit/html"
import type { Html } from "@effect/ui/html"
import { MetricStripLoading, SelectableTile } from "./MetricStrip"
import { ToolSpark, VolumeSparkCell } from "./ToolSpark"
import { ToolPlot } from "./ToolPlot"
import { ShareCell } from "./ToolTable"
import { FacetSelect, ToolToolbar } from "./ToolToolbar"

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

	const tile = {
		eyebrow: "Duration",
		value: "360ms",
		spark: [1, 3, 2, 5],
		onSelect: "pick",
		className: "h-full",
	}

	it("a selected tile with a subline and a label", async () => {
		const options = { ...tile, isSelected: true, ariaLabel: "P90 duration" }
		expect(
			await parityDifference(
				(h) => selectableTile(h, { ...options, subline: h.span([], ["p90 120ms"]) }),
				(h) => SelectableTile(h, { ...options, subline: h.span.children("p90 120ms") }),
			),
		).toBeNull()
	})

	it("an unselected tile with no subline", async () => {
		const options = { ...tile, isSelected: false, subline: null }
		expect(
			await parityDifference(
				(h) => selectableTile(h, options),
				(h) => SelectableTile(h, options),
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

describe("tool toolbar parity", () => {
	const options = [
		{ name: "curl", count: 279 },
		{ name: "Claude Code", count: 95 },
	]
	const foldkitSelect = (h: HtmlBuilder<unknown>, value: string | undefined, withIcon: boolean) => {
		const config = {
			label: "client",
			value,
			options,
			model: initFacetSelect("mcp-client-select", value),
			toMessage: ignore,
		}
		return withIcon
			? facetSelect(h, { ...config, optionIcon: (name: string) => h.span([], [name]) })
			: facetSelect(h, config)
	}
	const nativeSelect = (h: Html.H<unknown>, value: string | undefined, withIcon: boolean) =>
		FacetSelect(h, {
			id: "mcp-client-select",
			label: "client",
			value,
			options,
			onPick: ignore,
			optionIcon: withIcon ? (name) => h.span.children(name) : undefined,
		})

	it.each([
		["no value, no icon", undefined, false],
		["a value with its icon", "curl", true],
	] as const)("a facet select with %s", async (_, value, withIcon) => {
		expect(
			await parityDifference(
				(h) => foldkitSelect(h, value, withIcon),
				(h) => nativeSelect(h, value, withIcon),
			),
		).toBeNull()
	})

	it("a disabled facet select with no options", async () => {
		expect(
			await parityDifference(
				(h) =>
					facetSelect(h, {
						label: "kind",
						value: undefined,
						options: [],
						model: initFacetSelect("mcp-kind-select", undefined),
						toMessage: ignore,
					}),
				(h) =>
					FacetSelect(h, {
						id: "mcp-kind-select",
						label: "kind",
						value: undefined,
						options: [],
						onPick: ignore,
					}),
			),
		).toBeNull()
	})

	it.each([
		["the filters alone, waiting", false, true],
		["a search and failing-only", true, false],
	] as const)("%s", async (_, withSearch, isWaiting) => {
		const search = { value: "sql", inputId: "mcp-tools-search", onInput: ignore, onClear: "clear" }
		const base = { isFailingOnly: withSearch, onToggleFailingOnly: "toggle", isWaiting }
		expect(
			await parityDifference(
				(h) => {
					const config = { ...base, selects: [foldkitSelect(h, "curl", false)] }
					return toolFilterToolbar(h, withSearch ? { ...config, nameSearch: search } : config)
				},
				(h) =>
					ToolToolbar(h, {
						...base,
						selects: [nativeSelect(h, "curl", false)],
						nameSearch: withSearch ? search : undefined,
					}),
			),
		).toBeNull()
	})
})
