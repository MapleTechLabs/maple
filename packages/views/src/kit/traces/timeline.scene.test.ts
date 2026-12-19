import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { DateTime, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"

import { Timeline, TimelineEvents, type TimelineProps } from "./Timeline"
import {
	FocusTimelineSearch,
	MeasureTimelineBody,
	ReadSidebarWidth,
	ScrollTimelineToRow,
	TrackTimelineKeys,
} from "./TimelineMounts"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const text = Locator.text
const rowOf = (name: string) => Locator.attr("data-row-id", spanIdOf(name))

const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(1_790_855_012_411 + offsetMs))

// GET /order → [GET /session, GET /charges → SELECT payments], across two services.
const TRACE = traceOf(
	[
		spanNode(
			"a1",
			0,
			[
				spanNode("b2", 1, [], { spanName: "GET /session", startTime: at(5), durationMs: 95 }),
				spanNode(
					"b1",
					1,
					[
						spanNode("c1", 2, [], {
							spanName: "SELECT payments",
							serviceName: "payment-svc",
							startTime: at(20),
							durationMs: 80,
						}),
					],
					{
						spanName: "GET /charges",
						serviceName: "payment-svc",
						startTime: at(10),
						durationMs: 90,
					},
				),
			],
			{ spanName: "GET /order", startTime: at(0), durationMs: 100 },
		),
	],
	100,
)

const PROPS: TimelineProps = {
	trace: TRACE,
	traceStartTime: TRACE.traceStartTime ?? "",
	selectedSpanId: null,
	colorBy: "preset:service",
	spanEvents: null,
	idPrefix: "t",
}

const CLICK = {
	button: 0,
	x: 0,
	y: 0,
	shift: false,
	ctrl: false,
	meta: false,
	pointerId: 1,
	pointerType: "mouse",
}

/** A timeline mounted, its stored width read and its body measured at 900×400. */
const timelineAt = (props: TimelineProps = PROPS) =>
	Effect.map(HtmlScene.make(Timeline, props), (s) =>
		s
			.resolve(ReadSidebarWidth, null)
			.expectMount(TrackTimelineKeys())
			.expectMount(MeasureTimelineBody())
			.mounted(MeasureTimelineBody, { width: 900, height: 400 }),
	)

const key = (name: string, isShift = false) => ({ key: name, isShift })

describe("trace timeline", () => {
	it("⌥ on a toggle closes and reopens the whole subtree; a plain toggle only the span", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timelineAt()
				const toggle = Locator.attr("data-toggle-span", spanIdOf("a1"))
				s.fire(toggle, "click", { ...CLICK, alt: true })
					.expect(rowOf("b1"))
					.toBeAbsent()
					.fire(toggle, "click", { ...CLICK, alt: false })
					.expect(rowOf("b1"))
					.toExist()
					// The plain toggle opened only the root: its child stays folded.
					.expect(rowOf("c1"))
					.toBeAbsent()
					.fire(toggle, "click", { ...CLICK, alt: false })
					.fire(toggle, "click", { ...CLICK, alt: true })
					.expect(rowOf("c1"))
					.toExist()
			}),
		))

	it("search covers folded spans and their attributes: Enter opens the match's parents", () =>
		expectSteps(
			Effect.gen(function* () {
				const query = spanNode("c1", 2, [], { spanAttributes: { "db.system.name": "postgresql" } })
				const trace = traceOf(
					[spanNode("a1", 0, [spanNode("b2", 1), spanNode("b1", 1, [query])])],
					100,
				)
				const s = yield* timelineAt({ ...PROPS, trace })
				s.click(role("button", { name: "Collapse all" }))
					.expect(rowOf("c1"))
					.toBeAbsent()
					.type(role("textbox"), "db.system.name=postgres")
					// One match in the trace, though no row shows it yet.
					.expect(text("1 of 4"))
					.toExist()
					.keydown(role("textbox"), "Enter")
				assert.deepStrictEqual(s.pending[0]?.command.args, { index: 3 })
				s.resolve(ScrollTimelineToRow, Component.noop)
					.expect(text("1/1"))
					.toExist()
					.expect(rowOf("c1"))
					.toHaveAttribute("class", /ring-primary\/60/)
					.expect(rowOf("b2"))
					.toHaveAttribute("class", /opacity-40/)
			}),
		))

	it("the timeline's keys move the focus, select, toggle the shortcuts and Escape backs out", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timelineAt()
				s.mounted(TrackTimelineKeys, key("ArrowDown"))
					.resolve(ScrollTimelineToRow, Component.noop)
					.mounted(TrackTimelineKeys, key("ArrowDown"))
					.resolve(ScrollTimelineToRow, Component.noop)
					.expect(rowOf("b2"))
					.toHaveAttribute("class", /ring-primary\/60/)
					.mounted(TrackTimelineKeys, key("Enter"))
					.emitted(TimelineEvents.SelectedSpan({ spanId: spanIdOf("b2") }))
					.mounted(TrackTimelineKeys, key("?"))
					.expect(text("Timeline shortcuts"))
					.toExist()
					.mounted(TrackTimelineKeys, key("Escape"))
					.expect(text("Timeline shortcuts"))
					.toBeAbsent()
					.mounted(TrackTimelineKeys, key("Escape"))
					.expect(rowOf("b2"))
					.toHaveAttribute("class", /^(?!.*ring-primary\/60)/)
					.mounted(TrackTimelineKeys, key("/"))
					.resolve(FocusTimelineSearch, Component.noop)
			}),
		))

	it("Shift+E folds one level from the keyboard and E opens it again", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* timelineAt()
				s.mounted(TrackTimelineKeys, key("E", true))
					.expect(rowOf("c1"))
					.toBeAbsent()
					.mounted(TrackTimelineKeys, key("e"))
					.expect(rowOf("c1"))
					.toExist()
			}),
		))
})
