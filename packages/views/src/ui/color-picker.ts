import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Schema, Stream } from "effect"
import { Mount } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { input } from "./input"
import {
	triggerIdOf,
	popupIdOf,
	colorPickerInput,
	ColorPickerMessage,
	WHITE,
	TRIGGER,
	THUMB,
	SLIDER_FOCUS,
	PRESET,
	POPUP,
	HUE_RAIL,
	AREA,
} from "./color-picker.helpers"
export {
	triggerIdOf,
	popupIdOf,
	colorPickerInput,
	ColorPickerMessage,
	WHITE,
	TRIGGER,
	THUMB,
	SLIDER_FOCUS,
	PRESET,
	POPUP,
	HUE_RAIL,
	AREA,
} from "./color-picker.helpers"

/** Pointer drags, keys, the hex field and placement under the swatch while open. */
export const MountColorPicker = /* @__PURE__ */ Mount.defineStream("MountColorPicker", {
	args: { triggerId: Schema.String },
	messages: [ColorPickerMessage.CompletedMountColorPicker, ColorPickerMessage.PickedColor],
	execute: ({ element, triggerId }) =>
		element instanceof HTMLElement
			? Stream.concat(
					Stream.make(ColorPickerMessage.CompletedMountColorPicker()),
					colorPickerInput(element, triggerId),
				)
			: Stream.empty,
})

export type ColorPickerOptions<M> = Readonly<{
	/** Unique on the page: the trigger's and popup's ids. A new id remounts the picker. */
	id: string
	/** The colour, `#rrggbb`. */
	value: string
	/** Accessible name ("Threshold color"). */
	label: string
	/**
	 * The picked colour, lower-case `#rrggbb`, at most once a frame while dragging. Captured when
	 * the picker mounts, like any Mount: what it writes to must follow `id`.
	 */
	onInput: (color: string) => M
	/** Sent once the picker is mounted; most pages ignore it. Scene tests resolve `MountColorPicker` with it. */
	onMount: M
	/** Colours offered as one-press swatches under the picker. */
	presets?: ReadonlyArray<string>
	/** The trigger swatch's classes. */
	className?: string
}>

/**
 * `ColorPicker`: a swatch that opens a saturation/value square, a hue slider, a hex field and
 * optional preset swatches, reporting the picked `#rrggbb` colour. No Model: the browser's
 * `popover` holds open and closed.
 */
export const colorPicker = <M>(h: HtmlBuilder<M>, options: ColorPickerOptions<M>): Html => {
	const triggerId = triggerIdOf(options.id)
	const popupId = popupIdOf(options.id)
	const presets = options.presets ?? []
	return h.div(
		[h.Key(options.id), h.Class("contents"), h.DataAttribute("slot", "color-picker")],
		[
			h.button(
				[
					h.Type("button"),
					h.Id(triggerId),
					h.Popovertarget(popupId),
					h.AriaLabel(options.label),
					h.AriaHasPopup("dialog"),
					h.Class(cn(TRIGGER, options.className)),
					h.DataAttribute("slot", "color-picker-trigger"),
				],
				[
					h.span([
						h.Class("block size-full rounded-xs"),
						h.Style({ "background-color": options.value }),
					]),
				],
			),
			h.div(
				[
					h.Id(popupId),
					h.Popover("auto"),
					h.Role("dialog"),
					h.AriaLabel(options.label),
					h.Class(POPUP),
					h.DataAttribute("slot", "color-picker-popup"),
					h.DataAttribute("value", options.value),
					h.OnMount(
						Mount.mapMessage(MountColorPicker({ triggerId }), (message) =>
							message._tag === "PickedColor" ? options.onInput(message.hex) : options.onMount,
						),
					),
				],
				[
					h.div(
						[h.Class("flex flex-col gap-3")],
						[
							h.div(
								[
									h.Class(
										cn(
											"relative h-36 w-full cursor-crosshair touch-none rounded-sm",
											SLIDER_FOCUS,
										),
									),
									h.Style({ background: AREA }),
									h.Role("slider"),
									h.AriaLabel("Saturation and brightness"),
									h.AriaValuemin(0),
									h.AriaValuemax(100),
									h.Tabindex(0),
									h.DataAttribute("slot", "color-picker-area"),
								],
								[
									h.span([
										h.Class(
											cn(
												THUMB,
												"top-(--color-picker-y) left-(--color-picker-x) bg-(--color-picker-color)",
											),
										),
										h.Style({ "border-color": WHITE }),
									]),
								],
							),
							h.div(
								[
									h.Class(
										cn(
											"relative h-3 w-full cursor-pointer touch-none rounded-full",
											SLIDER_FOCUS,
										),
									),
									h.Style({ background: HUE_RAIL }),
									h.Role("slider"),
									h.AriaLabel("Hue"),
									h.AriaValuemin(0),
									h.AriaValuemax(360),
									h.Tabindex(0),
									h.DataAttribute("slot", "color-picker-hue"),
								],
								[
									h.span([
										h.Class(
											cn(
												THUMB,
												"top-1/2 left-(--color-picker-hue-x) bg-(--color-picker-hue)",
											),
										),
										h.Style({ "border-color": WHITE }),
									]),
								],
							),
							h.div(
								[
									h.Class("flex items-center gap-2"),
									h.DataAttribute("slot", "color-picker-hex"),
								],
								[
									h.span([
										h.Class(
											"size-8 shrink-0 rounded-sm border bg-(--color-picker-color)",
										),
									]),
									input(h, {
										id: `${options.id}-hex`,
										size: "sm",
										className: "min-w-0 grow",
										controlClassName: "font-mono",
										attributes: [
											h.AriaLabel("Hex color"),
											h.Maxlength(7),
											h.Spellcheck(false),
											h.Autocomplete("off"),
										],
									}),
								],
							),
							...(presets.length === 0
								? []
								: [
										h.div(
											[
												h.Class("flex flex-wrap gap-1.5"),
												h.AriaLabel("Presets"),
												h.Role("group"),
											],
											Arr.map(presets, (preset) =>
												h.button(
													[
														h.Key(preset),
														h.Type("button"),
														h.AriaLabel(preset),
														h.Class(PRESET),
														h.Style({ "background-color": preset }),
														h.DataAttribute("color-picker-preset", preset),
													],
													[],
												),
											),
										),
									]),
						],
					),
				],
			),
		],
	)
}
