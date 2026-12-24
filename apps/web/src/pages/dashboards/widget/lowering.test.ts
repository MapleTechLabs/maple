import { tablePresets } from "@maple/web-data/dashboards/widget-presets"
import { createQueryDraft } from "@maple/query-client/query-builder"
import { Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import { gaugeGeometry } from "../kit/gauge"
import { EDITOR_BOARD } from "../widget-states"
import { setAggregation } from "./edits"
import { buildDataSource, buildDisplay, toInitialState } from "./lowering"
import { boardWith, storedOf } from "./widget.testing"

const base = toInitialState(storedOf(EDITOR_BOARD, "throughput"))

describe("a grouped table's row limit", () => {
	const grouped = (tableLimit: string) =>
		buildDataSource({
			...base,
			visualization: "table",
			tableLimit,
			queries: [
				{
					...createQueryDraft(0),
					addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
					groupBy: ["service.name"],
				},
			],
		})

	test("reaches the query, up to the most groups one returns", () => {
		expect(grouped("80")).toMatchObject({ defaultLimit: 80, transform: { limit: 80 } })
		expect(grouped("500")).toMatchObject({ defaultLimit: 100 })
		expect(grouped("")).toMatchObject({ defaultLimit: 50 })
	})
})

test("a preset table keeps its columns when only its title changes", () => {
	const preset = Option.getOrThrow(Arr.findFirst(tablePresets, (table) => table.id === "table-errors"))
	const widget = storedOf(boardWith("table", preset.dataSource, preset.display), "w")
	const state = { ...toInitialState(widget), title: "Top errors" }
	expect(buildDisplay(widget, state)).toMatchObject({
		title: "Top errors",
		columns: preset.display.columns,
	})
})

test("a pie, bar list or heatmap takes the unit of its new metric", () => {
	const widget = storedOf(EDITOR_BOARD, "throughput")
	const queryId = base.queries[0]?.id ?? ""
	const p95 = setAggregation(base, queryId, "p95_duration", {})
	const unitOf = (panel: "pie" | "hbar" | "heatmap") =>
		buildDisplay(widget, { ...p95, visualization: panel, chartId: `query-builder-${panel}` }).unit
	expect(Arr.map(["pie", "hbar", "heatmap"] as const, unitOf)).toEqual([
		"duration_ms",
		"duration_ms",
		"duration_ms",
	])
})

test("an error-rate gauge runs to 100%, any other to 100", () => {
	const widget = storedOf(EDITOR_BOARD, "throughput")
	const gaugeOf = (unit: string) =>
		buildDisplay(widget, { ...base, visualization: "gauge", unit, gaugeMax: "" }).gauge
	expect(gaugeOf("percent")).toEqual({ min: 0, max: 1 })
	expect(gaugeOf("number")).toEqual({ min: 0, max: 100 })
	const ends = Arr.map(gaugeGeometry(0.05, { unit: "percent" }).labels, (label) => label.text)
	expect(ends).toContain("100%")
})

test("a threshold is the text typed until it is saved as a number", () => {
	const widget = storedOf(EDITOR_BOARD, "throughput")
	const savedOf = (value: string) =>
		buildDisplay(widget, { ...base, thresholds: [{ value, color: "#f00" }] }).thresholds
	expect(savedOf("0.05")).toEqual([{ value: 0.05, color: "#f00" }])
	expect(savedOf("-3")).toEqual([{ value: -3, color: "#f00" }])
	expect(savedOf("0")).toEqual([{ value: 0, color: "#f00" }])
	expect(savedOf("")).toBeUndefined()
	expect(savedOf("-")).toBeUndefined()
})
