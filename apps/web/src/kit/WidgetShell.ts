// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { cn } from "@maple/ui/lib/utils"
import type { FixedMetricSeries } from "@maple/views/charts/fixed-metric-series"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Card, CardHeader, CardPanel } from "@maple/views/kit/Card"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"

// A read-only widget shell (Effect UI), as `page/kit/widget-shell`: title, hint, hoisted legend
// chips, headline value, content and footer.

const MAX_HEADER_ITEMS = 5

/** The header's series chips: shown from two series up, five at most, then "+N". */
const HeaderLegend = <M>(
	h: Html.H<M>,
	items: ReadonlyArray<FixedMetricSeries>,
): ReadonlyArray<View.Content<M>> => {
	if (items.length < 2) return []
	const visible = Arr.take(items, MAX_HEADER_ITEMS)
	const overflow = Num.subtract(items.length, visible.length)
	return [
		h.div
			.class(
				"ml-auto hidden min-w-0 flex-1 items-center justify-end gap-x-3 overflow-hidden font-sans @min-[380px]/widget:flex",
			)
			.children(
				Arr.map(visible, (item) =>
					HStack(h, {
						gap: "1.5",
						align: "center",
						shrink: true,
						as: "span",
						className: "shrink text-2xs text-muted-foreground",
					})
						.key(item.key)
						.children(
							Swatch(h, {
								color: item.color,
								dashed: item.dashed,
								round: true,
								className: "size-1.5",
							}),
							Typography(h, { truncate: true }).children(item.label),
						),
				),
				overflow > 0
					? Typography(h, { size: "xs", tone: "muted", className: "shrink-0" })
							.attr(
								"title",
								Arr.join(
									Arr.map(items, (item) => item.label),
									", ",
								),
							)
							.children(`+${overflow}`)
					: null,
			),
	]
}

export type WidgetShellOptions<M> = Readonly<{
	title: string
	legend: ReadonlyArray<FixedMetricSeries>
	headerValue?: View.Content<M> | undefined
	footer?: ReadonlyArray<View.Content<M> | string> | undefined
	/** The info icon after the title, a docs link when it has an `href`. */
	titleHint?: Readonly<{ text: string; href?: string }> | undefined
	/** Replaces the panel's `flex-1 min-h-0 p-2` (an overlay opts out of the clip). */
	contentClassName?: string | undefined
}>

const TitleHint = <M>(h: Html.H<M>, title: string, hint: Readonly<{ text: string; href?: string }>) => {
	const trigger = {
		"aria-label": `About ${title}`,
		"data-base-ui-tooltip-trigger": "",
		"data-slot": "tooltip-trigger",
	}
	return hint.href === undefined
		? Typography(h, { tone: "subtle", className: "shrink-0" })
				.attrs(trigger)
				.children(Icon(h, "CircleInfoIcon", { size: 12 }))
		: TextLink(h, { href: hint.href, tone: "muted", className: "shrink-0 text-foreground-subtle" })
				.attrs({ ...trigger, rel: "noreferrer", target: "_blank" })
				.children(Icon(h, "CircleInfoIcon", { size: 12 }))
}

/** The card a read-only chart sits in: its title row, the content panel and an optional footer. */
export const WidgetShell = <M>(h: Html.H<M>, options: WidgetShellOptions<M>, content: View.Content<M>) =>
	Card(h, "group/card @container/widget h-full flex flex-col").children(
		CardHeader(h, "py-2.5").children(
			HStack(h, { gap: "2", shrink: true }).children(
				Eyebrow(h, { variant: "label", as: "div", className: "min-w-0 truncate" }, [
					options.title,
				]).attr("title", options.title),
				options.titleHint === undefined ? null : TitleHint(h, options.title, options.titleHint),
				HeaderLegend(h, options.legend),
				options.headerValue === undefined
					? null
					: h.div
							.class("ml-auto shrink-0 font-semibold text-xs tabular-nums")
							.children(options.headerValue),
			),
		),
		CardPanel(h, cn("overflow-hidden", options.contentClassName ?? "flex-1 min-h-0 p-2")).children(
			content,
		),
		options.footer === undefined
			? null
			: h.div.class("shrink-0 px-3 pb-2.5 text-2xs text-muted-foreground").children(options.footer),
	)
