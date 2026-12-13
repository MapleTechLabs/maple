// @effect-diagnostics experimentalApiUsage:off
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import { describe, expect, test } from "vitest"
import { FIXTURE_START, spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import { flamegraphInputOf, FlamegraphMessage, type FlamegraphModel, flamegraphStep } from "./Flamegraph"

// root 0-100; two overlapping children (a 0-40, b 30-70) and a grandchild c 10-30 under a.
const at = (offsetMs: number) =>
	DateTime.formatIso(
		DateTime.makeUnsafe(
			(Option.getOrUndefined(DateTime.make(FIXTURE_START))?.epochMilliseconds ?? Number.NaN) + offsetMs,
		),
	)
const node = (id: string, depth: number, startMs: number, durationMs: number, children = [] as const) =>
	spanNode(id, depth, children, { startTime: at(startMs), durationMs })
const trace = traceOf(
	[
		spanNode(
			"root",
			0,
			[
				spanNode("a", 1, [node("c", 2, 10, 20)], { startTime: at(0), durationMs: 40 }),
				node("b", 1, 30, 40),
			],
			{ startTime: at(0), durationMs: 100 },
		),
	],
	100,
)
const input = flamegraphInputOf({
	id: "f",
	rootSpans: trace.rootSpans,
	totalDurationMs: trace.totalDurationMs,
	traceStartTime: FIXTURE_START,
	services: ["storefront"],
	selectedSpanId: null,
})
const step = (model: FlamegraphModel, message: FlamegraphMessage) => flamegraphStep(input, model, message)
const UNZOOMED: FlamegraphModel = { focusedSpanId: null }
const id = spanIdOf

describe("flamegraph step", () => {
	test("a click selects (for the page); Shift+click zooms, and again on the same bar zooms out", () => {
		const selected = step(UNZOOMED, FlamegraphMessage.ClickedBar({ spanId: id("b"), isShift: false }))
		expect(selected).toEqual({ model: UNZOOMED, selected: id("b") })
		const zoomed = step(UNZOOMED, FlamegraphMessage.ClickedBar({ spanId: id("a"), isShift: true }))
		expect(zoomed).toEqual({ model: { focusedSpanId: id("a") }, selected: null })
		expect(
			step(zoomed.model, FlamegraphMessage.ClickedBar({ spanId: id("a"), isShift: true })).model,
		).toEqual(UNZOOMED)
		expect(step(zoomed.model, FlamegraphMessage.ClickedReset()).model).toEqual(UNZOOMED)
	})

	test("Shift+click on a span the trace no longer has changes nothing", () => {
		expect(step(UNZOOMED, FlamegraphMessage.ClickedBar({ spanId: "gone", isShift: true }))).toEqual({
			model: UNZOOMED,
			selected: null,
		})
	})

	test("the minimap zooms into the deepest span under the pointer", () => {
		const zoomed = step(UNZOOMED, FlamegraphMessage.ClickedBar({ spanId: id("b"), isShift: true })).model
		const focusOf = (percent: number) =>
			step(zoomed, FlamegraphMessage.PointedMinimap({ percent })).model.focusedSpanId
		expect([focusOf(15), focusOf(35), focusOf(60), focusOf(90)]).toEqual([
			id("c"),
			id("a"),
			id("b"),
			id("root"),
		])
	})
})
