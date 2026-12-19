import { describe, expect, it } from "vitest"
import type { DashboardDocument } from "@maple/domain/http"
import { Result } from "effect"
import { patchWidget } from "./dashboard-widget-patch"

const widget: DashboardDocument["widgets"][number] = {
	id: "w-1",
	visualization: "chart",
	dataSource: { kind: "raw_sql", sql: "SELECT 1" },
	display: { title: "Old", unit: "ms" },
	layout: { x: 0, y: 0, w: 6, h: 4 },
}

describe("patchWidget", () => {
	it("rejects a patch that leaves an invalid widget", () => {
		const result = patchWidget(widget, { patch: { layout: { w: "wide" } } })
		expect(Result.isFailure(result) && result.failure).toContain("The patched widget is not valid")
	})
})
