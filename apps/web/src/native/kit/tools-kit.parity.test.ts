// @effect-diagnostics experimentalApiUsage:off
import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml } from "@maple/views/parity/render"
import { Array as Arr, pipe, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { Html } from "@effect/ui/html"
import { MetricStripLoading, SelectableTile } from "./MetricStrip"
import { ToolSpark, VolumeSparkCell } from "./ToolSpark"
import { ToolPlot } from "./ToolPlot"
import { ShareCell } from "./ToolTable"
import { errorTone } from "./tools/error-tone"
import { FacetSelect, ToolToolbar } from "./ToolToolbar"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/tools-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

const ignore = () => "ignored"

describe("tool spark parity", () => {
	it.each([
		["a series", [1, 4, 2, 8]],
		["an empty row", []],
		["more than 24 buckets", Arr.range(1, 30)],
	] as const)("the Volume cell over %s", async (_, values) => {
		const options = { chartId: "spark-1", values, color: "rgb(1, 2, 3)" }
		await expectHeld((h) => VolumeSparkCell(h, { ...options, onMessage: ignore }))
	})

	it("a bare spark, unframed when empty", async () => {
		const options = {
			chartId: "spark-2",
			values: [],
			color: "red",
			className: "h-4",
			fillOpacity: [0.3, 0] as const,
		}
		await expectHeld((h) => ToolSpark(h, { ...options, onMessage: ignore }))
	})
})

describe("metric strip parity", () => {
	it("the loading strip", async () => {
		await expectHeld((h) => MetricStripLoading(h))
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
		await expectHeld((h) => SelectableTile(h, { ...options, subline: h.span.children("p90 120ms") }))
	})

	it("an unselected tile with no subline", async () => {
		const options = { ...tile, isSelected: false, subline: null }
		await expectHeld((h) => SelectableTile(h, options))
	})
})

describe("share cell parity", () => {
	it.each([0, 0.004, 0.08, 0.4])("an error rate of %s", async (rate) => {
		const options = { ratio: rate, max: 0.4, label: `${rate * 100}%`, tone: errorTone(rate) }
		await expectHeld((h) => ShareCell(h, options))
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
		await expectHeld((h) => ToolPlot(h, { ...inputs, model: Chart.init(), onMessage: ignore }))
	})
})

describe("tool toolbar parity", () => {
	const options = [
		{ name: "curl", count: 279 },
		{ name: "Claude Code", count: 95 },
	]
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
		await expectHeld((h) => nativeSelect(h, value, withIcon))
	})

	it("a disabled facet select with no options", async () => {
		await expectHeld((h) =>
			FacetSelect(h, {
				id: "mcp-kind-select",
				label: "kind",
				value: undefined,
				options: [],
				onPick: ignore,
			}),
		)
	})

	it.each([
		["the filters alone, waiting", false, true],
		["a search and failing-only", true, false],
	] as const)("%s", async (_, withSearch, isWaiting) => {
		const search = { value: "sql", inputId: "mcp-tools-search", onInput: ignore, onClear: "clear" }
		const base = { isFailingOnly: withSearch, onToggleFailingOnly: "toggle", isWaiting }
		await expectHeld((h) =>
			ToolToolbar(h, {
				...base,
				selects: [nativeSelect(h, "curl", false)],
				nameSearch: withSearch ? search : undefined,
			}),
		)
	})
})
