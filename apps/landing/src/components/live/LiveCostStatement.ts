// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Schema } from "effect"
import { makeStaticIsland } from "../../effect-island/island"
import { type BreakdownRow, costView, CURRENCY, DAYS, formatMoney, WINDOW_TEXT } from "./live-cost-data"
import type { Html } from "effect/ui/html"
import { Delta } from "@maple/views/kit/Delta"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { HStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Swatch } from "@maple/views/kit/Swatch"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

// The cost feature page's hero: every provider's bill for the window as one statement. It reads
// what LiveCostExplorer reads, so the two agree to the cent.

type H = Html.H<never>

const FALLBACK_COLOR = "var(--muted-foreground)"

const line = (h: H, entry: BreakdownRow, total: number) =>
	h.li
		.class("flex items-center gap-3 px-4 py-2.5")
		.key(entry.key)
		.children(
			HStack(h, { gap: "2", shrink: true, grow: true }).children(
				Swatch(h, { color: entry.color ?? FALLBACK_COLOR }),
				Icon(h, entry.mark.icon, { size: 14, className: cn("shrink-0", entry.mark.className) }),
				TruncatedText(h, { text: entry.label, className: "text-sm", tooltip: "none" }),
			),
			Typography(h, {
				size: "xs",
				tone: "muted",
				numeric: true,
				className: "w-12 shrink-0 text-right",
			}).children(formatPercent(Num.divideUnsafe(entry.cost, total), { floor: 0.001 })),
			Typography(h, { size: "sm", numeric: true, className: "w-24 shrink-0 text-right" }).children(
				formatMoney(entry.cost),
			),
		)

const view = (_props: Readonly<{}>, h: H) => {
	const data = costView("provider", [], "cost")
	return h.div.class("live-frame").children(
		h.div
			.class("live-frame__head")
			.children(
				h.span(`statement · ${WINDOW_TEXT} · ${CURRENCY}`),
				h.span.class("live-frame__live").children(h.span.class("live-frame__live-dot"), "DEMO"),
			),
		h.div.class("bg-background font-sans text-foreground").children(
			h.div.class("px-4 pt-4 pb-5").children(
				StatFigure(h, {
					label: `Total over ${DAYS} days`,
					value: formatMoney(data.cost),
					size: "lg",
					caption: HStack(h, { gap: "1.5", as: "span", inline: true }).children(
						Delta(h, {
							current: data.cost,
							previous: data.previousCost,
							invert: true,
						}),
						`against the ${DAYS} days before`,
					),
				}),
				SegmentedBar(h, {
					segments: Arr.map(data.rows, (entry) => ({
						key: entry.key,
						value: entry.cost,
						color: entry.color ?? FALLBACK_COLOR,
					})),
					label: `Cost by provider: ${Arr.join(
						Arr.map(
							data.rows,
							(entry) =>
								`${entry.label} ${formatPercent(Num.divideUnsafe(entry.cost, data.cost))}`,
						),
						", ",
					)}`,
					className: "mt-4 h-2 gap-px rounded-xs",
				}),
			),
			h.ul
				.class("divide-y divide-border-subtle border-t border-border")
				.children(Arr.map(data.rows, (entry) => line(h, entry, data.cost))),
		),
	)
}

export const LiveCostStatement = makeStaticIsland({
	name: "LiveCostStatement",
	Props: Schema.Struct({}),
	view,
})
