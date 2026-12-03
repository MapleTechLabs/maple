// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Duration, Effect, Option, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { FIXTURE_LOG_LINKS, LOGS_TABLE_BENCH_ROWS } from "../../fixtures/logs-table-bench-fixture"
import { logTimeFormat, toLogRowView } from "../../ui/logs/log-row-view"
import { AttributesPanel, AttributesPanelEvents } from "../attributes/AttributesPanel"
import { PlaceChipCard } from "./ChipCard"
import {
	CHIP_CLOSE_DELAY,
	CHIP_OPEN_DELAY,
	LogsStream,
	LogsStreamEvents,
	LogsStreamMessage,
	type LogsStreamProps,
	WaitChipDelay,
} from "./LogsStream"
import {
	ScrollStreamToIndex,
	ScrollStreamToTop,
	VirtualizeEvent,
	VirtualizeLogStream,
} from "./VirtualizeLogStream"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const STREAM_ID = "test-stream"
const ROWS = Arr.map(LOGS_TABLE_BENCH_ROWS.slice(0, 60), (log) =>
	toLogRowView(log, [], logTimeFormat("UTC"), FIXTURE_LOG_LINKS),
)
const PROPS: LogsStreamProps = {
	id: STREAM_ID,
	rows: ROWS,
	wrap: false,
	density: "compact",
	pinnedColumns: [],
	timeZone: "UTC",
	isWaiting: false,
	footerText: "60 logs",
	canFilter: true,
}
const ROW_HEIGHT = 37

/** The window the virtualizer reports for rows `from..to` at 37px each. */
const windowOf = (from: number, to: number, count = ROWS.length) =>
	VirtualizeEvent.ChangedVirtualWindow({
		rows: Arr.map(Arr.range(from, to), (index) => ({ index, start: index * ROW_HEIGHT })),
		totalSize: count * ROW_HEIGHT,
	})

const { role } = HtmlLocator
const rowOf = (index: number) => Locator.attr("data-index", String(index))
const within = Locator.inside
const listitems = role("listitem")
const text = Locator.text

/** A stream mounted with its virtualizer acknowledged and showing rows `from..to`. */
const streamAt = (from: number, to: number, props: LogsStreamProps = PROPS) =>
	Effect.map(HtmlScene.make(LogsStream, props), (s) =>
		s
			.expectMount(VirtualizeLogStream())
			.mounted(VirtualizeLogStream, windowOf(from, to, props.rows.length))
			.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: to })),
	)

const pressed = (key: "Next" | "Previous" | "Open" | "Expand" | "Collapse" | "Clear") =>
	LogsStreamMessage.PressedNavigationKey({ key })

describe("logs stream: virtual window", () => {
	it("renders nothing until the virtualizer reports, then exactly its window at its offsets", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(LogsStream, PROPS)
				s.expectMount(VirtualizeLogStream())
					.expect(listitems)
					.toHaveCount(0)
					.mounted(VirtualizeLogStream, windowOf(0, 24))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 24 }))
					.expect(listitems)
					.toHaveCount(25)
					.expect(role("log"))
					.toHaveAttribute("style", new RegExp(`height: ${ROWS.length * ROW_HEIGHT}px`))
					.expect(rowOf(3))
					.toHaveAttribute("style", new RegExp(`translateY\\(${3 * ROW_HEIGHT}px\\)`))
					.expect(within(rowOf(0), text("Synthetic wide log row 0:")))
					.toExist()
			}),
		))

	it("scrolling swaps the window: rows that left unmount, rows that entered mount at their start", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.mounted(VirtualizeLogStream, windowOf(30, 59))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 59 }))
					.expect(listitems)
					.toHaveCount(30)
					.expect(within(role("log"), rowOf(0)))
					.toBeAbsent()
					.expect(rowOf(59))
					.toHaveAttribute("style", new RegExp(`translateY\\(${59 * ROW_HEIGHT}px\\)`))
			}),
		))

	it("scrolling away from the newest rows is reported once, as inspecting", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.mounted(
					VirtualizeLogStream,
					VirtualizeEvent.ChangedScrolledAway({ isScrolledAway: true }),
				).emitted(LogsStreamEvents.ChangedInspecting({ isInspecting: true, isScrolledAway: true }))
			}),
		))
})

describe("logs stream: keyboard selection", () => {
	it("j/k move the focused row, keep it in view, Enter opens it and Escape clears it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.subscription("LogsStreamNavigationKeys", pressed("Next"))
				assert.deepStrictEqual(s.pending[0]?.command.args, { streamId: STREAM_ID, index: 0 })
				s.resolve(ScrollStreamToIndex, Component.noop)
					.subscription("LogsStreamNavigationKeys", pressed("Next"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.expect(within(rowOf(1), listitems))
					.toHaveAttribute("data-focused", "true")
					.expect(within(rowOf(0), listitems))
					.toHaveAttribute("data-focused", false)
					.subscription("LogsStreamNavigationKeys", pressed("Previous"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.expect(within(rowOf(0), listitems))
					.toHaveAttribute("data-focused", "true")
					.subscription("LogsStreamNavigationKeys", pressed("Open"))
					.emitted(LogsStreamEvents.OpenedLog({ index: 0 }))
					.subscription("LogsStreamNavigationKeys", pressed("Clear"))
					.expect(within(rowOf(0), listitems))
					.toHaveAttribute("data-focused", false)
			}),
		))

	it("j stops at the last row and k at the first", () =>
		expectSteps(
			Effect.gen(function* () {
				const two = Arr.take(ROWS, 2)
				const s = yield* streamAt(0, 1, { ...PROPS, rows: two })
				s.subscription("LogsStreamNavigationKeys", pressed("Previous"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.subscription("LogsStreamNavigationKeys", pressed("Next"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.subscription("LogsStreamNavigationKeys", pressed("Next"))
				assert.deepStrictEqual(s.pending[0]?.command.args, { streamId: STREAM_ID, index: 1 })
				s.resolve(ScrollStreamToIndex, Component.noop)
					.expect(within(rowOf(1), listitems))
					.toHaveAttribute("data-focused", "true")
			}),
		))

	it("→ expands the focused row, the chevron toggles it back, and expansion counts as inspecting", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.subscription("LogsStreamNavigationKeys", pressed("Next"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.subscription("LogsStreamNavigationKeys", pressed("Expand"))
					.emitted(
						LogsStreamEvents.ChangedInspecting({ isInspecting: true, isScrolledAway: false }),
					)
					.expect(within(rowOf(0), role("button", { name: "Collapse log" })))
					.toHaveAttribute("aria-expanded", "true")
					.click(within(rowOf(0), role("button", { name: "Collapse log" })))
					.emitted(
						LogsStreamEvents.ChangedInspecting({ isInspecting: false, isScrolledAway: false }),
					)
					.expect(within(rowOf(0), role("button", { name: "Expand log" })))
					.toHaveAttribute("aria-expanded", "false")
			}),
		))

	it("clicking a row opens it without expanding it; Enter on the row does too", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.click(within(rowOf(2), listitems))
					.emitted(LogsStreamEvents.OpenedLog({ index: 2 }))
					.expect(within(rowOf(2), role("button", { name: "Expand log" })))
					.toExist()
					.keydown(within(rowOf(3), listitems), "Enter")
					.emitted(LogsStreamEvents.OpenedLog({ index: 3 }))
					// Enter on the row's own expand button stays with the button.
					.keydown(within(rowOf(3), role("button", { name: "Expand log" })), "Enter")
					.expectIgnored()
			}),
		))

	it("a row links to its trace; a row without one offers no trace link", () =>
		expectSteps(
			Effect.gen(function* () {
				const untraced = Arr.map(Arr.take(LOGS_TABLE_BENCH_ROWS, 2), (log, i) =>
					toLogRowView(
						i === 1 ? { ...log, traceId: undefined } : log,
						[],
						logTimeFormat("UTC"),
						FIXTURE_LOG_LINKS,
					),
				)
				const s = yield* streamAt(0, 1, { ...PROPS, rows: untraced })
				s.expect(within(rowOf(0), role("link", { name: "Open trace" })))
					.toHaveAttribute("href", `/traces/${LOGS_TABLE_BENCH_ROWS[0]?.traceId}`)
					.expect(within(rowOf(1), role("link", { name: "Open trace" })))
					.toBeAbsent()
					.expect(within(rowOf(1), role("button", { name: "Open details" })))
					.toExist()
			}),
		))

	it("an app without a log page offers no copy link; its trace link is the app's own", () =>
		expectSteps(
			Effect.gen(function* () {
				const links = { trace: (traceId: string) => `#/traces/${traceId}`, log: Option.none() }
				const local = Arr.map(Arr.take(LOGS_TABLE_BENCH_ROWS, 1), (log) =>
					toLogRowView(log, [], logTimeFormat("UTC"), links),
				)
				const s = yield* streamAt(0, 0, { ...PROPS, rows: local })
				s.expect(within(rowOf(0), role("button", { name: "Copy link to log" })))
					.toBeAbsent()
					.expect(within(rowOf(0), role("button", { name: "Copy message" })))
					.toExist()
					.expect(within(rowOf(0), role("link", { name: "Open trace" })))
					.toHaveAttribute("href", `#/traces/${LOGS_TABLE_BENCH_ROWS[0]?.traceId}`)
			}),
		))
})

const chip0 = role("button", { name: /^Copy attribute\.0=.*-0-0$/ })
const attributeHeading = text("Attribute", { exact: true })

describe("logs stream: attribute card", () => {
	it("resting on a chip opens its card after the delay; leaving closes it after the grace period", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.fire(chip0, "pointerenter")
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					generation: 1,
					millis: Duration.toMillis(CHIP_OPEN_DELAY),
				})
				s.expect(attributeHeading)
					.toBeAbsent()
					.resolve(WaitChipDelay, LogsStreamMessage.CompletedWaitChipDelay({ generation: 1 }))
					.expectMount(PlaceChipCard({ index: 0, key: "attribute.0" }))
					.expect(attributeHeading)
					.toExist()
					.expect(role("button", { name: /^Filter in attribute\.0 = / }))
					.toExist()
					.fire(chip0, "pointerleave")
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					generation: 2,
					millis: Duration.toMillis(CHIP_CLOSE_DELAY),
				})
				s.resolve(WaitChipDelay, LogsStreamMessage.CompletedWaitChipDelay({ generation: 2 }))
					.expect(attributeHeading)
					.toBeAbsent()
			}),
		))

	it("a card's Filter out becomes the stream's attribute filter and closes the card", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.fire(chip0, "pointerenter")
					.resolve(WaitChipDelay, LogsStreamMessage.CompletedWaitChipDelay({ generation: 1 }))
					.expectMount(PlaceChipCard({ index: 0, key: "attribute.0" }))
					.click(role("button", { name: /^Filter out attribute\.0 = / }))
					.emitted(
						LogsStreamEvents.ChoseAttributeFilter({
							source: "log",
							key: "attribute.0",
							value: ROWS[0]?.log.logAttributes["attribute.0"] ?? "",
							negated: true,
						}),
					)
					.expect(attributeHeading)
					.toBeAbsent()
			}),
		))

	it("an open card closes when new rows arrive, since its row index now names another log", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.fire(chip0, "pointerenter")
					.resolve(WaitChipDelay, LogsStreamMessage.CompletedWaitChipDelay({ generation: 1 }))
					.expectMount(PlaceChipCard({ index: 0, key: "attribute.0" }))
					.expect(attributeHeading)
					.toExist()
					.props({ ...PROPS, rowsKey: "reload-2" })
					.subscription(
						'LogsStreamRows:"reload-2"',
						LogsStreamMessage.ChangedRows({ rowsKey: "reload-2" }),
					)
					.expect(attributeHeading)
					.toBeAbsent()
			}),
		))

	it("an open card closes when its row scrolls out of the window", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.fire(chip0, "pointerenter")
					.resolve(WaitChipDelay, LogsStreamMessage.CompletedWaitChipDelay({ generation: 1 }))
					.expectMount(PlaceChipCard({ index: 0, key: "attribute.0" }))
					.mounted(VirtualizeLogStream, windowOf(30, 59))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 59 }))
					.expect(attributeHeading)
					.toBeAbsent()
			}),
		))
})

describe("logs stream: expanded row", () => {
	const expandFirst = (s: Effect.Success<ReturnType<typeof streamAt>>) =>
		s
			.click(within(rowOf(0), role("button", { name: "Expand log" })))
			.emitted(LogsStreamEvents.ChangedInspecting({ isInspecting: true, isScrolledAway: false }))

	it("expanding shows the body and the row's attributes panel, keyed by the row", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = expandFirst(yield* streamAt(0, 24))
				s.expect(within(rowOf(0), Locator.tag("pre")))
					.toHaveText(/Synthetic wide log row 0:/)
					.expect(within(rowOf(1), Locator.tag("pre")))
					.toBeAbsent()
			}),
		))

	it("Details opens the row's log", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = expandFirst(yield* streamAt(0, 24))
				s.click(role("button", { name: "Details" })).emitted(LogsStreamEvents.OpenedLog({ index: 0 }))
			}),
		))

	it("a filter from an attribute row becomes the stream's attribute filter", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = expandFirst(yield* streamAt(0, 24))
				s.childEmit(
					AttributesPanel,
					`${STREAM_ID}-row-0-attributes`,
					AttributesPanelEvents.ChoseAttributeFilter({
						source: "resource",
						key: "cloud.region",
						value: "eu-central-1",
						negated: true,
					}),
				).emitted(
					LogsStreamEvents.ChoseAttributeFilter({
						source: "resource",
						key: "cloud.region",
						value: "eu-central-1",
						negated: true,
					}),
				)
			}),
		))

	it("a focus left past the end by fewer new rows opens nothing", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.subscription("LogsStreamNavigationKeys", pressed("Next"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.subscription("LogsStreamNavigationKeys", pressed("Next"))
					.resolve(ScrollStreamToIndex, Component.noop)
					.props({ ...PROPS, rows: Arr.take(ROWS, 1), rowsKey: "reload-2" })
					.subscription(
						'LogsStreamRows:"reload-2"',
						LogsStreamMessage.ChangedRows({ rowsKey: "reload-2" }),
					)
					.subscription("LogsStreamNavigationKeys", pressed("Open"))
					// An OpenedLog for row 1 would be left unacknowledged and fail this next step.
					.subscription("LogsStreamNavigationKeys", pressed("Clear"))
			}),
		))

	it("new data collapses every row; Jump to latest also scrolls to the top", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = expandFirst(yield* streamAt(0, 24))
				s.props({ ...PROPS, rowsKey: "reload-2" })
					.subscription(
						'LogsStreamRows:"reload-2"',
						LogsStreamMessage.ChangedRows({ rowsKey: "reload-2" }),
					)
					.emitted(
						LogsStreamEvents.ChangedInspecting({ isInspecting: false, isScrolledAway: false }),
					)
					.expect(within(rowOf(0), role("button", { name: "Expand log" })))
					.toExist()
					.props({ ...PROPS, rowsKey: "reload-2", latestKey: "jump-1" })
					.subscription(
						'LogsStreamLatest:"jump-1"',
						LogsStreamMessage.RequestedLatest({ latestKey: "jump-1" }),
					)
				assert.deepStrictEqual(s.pending[0]?.command.args, { streamId: STREAM_ID })
				s.resolve(ScrollStreamToTop, Component.noop)
			}),
		))
})

describe("logs stream: find in page", () => {
	const standIn = (side: "before" | "after", index: number) =>
		within(Locator.attr("data-findable-side", side), Locator.attr("data-findable-index", String(index)))
	const standIns = (side: "before" | "after") =>
		within(Locator.attr("data-findable-side", side), Locator.attr("data-findable-index"))
	const found = (index: number, side: "before" | "after" = "after") =>
		VirtualizeEvent.FoundRow({ match: { index, side } })

	it("every row outside the window has a stand-in on its side, hidden until found", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(20, 39)
				s.expect(standIns("before"))
					.toHaveCount(20)
					.expect(standIns("after"))
					.toHaveCount(20)
					.expect(standIn("after", 59))
					.toHaveAttribute("hidden", "until-found")
					.expect(standIn("before", 0))
					.toHaveText(/Synthetic wide log row 0:/)
					.expect(Locator.attr("data-findable-index", "20"))
					.toBeAbsent()
					.expect(Locator.attr("data-findable-index", "39"))
					.toBeAbsent()
			}),
		))

	it("a match focuses its row and keeps the revealed stand-in until the row scrolls away", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(0, 24)
				s.mounted(VirtualizeLogStream, found(50))
					.expect(standIn("after", 50))
					.toHaveAttribute("hidden", false)
					// A window the virtualizer measured before the browser scrolled does not end the find.
					.mounted(VirtualizeLogStream, windowOf(0, 25))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 25 }))
					.expect(standIn("after", 50))
					.toHaveAttribute("hidden", false)
					.mounted(VirtualizeLogStream, windowOf(40, 59))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 59 }))
					.expect(within(rowOf(50), listitems))
					.toHaveAttribute("data-focused", "true")
					.expect(Locator.attr("data-findable-index", "51"))
					.toBeAbsent()
					.mounted(VirtualizeLogStream, windowOf(0, 24))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 24 }))
					.expect(standIn("after", 50))
					.toHaveAttribute("hidden", "until-found")
			}),
		))

	it("a match above the window is kept in the before layer, ahead of the rows", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* streamAt(40, 59)
				s.mounted(VirtualizeLogStream, found(10, "before"))
					.mounted(VirtualizeLogStream, windowOf(0, 20))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 20 }))
					.expect(within(rowOf(10), listitems))
					.toHaveAttribute("data-focused", "true")
					.mounted(VirtualizeLogStream, windowOf(40, 59))
					.emitted(LogsStreamEvents.ChangedWindow({ lastIndex: 59 }))
					.expect(standIn("before", 10))
					.toHaveAttribute("hidden", "until-found")
			}),
		))
})
