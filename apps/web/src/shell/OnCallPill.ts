// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { SidebarMenuButton, SidebarMenuItem } from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { oncallTabHref } from "../pages/alerts/model/shared/oncall-schedules"
import { isPillShown, onCallDetail, onCallLabel, type OnCallStatus } from "../root/shell/oncall"

// The sidebar's on-call pill (Effect UI), as `shell/view-sidebar`'s `onCallPill`: one 32px footer row,
// a status dot and "On call until Mon 09:00" (or a muted "Not on call") linking to the schedules. On the
// collapsed rail it is a calendar glyph, badged with the dot while on call.

/**
 * Makes a row the collapsed rail's tooltip trigger, named `title` (the shared rail `Tooltip`'s part);
 * `NO_TIP` on the open sidebar and the mobile sheet.
 */
export type RailTip = <B extends RailTipTarget<B>>(builder: B, title: string) => B

/** A row's builder, as a rail tooltip trigger part takes it. */
export interface RailTipTarget<Self> extends View.PartTarget<"button" | "a"> {
	attrs(attributes: Readonly<Record<string, string | undefined>>): Self
}

export const NO_TIP: RailTip = (builder) => builder

/** A row with the app's delegated tooltip (`tooltipTrigger`): the open sidebar's extra detail. */
const delegatedTip: RailTip = (builder, title) => builder.attrs(tooltipTrigger(title, { side: "right" }))

/** A plain delegated tooltip naming the row: the rail's stand-in where no shared `Tooltip` is mounted. */
export const plainTip: RailTip = (builder, title) => builder.attrs(tooltipTrigger(title))

export interface OnCallPillInputs {
	readonly status: OnCallStatus
	readonly tip: RailTip
	readonly isRail: boolean
}

// A shortcut, not a nav row: a plain anchor, so it never claims `aria-current="page"`.
const BUTTON = { href: oncallTabHref(), hasTooltip: true }

export const OnCallPill = <M>(h: Html.H<M>, inputs: OnCallPillInputs) => {
	const { status, tip, isRail } = inputs
	if (!isPillShown(status)) return []
	const label = onCallLabel(status)
	const detail = onCallDetail(status)
	const isOnCall = status._tag === "OnCall"
	const dot = (className?: string) =>
		StatusDot(h, { tone: isOnCall ? "ok" : "neutral", size: "lg", className })
	// The rail's tooltip names the glyph; the open sidebar's adds what the row leaves out.
	const tooltip = isRail ? tip : detail === label ? NO_TIP : delegatedTip
	return [
		SidebarMenuItem(h).children(
			tooltip(
				SidebarMenuButton(h, isOnCall ? BUTTON : { ...BUTTON, className: "text-muted-foreground" }),
				detail,
			)
				.attrs({ "aria-label": isRail || detail !== label ? detail : undefined })
				.children(
					...(isRail
						? [
								HStack(h, {
									align: "center",
									justify: "center",
									className: "relative size-4 shrink-0",
								}).children(
									Icon(h, "CalendarIcon", { className: "size-4" }),
									// On call only: a grey badge on a grey glyph says nothing.
									isOnCall && dot("absolute -top-0.5 -right-0.5 ring-2 ring-sidebar"),
								),
							]
						: [
								HStack(h, {
									align: "center",
									justify: "center",
									className: "size-4 shrink-0",
								}).children(dot()),
								h.span.children(label),
							]),
				),
		),
	]
}
