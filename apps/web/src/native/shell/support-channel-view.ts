// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { V2SupportChannel } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import type { DialogParts } from "@maple/views/kit/DialogView"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { Schema } from "effect"

// The support channel dialog's content (Effect UI), as `shell/support-channel-view`: the header, then a
// skeleton, the read's error, the invite outcome or the channel's offer. `SupportChannelDialog` owns the
// read and the invite; this view draws what they answered.

export const SUPPORT_CHANNEL_ID = "shell-support-channel"

/** The channel read, as the body draws it. */
export const ChannelState = UiSchema.TaggedEnum({
	Loading: {},
	Failed: { failure: LoadFailure },
	Loaded: { channel: V2SupportChannel },
})
export type ChannelState = typeof ChannelState.Type

export const SupportChannelBody = Schema.Struct({
	channel: ChannelState,
	/** The invite that was just sent: the body switches to "Invite sent to ...". */
	invited: Schema.NullOr(V2SupportChannel),
	isInviting: Schema.Boolean,
	inviteError: Schema.NullOr(LoadFailure),
	/** The Clerk user's primary address, or `null`. */
	email: Schema.NullOr(Schema.String),
})
export type SupportChannelBody = typeof SupportChannelBody.Type

export interface SupportChannelMessages<M> {
	readonly retry: M
	readonly invite: M
}

const ID = SUPPORT_CHANNEL_ID

const Panel = <M>(h: Html.H<M>, className?: string) => DialogPanel(h, "dialog", ID, { className })

const OpenInSlack = <M>(h: Html.H<M>, url: string) =>
	LinkButton(h, { variant: "outline", href: url }, ["Open in Slack", Icon(h, "ExternalLinkIcon")]).attrs({
		"aria-label": "Open in Slack",
		target: "_blank",
		rel: "noopener noreferrer",
	})

const InvitedBody = <M>(h: Html.H<M>, invited: V2SupportChannel) => [
	Panel(h).children(
		Typography(h, { size: "sm", as: "p" }).children(
			"Invite sent to ",
			Typography(h, { weight: "medium" }).children(invited.invited_email ?? ""),
			". Open the email or Slack and accept it to add",
			" ",
			Typography(h, { mono: true }).children("#", invited.channel_name ?? ""),
			" to your workspace.",
		),
	),
	invited.slack_url !== null &&
		invited.slack_url !== "" &&
		DialogFooter(h, "dialog").children(OpenInSlack(h, invited.slack_url)),
]

const LoadingBody = <M>(h: Html.H<M>) => [
	Panel(h, "space-y-2").children(
		Skeleton(h, { className: "h-4 w-full" }),
		Skeleton(h, { className: "h-4 w-2/3" }),
	),
]

const Unavailable = <M>(h: Html.H<M>) => [
	Panel(h).children(
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
			"Shared Slack channels are not set up on this Maple instance. Email",
			" ",
			TextLink(h, {
				href: "mailto:support@maple.dev",
				tone: "inherit",
				className: "inline underline",
			}).children("support@maple.dev"),
			" ",
			"and we will get back to you.",
		),
	),
]

const ChannelBody = <M>(
	h: Html.H<M>,
	body: SupportChannelBody,
	channel: V2SupportChannel,
	messages: SupportChannelMessages<M>,
) => {
	if (channel.status === "unavailable") return Unavailable(h)
	const target =
		body.email === null ? "your email" : Typography(h, { weight: "medium" }).children(body.email)
	const isActive = channel.status === "active"
	return [
		Panel(h, "space-y-3").children(
			isActive
				? Typography(h, { size: "sm", as: "p" }).children(
						"Your team's channel is ",
						Typography(h, { mono: true }).children("#", channel.channel_name ?? ""),
						". We will send a Slack Connect invite to ",
						target,
						" so you can join it.",
					)
				: Typography(h, { size: "sm", as: "p" }).children(
						"We will create the channel and send a Slack Connect invite to ",
						target,
						". Accept it in Slack and the channel shows up in your workspace. Teammates can join the same way from here.",
					),
			body.inviteError !== null &&
				ErrorState(h, {
					failure: body.inviteError,
					title: "Couldn't send the invite",
					variant: "inline",
					className: "py-0",
				}),
		),
		DialogFooter(h, "dialog").children(
			isActive &&
				channel.slack_url !== null &&
				channel.slack_url !== "" &&
				OpenInSlack(h, channel.slack_url),
			Button(h, { isLoading: body.isInviting }, [isActive ? "Send me an invite" : "Create channel"]).on(
				"click",
				messages.invite,
			),
		),
	]
}

const Body = <M>(h: Html.H<M>, body: SupportChannelBody, messages: SupportChannelMessages<M>) => {
	if (body.invited !== null) return InvitedBody(h, body.invited)
	switch (body.channel._tag) {
		case "Loading":
			return LoadingBody(h)
		case "Failed":
			return [
				Panel(h).children(
					ErrorState(h, {
						failure: body.channel.failure,
						onRetry: messages.retry,
						variant: "inline",
					}),
				),
			]
		case "Loaded":
			return ChannelBody(h, body, body.channel.channel, messages)
	}
}

/** The popup inside the dialog's portal, or `null` once it closed and settled. */
export const SupportChannelContent = <M>(
	h: Html.H<M>,
	dialog: DialogParts,
	body: SupportChannelBody,
	messages: SupportChannelMessages<M>,
) =>
	DialogPortal(h, dialog, { hasDescription: true })?.children(
		DialogHeader(h, "dialog").children(
			DialogTitle(h, "dialog", ID, hstackClass({ gap: "2" })).children(
				Icon(h, "SlackIcon", { size: 18 }),
				"Shared Slack channel",
			),
			DialogDescription(h, "dialog", ID).children(
				"A private channel between your team and the people who build Maple, in your own Slack workspace.",
			),
		),
		...(dialog.isMounted ? Body(h, body, messages) : []),
	) ?? null
