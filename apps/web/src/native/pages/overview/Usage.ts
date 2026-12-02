// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The usage tiles: total logs, traces and metrics in the window, against the window before. */
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Delta } from "@maple/views/kit/Delta"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import type { Usage, UsageTotals } from "./data"

/** Overview tiles share the chart cards' 16px inner inset. */
const OVERVIEW_TILE_CLASS = "px-4"

const CARDS: ReadonlyArray<{ title: string; key: keyof UsageTotals; format: (value: number) => string }> = [
	{ title: "Total logs", key: "logs", format: formatNumber },
	{ title: "Total traces", key: "traces", format: formatNumber },
	{ title: "Total metrics", key: "metrics", format: formatNumber },
]

/** Loading tiles; on failure a quiet "Couldn't load" rail, or bare tiles when the page strip
 * (`isExplained`) already names that failure. */
export const UsageCards = <M>(
	h: Html.H<M>,
	usage: AsyncData.AsyncData<Usage, LoadFailure>,
	isExplained: (failure: LoadFailure) => boolean,
) =>
	AsyncData.matchData(usage, {
		onEmpty: () =>
			StatRail(h, { columns: 3, isBusy: true }).children(Arr.map(CARDS, () => StatRailItemSkeleton(h))),
		onFailure: (failure) =>
			StatRail(h, { columns: 3 }).children(
				Arr.map(CARDS, (card) =>
					StatRailItem(h, {
						eyebrow: card.title,
						// The muted table empty glyph, not a bold value-sized dash.
						value: Typography(h, { tone: "muted", weight: "normal" }).children("–"),
						subline: isExplained(failure)
							? h.span.class("sr-only").children("Couldn't load")
							: h.span.class("font-prose").children("Couldn't load"),
						compact: true,
						className: OVERVIEW_TILE_CLASS,
					}),
				),
			),
		onData: ({ totals, previous }) =>
			StatRail(h, { columns: 3 }).children(
				Arr.map(CARDS, (card) =>
					StatRailItem(h, {
						eyebrow: card.title,
						value: card.format(totals[card.key]),
						compact: true,
						className: OVERVIEW_TILE_CLASS,
						delta:
							previous === null
								? Skeleton(h, { className: "h-3 w-16" })
								: Delta(h, {
										current: totals[card.key],
										previous: previous[card.key],
										suffix: "vs prev",
									}),
					}),
				),
			),
	})
