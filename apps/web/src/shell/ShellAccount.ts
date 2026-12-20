import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { AvatarFallback, Kbd } from "@maple/views/kit/Display"
import { menuTriggerAttributes } from "@maple/views/kit/DropdownMenu"
import { Icon } from "@maple/views/kit/Icon"
import { IdentityLabel } from "@maple/views/kit/IdentityLabel"
import {
	SidebarFooter,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
} from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str, Option } from "effect"
import { Menu, triggerIdOf } from "./menu"
import type { RailTip } from "./OnCallPill"

// The sidebar's account area (Effect UI), as `shell/view-sidebar`: the user avatar, the self-hosted org
// switcher's trigger, the ⌘K search row, and the footer (its edge, the iPhone prompt and on-call pill the
// caller passes, Sources and Settings, and the user and support menu triggers). The root owns the open menu.

const COLLAPSED_AVATAR_ROW = "group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-1!"

const OPEN_STATE = "data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"

/** The user avatar: the Clerk image over the initials on a warm tile keyed by the name. */
export const UserAvatar = <M>(
	h: Html.H<M>,
	initials: string,
	className?: string,
	image?: Readonly<{ url: string; label: string }>,
) =>
	AvatarFallback(
		h,
		{
			corners: "square",
			fill: "muted",
			size: className === undefined ? "sm" : "default",
			className: className ?? "size-6",
			fallbackClassName: cn("font-medium", warmAvatarTone(image?.label ?? initials)),
			...Option.match(Option.fromUndefinedOr(image), {
				onNone: () => undefined,
				onSome: (image) => ({ imageUrl: image.url, imageLabel: image.label }),
			}),
		},
		initials,
	)

/** A menu trigger's attributes and its toggle, for the menu the root holds open (`openMenu`). */
export type MenuTrigger<M> = Readonly<{ isOpen: (menu: Menu) => boolean; onToggle: (menu: Menu) => M }>

const triggerAttributes = <M>(trigger: MenuTrigger<M>, menu: Menu) =>
	menuTriggerAttributes({ id: triggerIdOf(menu), isOpen: trigger.isOpen(menu) })

/** The self-hosted org switcher's trigger: the server tile, "Self-hosted" and the pinned namespace. */
export const SelfHostedOrgSwitcher = <M>(h: Html.H<M>, pinned: string | null, trigger: MenuTrigger<M>) =>
	SidebarMenu(h).children(
		SidebarMenuItem(h).children(
			SidebarMenuButton(h, { size: "lg", className: OPEN_STATE, slot: "dropdown-menu-trigger" })
				.attrs(triggerAttributes(trigger, Menu.Org()))
				.on("click", trigger.onToggle(Menu.Org()))
				.children(
					HStack(h, {
						align: "center",
						justify: "center",
						className: "size-8 shrink-0 rounded-md bg-muted text-muted-foreground",
					}).children(Icon(h, "ServerIcon", { size: 16 })),
					IdentityLabel(h).children(
						Typography(h, { weight: "medium", truncate: true }).children("Self-hosted"),
						pinned !== null &&
							Typography(h, {
								size: "xs",
								tone: "primary",
								weight: "medium",
								truncate: true,
							}).children(pinned),
					),
					Icon(h, "ChevronExpandYIcon", { size: 16, className: "ml-auto" }),
				),
		),
	)

/** `SearchRow`: the ⌘K entry, the palette's only discoverable way in. An inset ring, not a border, keeps its
 * icon, label and ⌘K on the same edges as the nav rows below; it paints over the focus ring, so it takes the
 * focus colour itself. */
export const SearchRow = <M>(h: Html.H<M>, tip: RailTip, onSearch: M) =>
	SidebarMenu(h).children(
		SidebarMenuItem(h).children(
			tip(
				SidebarMenuButton(h, {
					className:
						"inset-ring inset-ring-sidebar-border focus-visible:inset-ring-sidebar-ring bg-background text-muted-foreground hover:bg-background active:bg-background hover:text-foreground active:text-foreground",
					hasTooltip: true,
				}),
				"Search",
			)
				.on("click", onSearch)
				.children(
					Icon(h, "MagnifierIcon", { size: 16 }),
					h.span.class("flex-1 text-left").children("Search"),
					Kbd(h, "group-data-[collapsible=icon]:hidden").children("⌘K"),
				),
		),
	)

/** The sidebar header: the org switcher (self-hosted, or the Clerk one the caller mounts) over search. */
export const ShellSidebarHeader = <M, R = never>(
	h: Html.H<M>,
	orgSwitcher: View.Content<M, R>,
	search: View.Content<M, R>,
) => SidebarHeader(h).children(orgSwitcher, search)

const FooterNavRow = <M>(
	h: Html.H<M>,
	currentPath: string,
	options: Readonly<{
		href: string
		title: string
		icon: "ConnectionIcon" | "GearIcon"
		alsoActive?: string
	}>,
	tip: RailTip,
) =>
	SidebarMenuItem(h).children(
		tip(
			SidebarMenuButton(h, {
				rail: "active",
				isActive: Arr.some(
					[options.href, ...(options.alsoActive === undefined ? [] : [options.alsoActive])],
					(path) => currentPath === path || Str.startsWith(`${path}/`)(currentPath),
				),
				link: { href: options.href, currentPath },
				hasTooltip: true,
			}),
			options.title,
		).children(Icon(h, options.icon, { size: 18 }), h.span.children(options.title)),
	)

/** The avatar and name (the user menu) beside the support menu's trigger. */
const FooterCluster = <M>(
	h: Html.H<M>,
	trigger: MenuTrigger<M>,
	user: Readonly<{ name: string; initials: string; imageUrl: string }>,
) =>
	SidebarMenu(h).children(
		SidebarMenuItem(h, "flex items-center gap-1 group-data-[collapsible=icon]:flex-col").children(
			h.div
				.class(
					"min-w-0 flex-1 group-data-[collapsible=icon]:w-full group-data-[collapsible=icon]:flex-none",
				)
				.children(
					SidebarMenuButton(h, {
						className: `${COLLAPSED_AVATAR_ROW} ${OPEN_STATE}`,
						hasTooltip: true,
						slot: "dropdown-menu-trigger",
					})
						.attrs(triggerAttributes(trigger, Menu.User()))
						.on("click", trigger.onToggle(Menu.User()))
						.children(
							UserAvatar(h, user.initials, undefined, { url: user.imageUrl, label: user.name }),
							h.span
								.class("truncate font-medium group-data-[collapsible=icon]:hidden")
								.children(user.name),
						),
				),
			SidebarMenuButton(h, {
				className: "size-8 w-8 shrink-0 justify-center p-0 group-data-[collapsible=icon]:w-full",
				hasTooltip: true,
				slot: "dropdown-menu-trigger",
			})
				.attrs(triggerAttributes(trigger, Menu.Support()))
				.on("click", trigger.onToggle(Menu.Support()))
				.children(
					Icon(h, "CircleQuestionIcon", { size: 16 }),
					h.span.class("sr-only").children("Support"),
				),
		),
	)

export type FooterInputs<M, R = never> = Readonly<{
	currentPath: string
	/** An analyst, or a role limited to namespaces, sets nothing up: no Sources or Settings rows. */
	isOperator: boolean
	tip: RailTip
	trigger: MenuTrigger<M>
	user: Readonly<{ name: string; initials: string; imageUrl: string }>
	/** The iPhone app prompt (`IosAppPrompt`), empty when it is not shown. */
	iosPrompt: ReadonlyArray<View.Content<M, R>>
	/** The on-call pill's rows (`OnCallPill`), empty when it is not shown. */
	onCall: ReadonlyArray<View.Content<M, R>>
}>

export const ShellSidebarFooter = <M, R = never>(h: Html.H<M>, inputs: FooterInputs<M, R>) =>
	SidebarFooter(h).children(
		// The pinned footer's edge: a hairline and shadow while nav rows sit hidden below it.
		h.div.attrs({
			"aria-hidden": "true",
			class: "pointer-events-none -mx-2 -mt-2 -mb-2 h-px transition-shadow [[data-overflow-y-end]+[data-slot=sidebar-footer]>&]:bg-sidebar-border [[data-overflow-y-end]+[data-slot=sidebar-footer]>&]:shadow-overflow-up",
		}),
		...inputs.iosPrompt,
		SidebarMenu(h).children(
			// A row of the footer's list, so it keeps the list's 4px rhythm.
			...inputs.onCall,
			inputs.isOperator &&
				FooterNavRow(
					h,
					inputs.currentPath,
					{ href: "/sources", title: "Sources", icon: "ConnectionIcon" },
					inputs.tip,
				),
			// `/integrations` renders inside the settings rail, so Settings owns it.
			inputs.isOperator &&
				FooterNavRow(
					h,
					inputs.currentPath,
					{ href: "/settings", title: "Settings", icon: "GearIcon", alsoActive: "/integrations" },
					inputs.tip,
				),
		),
		h.div
			.class("-mx-2 border-sidebar-border border-t px-2 pt-2")
			.children(FooterCluster(h, inputs.trigger, inputs.user)),
	)
