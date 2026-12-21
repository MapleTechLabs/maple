import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { DateTime, Effect, type Scope } from "effect"
import { assert, it } from "vitest"
import { spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"

import { Timeline, TimelineEvents, TimelineMessage, type TimelineProps } from "./Timeline"
import {
	FocusTimelineSearch,
	MeasureTimelineBody,
	ReadSidebarWidth,
	ScrollTimelineToRow,
	TrackMinimapInteractions,
	TrackSidebarResize,
	TrackTimelineInteractions,
	TrackTimelineKeys,
	WriteSidebarWidth,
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
			.expectMount(TrackMinimapInteractions())
			.expectMount(TrackTimelineInteractions())
			.expectMount(MeasureTimelineBody())
			.expectMount(TrackSidebarResize())
			.mounted(MeasureTimelineBody, { width: 900, height: 400 }),
	)

const key = (name: string, isShift = false, isAlt = false, cursorTimeMs: number | null = null) => ({
	key: name,
	isShift,
	isAlt,
	cursorTimeMs,
})

it("trace timeline", async () => {
	// ⌥ on a toggle closes and reopens the whole subtree; a plain toggle only the span
	await expectSteps(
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
	)

	// search covers folded spans and their attributes: Enter opens the match's parents
	await expectSteps(
		Effect.gen(function* () {
			const query = spanNode("c1", 2, [], { spanAttributes: { "db.system.name": "postgresql" } })
			const trace = traceOf([spanNode("a1", 0, [spanNode("b2", 1), spanNode("b1", 1, [query])])], 100)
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
	)

	// the timeline's keys move the focus, select, toggle the shortcuts and Escape backs out
	await expectSteps(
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
	)

	// Shift+E folds one level from the keyboard and E opens it again
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* timelineAt()
			s.mounted(TrackTimelineKeys, key("E", true))
				.expect(rowOf("c1"))
				.toBeAbsent()
				.mounted(TrackTimelineKeys, key("e"))
				.expect(rowOf("c1"))
				.toExist()
		}),
	)

	// Alt+ArrowLeft / Alt+ArrowRight collapses and expands the whole subtree
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* timelineAt()
			s.mounted(TrackTimelineKeys, key("ArrowDown"))
				.resolve(ScrollTimelineToRow, Component.noop)
				.mounted(TrackTimelineKeys, key("ArrowLeft", false, true))
				.expect(rowOf("b1"))
				.toBeAbsent()
				.expect(rowOf("c1"))
				.toBeAbsent()
				// Plain ArrowRight opens only the root; b1 remains collapsed so c1 stays hidden.
				.mounted(TrackTimelineKeys, key("ArrowRight", false, false))
				.expect(rowOf("b1"))
				.toExist()
				.expect(rowOf("c1"))
				.toBeAbsent()
				// Alt+ArrowRight on the already-expanded root opens every collapsed descendant.
				.mounted(TrackTimelineKeys, key("ArrowRight", false, true))
				.expect(rowOf("c1"))
				.toExist()
		}),
	)

	// sidebar divider drag resizes the sidebar width and persists it on release
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* timelineAt()
			s.mounted(TrackSidebarResize, { _tag: "Moved", delta: 60 })
				.expect(Locator.attr("data-timeline-divider", ""))
				.toHaveAttribute("aria-valuenow", "380")
				.mounted(TrackSidebarResize, { _tag: "Ended" })
			assert.deepStrictEqual(s.pending[0]?.command.args, { width: 380 })
			s.resolve(WriteSidebarWidth, Component.noop)
		}),
	)

	// Fit button and clock skew badge carry tooltipTrigger attributes
	await expectSteps(
		Effect.gen(function* () {
			const skewedChild = spanNode("c1", 1, [], {
				spanName: "skewed",
				startTime: at(-50),
				durationMs: 20,
				clockSkewMs: 50,
			})
			const skewedTrace = traceOf(
				[spanNode("a1", 0, [skewedChild], { spanName: "root", startTime: at(0), durationMs: 100 })],
				100,
			)
			const s = yield* timelineAt({ ...PROPS, trace: skewedTrace })
			s.expect(role("button", { name: "Fit trace to view" }))
				.toHaveAttribute("data-tooltip", "Fit trace to view (F)")
				.expect(role("button", { name: "Fit trace to view" }))
				.toHaveAttribute("data-tooltip-side", "bottom")
				.expect(Locator.attr("id", "t-skew"))
				.toHaveAttribute("data-tooltip", /One span was recorded outside its parent/)
				.expect(Locator.attr("id", "t-skew"))
				.toHaveAttribute("data-tooltip-side", "bottom")
		}),
	)

	// selecting a span externally expands its collapsed ancestors and scrolls to it
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* timelineAt()
			const target = spanIdOf("c1")
			s.click(role("button", { name: "Collapse all" }))
				.expect(rowOf("c1"))
				.toBeAbsent()
				.props((props) => ({ ...props, selectedSpanId: target }))
				.subscription(
					`TimelineSelection:"${target}"`,
					TimelineMessage.ChangedSelection({ spanId: target }),
				)
			assert.deepStrictEqual(s.pending[0]?.command.args, { index: 3 })
			s.resolve(ScrollTimelineToRow, Component.noop).expect(rowOf("c1")).toExist()
		}),
	)
})
