// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Pressable } from "@maple/views/kit/Pressable"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr, Option } from "effect"

// `SeriesLegend` (Effect UI), as `page/kit/series-legend`: a swatch, a muted label and its value.
// Items with interactive handlers become clickable/hoverable chips that isolate or toggle series.

export type SeriesLegendSwatch = "dot" | "square" | "line" | "dashed"

export interface SeriesLegendItem<M> {
	readonly key: string
	readonly label?: View.Content<M> | string | undefined
	readonly title?: string | undefined
	readonly color?: string | undefined
	/** The value: a number renders as its own text node. */
	readonly value?: View.Content<M> | string | number | undefined
	readonly swatch?: SeriesLegendSwatch | undefined
	readonly isHidden?: boolean | undefined
	readonly isMuted?: boolean | undefined
	readonly isActive?: boolean | undefined
	readonly onClick?: M | undefined
	readonly onHoverStart?: M | undefined
	readonly onHoverEnd?: M | undefined
	readonly onFocus?: M | undefined
	readonly onBlur?: M | undefined
}

const STYLES = {
	root: "flex flex-wrap items-center justify-end gap-x-3.5 gap-y-1",
	item: "inline-flex min-w-0 items-center gap-1.5",
	interactive:
		"-mx-1 inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-0.5 transition-opacity duration-150 select-none hover:bg-foreground/[0.05] active:bg-foreground/[0.08]",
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

const itemChildren = <M>(
	h: Html.H<M>,
	item: SeriesLegendItem<M>,
	defaultSwatch: SeriesLegendSwatch | undefined,
) => [
	item.color !== undefined && Swatch(h, item.swatch ?? defaultSwatch ?? "dot", item.color),
	item.label !== undefined &&
		h.span
			.attrs({
				class: cn(
					STYLES.label,
					item.isActive === true && "text-foreground",
					item.isHidden === true && "line-through",
				),
				title: item.title,
			})
			.children(item.label),
	item.value !== undefined &&
		h.span
			.class(cn(STYLES.value, item.isActive === true && "text-foreground"))
			.children(typeof item.value === "number" ? String(item.value) : item.value),
]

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
		Arr.map(shown, (item) => {
			const children = itemChildren(h, item, options.swatch)
			const isInteractive =
				item.onClick !== undefined || item.onHoverStart !== undefined || item.onHoverEnd !== undefined
			if (!isInteractive) {
				return h.span
					.key(item.key)
					.class(cn(STYLES.item, item.isMuted === true && "opacity-40"))
					.children(...children)
			}
			let button = Pressable(h, {
				className: cn(
					STYLES.interactive,
					item.isActive === true && "bg-foreground/[0.06]",
					item.isMuted === true && "opacity-40",
				),
			})
				.key(item.key)
				.attrs({
					title: item.title,
					...Option.match(Option.fromUndefinedOr(item.isHidden), {
						onNone: () => undefined,
						onSome: (isHidden) => ({ "aria-pressed": isHidden ? "false" : "true" }),
					}),
				})
			if (item.onClick !== undefined) button = button.on("click", item.onClick)
			if (item.onHoverStart !== undefined) button = button.on("pointerenter", item.onHoverStart)
			if (item.onHoverEnd !== undefined) button = button.on("pointerleave", item.onHoverEnd)
			if (item.onFocus !== undefined) button = button.on("focus", item.onFocus)
			if (item.onBlur !== undefined) button = button.on("blur", item.onBlur)
			return button.children(...children)
		}),
		overflow > 0 && h.span.class("text-2xs text-foreground-subtle").children("+", String(overflow)),
	)
}
