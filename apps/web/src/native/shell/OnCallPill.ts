// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { SidebarMenuButton, SidebarMenuItem } from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { tooltipTrigger, type TriggerAttributes } from "@maple/views/kit/TooltipTrigger"
import { oncallTabHref } from "../../page/alerts/shared/oncall-schedules"
import { isPillShown, onCallDetail, onCallLabel, type OnCallStatus } from "../../shell/oncall"

// The sidebar's on-call pill (Effect UI), as `shell/view-sidebar`'s `onCallPill`: one 32px footer row,
// a status dot and "On call until Mon 09:00" (or a muted "Not on call") linking to the schedules. On the
// collapsed rail it is a calendar glyph, badged with the dot while on call.

/** The collapsed rail's tooltip trigger for a row titled `title`; `NO_TIP` on the open sidebar. */
export type RailTip = (title: string) => TriggerAttributes

export const NO_TIP: RailTip = () => ({})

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
	const tooltip = isRail ? tip(detail) : detail === label ? {} : tooltipTrigger(detail, { side: "right" })
	return [
		SidebarMenuItem(h).children(
			SidebarMenuButton(h, isOnCall ? BUTTON : { ...BUTTON, className: "text-muted-foreground" })
				.attrs({ ...tooltip, "aria-label": isRail || detail !== label ? detail : undefined })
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
