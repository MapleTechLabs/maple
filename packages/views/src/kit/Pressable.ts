// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { rowSelectedClass } from "./list-row.styles"
import { PRESSABLE_BASE } from "./pressable.helpers"
import { Option } from "effect"

// `Pressable` (Effect UI): a click target that draws its own look, as `../ui/pressable`. The kit
// owns the element, type, focus ring, disabled state and `aria-pressed`; `className` owns the
// look. Chain `.on("click", message)`.

export type PressableOptions = Readonly<{
	type?: "button" | "submit" | undefined
	/** Sets `aria-pressed`, for a target that toggles. */
	isSelected?: boolean | undefined
	isDisabled?: boolean | undefined
	/** A bespoke row's selection lane; `false` keeps the lane clear. */
	selectedLane?: boolean | undefined
	/** Stretched over its `relative` parent, with an inset focus ring. */
	stretched?: boolean | undefined
	/** `aria-label`, for a target without readable text. */
	label?: string | undefined
	className?: string | undefined
}>

export const Pressable = <M>(h: Html.H<M>, options: PressableOptions = {}) =>
	h.button
		.attrs({
			type: options.type ?? "button",
			class: cn(
				PRESSABLE_BASE,
				options.selectedLane !== undefined && rowSelectedClass(options.selectedLane),
				(options.stretched ?? false) &&
					"absolute inset-0 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
				options.className,
			),
			"data-slot": "pressable",
			"aria-pressed": Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(options.isSelected), (isSelected) =>
					isSelected ? "true" : "false",
				),
			),
			"aria-label": options.label,
		})
		.disabled(options.isDisabled ?? false)
