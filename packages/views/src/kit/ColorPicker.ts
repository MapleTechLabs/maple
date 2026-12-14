// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component, Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Schema } from "effect"
import {
	AREA,
	colorPickerInput,
	HUE_RAIL,
	POPUP,
	PRESET,
	popupIdOf,
	SLIDER_FOCUS,
	THUMB,
	TRIGGER,
	triggerIdOf,
	WHITE,
} from "./color-picker.helpers"
import { Input } from "./Input"
import { styleText } from "./style-text"

// `ColorPicker` (Effect UI): a swatch that opens a picker for a `#rrggbb` colour, as
// `../ui/color-picker` draws it. The popup is a native `popover`, so the browser owns open, close,
// Escape and presses outside; the mount owns the picker's HSV, drags, arrow keys and hex field.

export { hexToHsv, type Hsv, hsvToHex, normalizeHex } from "./color-hsv"

/** The popup's drags, keys, hex field and presets, and its placement under the swatch while open. */
export const TrackColorPicker = Mount.makeStream(
	"TrackColorPicker",
	{ args: { triggerId: Schema.String } },
	(popup: HTMLElement, { triggerId }) => colorPickerInput(popup, triggerId),
)

export type ColorPickerOptions<M> = Readonly<{
	/** Unique on the page: the trigger's and popup's ids. A new id remounts the picker. */
	id: string
	/** The colour, `#rrggbb`. */
	value: string
	/** Accessible name ("Threshold color"). */
	label: string
	/** The picked colour, lower-case `#rrggbb`, at most once a frame while dragging. */
	onInput: (color: string) => M
	/** Colours offered as one-press swatches under the picker. */
	presets?: ReadonlyArray<string> | undefined
	/** The trigger swatch's classes. */
	className?: string | undefined
}>

/** A slider: the saturation/value square or the hue rail, with its thumb. */
const Slider = <M>(
	h: Html.H<M>,
	options: Readonly<{
		className: string
		background: string
		label: string
		max: number
		slot: string
		thumb: string
	}>,
) =>
	h.div
		.attrs({
			class: cn(options.className, SLIDER_FOCUS),
			style: styleText({ background: options.background }),
			role: "slider",
			"aria-label": options.label,
			"aria-valuemin": "0",
			"aria-valuemax": String(options.max),
			tabindex: "0",
			"data-slot": options.slot,
		})
		.children(
			h.span.attrs({ class: cn(THUMB, options.thumb), style: styleText({ "border-color": WHITE }) }),
		)

/** The trigger swatch and its popup: a saturation/value square, a hue slider, a hex field and presets. */
export const ColorPicker = <M>(h: Html.H<M>, options: ColorPickerOptions<M>) => {
	const triggerId = triggerIdOf(options.id)
	const popupId = popupIdOf(options.id)
	const presets = options.presets ?? []
	return h.div
		.key(options.id)
		.attrs({ class: "contents", "data-slot": "color-picker" })
		.children(
			h.button
				.attrs({
					type: "button",
					id: triggerId,
					popovertarget: popupId,
					"aria-label": options.label,
					"aria-haspopup": "dialog",
					class: cn(TRIGGER, options.className),
					"data-slot": "color-picker-trigger",
				})
				.children(
					h.span.attrs({
						class: "block size-full rounded-xs",
						style: styleText({
							"--color-picker-color": options.value,
							"background-color": "var(--color-picker-color)",
						}),
					}),
				),
			h.div
				.attrs({
					id: popupId,
					popover: "auto",
					role: "dialog",
					"aria-label": options.label,
					class: POPUP,
					"data-slot": "color-picker-popup",
					"data-value": options.value,
				})
				.onMount(
					TrackColorPicker({ triggerId }).pipe(
						Mount.map((message) =>
							message._tag === "PickedColor" ? options.onInput(message.hex) : Component.noop,
						),
					),
				)
				.children(
					h.div.class("flex flex-col gap-3").children(
						Slider(h, {
							className: "relative h-36 w-full cursor-crosshair touch-none rounded-sm",
							background: AREA,
							label: "Saturation and brightness",
							max: 100,
							slot: "color-picker-area",
							thumb: "top-(--color-picker-y) left-(--color-picker-x) bg-(--color-picker-color)",
						}),
						Slider(h, {
							className: "relative h-3 w-full cursor-pointer touch-none rounded-full",
							background: HUE_RAIL,
							label: "Hue",
							max: 360,
							slot: "color-picker-hue",
							thumb: "top-1/2 left-(--color-picker-hue-x) bg-(--color-picker-hue)",
						}),
						h.div
							.attrs({ class: "flex items-center gap-2", "data-slot": "color-picker-hex" })
							.children(
								h.span.class("size-8 shrink-0 rounded-sm border bg-(--color-picker-color)"),
								Input(h, {
									id: `${options.id}-hex`,
									size: "sm",
									className: "min-w-0 grow",
									controlClassName: "font-mono",
								}).attrs({
									"aria-label": "Hex color",
									maxlength: "7",
									spellcheck: "false",
									autocomplete: "off",
								}),
							),
						presets.length > 0 &&
							h.div
								.attrs({
									class: "flex flex-wrap gap-1.5",
									"aria-label": "Presets",
									role: "group",
								})
								.children(
									Arr.map(presets, (preset) =>
										h.button.key(preset).attrs({
											type: "button",
											"aria-label": preset,
											class: PRESET,
											style: styleText({
												"--color-picker-color": preset,
												"background-color": "var(--color-picker-color)",
											}),
											"data-color-picker-preset": preset,
										}),
									),
								),
					),
				),
		)
}
