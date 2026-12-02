// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { ActorDocument } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { AGENT_ACCENT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { warmAvatarTone } from "@maple/views/ui/avatar-tone"
import { AvatarFallback } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Typography } from "@maple/views/kit/Typography"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { type ActorIdentity, resolveActorIdentity } from "../../page/kit/issue-actor"

// Actor avatars (Effect UI), as `page/kit/issue-actor`'s `identityAvatar` and `actorAvatar`.

const SIZE_CLASS = { sm: "size-5 text-4xs", md: "size-7 text-2xs" } as const

export const IdentityAvatar = <M>(
	h: Html.H<M>,
	identity: ActorIdentity,
	size: keyof typeof SIZE_CLASS = "sm",
	className?: string,
) => {
	const base = cn(
		"inline-flex shrink-0 items-center justify-center rounded-full font-medium select-none",
		SIZE_CLASS[size],
		className,
	)
	if (identity.kind === "agent")
		return h.span
			.attrs({ "aria-hidden": "true", class: cn(base, AGENT_ACCENT.soft, AGENT_ACCENT.ring) })
			.children(
				identity.internal
					? Icon(h, "MapleMark", { className: "size-[54%] -translate-y-[4%]" })
					: Icon(h, "FaceRobotIcon", { className: "size-[62%]" }).attr("stroke-width", "2"),
			)
	const gradient = warmAvatarTone(identity.seed)
	const mark =
		identity.initials === "" ? Icon(h, "UserIcon", { className: "size-[60%]" }) : identity.initials
	if (identity.imageUrl !== undefined && identity.imageUrl !== null && identity.imageUrl !== "")
		return AvatarFallback(
			h,
			{
				className: cn(base, "ring-1 ring-border-subtle"),
				fallbackClassName: cn(gradient, SIZE_CLASS[size]),
			},
			mark,
		).attr("aria-hidden", "true")
	return h.span.attrs({ "aria-hidden": "true", class: cn(base, gradient) }).children(mark)
}

export const ActorAvatar = <M>(h: Html.H<M>, actor: ActorDocument, size: keyof typeof SIZE_CLASS = "sm") =>
	IdentityAvatar(h, resolveActorIdentity(actor), size)

/** Avatar and name, as `page/kit/issue-actor`'s `actorChip`; a dash for nobody. */
export const ActorChip = <M>(h: Html.H<M>, actor: ActorDocument | null, className?: string) => {
	if (actor === null) return Typography(h, { size: "xs", tone: "muted" }).children(EMPTY_VALUE)
	const identity = resolveActorIdentity(actor)
	return h.span
		.class(
			cn(
				"inline-flex max-w-full items-center gap-1.5 align-middle text-xs",
				identity.kind === "agent" ? AGENT_ACCENT.text : "text-muted-foreground",
				className,
			),
		)
		.children(
			IdentityAvatar(h, identity),
			Typography(h, { weight: "medium", truncate: true }).children(identity.name),
		)
}
