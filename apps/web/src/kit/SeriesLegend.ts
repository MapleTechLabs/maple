// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr } from "effect"

// `SeriesLegend` (Effect UI), as `page/kit/series-legend`: a swatch, a muted label and its value.

export type SeriesLegendSwatch = "dot" | "square" | "line" | "dashed"

export interface SeriesLegendItem<M> {
	readonly key: string
	readonly label?: View.Content<M> | string | undefined
	readonly title?: string | undefined
	readonly color?: string | undefined
	/** The value: a number renders as its own text node. */
	readonly value?: View.Content<M> | string | number | undefined
	readonly swatch?: SeriesLegendSwatch | undefined
}

const STYLES = {
	root: "flex flex-wrap items-center justify-end gap-x-4 gap-y-1",
	item: "inline-flex min-w-0 items-center gap-1.5",
	swatch: "size-1.5",
	label: "max-w-[24ch] truncate text-2xs text-muted-foreground",
	value: "text-2xs text-foreground-soft tabular-nums",
} as const

const Swatch = <M>(h: Html.H<M>, kind: SeriesLegendSwatch, color: string) => {
	switch (kind) {
		case "line":
			return h.span.attrs({
				"aria-hidden": "true",
				class: "h-0.5 w-3 shrink-0 self-center rounded-full",
				style: styleText({ "--series-color": color, background: "var(--series-color)" }),
			})
		case "dashed":
			return h.span.attrs({
				"aria-hidden": "true",
				class: "w-3 shrink-0 self-center border-t border-dashed",
				style: styleText({ "--series-color": color, borderColor: "var(--series-color)" }),
			})
		case "square":
			return h.span.attrs({
				"aria-hidden": "true",
				class: cn(STYLES.swatch, "shrink-0 rounded-xs"),
				style: styleText({ "--series-color": color, background: "var(--series-color)" }),
			})
		case "dot":
			return h.span.attrs({
				"aria-hidden": "true",
				class: cn(STYLES.swatch, "shrink-0 rounded-full"),
				style: styleText({ "--series-color": color, background: "var(--series-color)" }),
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
	const overflow = Num.subtract(options.items.length, shown.length)
	return h.div.class(cn(STYLES.root, options.className)).children(
		Arr.map(shown, (item) =>
			h.span
				.key(item.key)
				.class(STYLES.item)
				.children(
					item.color !== undefined && Swatch(h, item.swatch ?? options.swatch ?? "dot", item.color),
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
