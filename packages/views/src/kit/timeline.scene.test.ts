// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { DragGrip } from "./DragGrip"
import { ShiftTimeline } from "./ShiftTimeline"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const { text, inside } = Locator

const HOUR = 3_600_000
const FROM = Date.parse("2026-11-09T00:00:00.000Z")

const Message = UiSchema.TaggedEnum({ ClickedBar: {}, MovedRow: { offset: Schema.Literals([-1, 1]) } })
const Model = Schema.Struct({
	nowMs: Schema.Finite,
	clicks: Schema.Finite,
	moves: Schema.Array(Schema.Finite),
})

const Schedule = Html.component({
	name: "Schedule",
	props: Schema.Struct({ nowMs: Schema.Finite }),
	model: Model,
	message: Message,
}).make({
	init: ($) => ({ nowMs: $.props.nowMs, clicks: 0, moves: [] }),
	update: {
		ClickedBar: ($) => $.evolve({ clicks: (n) => n + 1 }),
		MovedRow: ($, { offset }) => $.evolve({ moves: (moves) => [...moves, offset] }),
	},
	view: (h, model) =>
		h.div.children(
			h.p
				.attr("role", "log")
				.children(`${model.clicks} clicks, moves ${Arr.join(Arr.map(model.moves, String), " ")}`),
			DragGrip(h, { label: "Reorder Primary", onMove: (offset) => Message.MovedRow({ offset }) }),
			ShiftTimeline(h, {
				fromMs: FROM,
				toMs: FROM + 7 * 24 * HOUR,
				timeZone: "UTC",
				nowMs: model.nowMs,
				ariaLabel: "Shifts",
				nowLabel: "Now, Tue 10 Nov, 11:30",
				rows: [
					{
						key: "final",
						label: "Final schedule",
						bars: [
							{
								key: "a",
								startMs: FROM,
								endMs: FROM + HOUR,
								label: "Ana",
								title: "Ana, 1 hour",
								tone: "primary",
								onClick: Message.ClickedBar(),
							},
							{
								key: "gap",
								id: "gap-0",
								startMs: FROM + HOUR,
								endMs: FROM + 3 * HOUR,
								label: "No one",
								title: "No one on call, Mon 9 Nov 01:00 to 03:00",
								tone: "gap",
							},
						],
					},
					{
						key: "layer",
						label: "Primary",
						isTabStop: false,
						bars: [
							{
								key: "b",
								startMs: FROM,
								endMs: FROM + 24 * HOUR,
								label: "Ben",
								title: "Ben, Mon",
								tone: "neutral",
							},
						],
					},
					{
						key: "later",
						label: "Later layer",
						emptyText: "Not active in this range",
						bars: [
							{
								key: "c",
								startMs: FROM + 10 * 24 * HOUR,
								endMs: FROM + 11 * 24 * HOUR,
								label: "Cy",
								title: "Cy, next week",
								tone: "neutral",
							},
						],
					},
				],
			}),
		),
})

const during = { nowMs: FROM + 35 * HOUR }
const log = role("log")

describe("shift timeline", () => {
	it("reads as a table: one header over the track, a row header per lane, and every bar named", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Schedule, during)
					s.expect(role("columnheader", { name: "Shifts" }))
						.toExist()
						.expect(text("Mon 9"))
						.toExist()
						.expect(role("rowheader", { name: /Primary/u }))
						.toExist()
						.expect(role("img", { name: "Ben, Mon" }))
						.toExist()
						.expect(text("Now, Tue 10 Nov, 11:30"))
						.toExist()
						.click(role("button", { name: "Ana, 1 hour" }))
						.expect(log)
						.toHaveText(/^1 clicks/u)
				}),
			),
		).resolves.toBeUndefined())

	it("says nothing of now when it is outside the range", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Schedule, { nowMs: FROM - HOUR })
					s.expect(text("Now, Tue 10 Nov, 11:30")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a lane whose shifts all fall outside the range says so instead of drawing blank", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Schedule, during)
					s.expect(text("Not active in this range"))
						.toExist()
						.expect(role("img", { name: "Cy, next week" }))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a gap is a named, focusable bar a summary can reach by id; a layer's bars leave the tab order", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Schedule, during)
					s.expect(role("img", { name: "No one on call, Mon 9 Nov 01:00 to 03:00" }))
						.toHaveAttributes({ id: "gap-0", tabindex: "0" })
						.expect(role("img", { name: "Ben, Mon" }))
						.toHaveAttribute("tabindex", "-1")
				}),
			),
		).resolves.toBeUndefined())

	it("every day of the header is named in full, however its drawn label is shortened", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Schedule, during)
					s.expect(inside(role("columnheader", { name: "Shifts" }), text("Mon 9 Nov")))
						.toExist()
						.expect(inside(role("columnheader", { name: "Shifts" }), text("Sun 15 Nov")))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("drag grip", () => {
	it("ArrowUp and ArrowDown move the row a slot; other keys do nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Schedule, during)
					const grip = role("button", { name: "Reorder Primary" })
					s.keydown(grip, "ArrowDown")
						.expectDefaultPrevented()
						.keydown(grip, "ArrowUp")
						.keydown(grip, "ArrowLeft")
						.expectIgnored()
						.expect(log)
						.toHaveText("0 clicks, moves 1 -1")
				}),
			),
		).resolves.toBeUndefined())
})
