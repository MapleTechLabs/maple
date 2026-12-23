import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml } from "@maple/views/testing/render"
import { expect, it } from "vitest"
import { widgetTile } from "./tiles"

it("shows a list's times in the board's time zone", async () => {
	const rows = [{ timestamp: "2026-01-01 23:30:05.123", body: "payment declined" }]
	const html = await effectUiHtml((h) =>
		widgetTile(
			h,
			{
				h,
				state: { _tag: "Ready", data: { _tag: "Rows", rows } },
				isEdit: false,
				menu: null,
				isMenuOpen: false,
				hasGrip: false,
				configure: null,
				chart: Chart.init(),
				themeColors: {},
				chartRuntime: { _tag: "Ready" },
				nowMs: 1767313800000,
				timeZone: "Europe/Berlin",
				tableSort: { key: null, dir: "desc" },
				onChart: (message) => message,
				onSort: () => Chart.Message.LeftChart(),
			},
			{ id: "logs", visualization: "list", dataSource: null, display: {} },
		),
	)
	expect(html).toContain("Jan 2, 12:30:05.123 AM")
	expect(html).not.toContain(">2026-01-01 23:30:05.123<")
	expect(html).toContain("payment declined")
})
