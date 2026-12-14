// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import {
	SKELETON_BLOCK_HEIGHTS,
	SKELETON_LINE_WIDTHS,
	SKELETON_METER_WIDTHS,
	skeletonMeterClass,
	skeletonSwitchClass,
} from "./skeleton.helpers"
import {
	skeletonListGapStyles,
	skeletonListRowDefaultStyles,
	skeletonListRowStyles,
	skeletonListStyles,
	skeletonStyles,
} from "./skeleton.styles"
import { styleText } from "./style-text"

// Loading placeholders (Effect UI), drawn as `../ui/skeleton` draws them.

export type SkeletonOptions = Readonly<{
	className?: string | undefined
	/** Inline style the call site passes (`{ width }`). */
	style?: Readonly<Record<string, string>> | undefined
	/** `"span"` for a bar inside phrasing content (a text line, a stat value). */
	as?: "div" | "span" | undefined
}>

/** A pulse block. The builder comes back for the caller's attributes. */
export const Skeleton = <M>(h: Html.H<M>, options: SkeletonOptions = {}) =>
	(options.as === "span" ? h.span : h.div).attrs({
		class: cn(skeletonStyles, options.className),
		"data-slot": "skeleton",
		style: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(options.style), styleText)),
	})

/** The muted line that appears once a skeleton has been up for 8s (`.skeleton-slow-note`). */
export const SkeletonSlowNote = <M>(h: Html.H<M>, className?: string) =>
	h.p
		.attrs({
			class: cn("skeleton-slow-note text-muted-foreground text-xs", className),
			"data-slot": "skeleton-slow-note",
		})
		.children("Still loading. This is taking longer than usual.")

/** The slow-load note in the gap under a busy block, so it takes no space until it shows. */
export const SkeletonSlowNoteBelow = <M>(h: Html.H<M>) =>
	SkeletonSlowNote(h, "absolute inset-x-0 top-full mt-1")

export type SkeletonListOptions<M> = Readonly<{
	rows?: number | undefined
	rowClassName?: string | undefined
	gap?: keyof typeof skeletonListGapStyles | undefined
	/** Accessible name for the loading region. */
	label?: string | undefined
	className?: string | undefined
	/** Custom row skeleton; receives the index for staggered widths. */
	renderRow?: ((index: number) => View.Content<M>) | undefined
}>

/** `n` items from `f`; none for `n < 1`, where `Arr.makeBy` would still make one. */
const times = <A>(n: number, f: (index: number) => A): ReadonlyArray<A> => (n < 1 ? [] : Arr.makeBy(n, f))

/** A stack of identical skeleton rows: the loading state of a list or panel body. */
export const SkeletonList = <M>(h: Html.H<M>, options: SkeletonListOptions<M> = {}) =>
	h.div
		.attrs({
			"aria-busy": "true",
			"aria-label": options.label,
			class: cn(skeletonListStyles, skeletonListGapStyles[options.gap ?? "px"], options.className),
			"data-slot": "skeleton-list",
		})
		.children(
			times(options.rows ?? 4, (index): View.Content<M> =>
				options.renderRow === undefined
					? Skeleton(h, {
							className: cn(
								skeletonListRowStyles,
								options.rowClassName ?? skeletonListRowDefaultStyles,
							),
						})
					: options.renderRow(index),
			),
		)

/** A full-width rounded block of a fixed height: a card, chart or panel body while it loads. */
export const SkeletonBlock = <M>(
	h: Html.H<M>,
	options: Readonly<{ height: keyof typeof SKELETON_BLOCK_HEIGHTS; className?: string | undefined }>,
) =>
	Skeleton(h, {
		className: cn(SKELETON_BLOCK_HEIGHTS[options.height], "w-full rounded-md", options.className),
	})

/** A thin rounded track while a meter or health bar loads. */
export const SkeletonMeter = <M>(h: Html.H<M>, width: keyof typeof SKELETON_METER_WIDTHS = "full") =>
	Skeleton(h, { className: skeletonMeterClass(width) })

/** A switch-shaped pill while a toggle's state loads. */
export const SkeletonSwitch = <M>(h: Html.H<M>) => Skeleton(h, { className: skeletonSwitchClass() })

/** A short line of small text (`h-3`) while it loads; `visibleFrom` hides it below a breakpoint. */
export const SkeletonLine = <M>(
	h: Html.H<M>,
	options: Readonly<{
		width: keyof typeof SKELETON_LINE_WIDTHS
		visibleFrom?: "md" | "lg" | undefined
		className?: string | undefined
	}>,
) =>
	Skeleton(h, {
		className: cn(
			"h-3",
			SKELETON_LINE_WIDTHS[options.width],
			options.visibleFrom === "md" && "hidden md:block",
			options.visibleFrom === "lg" && "hidden lg:block",
			options.className,
		),
	})
