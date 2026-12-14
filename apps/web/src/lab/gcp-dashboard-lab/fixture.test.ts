import { Array as Arr, Record as Rec } from "effect"
import { expect, it } from "vitest"
import { DASHBOARD, fixtureRows } from "./fixture"

it("provides a series for every chart in the Google Cloud dashboard template", () => {
	expect(DASHBOARD.widgets.length).toBeGreaterThan(0)
	for (const widget of DASHBOARD.widgets) {
		const rows = fixtureRows(widget, {})
		expect(
			Arr.some(rows, (row) => Rec.keys(row).length > 1),
			widget.id,
		).toBe(true)
	}
})
