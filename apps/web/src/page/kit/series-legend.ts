import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"
import type * as Chart from "@maple/views/charts/chart"
import type { InfraSeriesInfo } from "@maple/views/charts/infra-metric-chart"
import { formatValueWithUnit } from "@maple/views/lib/infra-chart-units"
import { middleTruncate } from "@maple/views/ui/middle-truncate"

// `SeriesLegend`: one legend look for every chart, a swatch, a muted label and its value.

export type SeriesLegendSwatch = "dot" | "square" | "line" | "dashed"

export interface SeriesLegendItem {
	readonly key: string
	readonly label?: Html | string | undefined
	readonly title?: string | undefined
	readonly color?: string | undefined
	/** The value: a number renders as its own text node. */
	readonly value?: Html | string | number | undefined
	readonly swatch?: SeriesLegendSwatch | undefined
}

// The `size-2` rounded square the plot legends and widget headers use.
const STYLES = {
	root: "flex flex-wrap items-center justify-end gap-x-3 gap-y-1",
	item: "inline-flex min-w-0 items-center gap-1.5",
	swatch: "size-2",
	label: "max-w-[24ch] truncate text-2xs text-muted-foreground",
	value: "text-2xs text-foreground-soft tabular-nums",
} as const

const swatch = <M>(h: HtmlBuilder<M>, kind: SeriesLegendSwatch, color: string, size: string): Html => {
	switch (kind) {
		case "line":
			return h.span([
				h.AriaHidden(true),
				h.Class("h-0.5 w-3 shrink-0 self-center rounded-full"),
				h.Style({ background: color }),
			])
		case "dashed":
			return h.span([
				h.AriaHidden(true),
				h.Class("w-3 shrink-0 self-center border-t border-dashed"),
				h.Style({ "border-color": color }),
			])
		case "square":
			return h.span([
				h.AriaHidden(true),
				h.Class(cn(size, "shrink-0 rounded-xs")),
				h.Style({ background: color }),
			])
		case "dot":
			return h.span([
				h.AriaHidden(true),
				h.Class(cn(size, "shrink-0 rounded-full")),
				h.Style({ background: color }),
			])
	}
}

export const seriesLegend = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		items: ReadonlyArray<SeriesLegendItem>
		swatch?: SeriesLegendSwatch
		maxItems?: number
		className?: string
	}>,
): Html => {
	const shown = options.maxItems === undefined ? options.items : options.items.slice(0, options.maxItems)
	const overflow = options.items.length - shown.length
	return h.div(
		[h.Class(cn(STYLES.root, options.className))],
		[
			...Arr.map(shown, (item) =>
				h.span(
					[h.Key(item.key), h.Class(STYLES.item)],
					[
						...(item.color === undefined
							? []
							: [
									swatch(
										h,
										item.swatch ?? options.swatch ?? "square",
										item.color,
										STYLES.swatch,
									),
								]),
						...(item.label === undefined
							? []
							: [
									h.span(
										[
											h.Class(STYLES.label),
											...(item.title === undefined ? [] : [h.Title(item.title)]),
										],
										[item.label],
									),
								]),
						...(item.value === undefined
							? []
							: [
									h.span(
										[h.Class(STYLES.value)],
										[typeof item.value === "number" ? String(item.value) : item.value],
									),
								]),
					],
				),
			),
			...(overflow > 0
				? [h.span([h.Class("text-2xs text-foreground-subtle")], ["+", String(overflow)])]
				: []),
		],
	)
}

/** The host chart's last-value strip: up to eight series, long names cut in the middle. */
export const hostSeriesSummary = (h: HtmlBuilder<Chart.Message>, info: InfraSeriesInfo): Html =>
	seriesLegend(h, {
		className: "px-3 py-2",
		maxItems: 8,
		items: Arr.map(info.series, (name) => {
			const value = info.lastValues[name]
			const label = info.labelFor(name)
			return {
				key: name,
				label: middleTruncate(h, { text: label, tail: 10 }),
				title: label,
				color: info.colors.get(name),
				value: value === undefined ? undefined : formatValueWithUnit(value, info.unit),
			}
		}),
	})
