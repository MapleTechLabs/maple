// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { labelOf } from "../../charts/paths-layout"
import {
	cameFromRows,
	type PathsTooltipInputs,
	pathsStepLabel,
	pathsSwatchClass,
	pathsTooltipPlacement,
} from "../../charts/paths-tooltip"
import { Badge, Separator } from "../Display"
import { Eyebrow } from "../Eyebrow"
import { Icon } from "../Icon"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"

// The hover card of `PathsChart` (Effect UI), as `../../charts/paths-tooltip`: who reached the
// node, and the top three flows into it.

export type { PathsTooltipInputs } from "../../charts/paths-tooltip"

const CameFrom = <M>(h: Html.H<M>, inputs: PathsTooltipInputs): ReadonlyArray<View.Content<M>> => [
	Separator(h, "horizontal", "-mx-3 my-1.5 data-[orientation=horizontal]:w-auto"),
	Eyebrow(h, { as: "div", className: "mb-1" }, ["Came from"]),
	...Arr.map(cameFromRows(inputs), ({ link, from, share }) =>
		h.div.class("my-0.5").children(
			HStack(h, { gap: "2", align: "center", className: "tabular-nums" }).children(
				Icon(h, "ArrowLeftIcon", { size: 10, className: "shrink-0 text-muted-foreground" }),
				h.span.class("min-w-0 flex-1 truncate text-foreground-soft").children(from),
				Typography(h, { tone: "muted" }).children(link.count.toLocaleString("en-US")),
			),
			h.div.class("relative mt-0.5 ml-4 h-1 rounded-sm bg-foreground/[0.06]").children(
				h.div.attrs({
					class: "absolute inset-y-0 left-0 rounded-sm bg-primary/75",
					style: styleText({ width: `${Num.multiply(share, 100)}%` }),
				}),
			),
		),
	),
]

export const PathsTooltip = <M>(h: Html.H<M>, inputs: PathsTooltipInputs) => {
	const { node, anchor, reverse } = inputs
	return h.div
		.attrs({
			class: "pointer-events-none absolute z-10 rounded-lg border bg-popover px-3 py-2.5 text-2xs shadow-popup",
			style: styleText(pathsTooltipPlacement(inputs)),
			"data-slot": "paths-tooltip",
		})
		.children(
			HStack(h, { gap: "1.5", align: "center", shrink: true, className: "mb-1.5" }).children(
				Swatch(h, { round: true, className: cn("size-1.5", pathsSwatchClass(node.kind)) }),
				Typography(h, { tone: "foreground", weight: "medium", truncate: true }).children(
					labelOf(node),
				),
				Badge(h, { variant: "muted", size: "xs" }).children(pathsStepLabel(node, reverse)),
			),
			h.div.class("mb-1.5 h-1.5 overflow-hidden rounded-sm bg-foreground/[0.06]").children(
				h.div.attrs({
					class: "h-full rounded-sm bg-primary",
					style: styleText({
						width: `${Num.ReducerMin.combine(100, Num.multiply(Num.divideUnsafe(node.count, anchor.count), 100))}%`,
					}),
				}),
			),
			HStack(h, { gap: "3", align: "center", justify: "between", className: "tabular-nums" }).children(
				HStack(h, {
					gap: "1.5",
					align: "center",
					as: "span",
					className: "shrink-0 whitespace-nowrap text-muted-foreground",
				}).children(
					Icon(h, "UserIcon", { size: 12 }),
					node.column === 0 ? "started here" : "reached",
				),
				HStack(h, {
					gap: "1.5",
					align: "baseline",
					as: "span",
					className: "whitespace-nowrap",
				}).children(
					Typography(h, { tone: "foreground", weight: "semibold" }).children(
						node.count.toLocaleString("en-US"),
					),
					Typography(h, { size: "3xs", tone: "muted", className: "whitespace-nowrap" }).children(
						`${formatPercent(Num.divideUnsafe(node.count, anchor.count))} of anchor`,
					),
				),
			),
			node.column > 0 && CameFrom(h, inputs),
		)
}
