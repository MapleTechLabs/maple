// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { V2SupportChannel } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Dialog } from "@maple/views/kit/Dialog"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { trackProduct } from "../../data/analytics"
import { MapleApiV2Client } from "../../platform/api-clients"
import {
	ChannelState,
	SUPPORT_CHANNEL_ID,
	SupportChannelContent,
	type SupportChannelBody,
} from "./support-channel-view"

// The support channel dialog (Effect UI), as `shell/support-channel`: the shared Slack channel with the
// Maple team, read while the dialog is open; one button creates it or invites you. The parent holds
// `open` and hears `Closed`.

export const SupportChannelTag = Query.Tag("supportChannel")

/** The org's channel. */
export class ReadSupportChannel extends Query.Service<ReadSupportChannel>()("shell/ReadSupportChannel", {
	args: { orgId: Schema.String },
	success: V2SupportChannel,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SupportChannelTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () => Effect.mapError(client.supportChannel.retrieve(), toLoadFailure)
		}),
	)
}

export const SupportChannelMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedInvite: {},
	RequestedClose: {},
	SucceededInvite: { channel: V2SupportChannel },
	FailedInvite: { failure: LoadFailure },
})
export type SupportChannelMessage = typeof SupportChannelMessage.Type

/** Try again: the channel is read again. */
export class RetrySupportChannel extends Command.Service<RetrySupportChannel>()("shell/RetrySupportChannel", {
	invalidates: () => [SupportChannelTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Creates the channel if needed and sends the user a Slack Connect invite; the read is refreshed behind it. */
export class InviteToSupportChannel extends Command.Service<InviteToSupportChannel>()(
	"shell/InviteToSupportChannel",
	{ success: SupportChannelMessage, invalidates: () => [SupportChannelTag] },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () =>
				client.supportChannel.invite().pipe(
					// `support_channel_invite_sent` once the invite went out.
					Effect.tap(() => trackProduct("support_channel_invite_sent")),
					Effect.match({
						onSuccess: (channel) => SupportChannelMessage.SucceededInvite({ channel }),
						onFailure: (error) =>
							SupportChannelMessage.FailedInvite({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

export const SupportChannelEvents = UiSchema.TaggedEnum({ Closed: {} })

const SupportChannelDef = Html.component({
	name: "SupportChannelDialog",
	props: Schema.Struct({
		orgId: Schema.String,
		open: Schema.Boolean,
		email: Schema.NullOr(Schema.String),
	}),
	model: Schema.Struct({
		invited: Schema.NullOr(V2SupportChannel),
		isInviting: Schema.Boolean,
		inviteError: Schema.NullOr(LoadFailure),
	}),
	message: SupportChannelMessage,
	events: SupportChannelEvents,
	queries: {
		// Read while open; the cache keeps the answer for the next open.
		channel: {
			query: ReadSupportChannel,
			args: ({ props }) => (props.open ? { orgId: props.orgId } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof SupportChannelDef.view>[0]>[0]["queries"]

const channelStateOf = (channel: Queries["channel"]): ChannelState =>
	AsyncResult.isSuccess(channel)
		? ChannelState.Loaded({ channel: channel.value })
		: AsyncResult.isFailure(channel)
			? ChannelState.Failed({
					failure: AsyncResult.matchWithError(channel, {
						onInitial: () => toLoadFailure(null),
						onError: (failure) => failure,
						onDefect: toLoadFailure,
						onSuccess: () => toLoadFailure(null),
					}),
				})
			: ChannelState.Loading()

export const SupportChannelDialogNoDeps = SupportChannelDef.make({
	init: () => ({ invited: null, isInviting: false, inviteError: null }),
	update: {
		ClickedRetry: ($) => $.run(RetrySupportChannel.make({})),
		ClickedInvite: ($) =>
			$.model.isInviting
				? $.model
				: $.evolve({ isInviting: true, inviteError: null }).run(InviteToSupportChannel.make({})),
		SucceededInvite: ($, { channel }) => $.evolve({ isInviting: false, invited: channel }),
		FailedInvite: ($, { failure }) => $.evolve({ isInviting: false, inviteError: failure }),
		// Closing forgets the invite outcome, so the next open shows the channel again.
		RequestedClose: ($) =>
			$.evolve({ invited: null, inviteError: null }).emit(SupportChannelEvents.Closed()),
	},
	view: (h, model) => {
		const body: SupportChannelBody = {
			channel: channelStateOf(h.queries.channel),
			invited: model.invited,
			isInviting: model.isInviting,
			inviteError: model.inviteError,
			email: h.props.email,
		}
		return Dialog(h, {
			key: SUPPORT_CHANNEL_ID,
			props: { id: SUPPORT_CHANNEL_ID, kind: "dialog", open: h.props.open, hasTrigger: false },
			onEmit: (event) =>
				event._tag === "RequestedClose" ? SupportChannelMessage.RequestedClose() : undefined,
			view: (dialog) =>
				SupportChannelContent(h, dialog, body, {
					retry: SupportChannelMessage.ClickedRetry(),
					invite: SupportChannelMessage.ClickedInvite(),
				}) ?? h.text(""),
		})
	},
})

export const SupportChannelDialog = SupportChannelDialogNoDeps.pipe(
	Component.provide([ReadSupportChannel.layer, RetrySupportChannel.layer, InviteToSupportChannel.layer]),
)
