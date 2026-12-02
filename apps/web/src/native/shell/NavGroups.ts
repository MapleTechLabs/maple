// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import {
	SidebarGroup,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarGroupToggle,
	SidebarMenu,
	SidebarMenuBadge,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarMenuSub,
	SidebarMenuSubButton,
} from "@maple/views/kit/Sidebar"
import { Typography } from "@maple/views/kit/Typography"
import { iconColor } from "@maple/views/ui/icon"
import { Array as Arr } from "effect"
import { triggerIdOf } from "../../shell/menus"
import { Menu } from "../../shell/message"
import {
	isNavItemActive,
	matchSubItem,
	type NavGroup,
	type NavItem,
	type NavSubItem,
	type NavSurface,
	navPreview,
	partitionSubItems,
} from "../../shell/nav"
import { GROUP_LABEL } from "../../shell/view-sidebar"
import type { RailTip } from "./OnCallPill"

// The sidebar's nav groups (Effect UI), as `shell/view-nav`'s `navGroupSections`: each group's rows,
// a section's sub-items while it is current, its menu on the collapsed rail, and labelled groups that
// fold to the current row. The parent owns the fold state and the open section menu.

export interface NavInputs<M> {
	readonly groups: ReadonlyArray<NavGroup>
	readonly currentPath: string
	readonly isSidebarOpen: boolean
	readonly isMobile: boolean
	readonly collapsedNavGroups: ReadonlyArray<string>
	/** The surfaces the nav filters by; `null` shows every one (`surfacesOf`). */
	readonly surfaces: ReadonlySet<NavSurface> | null
	/** The Inbox's unacknowledged count, `null` until read. */
	readonly alertsInboxCount: number | null
	readonly tip: RailTip
	/** The section whose rail menu is open, by title. */
	readonly openSectionMenu: string | null
	readonly onToggleGroup: (groupId: string) => M
	readonly onToggleSectionMenu: (title: string) => M
}

/** A row's tag ("New", "Beta"), as `navBadge`. */
export const NavBadge = <M>(h: Html.H<M>, label: string, className?: string) =>
	SidebarMenuBadge(h, className).children(
		Badge(h, {
			className: "border border-border bg-transparent text-muted-foreground",
			variant: "tag",
		}).children(label),
	)

const activeSubHrefOf = (subItems: ReadonlyArray<NavSubItem>, currentPath: string): string | undefined =>
	Arr.reduce<NavSubItem, { href: string; length: number } | undefined>(subItems, undefined, (best, sub) => {
		const matched = matchSubItem(currentPath, sub)
		return matched !== undefined && (best === undefined || matched.length > best.length)
			? { href: sub.href, length: matched.length }
			: best
	})?.href

/** On the collapsed rail a section is a menu trigger, as `menuTriggerAttributes`. */
const CollapsedSectionRow = <M>(
	h: Html.H<M>,
	inputs: NavInputs<M>,
	item: NavItem,
	isActive: boolean,
	className: string | undefined,
) => {
	const isOpen = inputs.openSectionMenu === item.title
	return SidebarMenuItem(h, className).children(
		SidebarMenuButton(h, { rail: "active", isActive, slot: "dropdown-menu-trigger" })
			.attrs({
				"aria-expanded": isOpen ? "true" : "false",
				"aria-haspopup": "menu",
				id: triggerIdOf(Menu.NavSection({ title: item.title })),
				tabindex: "0",
				"data-popup-open": isOpen ? "" : undefined,
				"data-pressed": isOpen ? "" : undefined,
			})
			.on("click", inputs.onToggleSectionMenu(item.title))
			.children(Icon(h, item.icon, { size: 18 }), h.span.children(item.title)),
	)
}

/** The live count a sub-item shows, when it has one and it is above zero. */
const subCountOf = (inputs: NavInputs<unknown>, sub: NavSubItem): number | undefined =>
	sub.count === "alertsInbox" && inputs.alertsInboxCount !== null && inputs.alertsInboxCount > 0
		? inputs.alertsInboxCount
		: undefined

const SubList = <M>(h: Html.H<M>, inputs: NavInputs<M>, subItems: ReadonlyArray<NavSubItem>) => {
	const activeSubHref = activeSubHrefOf(subItems, inputs.currentPath)
	return SidebarMenuSub(
		h,
		undefined,
		Arr.map(subItems, (sub) => {
			const count = subCountOf(inputs, sub)
			const isActive = sub.href === activeSubHref
			return {
				isActive,
				startsGroup: sub.startsGroup === true,
				children: [
					SidebarMenuSubButton(h, {
						className: "data-[active=true]:text-sidebar-primary [&>svg]:text-current",
						isActive,
						link: { href: sub.href, currentPath: inputs.currentPath },
					}).children(
						sub.icon !== undefined &&
							Icon(h, sub.icon, { className: "size-3.5", ...iconColor(sub.iconColor) }),
						h.span.children(sub.title),
					),
					count === undefined
						? sub.badge !== undefined && NavBadge(h, sub.badge, "top-1/2 -translate-y-1/2")
						: SidebarMenuBadge(h, "top-1/2 -translate-y-1/2").children(
								Typography(h, { size: "xs", numeric: true, tone: "error" }).children(
									String(count),
								),
							),
				],
			}
		}),
	)
}

const Preview = <M>(h: Html.H<M>, preview: NonNullable<ReturnType<typeof navPreview>>) =>
	h.span
		.class(
			"flex shrink-0 items-center gap-0.5 text-muted-foreground group-data-[collapsible=icon]:hidden",
		)
		.children(
			...Arr.flatMap(preview.glyphs, (sub) =>
				sub.icon === undefined
					? []
					: [Icon(h, sub.icon, { className: "size-3", ...iconColor(sub.iconColor) })],
			),
			preview.overflow > 0 &&
				h.span.class("ms-0.5 text-2xs tabular-nums").children(`+${preview.overflow}`),
		)

/** `NavRow`: a link, a section with its children while active, or on the collapsed rail a menu. */
const NavRow = <M>(
	h: Html.H<M>,
	inputs: NavInputs<M>,
	item: NavItem,
	isGroupFolded: boolean,
	startsGroup: boolean,
) => {
	const { currentPath } = inputs
	// An 8px gap, not a rule, sets a row apart from the ones above it.
	const className = startsGroup ? "mt-2" : undefined
	const isActive = isNavItemActive(currentPath, item)
	const isCollapsed = !inputs.isSidebarOpen && !inputs.isMobile
	const allSubItems =
		item.subItems === undefined
			? undefined
			: partitionSubItems(item.subItems, inputs.surfaces, currentPath).shown
	if (isCollapsed && allSubItems !== undefined && allSubItems.length > 0)
		return CollapsedSectionRow(h, inputs, item, isActive, className)
	// A folded group keeps where you are: the section row and, under it, the current sub-item alone.
	const subItems =
		isGroupFolded && allSubItems !== undefined
			? Arr.filter(allSubItems, (sub) => sub.href === activeSubHrefOf(allSubItems, currentPath))
			: allSubItems
	const isOpen = subItems !== undefined && subItems.length > 0 && isActive
	// The tint belongs to the sub-item that is the current page, when one is.
	const hasActiveChild = isOpen && activeSubHrefOf(subItems, currentPath) !== undefined
	const preview = isOpen || allSubItems === undefined ? undefined : navPreview(item, allSubItems)
	return SidebarMenuItem(h, className).children(
		SidebarMenuButton(h, {
			rail: isOpen ? "lane" : "active",
			isActive,
			hasActiveChild,
			link: { href: item.href, currentPath },
			hasTooltip: true,
		})
			.attrs(inputs.tip(item.title))
			.children(
				Icon(h, item.icon, { size: 18 }),
				h.span.class("flex-1 truncate").children(item.title),
				preview !== undefined && Preview(h, preview),
			),
		item.badge !== undefined && NavBadge(h, item.badge),
		subItems !== undefined &&
			isActive &&
			(subItems.length > 0 || !isGroupFolded) &&
			SubList(h, inputs, subItems),
	)
}

type NavGroupFold = "unlabelled" | "rail" | "expanded" | "collapsed"

const navGroupFold = (inputs: NavInputs<unknown>, group: NavGroup): NavGroupFold => {
	if (group.label === undefined) return "unlabelled"
	if (!inputs.isSidebarOpen && !inputs.isMobile) return "rail"
	return inputs.collapsedNavGroups.includes(group.id) ? "collapsed" : "expanded"
}

const navGroupContentId = (group: NavGroup) => `shell-nav-group-${group.id}`

export const NavGroups = <M>(h: Html.H<M>, inputs: NavInputs<M>) =>
	Arr.map(inputs.groups, (group) => {
		const fold = navGroupFold(inputs, group)
		const rows =
			fold === "collapsed"
				? Arr.filter(group.items, (item) => isNavItemActive(inputs.currentPath, item))
				: group.items
		return SidebarGroup(h).children(
			group.label !== undefined &&
				(fold === "rail"
					? // Hidden on the rail: a plain label keeps the spacing and is no tab stop.
						SidebarGroupLabel(h, GROUP_LABEL).children(group.label)
					: SidebarGroupToggle(h, {
							label: group.label,
							isExpanded: fold !== "collapsed",
							controlsId: navGroupContentId(group),
						}).on("click", inputs.onToggleGroup(group.id))),
			SidebarGroupContent(h)
				.attrs({ id: navGroupContentId(group) })
				.children(
					rows.length > 0 &&
						SidebarMenu(h).children(
							Arr.map(rows, (item, index) =>
								NavRow(
									h,
									inputs,
									item,
									fold === "collapsed",
									item.startsGroup === true && index > 0,
								),
							),
						),
				),
		)
	})
