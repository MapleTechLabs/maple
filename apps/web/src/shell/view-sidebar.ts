import { cn } from "@maple/ui/lib/utils"
import { MAPLE_REGION_LABELS } from "@maple/domain/organization-regions"
import { initialsFrom } from "@maple/ui/lib/initials"
import { hasMultipleRegions } from "../platform/region"
import { Option, Record, Array as Arr, String as Str } from "effect"
import { AsyncData } from "foldkit"
import type { ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { warmAvatarTone } from "@maple/views/ui/avatar-tone"
import { avatarFallback, badge, kbd } from "@maple/views/ui/display"
import { menuTriggerAttributes } from "@maple/views/ui/dropdown-menu"
import { icon } from "@maple/views/ui/icon"
import {
	sidebarFooter,
	sidebarHeader,
	sidebarMenu,
	sidebarMenuBadge,
	sidebarMenuButton,
	sidebarMenuItem,
} from "@maple/views/ui/sidebar"
import { iosAppPrompt } from "./ios-app-prompt"
import { isSameMenu, triggerIdOf } from "./menus"
import { Menu, Message } from "./message"
import { type Model, type ShellClerk, shellAudience } from "./model"
import * as ClerkOrgSwitcherView from "./clerk-org-switcher-view"
import { orgAvatar } from "./clerk-org-switcher-view"
import { typography } from "@maple/views/ui/typography"
import { identityLabel } from "@maple/views/ui/identity-label"
import { hstack } from "@maple/views/ui/stack"
import { statusDot } from "@maple/views/ui/status-dot"
import { tooltipTrigger } from "@maple/views/ui/tooltip-host"
import { oncallTabHref } from "../page/alerts/shared/oncall-schedules"
import { isPillShown, onCallDetail, onCallLabel, type OnCallStatus, onCallStatusOf } from "./oncall"

export const GROUP_LABEL = "h-6 text-muted-foreground"

const COLLAPSED_AVATAR_ROW = "group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-1!"

const OPEN_STATE = "data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"

/** The collapsed rail's tooltip trigger for a row titled `title` (`SidebarMenuButton tooltip`). */
export type RailTip = (title: string) => ReadonlyArray<ChildAttribute>

/** The expanded rail and the mobile sheet hide the tooltips. */
export const NO_TIP: RailTip = () => []

export const isMenuOpen = (model: Model, menu: Menu): boolean =>
	Option.exists(model.openMenu, (open) => isSameMenu(open.menu, menu))

export const triggerFor = (h: HtmlBuilder<Message>, model: Model, menu: Menu) =>
	menuTriggerAttributes(h, {
		id: triggerIdOf(menu),
		isOpen: isMenuOpen(model, menu),
		onToggle: Message.ClickedMenuTrigger({ menu }),
	})

/** The active org's pinned `service.namespace`, or none for "All namespaces". */
export const pinnedNamespaceOf = (model: Model): Option.Option<string> =>
	Option.flatMap(model.maybeOrgId, (orgId) => Record.get(model.pinnedNamespaces, orgId))

/** The self-hosted org switcher's trigger: the server tile, "Self-hosted" and the pinned namespace. */
const orgSwitcher = (h: HtmlBuilder<Message>, model: Model): Html =>
	sidebarMenu(h, undefined, [
		sidebarMenuItem(h, undefined, [
			sidebarMenuButton(
				h,
				{
					size: "lg",
					className: OPEN_STATE,
					slot: "dropdown-menu-trigger",
					attributes: triggerFor(h, model, Menu.Org()),
				},
				[
					hstack(
						h,
						{
							align: "center",
							justify: "center",
							className: "size-8 shrink-0 rounded-md bg-muted text-muted-foreground",
						},
						[icon(h, "ServerIcon", { size: 16 })],
					),
					identityLabel(h, [
						typography(h, { weight: "medium", truncate: true }, ["Self-hosted"]),
						...Option.match(pinnedNamespaceOf(model), {
							onNone: () => [],
							onSome: (namespace) => [
								typography(
									h,
									{ size: "xs", tone: "primary", weight: "medium", truncate: true },
									[namespace],
								),
							],
						}),
					]),
					icon(h, "ChevronExpandYIcon", { size: 16, className: "ml-auto" }),
				],
			),
		]),
	])

/** `SearchRow`: the ⌘K entry, the palette's only discoverable way in. */
const searchRow = (h: HtmlBuilder<Message>, tip: RailTip): Html =>
	sidebarMenu(h, undefined, [
		sidebarMenuItem(h, undefined, [
			sidebarMenuButton(
				h,
				{
					className:
						"border border-sidebar-border bg-background text-muted-foreground hover:bg-background active:bg-background hover:text-foreground active:text-foreground",
					hasTooltip: true,
					attributes: [...tip("Search"), h.OnClick(Message.ClickedSearch())],
				},
				[
					icon(h, "MagnifierIcon", { size: 16 }),
					h.span([h.Class("flex-1 text-left")], ["Search"]),
					kbd(h, "group-data-[collapsible=icon]:hidden", ["⌘K"]),
				],
			),
		]),
	])

/** `ClerkOrgSwitcher`: the active org's avatar, name and pin, opening the Clerk org menu. */
const clerkOrgSwitcher = (h: HtmlBuilder<Message>, model: Model, clerk: ShellClerk): Html => {
	const orgName = Option.match(clerk.maybeOrganization, {
		onNone: () => "Select Organization",
		onSome: (organization) => organization.name,
	})
	// Named on the subtitle line, where it cannot squeeze the org name.
	const regionSuffix = Option.match(clerk.maybeOrganization, {
		onNone: () => "",
		onSome: (organization) =>
			hasMultipleRegions ? ` · ${MAPLE_REGION_LABELS[organization.homeRegion].short}` : "",
	})
	const pinned = pinnedNamespaceOf(model)
	return h.submodel({
		slotId: "shell-clerk-org-switcher",
		model: model.clerkOrgMenu,
		view: ClerkOrgSwitcherView.view,
		viewInputs: {
			memberships: clerk.memberships,
			activeOrgId: Option.map(clerk.maybeOrganization, (organization) => organization.id),
			side: "right",
			align: "start",
			namespaceScope: {
				pinned,
				observed: AsyncData.getOrElse(model.namespaces, (): ReadonlyArray<string> => []),
				isLoading: AsyncData.isIdle(model.namespaces) || AsyncData.isLoading(model.namespaces),
			},
			toView: ({ trigger, withTrigger }) =>
				sidebarMenu(h, undefined, [
					sidebarMenuItem(
						h,
						undefined,
						withTrigger(
							sidebarMenuButton(
								h,
								{
									size: "lg",
									className: OPEN_STATE,
									slot: "dropdown-menu-trigger",
									attributes: trigger,
								},
								[
									orgAvatar(
										h,
										orgName,
										undefined,
										Option.match(clerk.maybeOrganization, {
											onNone: () => "",
											onSome: (org) => org.imageUrl,
										}),
									),
									identityLabel(h, [
										typography(
											h,
											{
												weight: "medium",
												truncate: true,
												attributes: [h.Title(orgName)],
											},
											[orgName],
										),
										Option.match(pinned, {
											onNone: () =>
												typography(
													h,
													{ size: "xs", tone: "muted", truncate: true },
													regionSuffix === ""
														? ["Organization"]
														: ["Organization", regionSuffix],
												),
											onSome: (namespace) =>
												typography(h, { size: "xs", truncate: true }, [
													typography(h, { tone: "primary", weight: "medium" }, [
														namespace,
													]),
													typography(h, { tone: "muted" }, [regionSuffix]),
												]),
										}),
									]),
									icon(h, "ChevronExpandYIcon", { size: 16, className: "ml-auto" }),
								],
							),
						),
					),
				]),
		},
		toParentMessage: (message) => Message.GotClerkOrgMenuMessage({ message }),
	})
}

export const shellSidebarHeader = (
	h: HtmlBuilder<Message>,
	model: Model,
	clerk: ShellClerk | null,
	tip: RailTip = NO_TIP,
): Html =>
	sidebarHeader(h, [
		clerk === null ? orgSwitcher(h, model) : clerkOrgSwitcher(h, model, clerk),
		searchRow(h, tip),
	])

const footerNavRow = (
	h: HtmlBuilder<Message>,
	currentPath: string,
	options: Readonly<{
		href: string
		title: string
		icon: "ConnectionIcon" | "GearIcon"
		alsoActive?: string
	}>,
	tip: RailTip,
): Html =>
	sidebarMenuItem(h, undefined, [
		sidebarMenuButton(
			h,
			{
				rail: "active",
				isActive: Arr.some(
					[options.href, ...(options.alsoActive === undefined ? [] : [options.alsoActive])],
					(path) => currentPath === path || Str.startsWith(`${path}/`)(currentPath),
				),
				link: { href: options.href, currentPath },
				hasTooltip: true,
				attributes: tip(options.title),
			},
			[icon(h, options.icon, { size: 18 }), h.span([], [options.title])],
		),
	])

/** The pill's state; nothing while the schedules read, after a failed read, or with none. */
export const shellOnCallStatus = (model: Model): OnCallStatus =>
	Option.match(AsyncData.getData(model.onCall), {
		onNone: (): OnCallStatus => ({ _tag: "NoSchedules" }),
		onSome: (snapshot) => onCallStatusOf(snapshot, model.onCallNowMs),
	})

/**
 * One 32px footer row: a status dot and "On call until Mon 09:00" (or a muted "Not on call"),
 * linking to the schedules. The zone, the date and the schedule names are its tooltip and
 * accessible name. On the collapsed rail it is a calendar glyph, badged with the dot.
 */
const onCallPill = (
	h: HtmlBuilder<Message>,
	status: OnCallStatus,
	tip: RailTip,
	isRail: boolean,
): ReadonlyArray<Html> => {
	if (!isPillShown(status)) return []
	const label = onCallLabel(status)
	const detail = onCallDetail(status)
	const isOnCall = status._tag === "OnCall"
	const dot = (className?: string) =>
		statusDot(h, { tone: isOnCall ? "ok" : "neutral", size: "lg", className })
	const glyphBox = (className: string, children: ReadonlyArray<Html>) =>
		hstack(h, { align: "center", justify: "center", className }, children)
	return [
		sidebarMenuItem(h, undefined, [
			sidebarMenuButton(
				h,
				{
					...(!isOnCall && { className: "text-muted-foreground" }),
					// A shortcut, not a nav row: a plain anchor, so it never claims `aria-current="page"`.
					href: oncallTabHref(),
					hasTooltip: true,
					attributes: [
						// The rail's tooltip names the glyph; the open sidebar's adds what the row leaves out.
						...(isRail
							? tip(detail)
							: detail === label
								? []
								: tooltipTrigger(h, detail, { side: "right" })),
						...(isRail || detail !== label ? [h.AriaLabel(detail)] : []),
					],
				},
				isRail
					? [
							glyphBox("relative size-4 shrink-0", [
								icon(h, "CalendarIcon", { className: "size-4" }),
								// On call only: a grey badge on a grey glyph says nothing.
								...(isOnCall
									? [dot("absolute -top-0.5 -right-0.5 ring-2 ring-sidebar")]
									: []),
							]),
						]
					: [glyphBox("size-4 shrink-0", [dot()]), h.span([], [label])],
			),
		]),
	]
}

/** The user avatar: the Clerk image over the initials on a warm tile keyed by the name. */
export const userAvatar = (
	h: HtmlBuilder<Message>,
	initials: string,
	className?: string,
	image?: Readonly<{ url: string; label: string }>,
): Html =>
	avatarFallback(
		h,
		{
			corners: "square",
			fill: "muted",
			size: className === undefined ? "sm" : "default",
			className: className ?? "size-6",
			fallbackClassName: cn("font-medium", warmAvatarTone(image?.label ?? initials)),
			...(image?.url !== undefined && { imageUrl: image.url }),
			imageLabel: image?.label,
		},
		initials,
	)

/** The guest menu's and the support menu's triggers, side by side in the account cluster. */
/** The user menu's name: Clerk's full name, else the email, else "User"; self-hosted is "Root". */
export const userNameOf = (clerk: ShellClerk | null): string =>
	clerk === null
		? "Root"
		: Option.match(clerk.maybeUser, {
				onNone: () => "User",
				onSome: (user) => user.fullName ?? user.email ?? "User",
			})

const initialsOf = (clerk: ShellClerk | null): string =>
	clerk === null ? "RT" : initialsFrom(userNameOf(clerk))

/** `user.imageUrl`, empty without a Clerk user. */
export const userImageOf = (clerk: ShellClerk | null): string =>
	clerk === null ? "" : Option.match(clerk.maybeUser, { onNone: () => "", onSome: (user) => user.imageUrl })

const footerCluster = (h: HtmlBuilder<Message>, model: Model, avatar: Html, name: string): Html =>
	sidebarMenu(h, undefined, [
		sidebarMenuItem(h, "flex items-center gap-1 group-data-[collapsible=icon]:flex-col", [
			h.div(
				[
					h.Class(
						"min-w-0 flex-1 group-data-[collapsible=icon]:w-full group-data-[collapsible=icon]:flex-none",
					),
				],
				[
					sidebarMenuButton(
						h,
						{
							className: `${COLLAPSED_AVATAR_ROW} ${OPEN_STATE}`,
							hasTooltip: true,
							slot: "dropdown-menu-trigger",
							attributes: triggerFor(h, model, Menu.User()),
						},
						[
							avatar,
							h.span(
								[h.Class("truncate font-medium group-data-[collapsible=icon]:hidden")],
								[name],
							),
						],
					),
				],
			),
			sidebarMenuButton(
				h,
				{
					className: "size-8 w-8 shrink-0 justify-center p-0 group-data-[collapsible=icon]:w-full",
					hasTooltip: true,
					slot: "dropdown-menu-trigger",
					attributes: triggerFor(h, model, Menu.Support()),
				},
				[icon(h, "CircleQuestionIcon", { size: 16 }), h.span([h.Class("sr-only")], ["Support"])],
			),
		]),
	])

export const shellSidebarFooter = (
	h: HtmlBuilder<Message>,
	model: Model,
	currentPath: string,
	clerk: ShellClerk | null,
	tip: RailTip = NO_TIP,
): Html =>
	sidebarFooter(h, [
		// The pinned footer's edge: a hairline and shadow while nav rows sit hidden below it.
		h.div(
			[
				h.AriaHidden(true),
				h.Class(
					"pointer-events-none -mx-2 -mt-2 -mb-2 h-px transition-shadow [[data-overflow-y-end]+[data-slot=sidebar-footer]>&]:bg-sidebar-border [[data-overflow-y-end]+[data-slot=sidebar-footer]>&]:shadow-overflow-up",
				),
			],
			[],
		),
		...iosAppPrompt(h, model, clerk),
		sidebarMenu(h, undefined, [
			// A row of the footer's list, so it keeps the list's 4px rhythm.
			...onCallPill(h, shellOnCallStatus(model), tip, !model.isSidebarOpen && !model.isMobile),
			// An analyst, or a role limited to namespaces, sets nothing up: their account is in the user menu below.
			...(shellAudience(clerk) !== "operator"
				? []
				: [
						footerNavRow(
							h,
							currentPath,
							{ href: "/sources", title: "Sources", icon: "ConnectionIcon" },
							tip,
						),
						// `/integrations` renders inside the settings rail, so Settings owns it.
						footerNavRow(
							h,
							currentPath,
							{
								href: "/settings",
								title: "Settings",
								icon: "GearIcon",
								alsoActive: "/integrations",
							},
							tip,
						),
					]),
		]),
		h.div(
			[h.Class("-mx-2 border-sidebar-border border-t px-2 pt-2")],
			[
				footerCluster(
					h,
					model,
					userAvatar(h, initialsOf(clerk), undefined, {
						url: userImageOf(clerk),
						label: userNameOf(clerk),
					}),
					userNameOf(clerk),
				),
			],
		),
	])

/** A nav row's "Beta" or "New" tag; `className` places it (a sub-row centres it). */
export const navBadge = (h: HtmlBuilder<Message>, label: string, className?: string): Html =>
	sidebarMenuBadge(
		h,
		[
			badge(
				h,
				{
					className: "border border-border bg-transparent text-muted-foreground",
					variant: "tag",
				},
				[label],
			),
		],
		className,
	)
