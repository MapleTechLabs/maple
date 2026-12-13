// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { formatThroughput } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import * as AsyncData from "@maple/views/data/async-data"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { callsPerSecond, windowSeconds } from "./derive"
import { ServiceDetailMessage as Message } from "./messages"
import type { Detail } from "./state"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { BackdropBar } from "@maple/views/kit/Meter"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"

// The Overview tab's quiet panels.

type H = Html.H<Message>

/** Calls and requests draw in the Throughput chart's colour on every tab. */
export const SPARKLINE_TOKEN = "--chart-throughput"

/** A `Panel` with a header title, an optional trailing action, and a body. */
export const sectionCard = (
	h: H,
	options: Readonly<{ title: string; action?: View.Content<Message> | undefined; className?: string }>,
	children: ReadonlyArray<View.Content<Message>>,
) =>
	Panel(h, { className: options.className }).children(
		PanelHeader(h, { title: options.title, action: options.action }),
		PanelBody(h).children(children),
	)

/** A compact `listRow` inside a panel or drawer: issue, deploy and operation rows. */
export const PANEL_ROW_CLASS = "gap-2.5 rounded-sm px-2 text-sm"

/** Jumps from an Overview card to the full tab. */
export const viewAllButton = (h: H, onClick: Message) =>
	TextLinkButton(h, { size: "xs" }).on("click", onClick).children("View all →")

const PANEL_LIMIT = 5

/** Nothing while loading or empty, five rows otherwise. */
export const topOperationsPanel = (h: H, model: Detail, theme: ThemeColors | null) => {
	const operations = AsyncData.getOrElse(model.operations, () => []).slice(0, PANEL_LIMIT)
	if (operations.length === 0 || model.window === null) return null
	const seconds = windowSeconds(model.window)
	const maxCalls = Arr.reduce(operations, 0, (acc, op) =>
		Num.ReducerMax.combine(acc, op.estimatedSpanCount),
	)
	const color = resolveColor(theme ?? {}, SPARKLINE_TOKEN)
	const onViewAll = Message.ClickedTab({ tab: "operations" })
	return sectionCard(
		h,
		{
			title: "Top operations",
			className: refreshingClass(AsyncData.isRefreshing(model.operations)),
			action: viewAllButton(h, onViewAll),
		},
		[
			DividedList(h, { as: "ul", bordered: false }).children(
				Arr.map(operations, (op) =>
					h.li.key(op.spanName).children(
						Pressable(h, {
							className:
								"relative flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
						})
							.on("click", onViewAll)
							.children(
								BackdropBar(h, {
									value: op.estimatedSpanCount,
									max: maxCalls,
									className: "bg-muted",
								}),
								TruncatedText(h, {
									text: op.spanName,
									mono: true,
									className: "relative flex-1 text-xs text-foreground",
								}),
								HStack(h, {
									gap: "3",
									align: "center",
									as: "span",
									className: "relative shrink-0 text-2xs tabular-nums",
								}).children(
									Typography(h, { tone: "foreground" }).children(
										op.estimatedSpanCount > op.spanCount ? ["~"] : [],
										formatThroughput(
											callsPerSecond(op.estimatedSpanCount, seconds),
											"/s",
										),
									),
									ErrorRateValue(h, { rate: op.errorRate }),
									LatencyValue(h, { ms: op.p95DurationMs, scale: "p95" }),
								),
								h.div.class("relative hidden shrink-0 sm:block").children(
									Sparkline(h, {
										chartId: `op-${op.spanName}`,
										values: Arr.map(op.sparkline, (point) => point.count),
										color,
										className: "h-5 w-24",
										revision: 0,
										fillOpacity: [0.5, 0.1],
										onMessage: (message) =>
											Message.GotChart({ chartId: "sparkline", message }),
									}),
								),
							),
					),
				),
			),
		],
	)
}
