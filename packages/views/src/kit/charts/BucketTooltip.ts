import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Array as Arr, Option } from "effect"
import type { BucketTooltip } from "../../charts/bucket-tooltip"
import type { ChartTooltip } from "../../charts/chart-spec"
import { hstackClass } from "../stack.helpers"
import { HStack } from "../Stack"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"

// The tooltip body of a time-bucketed chart (Effect UI), as `../../charts/bucket-tooltip`: the
// bucket heading, one swatch, label and value per series, and an optional total.

export type { BucketTooltip } from "../../charts/bucket-tooltip"

export const BucketTooltipBody = <M>(h: Html.H<M>, tooltip: BucketTooltip) => {
	const summaryRows = tooltip.summary ?? []
	const hasFooter = tooltip.total !== undefined || summaryRows.length > 0
	// `grid-cols-1` is `minmax(0, 1fr)`: an implicit column grows to the longest label, so nothing truncates.
	return h.div.class("grid min-w-[10rem] max-w-[22rem] grid-cols-1 items-start gap-1.5 text-2xs").children(
		HStack(h, {
			gap: "2",
			align: "center",
			justify: "between",
			className: "border-border-subtle border-b pb-1.5 font-medium text-foreground",
		}).children(
			h.span.class("truncate").attr("title", tooltip.heading).children(tooltip.heading),
			tooltip.badge !== undefined &&
				h.span
					.class(
						"shrink-0 rounded-xs bg-foreground/[0.07] px-1.5 py-0.5 text-3xs font-medium leading-none text-muted-foreground",
					)
					.children(tooltip.badge),
		),
		h.div.class("grid grid-cols-1 gap-1").children(
			Arr.map(tooltip.rows, (row, index) => {
				const isQuiet = row.quiet === true
				const isHighlighted = row.label === tooltip.highlighted
				return h.div
					.key(`${index}:${row.label}`)
					.class(
						isHighlighted
							? "flex w-full items-center gap-1.5 [&_*]:font-semibold"
							: hstackClass({ gap: "1.5", className: "w-full" }),
					)
					.children(
						Swatch(h, {
							color: row.color,
							dashed: row.dashed,
							round: true,
							className: "size-1.5",
						}),
						HStack(h, {
							gap: "3",
							align: "center",
							justify: "between",
							grow: true,
							shrink: true,
							className: "leading-none",
						}).children(
							Typography(h, {
								tone: isHighlighted ? "foreground" : "muted",
								truncate: true,
								className: "min-w-0",
							})
								.attr("title", row.label)
								.children(row.label),
							HStack(h, {
								gap: "1.5",
								align: "center",
								as: "span",
								className: "shrink-0",
							}).children(
								Typography(h, {
									tone: isQuiet ? "muted" : "foreground",
									weight: isQuiet ? "normal" : "medium",
									numeric: true,
									className: isQuiet ? "shrink-0 opacity-60" : "shrink-0",
								}).children(row.value),
								row.secondary !== undefined &&
									Typography(h, {
										size: "3xs",
										tone: "muted",
										numeric: true,
										className: "min-w-[2rem] text-right",
									}).children(row.secondary),
							),
						),
					)
			}),
		),
		hasFooter &&
			h.div.class("grid gap-1 border-border-subtle border-t pt-1.5 leading-none").children(
				tooltip.total !== undefined &&
					HStack(h, { gap: "3", align: "center", justify: "between" }).children(
						Typography(h, { tone: "foreground", weight: "medium" }).children("Total"),
						Typography(h, { tone: "foreground", weight: "medium", numeric: true }).children(
							tooltip.total,
						),
					),
				Arr.map(summaryRows, (line) =>
					HStack(h, { gap: "3", align: "center", justify: "between" })
						.key(line.label)
						.children(
							Typography(h, { tone: "muted" }).children(line.label),
							Typography(h, { tone: "foreground", weight: "medium", numeric: true }).children(
								line.value,
							),
						),
				),
			),
	)
}

/** The bucket tooltip for a `Bucket` datum; a time chart shows no other kind. */
export const BucketTooltipOf = <M>(
	h: Html.H<M>,
	tooltip: Option.Option<ChartTooltip>,
): Option.Option<View.Content<M>> =>
	Option.flatMap(tooltip, (datum): Option.Option<View.Content<M>> =>
		datum._tag === "Bucket" ? Option.some(BucketTooltipBody(h, datum)) : Option.none(),
	)
