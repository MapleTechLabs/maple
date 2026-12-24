import { Result } from "effect"
import { Base64Url } from "effect/encoding"
import { expect, test } from "vitest"
import { boardWith, storedOf } from "../../widget/widget.testing"
import { createAlertSearch } from "./widget-actions"

test("an alert made from a tile watches the variable value the tile draws with", () => {
	const board = boardWith(
		"chart",
		{
			kind: "query",
			resultShape: "timeseries",
			queries: [
				{
					id: "q",
					name: "A",
					dataSource: "traces",
					aggregation: "count",
					whereClause: 'service.name = "$service"',
					addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
					groupBy: [],
				},
			],
		},
		{ title: "Throughput of $service", chartId: "query-builder-area" },
	)
	const { chart } = createAlertSearch("dash_platform", storedOf(board, "w"), {
		service: { value: "checkout", isAll: false, options: ["checkout", "api"] },
	})
	const decoded = Result.getOrThrow(Base64Url.decodeString(chart ?? ""))
	expect(decoded).toContain('service.name = \\"checkout\\"')
	expect(decoded).toContain("Throughput of checkout")
	expect(decoded).not.toContain("$service")
})
