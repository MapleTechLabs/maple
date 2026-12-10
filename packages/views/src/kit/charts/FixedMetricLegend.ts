// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Array as Arr } from "effect"
import type { FixedMetricSeries } from "../../charts/fixed-metric-series"
import { HStack } from "../Stack"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"

// The always-on swatch strip under a fixed metric chart (Effect UI), as
// `../../charts/fixed-metric-legend`; items match the widget header legend.

export { latencySeries } from "../../charts/fixed-metric-legend"

export const FixedMetricLegend = <M>(h: Html.H<M>, series: ReadonlyArray<FixedMetricSeries>) =>
	HStack(h, { align: "stretch", wrap: true, className: "gap-x-4 gap-y-1 pt-2 text-2xs" }).children(
		Arr.map(series, (entry) =>
			HStack(h, {
				gap: "1.5",
				align: "center",
				shrink: true,
				as: "span",
				className: "text-muted-foreground",
			})
				.key(entry.key)
				.children(
					Swatch(h, {
						color: entry.color,
						dashed: entry.dashed,
						round: true,
						className: "size-1.5",
					}),
					Typography(h, { truncate: true }).children(entry.label),
				),
		),
	)
