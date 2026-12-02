// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { StatRailItem } from "./StatRail"

// The tool metric strip's pieces (Effect UI), as `page/kit/tools/metric-strip`: a stat rail item
// that picks the drawn metric, and the strip's loading row.

const TILE = "min-w-0 flex-1 border-l border-border first:border-l-0"

export type SelectableTileOptions<M> = Readonly<{
	eyebrow: string
	value: string
	spark: ReadonlyArray<number>
	subline: View.Content<M> | null
	isSelected: boolean
	onSelect: M
	ariaLabel?: string | undefined
	className: string
}>

/** A stat rail item with `onSelect`: the tile is a button that lights when its metric is drawn. */
export const SelectableTile = <M>(h: Html.H<M>, options: SelectableTileOptions<M>) =>
	StatRailItem(h, {
		eyebrow: options.eyebrow,
		value: options.value,
		spark: options.spark,
		sparkColor: "var(--primary)",
		subline: options.subline ?? undefined,
		onSelect: options.onSelect,
		isSelected: options.isSelected,
		ariaLabel: options.ariaLabel,
		className: options.className,
	})

/** The strip's four tiles while their read is out. */
export const MetricStripLoading = <M>(h: Html.H<M>) =>
	HStack(h, { align: "stretch", className: "border-b border-border" })
		.attr("aria-busy", "true")
		.children(
			Arr.map(Arr.range(1, 4), () =>
				h.div
					.class(cn("px-5 py-4", TILE))
					.children(
						Skeleton(h, { className: "h-3 w-16" }),
						HStack(h, { gap: "3", align: "end", justify: "between", className: "mt-3" }).children(
							Skeleton(h, { className: "h-7 w-20" }),
							Skeleton(h, { className: "h-7 w-24" }),
						),
						Skeleton(h, { className: "mt-3 h-3 w-28" }),
					),
			),
		)
