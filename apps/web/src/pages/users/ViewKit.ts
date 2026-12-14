// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { initialsFrom } from "@maple/ui/lib/initials"
import { cn } from "@maple/ui/lib/utils"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { Array as Arr } from "effect"
import { groupLabel, type UserRow, type UserSignal, userLabel } from "./data"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// Pieces the users list and detail share: the avatar, the name block and the signal tags.

const AVATAR_SIZE = { sm: "size-7 text-2xs", lg: "size-11 text-sm" } as const

/** A user's initials tile, the same warm tone on every page; no name or email draws the user glyph. */
export const UserAvatar = <M>(
	h: Html.H<M>,
	user: Pick<UserRow, "name" | "email" | "userId">,
	size: keyof typeof AVATAR_SIZE = "sm",
) => {
	const named = user.name ?? user.email
	return HStack(h, {
		as: "span",
		inline: true,
		justify: "center",
		className: cn(
			"shrink-0 rounded-full font-medium select-none",
			AVATAR_SIZE[size],
			warmAvatarTone(user.userId),
		),
	})
		.attr("aria-hidden", "true")
		.children(named === null ? Icon(h, "UserIcon", { className: "size-[60%]" }) : initialsFrom(named))
}

/**
 * The name over its detail: the email, else the id, then the group where the directory's Group
 * column is hidden (a panel under 880px), so a narrow row still says which group it is.
 */
export const UserNameBlock = <M>(h: Html.H<M>, user: UserRow) => {
	const label = userLabel(user)
	const shown = label === user.email ? user.userId : (user.email ?? user.userId)
	const detail = Arr.filter([shown], (part): part is string => part !== null && part !== label)
	// Ids read in mono; an email or a group name reads in the UI face, as in the rail.
	const isIdDetail = shown === user.userId
	const group = groupLabel(user)
	return VStack(h, { gap: "0", shrink: true, className: "min-w-0" }).children(
		Typography(h, { size: "xs", tone: "foreground", truncate: true }).children(label),
		HStack(h, { gap: "1", as: "span", className: "min-w-0" }).children(
			Typography(h, {
				size: "2xs",
				tone: "muted",
				mono: isIdDetail,
				truncate: true,
				as: "span",
			}).children(Arr.join(detail, " · ")),
			group !== null &&
				Typography(h, {
					size: "2xs",
					tone: "muted",
					mono: user.groupName === null,
					truncate: true,
					as: "span",
					className: cn(
						"max-w-full shrink-0 @min-[880px]/panel:hidden",
						detail.length > 0 && "max-w-1/2",
					),
				}).children(detail.length === 0 ? group : `· ${group}`),
		),
	)
}

const SIGNAL_LABEL = {
	replay: "Replay",
	traces: "Traces",
	logs: "Logs",
	events: "Events",
	mcp: "MCP",
} satisfies { readonly [K in UserSignal]: string }

/** Which signals carry this user, as quiet tags. */
export const SignalTags = <M>(
	h: Html.H<M>,
	signals: ReadonlyArray<UserSignal>,
): ReadonlyArray<View.Content<M>> =>
	Arr.map(signals, (signal) => Badge(h, { variant: "tag" }).children(SIGNAL_LABEL[signal]))

/** How many signal tags a directory row shows before folding the rest into `+N`. */
export const SIGNALS_SHOWN = 2

/** The tags a fixed-width lane shows, and the labels folded into its `+N`. */
export const signalLane = (
	signals: ReadonlyArray<UserSignal>,
): Readonly<{ shown: ReadonlyArray<UserSignal>; hidden: ReadonlyArray<string> }> => ({
	shown: Arr.take(signals, SIGNALS_SHOWN),
	hidden: Arr.map(Arr.drop(signals, SIGNALS_SHOWN), (signal) => SIGNAL_LABEL[signal]),
})
