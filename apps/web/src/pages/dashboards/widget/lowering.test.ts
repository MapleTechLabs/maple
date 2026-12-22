import { createQueryDraft } from "@maple/query-client/query-builder"
import { describe, expect, test } from "vitest"
import { EDITOR_BOARD } from "../widget-states"
import { buildDataSource, toInitialState } from "./lowering"
import { storedOf } from "./widget.testing"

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
