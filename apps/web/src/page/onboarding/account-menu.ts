import { initialsFrom } from "@maple/ui/lib/initials"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { Option } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { ClerkUser } from "../../platform/clerk"
import { orgAvatar } from "../../shell/clerk-org-switcher-view"
import { warmAvatarTone } from "@maple/views/ui/avatar-tone"
import { avatarFallback } from "@maple/views/ui/display"
import { icon } from "@maple/views/ui/icon"
import type { MenuEntry } from "@maple/views/ui/menu-view"
import type { Message } from "./index"
import { typography } from "@maple/views/ui/typography"
import { identityLabel } from "@maple/views/ui/identity-label"
import { hstack } from "@maple/views/ui/stack"

// The account actions in the onboarding header: the org switcher and the user menu.

const AVATAR_CLASS = "size-5"
export const LOG_OUT = "log-out"

/** Initials on the name's warm tile (no image in a stubbed or fresh account). */
const userAvatar = <M>(h: HtmlBuilder<M>, name: string): Html =>
	avatarFallback(
		h,
		{
			corners: "square",
			fill: "muted",
			size: "sm",
			className: AVATAR_CLASS,
			fallbackClassName: `font-medium ${warmAvatarTone(name)}`,
		},
		initialsFrom(name),
	)

const nameOf = (user: Option.Option<ClerkUser>): string =>
	Option.match(user, { onNone: () => "User", onSome: (found) => found.fullName ?? found.email ?? "User" })

/** The org switcher's trigger: the active org's avatar and name. */
export const orgTriggerChildren = (h: HtmlBuilder<Message>, orgName: string): ReadonlyArray<Html> => [
	orgAvatar(h, orgName, "size-5"),
	h.span([h.Class("max-w-[10rem] truncate"), h.Title(orgName)], [orgName]),
	icon(h, "ChevronExpandYIcon", { className: "ml-0.5 text-muted-foreground" }),
]

/** With one org there is nothing to switch to: the header names it instead of offering a menu. */
export const hasOrgChoice = (memberships: ReadonlyArray<unknown>): boolean => memberships.length > 1

/** The active org's avatar and name as plain text, for a user who belongs to one org. */
export const orgLabel = <M>(h: HtmlBuilder<M>, orgName: string): Html =>
	hstack(h, { gap: "1.5", align: "center", className: "shrink-0 px-1.5" }, [
		orgAvatar(h, orgName, "size-5"),
		typography(
			h,
			{
				size: "sm",
				weight: "medium",
				truncate: true,
				className: "max-w-40",
				attributes: [h.Title(orgName)],
			},
			[orgName],
		),
	])

export const userTriggerChildren = (
	h: HtmlBuilder<Message>,
	user: Option.Option<ClerkUser>,
): ReadonlyArray<Html> => [
	userAvatar(h, isClerkAuthEnabled ? nameOf(user) : "U"),
	h.span([h.Class("sr-only")], ["Account menu"]),
]

/** The user menu's label and Log out; self-hosted has Log out only. */
export const userMenuEntries = (
	h: HtmlBuilder<Message>,
	user: Option.Option<ClerkUser>,
): ReadonlyArray<MenuEntry> => {
	const logOut: MenuEntry = {
		_tag: "Group",
		entries: [{ _tag: "Item", value: LOG_OUT, label: "Log out", icon: "LogoutIcon" }],
	}
	if (!isClerkAuthEnabled) return [logOut]
	const name = nameOf(user)
	const email = Option.getOrElse(
		Option.flatMapNullishOr(user, (found) => found.email),
		() => "",
	)
	return [
		{
			_tag: "Group",
			labelContent: [
				hstack(h, { gap: "2", align: "center", className: "py-1 text-left text-sm" }, [
					userAvatar(h, name),
					identityLabel(h, [
						typography(h, { weight: "medium", truncate: true, attributes: [h.Title(name)] }, [
							name,
						]),
						...(email === ""
							? []
							: [
									typography(
										h,
										{
											size: "xs",
											tone: "muted",
											truncate: true,
											attributes: [h.Title(email)],
										},
										[email],
									),
								]),
					]),
				]),
			],
			entries: [],
		},
		{ _tag: "Separator" },
		logOut,
	]
}
