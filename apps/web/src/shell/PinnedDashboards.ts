// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import {
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
} from "@maple/views/kit/Sidebar"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { PinnedDashboardRow } from "../root/shell/dashboards-shape"
import { GROUP_LABEL } from "../root/shell/nav"

// The sidebar's starred dashboards (Effect UI), as `shell/view-nav`'s `pinnedGroup`: device-local
// favorites, capped at five with a "N more…" row, hidden on the collapsed rail.

export interface PinnedInputs {
	/** The org's dashboards once read; `null` while reading or after a failure. */
	readonly dashboards: ReadonlyArray<PinnedDashboardRow> | null
	readonly favorites: ReadonlyArray<string>
	readonly currentPath: string
}

const MAX_PINNED = 5

export const PinnedDashboards = <M>(h: Html.H<M>, inputs: PinnedInputs) => {
	const { currentPath } = inputs
	const pinned = Arr.filter(inputs.dashboards ?? [], (dashboard) => inputs.favorites.includes(dashboard.id))
	const visible = pinned.slice(0, MAX_PINNED)
	if (inputs.dashboards === null || visible.length === 0) return []
	const overflow = Num.subtract(pinned.length, visible.length)
	const activeDashboardId = Option.flatMap(Str.match(/^\/dashboards\/([^/]+)/)(currentPath), (match) =>
		Option.fromUndefinedOr(match[1]),
	)
	return [
		SidebarGroup(h, "group-data-[collapsible=icon]:hidden").children(
			SidebarGroupLabel(h, GROUP_LABEL).children(
				h.span.class("flex-1").children("Pinned dashboards"),
				Typography(h, { weight: "normal", numeric: true }).children(String(pinned.length)),
			),
			SidebarGroupContent(h).children(
				SidebarMenu(h).children(
					...Arr.map(visible, (dashboard) =>
						SidebarMenuItem(h).children(
							SidebarMenuButton(h, {
								size: "sm",
								rail: "active",
								isActive: Option.contains(activeDashboardId, dashboard.id),
								link: {
									href: `/dashboards/${encodeURIComponent(dashboard.id)}`,
									currentPath,
								},
							}).children(
								Icon(h, "GridSquareCirclePlusIcon", {
									className: "size-3.5 text-muted-foreground",
								}),
								h.span.attrs({ title: dashboard.name }).children(dashboard.name),
							),
						),
					),
					overflow > 0 &&
						SidebarMenuItem(h).children(
							SidebarMenuButton(h, {
								size: "sm",
								rail: "active",
								className: "text-muted-foreground",
								link: { href: "/dashboards", currentPath },
							}).children(
								h.span.class("size-3.5 shrink-0"),
								h.span.children(`${overflow} more…`),
							),
						),
				),
			),
		),
	]
}
