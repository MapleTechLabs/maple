// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The onboarding header's account actions (`/quick-start`'s `account` slot): the org switcher, or the
 * org's name when there is only one, and the user menu with Log out. Self-hosted draws the user menu
 * alone. Log out runs through the shell, which signs out of Clerk or clears the self-hosted token.
 */
import type { Html } from "@effect/ui/html"
import { initialsFrom } from "@maple/ui/lib/initials"
import { AvatarFallback } from "@maple/views/kit/Display"
import { Button } from "@maple/views/kit/Button"
import { IdentityLabel } from "@maple/views/kit/IdentityLabel"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { warmAvatarTone } from "@maple/views/ui/avatar-tone"
import { Option } from "effect"
import type { ClerkOrganization, ClerkUser } from "../../platform/clerk"
import { OrgSwitcher, OrgSwitcherLayout } from "../kit/OrgSwitcher"
import { OrgAvatar } from "../kit/org-switcher-view"
import { RootMessage } from "./model"
import { ShellMessage } from "./shell/message"

type H = Html.H<RootMessage>

const LOG_OUT = "log-out"

export interface AccountInputs {
	readonly isClerk: boolean
	readonly maybeOrganization: Option.Option<ClerkOrganization>
	readonly memberships: ReadonlyArray<ClerkOrganization>
	readonly maybeUser: Option.Option<ClerkUser>
}

const nameOf = (user: Option.Option<ClerkUser>): string =>
	Option.match(user, { onNone: () => "User", onSome: (found) => found.fullName ?? found.email ?? "User" })

/** Initials on the name's warm tile. */
const UserAvatar = (h: H, name: string) =>
	AvatarFallback(
		h,
		{
			corners: "square",
			fill: "muted",
			size: "sm",
			className: "size-5",
			fallbackClassName: `font-medium ${warmAvatarTone(name)}`,
		},
		initialsFrom(name),
	)

/** The user menu's label and Log out; self-hosted has Log out only. */
const userEntries = (h: H, inputs: AccountInputs): ReadonlyArray<MenuEntry<RootMessage>> => {
	const logOut: MenuEntry<RootMessage> = {
		_tag: "Group",
		entries: [{ _tag: "Item", value: LOG_OUT, label: "Log out", icon: "LogoutIcon" }],
	}
	if (!inputs.isClerk) return [logOut]
	const name = nameOf(inputs.maybeUser)
	const email = Option.getOrElse(
		Option.flatMapNullishOr(inputs.maybeUser, (user) => user.email),
		() => "",
	)
	return [
		{
			_tag: "Group",
			labelContent: [
				HStack(h, { gap: "2", align: "center", className: "py-1 text-left text-sm" }).children(
					UserAvatar(h, name),
					IdentityLabel(h).children(
						Typography(h, { weight: "medium", truncate: true })
							.attr("title", name)
							.children(name),
						email === ""
							? null
							: Typography(h, { size: "xs", tone: "muted", truncate: true })
									.attr("title", email)
									.children(email),
					),
				),
			],
			entries: [],
		},
		{ _tag: "Separator" },
		logOut,
	]
}

const UserMenu = (h: H, inputs: AccountInputs) =>
	Menu(h, {
		key: "onboarding-user-menu",
		props: { id: "onboarding-user-menu", side: "bottom", align: "end", sideOffset: 4 },
		onEmit: (event) =>
			event._tag === "SelectedItem" && event.value === LOG_OUT
				? RootMessage.GotShellMessage({ message: ShellMessage.ClickedLogOut() })
				: undefined,
		view: (menu) =>
			MenuView(h, menu, {
				entries: userEntries(h, inputs),
				className: inputs.isClerk ? "min-w-56" : "min-w-44",
				toView: ({ trigger, withTrigger }) =>
					h.div
						.class("contents")
						.children(
							...withTrigger(
								trigger(
									Button(h, { variant: "outline", size: "sm", className: "pl-1 pr-2" }, [
										UserAvatar(h, inputs.isClerk ? nameOf(inputs.maybeUser) : "U"),
										Typography(h, { className: "sr-only" }).children("Account menu"),
									]).attr("aria-label", "Account menu"),
								),
							),
						),
			}),
	})

/** The active org's avatar and name as plain text, for a user who belongs to one org. */
const OrgLabel = (h: H, name: string) =>
	HStack(h, { gap: "1.5", align: "center", className: "shrink-0 px-1.5" }).children(
		OrgAvatar(h, name, "size-5"),
		Typography(h, { size: "sm", weight: "medium", truncate: true, className: "max-w-40" })
			.attr("title", name)
			.children(name),
	)

/** The org (a switcher with more than one) and the user menu, side by side. */
export const AccountCluster = (h: H, inputs: AccountInputs) => {
	const orgName = Option.match(inputs.maybeOrganization, {
		onNone: () => "Select organization",
		onSome: (organization) => organization.name,
	})
	// New users have exactly one org; a switcher there only drew repeated clicks.
	const org = !inputs.isClerk
		? null
		: Option.isSome(inputs.maybeOrganization) && inputs.memberships.length <= 1
			? OrgLabel(h, orgName)
			: OrgSwitcher(h, {
					key: "onboarding-org-switcher",
					props: {
						id: "onboarding-org-switcher",
						memberships: inputs.memberships,
						activeOrgId: Option.getOrNull(
							Option.map(inputs.maybeOrganization, (organization) => organization.id),
						),
						name: orgName,
						layout: OrgSwitcherLayout.Header(),
					},
				})
	return HStack(h, { gap: "3", align: "center" }).children(org, UserMenu(h, inputs))
}
