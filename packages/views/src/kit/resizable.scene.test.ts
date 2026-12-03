// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { init, Message, Model, Resizable, TrackResizeDrag, update } from "./Resizable"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator

/** A page that owns the split and folds the group's messages into it. */
const PageMessage = UiSchema.TaggedEnum({ ResizedSplit: { message: Message } })
const Page = Html.component({ name: "Page", model: Model, message: PageMessage }).make({
	init: () => init("waterfall", "horizontal", [40, 60]),
	update: { ResizedSplit: ($, { message }) => update($.model, message).model },
	view: (h, model) =>
		Resizable(
			h,
			{ model, onMessage: (message) => PageMessage.ResizedSplit({ message }), withHandle: [true] },
			[[h.div.children("Waterfall")], [h.div.children("Span details")]],
		),
})

const handle = role("separator")

describe("resizable scene", () => {
	it("a drag moves the boundary from where it started, and the handle is active until release", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Page, {})
					s.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "40")
						.mounted(TrackResizeDrag, Message.StartedDrag({ handleIndex: 0 }))
						.expect(handle)
						.toHaveAttribute("data-separator", "active")
						// Each move reports the offset from the press, not from the last move.
						.mounted(TrackResizeDrag, Message.Dragged({ deltaPercent: 12.5 }))
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "53")
						.mounted(TrackResizeDrag, Message.Dragged({ deltaPercent: -15 }))
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "25")
						.mounted(TrackResizeDrag, Message.EndedDrag())
						.expect(handle)
						.toHaveAttribute("data-separator", "inactive")
				}),
			),
		).resolves.toBeUndefined())

	it("arrow keys move the boundary by 5 along the group's axis; End and Home reach the ends", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Page, {})
					s.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
						.keydown(handle, "ArrowRight")
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "45")
						.keydown(handle, "ArrowUp")
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "45")
						.keydown(handle, "End")
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "100")
						.keydown(handle, "Home")
						.expect(handle)
						.toHaveAttribute("aria-valuenow", "0")
				}),
			),
		).resolves.toBeUndefined())

	it("focusing the handle marks it, blurring clears the mark", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Page, {})
					s.expectMount(TrackResizeDrag({ orientation: "horizontal" }))
						.focus(handle)
						.expect(handle)
						.toHaveAttribute("data-separator", "focus")
						.blur(handle)
						.expect(handle)
						.toHaveAttribute("data-separator", "inactive")
				}),
			),
		).resolves.toBeUndefined())
})
