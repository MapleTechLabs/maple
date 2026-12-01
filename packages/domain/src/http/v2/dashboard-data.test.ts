import { Effect, Exit, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { V2DashboardWidget, v2WidgetsFromStored } from "./dashboard-data"

const storedWidget = {
	id: "w1",
	visualization: "chart",
	dataSource: { kind: "static", transform: { fieldMap: undefined, limit: 5 } },
	display: { title: undefined },
	layout: { x: 0, y: 0, w: 4, h: 3 },
	tabId: undefined,
}

describe("v2WidgetsFromStored", () => {
	it("drops undefined keys so the widgets encode on the v2 wire", () => {
		const widgets = Effect.runSync(v2WidgetsFromStored([storedWidget]))

		expect(widgets).toEqual([
			{
				id: "w1",
				visualization: "chart",
				dataSource: { kind: "static", transform: { limit: 5 } },
				display: {},
				layout: { x: 0, y: 0, w: 4, h: 3 },
			},
		])
		expect(Exit.isSuccess(Schema.encodeUnknownExit(Schema.Array(V2DashboardWidget))(widgets))).toBe(true)
	})

	it("fails a widget the v2 schema rejects", () => {
		const exit = Effect.runSyncExit(v2WidgetsFromStored([{ ...storedWidget, visualization: "nope" }]))

		expect(Exit.isFailure(exit)).toBe(true)
	})
})
