// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import type { SeriesLegendSwatch } from "../../page/kit/series-legend"

// `SeriesLegend` (Effect UI), as `page/kit/series-legend`: a swatch, a muted label and its value.

export type { SeriesLegendSwatch } from "../../page/kit/series-legend"

export type SeriesLegendItem<M> = Readonly<{
	key: string
	label?: View.Content<M> | string | undefined
	title?: string | undefined
	color?: string | undefined
	/** A number renders as its own text node. */
	value?: View.Content<M> | string | number | undefined
	swatch?: SeriesLegendSwatch | undefined
}>

const STYLES = {
	root: "flex flex-wrap items-center justify-end gap-x-3 gap-y-1",
	item: "inline-flex min-w-0 items-center gap-1.5",
	swatch: "size-2",
	label: "max-w-[24ch] truncate text-2xs text-muted-foreground",
	value: "text-2xs text-foreground-soft tabular-nums",
} as const

const Swatch = <M>(h: Html.H<M>, kind: SeriesLegendSwatch, color: string) => {
	switch (kind) {
		case "line":
			return h.span.attrs({
				"aria-hidden": "true",
				class: "h-0.5 w-3 shrink-0 self-center rounded-full",
				style: styleText({ background: color }),
			})
		case "dashed":
			return h.span.attrs({
				"aria-hidden": "true",
				class: "w-3 shrink-0 self-center border-t border-dashed",
				style: styleText({ "border-color": color }),
			})
		case "square":
			return h.span.attrs({
				"aria-hidden": "true",
				class: cn(STYLES.swatch, "shrink-0 rounded-xs"),
				style: styleText({ background: color }),
			})
		case "dot":
			return h.span.attrs({
				"aria-hidden": "true",
				class: cn(STYLES.swatch, "shrink-0 rounded-full"),
				style: styleText({ background: color }),
			})
	}
}

export const SeriesLegend = <M>(
	h: Html.H<M>,
	options: Readonly<{
		items: ReadonlyArray<SeriesLegendItem<M>>
		swatch?: SeriesLegendSwatch | undefined
		maxItems?: number | undefined
		className?: string | undefined
	}>,
) => {
	const shown = options.maxItems === undefined ? options.items : Arr.take(options.items, options.maxItems)
	const overflow = options.items.length - shown.length
	return h.div.class(cn(STYLES.root, options.className)).children(
		Arr.map(shown, (item) =>
			h.span
				.key(item.key)
				.class(STYLES.item)
				.children(
					item.color !== undefined &&
						Swatch(h, item.swatch ?? options.swatch ?? "square", item.color),
					item.label !== undefined &&
						h.span.attrs({ class: STYLES.label, title: item.title }).children(item.label),
					item.value !== undefined &&
						h.span
							.class(STYLES.value)
							.children(typeof item.value === "number" ? String(item.value) : item.value),
				),
		),
		overflow > 0 && h.span.class("text-2xs text-foreground-subtle").children("+", String(overflow)),
	)
}
