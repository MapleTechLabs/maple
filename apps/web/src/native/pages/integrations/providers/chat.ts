// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A chat connector's card on `/integrations?integration=chat-<connector>`, as
 * `page/integrations/view-chat-card` and `update-chat`: the install, then each linked workspace
 * with its switches, the viewer's own account link, and each workspace's own disconnect through
 * the page's dialog (the card runs the removal; the page only opens and closes it).
 */
import { Command } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { V2ChatConnectorList } from "@maple/domain/http/v2"
import type { ChatWorkspaceId } from "@maple/primitives"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { chatManifestOf } from "../../../../page/integrations/catalog"
import {
	type ChatCardModel,
	ChatCardModel as ChatCardModelSchema,
	connectorStatusOf,
	initChatCard,
	savedChatFeatures,
} from "../../../../page/integrations/chat"
import { disconnectSpec } from "../../../../page/integrations/disconnect"
import {
	completedSwitches,
	initFeatureSwitches,
	toggledSwitches,
} from "../../../../page/integrations/feature-switches"
import { ChatConnectors } from "../../../queries/integrations"
import { TrackIntegration } from "../detail/detail-commands"
import { type ProviderCardEvent, ProviderCardEvents, ProviderCardProps } from "../detail/provider-card"
import { keyedOf } from "../statuses"
import {
	DisconnectChatWorkspace,
	InstallChat,
	LinkChatIdentity,
	SaveChatFeatures,
	UnlinkChatIdentity,
} from "./chat-commands"
import { ChatCardMessage, connectorOfProps } from "./chat-messages"
import { chatCardView } from "./chat-view"

export { ChatCardMessage }

const Msg = ChatCardMessage

export const ChatCardDef = Html.component({
	name: "ChatCard",
	props: ProviderCardProps,
	model: ChatCardModelSchema,
	message: ChatCardMessage,
	events: ProviderCardEvents,
	queries: {
		status: { query: ChatConnectors, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type Impl = Parameters<typeof ChatCardDef.make>[0]

const platformOf = (props: ProviderCardProps) => {
	const connector = connectorOfProps(props)
	return connector === null ? "" : (chatManifestOf(connector)?.name ?? "")
}

const workspaceOf = (status: Keyed<V2ChatConnectorList, LoadFailure>, id: ChatWorkspaceId) =>
	Option.getOrNull(
		Option.flatMap(AsyncData.getData(status.data), (response) =>
			Arr.findFirst(
				Arr.flatMap(response.data, (entry) => entry.workspaces),
				(candidate) => candidate.id === id,
			),
		),
	)

const toast = (type: "success" | "error", title: string, description = "") =>
	ProviderCardEvents.RequestedToast({ type, title, description })

/** The removal of the asked workspace is in flight: the dialog ignores Escape and Cancel meanwhile. */
export const isDisconnecting = (model: ChatCardModel): boolean =>
	model.busy !== null && model.busy === model.confirmId

const update: Impl["update"] = {
	ClickedInstall: ($) => {
		const connector = connectorOfProps($.props)
		if (connector === null || $.model.busy !== null) return $
		return $.evolve({ busy: "install" }).run(
			InstallChat.make({ connector }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedInstall({ failure: null }),
					onFailure: (failure) => Msg.CompletedInstall({ failure }),
				}),
			),
		)
	},
	// Success keeps the card busy: the browser is already leaving for the platform.
	CompletedInstall: ($, { failure }) =>
		failure === null
			? $
			: $.evolve({ busy: null }).emit(
					toast("error", `Couldn't start the ${platformOf($.props)} install`, failure.message),
				),
	ClickedIdentity: ($) => {
		const connector = connectorOfProps($.props)
		if (connector === null || $.model.identityBusy) return $
		const status = connectorStatusOf(keyedOf($.queries.status), connector)
		const kind = status?.identity === undefined ? "link" : "unlink"
		const settle = {
			onSuccess: () => Msg.CompletedIdentity({ kind, failure: null }),
			onFailure: (failure: LoadFailure) => Msg.CompletedIdentity({ kind, failure }),
		}
		return $.evolve({ identityBusy: true }).run(
			kind === "link"
				? LinkChatIdentity.make({ connector }).pipe(Command.match(settle))
				: UnlinkChatIdentity.make({ connector }).pipe(Command.match(settle)),
		)
	},
	CompletedIdentity: ($, { kind, failure }) => {
		if (kind === "link" && failure === null) return $
		const done = $.evolve({ identityBusy: false })
		if (failure !== null)
			return done.emit(
				toast(
					"error",
					kind === "link" ? "Couldn't start the account link" : "Couldn't unlink the account",
					failure.message,
				),
			)
		return done.emit(toast("success", "Account unlinked"))
	},
	ClickedDisconnect: ($, { workspaceId }) =>
		$.evolve({ confirmId: workspaceId }).emit(ProviderCardEvents.ClickedDisconnect()),
	ClosedDisconnect: ($) => (isDisconnecting($.model) ? $ : $.emit(ProviderCardEvents.ClosedDisconnect())),
	// The dialog stays open, pending, until the workspace is gone.
	ConfirmedDisconnect: ($) => {
		const id = $.model.confirmId
		if (id === null || $.model.busy !== null) return $
		return $.evolve({ busy: id }).run(
			DisconnectChatWorkspace.make({ id }).pipe(
				Command.match({
					onSuccess: () => Msg.CompletedDisconnect({ failure: null }),
					onFailure: (failure) => Msg.CompletedDisconnect({ failure }),
				}),
			),
		)
	},
	CompletedDisconnect: ($, { failure }) => {
		const spec = disconnectSpec("chat")
		const connector = connectorOfProps($.props)
		const done = $.evolve({ busy: null, confirmId: null }).emit(ProviderCardEvents.ClosedDisconnect())
		if (failure !== null) return done.emit(toast("error", spec.error, failure.message))
		const shown = done.emit(toast("success", spec.success))
		return connector === null
			? shown
			: shown.run(TrackIntegration.make({ event: "integration_disconnected", provider: connector }))
	},
	// A workspace's switch flips on screen at once and saves; a second toggle waits for the first save.
	ToggledFeature: ($, { workspaceId, flag }) => {
		const workspace = workspaceOf(keyedOf($.queries.status), workspaceId)
		if (workspace === null || $.model.features.isSaving) return $
		// Another workspace's draft or error does not carry over to this one.
		const state = $.model.featuresWorkspaceId === workspaceId ? $.model.features : initFeatureSwitches
		const step = toggledSwitches(state, savedChatFeatures(workspace), (switches) => ({
			...switches,
			[flag]: !switches[flag],
		}))
		const next = $.evolve({ features: step.state, featuresWorkspaceId: workspaceId })
		return step.save === null
			? next
			: next.run(
					SaveChatFeatures.make({ id: workspaceId, flag, enabled: step.save[flag] }).pipe(
						Command.match({
							onSuccess: () => Msg.CompletedFeatures({ failure: null }),
							onFailure: (failure) => Msg.CompletedFeatures({ failure }),
						}),
						Command.afterRefetch("10 seconds"),
					),
				)
	},
	// The re-read already landed: a success drops the draft, a failure puts the switch back too.
	CompletedFeatures: ($, { failure }) =>
		$.evolve({
			features: (features) => ({
				...completedSwitches(features, failure?.message ?? null),
				draft: null,
			}),
		}),
	ClickedRetry: ($) => $.emit(ProviderCardEvents.ClickedRetryStatus({ name: "chat" })),
}

export const chatCardImpl: Impl = {
	init: ($) => $.set(initChatCard()),
	update,
	view: (h, model) => chatCardView(h, h.props, model, keyedOf(h.queries.status)),
}

export const ChatCard = ChatCardDef.make(chatCardImpl)

export const mountChatCard = <M>(
	h: Html.H<M>,
	props: ProviderCardProps,
	onEvent: (event: ProviderCardEvent) => M | undefined,
) => ChatCard(h, { key: `chat-card-${props.integration}`, props, onEmit: onEvent })
