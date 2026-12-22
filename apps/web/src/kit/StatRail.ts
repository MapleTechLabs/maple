import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { titledByText } from "@maple/views/kit/Typography"
import { rowSelectedClass } from "@maple/views/kit/list-row.styles"
import { Array as Arr } from "effect"
import { SPARK_COLOR, VALUE_TONE } from "./severity-tokens"

// A rail of stat tiles (Effect UI), as `page/kit/stat-rail`: label, value, delta, spark.

export type StatRailColumns = 2 | 3 | 4 | 5

// Two across, the rules stop at the frame: none on the right column or under the last row.
const TWO_ACROSS_LG =
	"@max-lg/rail:[&>*:nth-child(even)]:border-e-0 @max-lg/rail:[&>*:nth-last-child(-n+2):nth-child(odd)]:border-b-0"
const TWO_ACROSS_2XL =
	"@max-2xl/rail:[&>*:nth-child(even)]:border-e-0 @max-2xl/rail:[&>*:nth-last-child(-n+2):nth-child(odd)]:border-b-0"

const COLUMNS_CLASS = new Map<StatRailColumns, string>([
	[2, "divide-y-0"],
	[3, cn("@lg/rail:grid-cols-3 @lg/rail:divide-y-0", TWO_ACROSS_LG)],
	[4, cn("@2xl/rail:grid-cols-4 @2xl/rail:divide-y-0", TWO_ACROSS_2XL)],
	[5, cn("@2xl/rail:grid-cols-5 @2xl/rail:divide-y-0", TWO_ACROSS_2XL)],
])

export type StatRailOptions = Readonly<{
	columns?: StatRailColumns | undefined
	className?: string | undefined
	isBusy?: boolean | undefined
	/** Edge to edge under a page header: square, ruled below only. */
	isFlush?: boolean | undefined
	/** Tiles pad to `--page-gutter`, so their text lines up with the page header above. */
	isOnPageGutter?: boolean | undefined
}>

/**
 * The rail's grid; the tiles are its children. Two across until the rail itself has room, so a
 * caller's own columns key on `@…/rail` too.
 */
export const StatRail = <M>(h: Html.H<M>, options: StatRailOptions = {}) =>
	h.div
		.attrs({
			"aria-busy": options.isBusy === true ? "true" : undefined,
			class: cn(
				"grid grid-cols-2 divide-x divide-y divide-border",
				options.isFlush === true ? "border-b border-border" : "rounded-md border bg-card",
				COLUMNS_CLASS.get(options.columns ?? 4),
				options.isOnPageGutter === true && "[&>*]:px-(--page-gutter)",
				options.className,
			),
		})
		.forward((grid) => h.div.class("@container/rail w-full min-w-0").children(grid))

type Content<M> = View.Content<M> | string

export type StatRailItemOptions<M> = Readonly<{
	eyebrow: string
	/** What the eyebrow means: a question mark beside it that explains it on hover. */
	eyebrowTooltip?: string | undefined
	value: Content<M>
	tone?: Tone | undefined
	delta?: Content<M> | undefined
	action?: View.Content<M> | undefined
	subline?: Content<M> | undefined
	compact?: boolean | undefined
	/** The trailing mini bars (last 28 values), toned like the value unless `sparkColor` says. */
	spark?: ReadonlyArray<number> | undefined
	sparkColor?: string | undefined
	/** Makes the tile a button, which then honours `isSelected` and `isDisabled`. */
	onSelect?: M | undefined
	isSelected?: boolean | undefined
	isDisabled?: boolean | undefined
	className?: string | undefined
	valueClassName?: string | undefined
	ariaLabel?: string | undefined
	size?: "md" | "sm" | undefined
	hint?: Content<M> | undefined
}>

const Corner = <M>(h: Html.H<M>, options: StatRailItemOptions<M>) =>
	options.action ??
	(options.delta === undefined || options.delta === ""
		? undefined
		: h.span.class("shrink-0 text-3xs tabular-nums text-foreground-subtle").children(options.delta))

const TileBody = <M>(h: Html.H<M>, options: StatRailItemOptions<M>) => {
	const isSmall = options.size === "sm"
	const isSelected = options.isSelected === true
	const corner = Corner(h, options)
	return [
		h.div
			.class("flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1")
			.children(
				h.span
					.class("flex min-w-0 items-center gap-1.5")
					.children(
						h.span
							.class(
								cn(
									"truncate text-2xs font-medium",
									isSelected ? "text-primary" : "text-muted-foreground",
								),
							)
							.children(options.eyebrow),
						options.eyebrowTooltip !== undefined && InfoHint(h, options.eyebrowTooltip),
					),
				corner !== undefined &&
					h.span.class("shrink-0 self-center leading-none whitespace-nowrap").children(corner),
			),
		h.div.class(cn("flex items-end justify-between gap-3", isSmall ? "mt-1.5" : "mt-2")).children(
			StatFigure(h, {
				value: options.value,
				unit: options.hint,
				size: isSmall ? "sm" : "lg",
				className: "min-w-0 flex-wrap",
				valueClassName: cn(
					VALUE_TONE[options.tone ?? "neutral"],
					!isSmall && "max-sm:text-xl @max-[10.5rem]/stat:text-xl",
					options.valueClassName,
				),
			}),
			options.spark !== undefined && options.spark.length > 1
				? MiniBars(h, {
						values: Arr.takeRight(options.spark, 28),
						color: options.sparkColor ?? SPARK_COLOR[options.tone ?? "neutral"],
						opacityRamp: true,
						className: "hidden h-7 w-24 min-w-0 shrink @min-[14rem]/stat:block",
					})
				: options.compact !== true && !isSmall && h.div.class("h-7 w-24 min-w-0 shrink"),
		),
		options.subline !== undefined &&
			options.subline !== "" &&
			h.div
				.class("mt-2 truncate text-2xs text-muted-foreground")
				.forward(titledByText)
				.children(options.subline),
	]
}

/** One tile: a block, or a button when it has `onSelect`. */
export const StatRailItem = <M>(h: Html.H<M>, options: StatRailItemOptions<M>) => {
	const isSelected = options.isSelected === true
	const shell = cn(
		"@container/stat relative",
		options.size === "sm" ? "px-4 py-3" : "px-5 py-4",
		options.className,
	)
	const body = TileBody(h, options)
	if (options.onSelect === undefined) return h.div.class(shell).children(body)
	const isDisabled = options.isDisabled === true
	return h.button
		.attrs({
			type: "button",
			"aria-pressed": options.isSelected === undefined ? undefined : isSelected ? "true" : "false",
			"aria-label": options.ariaLabel,
			class: cn(
				shell,
				"w-full text-left",
				rowSelectedClass(isSelected),
				isDisabled
					? "cursor-default"
					: "cursor-pointer hover:bg-surface-faint active:bg-surface-faint",
				"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
			),
		})
		.disabled(isDisabled)
		.on("click", options.onSelect)
		.children(body)
}

/**
 * `StatRail`'s grid for a page with a filter rail: two or four columns by the page's width. Each
 * tile rules its own inner edges per column count. Its tiles take `METRIC_TILE`.
 */
export const MetricGrid = <M>(h: Html.H<M>, options: Readonly<{ isBusy?: boolean | undefined }> = {}) =>
	h.div.attrs({
		"aria-busy": options.isBusy === true ? "true" : undefined,
		class: cn(
			"grid grid-cols-2 overflow-hidden rounded-md border bg-card @min-[880px]/page:grid-cols-4",
			"[&>*]:border-border [&>*:nth-child(odd)]:border-r @min-[880px]/page:[&>*:not(:nth-child(4n))]:border-r",
			"@max-[879px]/page:[&>*:nth-child(n+3)]:border-t @min-[880px]/page:[&>*:nth-child(n+5)]:border-t",
		),
	})

export { METRIC_TILE } from "./stat-rail"

export const StatRailItemSkeleton = <M>(h: Html.H<M>, className?: string) =>
	h.div
		.class(cn("px-5 py-4", className))
		.children(
			Skeleton(h, { className: "h-3 w-16" }),
			h.div
				.class("mt-3 flex items-end justify-between gap-3")
				.children(Skeleton(h, { className: "h-7 w-20" }), Skeleton(h, { className: "h-7 w-24" })),
			Skeleton(h, { className: "mt-3 h-3 w-28" }),
		)

/** `count` skeleton tiles in a busy rail, as `page/kit/stat-rail`'s `statRailLoading`. */
export const StatRailLoading = <M>(h: Html.H<M>, count = 4, columns?: StatRailColumns, className?: string) =>
	StatRail(h, { columns, className, isBusy: true }).children(
		Array.from({ length: count }, () => StatRailItemSkeleton(h)),
	)
