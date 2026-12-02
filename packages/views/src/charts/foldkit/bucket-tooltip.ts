import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { hstack, hstackClass } from "../../ui/stack"
import { swatch } from "../../ui/swatch"
import { typography } from "../../ui/typography"
import { Array as Arr } from "effect"
import { BucketTooltip } from "../bucket-tooltip"

// The Foldkit view, for the Foldkit labs that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

/** The bucket heading, then one swatch, label and value per series. */
export const bucketTooltipBody = <Message>(
	h: HtmlBuilder<Message>,
	tooltip: BucketTooltip,
	portal: Attribute<Message>,
): Html =>
	h.div(
		[h.Class("grid min-w-[9rem] max-w-[22rem] items-start gap-1.5"), portal],
		[
			h.div([h.Class("border-border-subtle border-b pb-1.5 text-muted-foreground")], [tooltip.heading]),
			h.div(
				[h.Class("grid gap-1.5")],
				Arr.map(tooltip.rows, (row, index) =>
					h.div(
						[
							h.Key(`${index}:${row.label}`),
							h.Class(
								row.label === tooltip.highlighted
									? "flex w-full items-center gap-2 [&_*]:font-semibold"
									: hstackClass({ gap: "2", className: "w-full" }),
							),
						],
						[
							swatch(h, { color: row.color, dashed: row.dashed }),
							hstack(
								h,
								{
									gap: "3",
									align: "center",
									justify: "between",
									grow: true,
									className: "leading-none",
								},
								[
									typography(
										h,
										{
											tone: "muted",
											truncate: true,
											className: "min-w-0",
											attributes: [h.Title(row.label)],
										},
										[row.label],
									),
									typography(
										h,
										{
											tone: "foreground",
											weight: "medium",
											numeric: true,
											className: "shrink-0",
										},
										[row.value],
									),
								],
							),
						],
					),
				),
			),
			...(tooltip.total === undefined
				? []
				: [
						hstack(
							h,
							{
								gap: "3",
								align: "center",
								justify: "between",
								className: "border-border-subtle border-t pt-1.5 leading-none",
							},
							[
								typography(h, { tone: "muted" }, ["Total"]),
								typography(h, { tone: "foreground", weight: "medium", numeric: true }, [
									tooltip.total,
								]),
							],
						),
					]),
		],
	)
