import { tablePresets } from "@maple/web-data/dashboards/widget-presets"
import { createQueryDraft } from "@maple/query-client/query-builder"
import { Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import { EDITOR_BOARD } from "../widget-states"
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
