import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { DashboardDocument } from "@maple/domain/http"

import { summarizeDashboardChange } from "./dashboard-changes"

const decodeDocument = Schema.decodeUnknownSync(DashboardDocument)

const decodeSectioned = (input: { widgets?: unknown[]; sections?: unknown[] }) =>
	decodeDocument({
		id: "dash-1",
		name: "Test",
		timeRange: { type: "relative", value: "12h" },
		widgets: input.widgets ?? [],
		...(input.sections !== undefined && { sections: input.sections }),
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	})

const overview = { id: "s1", title: "Overview", tabs: [{ id: "t1", title: "Latency" }] }

describe("summarizeDashboardChange — sections", () => {
	it("emits section_added with the group name", () => {
		const summary = summarizeDashboardChange(
			decodeSectioned({}),
			decodeSectioned({ sections: [overview] }),
		)
		expect(summary).toEqual({ kind: "section_added", summary: 'Added group "Overview"' })
	})

	it("emits section_removed", () => {
		const summary = summarizeDashboardChange(
			decodeSectioned({ sections: [overview] }),
			decodeSectioned({ sections: [] }),
		)
		expect(summary).toEqual({ kind: "section_removed", summary: 'Removed group "Overview"' })
	})
})
