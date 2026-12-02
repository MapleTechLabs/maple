import type { Html, HtmlBuilder } from "foldkit/html"
import { type FixedMetricSeries } from "../fixed-metric-series"
import { swatch } from "../../ui/swatch"
import { Array as Arr } from "effect"
import { hstack } from "../../ui/stack"
import { typography } from "../../ui/typography"

// The Foldkit view, for the Foldkit labs and `page/*` modules that still draw it; native code draws the kit twin in `kit/charts`. Goes with them.

/** The always-on swatch strip; items match the widget header legend. */
export const fixedMetricLegend = <M>(h: HtmlBuilder<M>, series: ReadonlyArray<FixedMetricSeries>): Html =>
	hstack(
		h,
		{ align: "stretch", wrap: true, className: "gap-x-3 gap-y-0.5 pt-2 text-xs" },
		Arr.map(series, (entry) =>
			hstack(
				h,
				{
					gap: "1.5",
					align: "center",
					shrink: true,
					as: "span",
					className: "text-muted-foreground",
					attributes: [h.Key(entry.key)],
				},
				[
					swatch(h, { color: entry.color, dashed: entry.dashed }),
					typography(h, { truncate: true }, [entry.label]),
				],
			),
		),
	)
