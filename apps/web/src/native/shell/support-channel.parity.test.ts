// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The support channel dialog, held to what the Foldkit shell draws (`shell/support-channel-view`) for
// each state of its read and invite: `__parity__/support-channel-<state>.html`.
import { Html } from "@effect/ui/html"
import type { V2SupportChannel } from "@maple/domain/http/v2"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Dialog } from "@maple/views/kit/Dialog"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Layer, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../shell/support-channel"
import * as FoldkitView from "../../shell/support-channel-view"
import {
	ChannelState,
	SUPPORT_CHANNEL_ID,
	SupportChannelBody,
	SupportChannelContent,
} from "./support-channel-view"

const channel = (
	status: V2SupportChannel["status"],
	extra: Partial<V2SupportChannel> = {},
): V2SupportChannel => ({
	object: "support_channel",
	status,
	channel_name: status === "active" ? "maple-acme" : null,
	slack_url: status === "active" ? "https://slack.com/app_redirect?channel=C0123" : null,
	created_at: null,
	invited_email: null,
	...extra,
})

const FAILURE: LoadFailure = toLoadFailure(new Error("boom"))

interface State {
	readonly name: string
	readonly channel:
		| { readonly _tag: "Loading" }
		| { readonly _tag: "Failed" }
		| { readonly _tag: "Loaded"; readonly channel: V2SupportChannel }
	readonly invited: V2SupportChannel | null
	readonly isInviting: boolean
	readonly inviteError: LoadFailure | null
	readonly email: string | null
}

const base = { invited: null, isInviting: false, inviteError: null, email: "jane@acme.com" }
const loaded = (value: V2SupportChannel) => ({ _tag: "Loaded" as const, channel: value })

const STATES: ReadonlyArray<State> = [
	{ ...base, name: "loading", channel: { _tag: "Loading" } },
	{ ...base, name: "failed", channel: { _tag: "Failed" } },
	{ ...base, name: "unavailable", channel: loaded(channel("unavailable")) },
	{ ...base, name: "not-created", channel: loaded(channel("not_created")) },
	{ ...base, name: "not-created-no-email", channel: loaded(channel("not_created")), email: null },
	{ ...base, name: "active", channel: loaded(channel("active")) },
	{ ...base, name: "active-inviting", channel: loaded(channel("active")), isInviting: true },
	{ ...base, name: "active-invite-failed", channel: loaded(channel("active")), inviteError: FAILURE },
	{
		...base,
		name: "invited",
		channel: loaded(channel("active")),
		invited: channel("active", { invited_email: "jane@acme.com" }),
	},
]

const foldkitModel = (state: State): Foldkit.Model => ({
	// Settled open (`defaultOpen`): the native dialog draws no entry frame in a static render.
	dialog: FoldkitDialog.init(SUPPORT_CHANNEL_ID, "dialog", { isOpen: true }),
	channel:
		state.channel._tag === "Loading"
			? Foldkit.ChannelData.Loading()
			: state.channel._tag === "Failed"
				? Foldkit.ChannelData.Failure({ error: FAILURE })
				: Foldkit.ChannelData.Success({ data: state.channel.channel }),
	invited: state.invited,
	isInviting: state.isInviting,
	inviteError: state.inviteError,
})

const foldkit = (state: State) =>
	foldkitHtml<Foldkit.Message>((h) =>
		h.submodel({
			slotId: SUPPORT_CHANNEL_ID,
			model: foldkitModel(state),
			view: FoldkitView.view,
			viewInputs: { email: Option.fromNullishOr(state.email) },
			toParentMessage: (message) => message,
		}),
	)

const bodyOf = (state: State): SupportChannelBody => ({
	channel:
		state.channel._tag === "Loading"
			? ChannelState.Loading()
			: state.channel._tag === "Failed"
				? ChannelState.Failed({ failure: FAILURE })
				: ChannelState.Loaded({ channel: state.channel.channel }),
	invited: state.invited,
	isInviting: state.isInviting,
	inviteError: state.inviteError,
	email: state.email,
})

/** The dialog open on a given body: the content the component draws for that read and invite. */
const Probe = Html.component({
	name: "SupportChannelProbe",
	props: Schema.Struct({ body: SupportChannelBody }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Dialog(h, {
			key: SUPPORT_CHANNEL_ID,
			props: { id: SUPPORT_CHANNEL_ID, kind: "dialog", open: true, hasTrigger: false },
			view: (dialog) =>
				SupportChannelContent(h, dialog, h.props.body, { retry: "retry", invite: "invite" }) ??
				h.text(""),
		}),
})

describe("support channel parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state)).toMatchFileSnapshot(
				`__parity__/support-channel-${state.name}.html`,
			)
		})
		it(`${state.name}: the Effect UI dialog holds it`, async () => {
			await expect(
				await componentHtml(Probe, { body: bodyOf(state) }, Layer.empty),
			).toMatchFileSnapshot(`__parity__/support-channel-${state.name}.html`)
		})
	})
})
