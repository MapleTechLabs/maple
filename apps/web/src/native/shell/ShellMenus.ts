// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { Kbd } from "@maple/views/kit/Display"
import {
	MenuGroup,
	MenuItem,
	MenuLabel,
	MenuLinkItem,
	MenuSeparator,
	MenuShortcut,
} from "@maple/views/kit/DropdownMenu"
import { Icon } from "@maple/views/kit/Icon"
import { IdentityLabel } from "@maple/views/kit/IdentityLabel"
import { Input } from "@maple/views/kit/Input"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { iconColor } from "@maple/views/ui/icon"
import { Array as Arr, Option } from "effect"
import { popupIdOf } from "../../shell/menus"
import type { Menu } from "../../shell/message"
import { hasNamespaceSearch, namespaceRows } from "../../shell/namespace-search"
import { type NavGroup, type NavSurface, partitionSubItems } from "../../shell/nav"
import { UserAvatar } from "./ShellAccount"

// The open menu's content (Effect UI), as `shell/view-menus` `menuContent`: the user menu (guest or Clerk),
// the support menu, the self-hosted org menu's namespace list and the collapsed rail's section menu. The
// root draws the popup around it and owns the state (theme, namespaces, query) these read.

export type MenuUser = Readonly<{ name: string; email: string; imageUrl: string }>

/** What the namespace list reads: the pin, the namespaces seen lately, and the search query. */
export type NamespaceScope = Readonly<{
	pinned: Option.Option<string>
	observed: ReadonlyArray<string>
	isLoading: boolean
	query: string
}>

export type MenuInputs<M> = Readonly<{
	theme: "light" | "dark"
	/** `null` self-hosted (the guest menu, no Slack channel). */
	user: MenuUser | null
	namespaces: NamespaceScope
	groups: ReadonlyArray<NavGroup>
	surfaces: ReadonlySet<NavSurface> | null
	currentPath: string
	onHighlight: (itemId: string) => M
	onToggleTheme: M
	onLogOut: M
	onSupportChannel: M
	onKeyboardShortcuts: M
	onNamespace: (namespace: Option.Option<string>) => M
	onNamespaceQuery: (value: string) => M
}>

type Item<M> = Readonly<{
	content: View.Children<M, never>
	href?: string
	external?: Readonly<{ ariaLabel: string; isNewTab: boolean }>
	onSelect?: M
}>

const Items = <M>(
	h: Html.H<M>,
	menu: Menu,
	inputs: MenuInputs<M>,
	entries: ReadonlyArray<Item<M>>,
	offset = 0,
) =>
	Arr.map(entries, (entry, index) => {
		const id = `${popupIdOf(menu)}-item-${offset + index}`
		const options = { id, onSelect: entry.onSelect, onHighlight: inputs.onHighlight(id) }
		if (entry.href === undefined) return MenuItem(h, options, entry.content)
		const link = MenuLinkItem(h, { ...options, href: entry.href }, entry.content)
		return entry.external === undefined
			? link
			: link.attrs({
					"aria-label": entry.external.ariaLabel,
					...(entry.external.isNewTab && { rel: "noopener noreferrer", target: "_blank" }),
				})
	})

const keyboardShortcuts = <M>(h: Html.H<M>, inputs: MenuInputs<M>): Item<M> => ({
	content: [Icon(h, "KeyboardIcon"), "Keyboard shortcuts", MenuShortcut(h, ["?"])],
	onSelect: inputs.onKeyboardShortcuts,
})

/** A plain row, not an item, so flipping the switch keeps the menu open. */
const ThemeToggle = <M>(h: Html.H<M>, inputs: MenuInputs<M>) =>
	HStack(h, { gap: "2", align: "center", className: "rounded-md px-2 py-2 text-xs select-none" }).children(
		Icon(h, inputs.theme === "dark" ? "MoonIcon" : "SunIcon", {
			size: 16,
			className: "shrink-0 text-muted-foreground",
		}),
		h.span.children("Dark mode"),
		HStack(h, { gap: "2", as: "span", className: "ml-auto" }).children(
			Kbd(h).children("T"),
			...SwitchControl(h, {
				id: "shell-theme-switch",
				inputId: "shell-theme-switch-input",
				isChecked: inputs.theme === "dark",
				ariaLabel: "Toggle dark mode",
				onToggle: inputs.onToggleTheme,
			}),
		),
	)

const logOut = <M>(h: Html.H<M>, inputs: MenuInputs<M>): Item<M> => ({
	content: [Icon(h, "LogoutIcon"), "Log out"],
	onSelect: inputs.onLogOut,
})

const GuestMenu = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>) => [
	MenuGroup(h, undefined, [ThemeToggle(h, inputs)]),
	MenuSeparator(h),
	MenuGroup(
		h,
		undefined,
		Items(h, menu, inputs, [
			{ content: [Icon(h, "GearIcon"), "Settings"], href: "/settings" },
			keyboardShortcuts(h, inputs),
		]),
	),
	MenuSeparator(h),
	MenuGroup(h, undefined, Items(h, menu, inputs, [logOut(h, inputs)], 2)),
]

const SupportMenu = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>) => [
	MenuGroup(
		h,
		undefined,
		Items(h, menu, inputs, [
			// The channel is created in Maple's Slack for a Clerk org; self-hosted has neither.
			...(inputs.user === null
				? []
				: [
						{
							content: [Icon(h, "SlackIcon"), "Shared Slack channel"],
							onSelect: inputs.onSupportChannel,
						},
					]),
			{
				content: [Icon(h, "DiscordIcon"), "Community Discord"],
				href: "https://discord.gg/BnXjKuwJqP",
				external: { ariaLabel: "Community Discord", isNewTab: true },
			},
			{
				content: [Icon(h, "EnvelopeIcon"), "Email Support"],
				href: "mailto:support@maple.dev",
				external: { ariaLabel: "Email Support", isNewTab: false },
			},
			keyboardShortcuts(h, inputs),
		]),
	),
]

const CheckIcon = <M>(h: Html.H<M>) => Icon(h, "CheckIcon", { className: "ml-auto" })

const namespaceItem = <M>(
	h: Html.H<M>,
	inputs: MenuInputs<M>,
	label: string,
	namespace: Option.Option<string>,
	isPinned: boolean,
): Item<M> => ({
	content: [Typography(h, { truncate: true }).children(label), isPinned && CheckIcon(h)],
	onSelect: inputs.onNamespace(namespace),
})

/** `NamespaceScopeList emptyNotice`: the search row appears from eight namespaces. */
const NamespaceList = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>) => {
	const { pinned, observed, query } = inputs.namespaces
	if (inputs.namespaces.isLoading && observed.length === 0)
		return [
			HStack(h, {
				gap: "1.5",
				align: "center",
				className: "px-2 py-1.5 text-xs text-muted-foreground",
			}).children(Spinner(h, "size-3.5", undefined, true), " Loading namespaces…"),
		]
	if (observed.length === 0 && Option.isNone(pinned))
		return [
			Typography(h, { size: "xs", tone: "muted", as: "div", className: "px-2 py-1.5" }).children(
				"No namespaces detected",
			),
		]
	const rows = namespaceRows(observed, pinned, query)
	const entries: ReadonlyArray<Item<M>> = [
		...(rows.isFiltered
			? []
			: [namespaceItem(h, inputs, "All namespaces", Option.none(), Option.isNone(pinned))]),
		...Arr.map(rows.matches, (name) =>
			namespaceItem(h, inputs, name, Option.some(name), Option.contains(pinned, name)),
		),
		...Option.match(rows.unseenPin, {
			onNone: (): ReadonlyArray<Item<M>> => [],
			onSome: (name): ReadonlyArray<Item<M>> => [
				{
					content: [
						Typography(h, { truncate: true }).children(name),
						Typography(h, { size: "xs", tone: "muted", className: "ml-2" }).children(
							"no recent data",
						),
						CheckIcon(h),
					],
					onSelect: inputs.onNamespace(Option.some(name)),
				},
			],
		}),
	]
	return [
		hasNamespaceSearch(observed) &&
			h.div.class("p-1 pb-1.5").children(
				Input(h, { id: `${popupIdOf(menu)}-search`, size: "sm" })
					.attr("placeholder", "Search namespaces…")
					.value(query)
					.on("input", (event) => inputs.onNamespaceQuery(event.value)),
			),
		h.div.class("max-h-72 overflow-y-auto").children(
			...Items(h, menu, inputs, entries),
			rows.isNoMatch &&
				Typography(h, {
					size: "xs",
					tone: "muted",
					as: "div",
					className: "px-2 py-1.5",
				}).children("No namespaces match"),
		),
	]
}

const OrgMenu = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>) => {
	const labelId = `${popupIdOf(menu)}-label`
	return [
		MenuGroup(h, labelId, [
			MenuLabel(h, { id: labelId }, ["Namespace"]),
			...NamespaceList(h, menu, inputs),
		]),
	]
}

/** The collapsed rail's section menu: every child, the ones the org lacks after a separator. */
const NavSectionMenu = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>, title: string) => {
	const item = Option.getOrUndefined(
		Arr.findFirst(
			Arr.flatMap(inputs.groups, (group) => group.items),
			(candidate) => candidate.title === title,
		),
	)
	if (item?.subItems === undefined) return []
	const { shown, hidden } = partitionSubItems(item.subItems, inputs.surfaces, inputs.currentPath)
	const toItem = (sub: (typeof shown)[number]): Item<M> => ({
		content: [
			sub.icon !== undefined && Icon(h, sub.icon, { size: 16, ...iconColor(sub.iconColor) }),
			sub.title,
		],
		href: sub.href,
	})
	const labelId = `${popupIdOf(menu)}-label`
	return [
		MenuGroup(h, labelId, [
			MenuLabel(h, { id: labelId }, [item.title]),
			...Items(h, menu, inputs, Arr.map(shown, toItem)),
		]),
		hidden.length > 0 && MenuSeparator(h),
		hidden.length > 0 &&
			MenuGroup(h, undefined, Items(h, menu, inputs, Arr.map(hidden, toItem), shown.length)),
	]
}

/** The user menu (Clerk): who is signed in, the theme, Account, Settings, shortcuts, Log out. */
const ClerkUserMenu = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>, user: MenuUser) => {
	const labelId = `${popupIdOf(menu)}-label`
	return [
		MenuGroup(h, labelId, [
			MenuLabel(h, { id: labelId }, [
				HStack(h, { gap: "2", align: "center", className: "py-1 text-left text-sm" }).children(
					UserAvatar(h, initialsFrom(user.name), "size-8", {
						url: user.imageUrl,
						label: user.name,
					}),
					IdentityLabel(h).children(
						Typography(h, { weight: "medium", truncate: true })
							.attr("title", user.name)
							.children(user.name),
						user.email !== "" &&
							Typography(h, { size: "xs", tone: "muted", truncate: true })
								.attr("title", user.email)
								.children(user.email),
					),
				),
			]),
		]),
		MenuSeparator(h),
		MenuGroup(h, undefined, [ThemeToggle(h, inputs)]),
		MenuSeparator(h),
		MenuGroup(
			h,
			undefined,
			Items(h, menu, inputs, [
				{ content: [Icon(h, "UserIcon"), "Account"], href: "/account" },
				{ content: [Icon(h, "GearIcon"), "Settings"], href: "/settings" },
				keyboardShortcuts(h, inputs),
			]),
		),
		MenuSeparator(h),
		MenuGroup(h, undefined, Items(h, menu, inputs, [logOut(h, inputs)], 3)),
	]
}

/** The content of `menu`, as the open popup draws it. */
export const MenuContent = <M>(h: Html.H<M>, menu: Menu, inputs: MenuInputs<M>) => {
	switch (menu._tag) {
		case "Org":
			return OrgMenu(h, menu, inputs)
		case "User":
			return inputs.user === null
				? GuestMenu(h, menu, inputs)
				: ClerkUserMenu(h, menu, inputs, inputs.user)
		case "Support":
			return SupportMenu(h, menu, inputs)
		case "NavSection":
			return NavSectionMenu(h, menu, inputs, menu.title)
	}
}
