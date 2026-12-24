import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml } from "@maple/views/testing/render"
import { String as Str } from "effect"
import { expect, it } from "vitest"
import { widgetTile } from "./tiles"

const listHtml = (rows: ReadonlyArray<Readonly<Record<string, unknown>>>) =>
	effectUiHtml((h) =>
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
				readWindow: { startTime: "2026-01-01 18:00:00", endTime: "2026-01-02 00:00:00" },
				tableSort: { key: null, dir: "desc" },
				onChart: (message) => message,
				onSort: () => Chart.Message.LeftChart(),
			},
			{ id: "logs", visualization: "list", dataSource: null, display: {} },
		),
	)

it("shows a list's times in the board's time zone", async () => {
	const html = await listHtml([{ timestamp: "2026-01-01 23:30:05.123", body: "payment declined" }])
	expect(html).toContain("Jan 2, 12:30:05.123 AM")
	expect(html).not.toContain(">2026-01-01 23:30:05.123<")
	expect(html).toContain("payment declined")
})

it("opens a span's traces over the window the list was read in", async () => {
	const html = await listHtml([{ spanName: "GET /orders" }])
	const href = /href="(\/traces\?[^"]*)"/u.exec(html)?.[1] ?? ""
	const params = new URL(Str.replaceAll("&amp;", "&")(href), "https://maple.test").searchParams
	expect(params.get("spanNames")).toBe('["GET /orders"]')
	expect(params.get("startTime")).toBe("2026-01-01 18:00:00")
	expect(params.get("endTime")).toBe("2026-01-02 00:00:00")
})
