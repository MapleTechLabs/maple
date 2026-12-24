import { Story } from "effect/ui/testing"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { readWindowOf } from "../model/kit/widget-data"
import { WidgetPreview, type WidgetPreviewProps, WidgetPreviewEvents } from "./PreviewTile"

const SOURCE = { kind: "query", resultShape: "list", queries: [] } as const

const preview = (startTime: string): WidgetPreviewProps => ({
	widget: {
		id: "spans",
		visualization: "list",
		dataSource: SOURCE,
		display: {},
		layout: { x: 0, y: 0, w: 4, h: 4 },
	},
	gate: {
		_tag: "Request",
		request: {
			key: startTime,
			shape: "list",
			endpoint: "list_traces",
			params: { startTime, endTime: "2026-07-16 00:00:00" },
		},
	},
	sparkGate: null,
	nowMs: null,
	timeZone: "UTC",
	themeColors: null,
	chartRuntime: { _tag: "Ready" },
})

it("links the rows shown to the window they were read over until the next one answers", () =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const answered = WidgetPreviewEvents.ChangedFailure({ message: null })
				const moved = preview("2026-07-10 00:00:00")
				const s = yield* Story.make(WidgetPreview, preview("2026-07-15 00:00:00"))
				const from = () => readWindowOf(moved.gate, s.model.answered)?.startTime
				s.loaded("data", { data: [{ spanName: "GET /orders" }] }).emitted(answered)
				s.props(moved)
				expect(from()).toBe("2026-07-15 00:00:00")
				s.loaded("data", { data: [] }).emitted(answered)
				expect(from()).toBe("2026-07-10 00:00:00")
			}),
		),
	))
