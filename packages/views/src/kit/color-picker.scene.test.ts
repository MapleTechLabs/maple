// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ColorPickerMessage } from "../ui/color-picker.helpers"
import { ColorPicker, TrackColorPicker } from "./ColorPicker"
import { DrawDitherField } from "./DitherField"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
/** The popup: a closed popover is out of the accessibility tree, so found by its slot. */
const popup = Locator.attr("data-slot", "color-picker-popup")

/** A page that owns the colour; the picker's mount reports each picked colour. */
const Message = UiSchema.TaggedEnum({ PickedTint: { hex: Schema.String } })
const Page = Html.component({
	name: "Page",
	model: Schema.Struct({ tint: Schema.String }),
	message: Message,
}).make({
	init: () => ({ tint: "#e8872a" }),
	update: { PickedTint: ($, { hex }) => $.evolve({ tint: hex }) },
	view: (h, model) =>
		h.div.children(
			ColorPicker(h, {
				id: "tint",
				value: model.tint,
				label: "Tint",
				onInput: (hex) => Message.PickedTint({ hex }),
			}),
			h.canvas.attr("aria-label", "Backdrop").onMount(DrawDitherField()),
		),
})

describe("color picker scene", () => {
	it("each colour the picker reports reaches the page, which redraws the swatch and the popup's value", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Page, {})
					s.expectMount(TrackColorPicker({ triggerId: "tint-trigger" }))
						.expectMount(DrawDitherField())
						.expect(popup)
						.toHaveAttribute("data-value", "#e8872a")
						.mounted(TrackColorPicker, ColorPickerMessage.PickedColor({ hex: "#22c55e" }))
						.expect(popup)
						.toHaveAttribute("data-value", "#22c55e")
						.expect(role("button", { name: "Tint" }))
						.toHaveAttribute("popovertarget", "tint-popup")
				}),
			),
		).resolves.toBeUndefined())
})
