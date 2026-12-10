// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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

export const BucketTooltipBody = <M>(h: Html.H<M>, tooltip: BucketTooltip) =>
	h.div.class("grid min-w-[10rem] max-w-[22rem] items-start gap-1.5 text-2xs").children(
		h.div
			.class("border-border-subtle border-b pb-1.5 font-medium text-foreground")
			.children(tooltip.heading),
		h.div.class("grid gap-1").children(
			Arr.map(tooltip.rows, (row, index) =>
				h.div
					.key(`${index}:${row.label}`)
					.class(
						row.label === tooltip.highlighted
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
							className: "leading-none",
						}).children(
							Typography(h, { tone: "muted", truncate: true, className: "min-w-0" })
								.attr("title", row.label)
								.children(row.label),
							Typography(h, {
								tone: "foreground",
								weight: "medium",
								numeric: true,
								className: "shrink-0",
							}).children(row.value),
						),
					),
			),
		),
		tooltip.total !== undefined &&
			HStack(h, {
				gap: "3",
				align: "center",
				justify: "between",
				className: "border-border-subtle border-t pt-1.5 leading-none",
			}).children(
				Typography(h, { tone: "muted" }).children("Total"),
				Typography(h, { tone: "foreground", weight: "medium", numeric: true }).children(
					tooltip.total,
				),
			),
	)

/** The bucket tooltip for a `Bucket` datum; a time chart shows no other kind. */
export const BucketTooltipOf = <M>(
	h: Html.H<M>,
	tooltip: Option.Option<ChartTooltip>,
): Option.Option<View.Content<M>> =>
	Option.flatMap(tooltip, (datum): Option.Option<View.Content<M>> =>
		datum._tag === "Bucket" ? Option.some(BucketTooltipBody(h, datum)) : Option.none(),
	)
