// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { cn } from "@maple/ui/lib/utils"
import { ExpandTableFooter } from "../../kit/ExpandTableFooter"
import { AnalyticsMessage as Message } from "./messages"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Panel, PanelHeader, PanelTitle } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Option } from "effect"

// The titled card of the AI traffic and Search tabs.

type H = Html.H<Message>

/** Where a table sits: a card caps its rows, the expand dialog gives them most of the screen. */
export type TableSurface = Readonly<{ maxHeight: string; surfaceClass: string }>
export const CARD_SURFACE: TableSurface = { maxHeight: "360px", surfaceClass: "bg-card" }
export const DIALOG_SURFACE: TableSurface = { maxHeight: "min(62vh, 640px)", surfaceClass: "bg-popover" }

/** A titled card, optionally with the capped table and its Expand button. */
export const analyticsPanel = (
	h: H,
	options: Readonly<{
		title: string
		hint?: string
		aside?: View.Content<Message>
		className?: string
		expand?: Readonly<{ id: string; count: string; table: View.Content<Message> }>
	}>,
	children: ReadonlyArray<View.Content<Message>> = [],
) =>
	Panel(h, { className: cn("@container/panel", options.className) }).children(
		PanelHeader(h, {
			divided: false,
			className: "items-start pt-3 pb-2.5",
			action: Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(options.aside), (aside) =>
					Typography(h, {
						size: "2xs",
						tone: "muted",
						as: "div",
						className: "shrink-0",
					}).children(aside),
				),
			),
			content: [
				// The hint wraps beside the aside; under a floor the aside drops below instead.
				VStack(h, { gap: "0.5", grow: true, className: "min-w-48" }).children(
					PanelTitle(h).children(options.title),
					options.hint === undefined
						? []
						: [Typography(h, { size: "2xs", tone: "subtle", as: "p" }).children(options.hint)],
				),
			],
		}),
		children,
		options.expand === undefined
			? []
			: [
					options.expand.table,
					ExpandTableFooter(h, {
						onClick: Message.ClickedExpandPanel({ panel: options.expand.id }),
						count: options.expand.count,
					}),
				],
	)
