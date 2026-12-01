import { cn } from "@maple/ui/lib/utils"
import { rowSelectedClass } from "./list-row.styles"
import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"

// `Pressable`: a click target that draws its own look (a timeline lane, a chart bar, a colour
// swatch, a bespoke row). The kit owns the element, its type, focus ring, disabled state and
// `aria-pressed`; `className` owns the look. Use `button`, `iconButton`, `textLink`, `cardButton`
// or a clickable `listRow` first: this is for what none of them draws.

/** The click target's own classes: pointer, focus ring and disabled look. */
export const PRESSABLE_BASE =
	"cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64"

export type PressableOptions<M> = Readonly<{
	onClick?: M | undefined
	type?: "button" | "submit" | undefined
	/** Sets `aria-pressed`, for a target that toggles. */
	isSelected?: boolean | undefined
	isDisabled?: boolean | undefined
	/** A bespoke row's selection lane (left bar and tint, as `listRow`); `false` keeps the lane clear. */
	selectedLane?: boolean | undefined
	/** Stretched over its `relative` parent (a row whose columns sit above it), with an inset focus ring. */
	stretched?: boolean | undefined
	/** `aria-label`, for a target without readable text. */
	label?: string | undefined
	className?: string | undefined
	attributes?: ReadonlyArray<Attribute<M> | ChildAttribute> | undefined
}>

export const pressable = <M>(
	h: HtmlBuilder<M>,
	options: PressableOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.button(
		[
			h.Type(options.type ?? "button"),
			h.Class(
				cn(
					PRESSABLE_BASE,
					options.selectedLane !== undefined && rowSelectedClass(options.selectedLane),
					(options.stretched ?? false) &&
						"absolute inset-0 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
					options.className,
				),
			),
			h.DataAttribute("slot", "pressable"),
			...(options.onClick === undefined ? [] : [h.OnClick(options.onClick)]),
			...(options.isSelected === undefined
				? []
				: [h.AriaPressed(options.isSelected ? "true" : "false")]),
			...(options.label === undefined ? [] : [h.AriaLabel(options.label)]),
			...((options.isDisabled ?? false) ? [h.Disabled(true)] : []),
			...(options.attributes ?? []),
		],
		children,
	)
