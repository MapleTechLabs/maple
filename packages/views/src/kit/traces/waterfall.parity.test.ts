// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference, baselineHtml } from "../../parity/baseline"
import { Array as Arr, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { RICH_TRACE, SMALL_TRACE, spanIdOf, traceOf } from "../../fixtures/trace-fixture"
import { componentHtml, effectUiHtml, firstDifference } from "../../parity/render"
import { flatTreeOf } from "../../traces/waterfall/tree"
import type { TraceData } from "../../traces/trace-data"
import { DepthControls } from "./DepthControls"
import { Waterfall } from "./Waterfall"
import { WaterfallRow } from "./WaterfallRow"

const allIds = (trace: TraceData) => Arr.map(trace.spans, (span) => span.spanId)

describe("depth controls parity", () => {
	it("with and without the keyboard shortcuts in the tooltips", async () => {
		for (const showShortcuts of [false, true]) {
			const options = {
				onCollapseOneLevel: "up",
				onExpandOneLevel: "down",
				onCollapseAll: "none",
				onExpandAll: "all",
				triggerIds: ["d-0", "d-1", "d-2", "d-3"] as const,
				showShortcuts,
			}
			expect(await baselineDifference((h) => DepthControls(h, options))).toBeNull()
		}
	})
})

// The rows left the Foldkit baseline on purpose (one tree column per level, branches centred under
// the chevrons, the outcome ahead of the bar): they are held to their own markup instead.
describe("waterfall row markup", () => {
	const events = { clickedToggle: () => "toggle", clickedRow: () => "row" }

	it("every kind of row, expanded and collapsed, selected or not", async () => {
		const flat = flatTreeOf(RICH_TRACE.rootSpans, allIds(RICH_TRACE))
		expect(flat.rows.length).toBeGreaterThan(15)
		const states = Arr.flatMap(flat.rows, (row) =>
			Arr.map(
				[
					{ isExpanded: true, isSelected: false },
					{ isExpanded: false, isSelected: true },
				],
				(state) => ({ row, state }),
			),
		)
		const html = await Promise.all(
			Arr.map(states, ({ row, state }) =>
				effectUiHtml((h) =>
					WaterfallRow(
						h,
						row,
						{
							totalDurationMs: RICH_TRACE.totalDurationMs,
							traceStartTime: RICH_TRACE.traceStartTime ?? "",
							...state,
						},
						events,
					),
				),
			),
		)
		await expect(Arr.join(html, "\n")).toMatchFileSnapshot("__parity__/waterfall-rows.html")
	})

	it("a zero-length trace draws an empty bar", async () => {
		const row = flatTreeOf(SMALL_TRACE.rootSpans, []).rows[0]
		if (row === undefined) throw new Error("fixture row")
		const ctx = { totalDurationMs: 0, traceStartTime: "", isExpanded: false, isSelected: false }
		await expect(await effectUiHtml((h) => WaterfallRow(h, row, ctx, events))).toMatchFileSnapshot(
			"__parity__/waterfall-row-zero-length.html",
		)
	})
})

describe("waterfall parity", () => {
	const cases: ReadonlyArray<readonly [string, TraceData, string | null]> = [
		["a small trace, every parent open", SMALL_TRACE, null],
		["a rich trace with deep levels folded and a selection", RICH_TRACE, spanIdOf("deep9")],
		["no spans", traceOf([]), null],
	]
	for (const [name, trace, selectedSpanId] of cases) {
		it(name, async () => {
			const traceStartTime = trace.traceStartTime ?? ""
			const want = await baselineHtml()
			const got = await componentHtml(
				Waterfall,
				{
					rootSpans: trace.rootSpans,
					totalDurationMs: trace.totalDurationMs,
					traceStartTime,
					selectedSpanId,
				},
				Layer.empty,
			)
			expect(firstDifference(want, got)).toBeNull()
		})
	}
})
