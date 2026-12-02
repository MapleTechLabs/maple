// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The chat card's writes, as `page/integrations/chat`'s Commands: the install and the account link
 * leave for the platform's consent screen; every write re-reads the connector list.
 */
import { Command } from "@effect/ui"
import { ChatConnectorId, ChatWorkspaceId } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { ChatFeatureFlag } from "../../../../page/integrations/chat"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { ChatConnectors } from "../../../queries/integrations"

/** Full-page redirect to the platform's consent screen. */
const redirect = (url: string) => Effect.sync(() => window.location.assign(url))

const rereads = () => [ChatConnectors]

/** `chatIntegration.install`; on success the browser leaves for the platform. */
export class InstallChat extends Command.Service<InstallChat>()("integrations/InstallChat", {
	args: { connector: ChatConnectorId },
	error: LoadFailure,
	invalidates: rereads,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ connector }) =>
				client.chatIntegration.install({ params: { connector } }).pipe(
					Effect.flatMap((response) => redirect(response.url)),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** Starts the viewer's own account link; on success the browser leaves for the platform. */
export class LinkChatIdentity extends Command.Service<LinkChatIdentity>()("integrations/LinkChatIdentity", {
	args: { connector: ChatConnectorId },
	error: LoadFailure,
	invalidates: rereads,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ connector }) =>
				client.chatIntegration.startChatIdentityLink({ params: { connector } }).pipe(
					Effect.flatMap((response) => redirect(response.url)),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

export class UnlinkChatIdentity extends Command.Service<UnlinkChatIdentity>()(
	"integrations/UnlinkChatIdentity",
	{ args: { connector: ChatConnectorId }, error: LoadFailure, invalidates: rereads },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ connector }) =>
				client.chatIntegration
					.deleteChatIdentity({ params: { connector } })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Unlinks one workspace from the org. */
export class DisconnectChatWorkspace extends Command.Service<DisconnectChatWorkspace>()(
	"integrations/DisconnectChatWorkspace",
	{ args: { id: ChatWorkspaceId }, error: LoadFailure, invalidates: rereads },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id }) =>
				client.chatIntegration
					.deleteWorkspace({ params: { id } })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

const CHAT_FEATURE_KEYS = {
	alertsEnabled: "alerts_enabled",
	directMessagesEnabled: "direct_messages_enabled",
	assistantEnabled: "assistant_enabled",
} as const

/** `updateWorkspace` with only the toggled switch, so a stale tab never rewrites the others. */
export class SaveChatFeatures extends Command.Service<SaveChatFeatures>()("integrations/SaveChatFeatures", {
	args: { id: ChatWorkspaceId, flag: ChatFeatureFlag, enabled: Schema.Boolean },
	error: LoadFailure,
	invalidates: rereads,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ id, flag, enabled }) =>
				client.chatIntegration
					.updateWorkspace({ params: { id }, payload: { [CHAT_FEATURE_KEYS[flag]]: enabled } })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Every layer the chat card's writes need. */
export const chatCardLayers = [
	InstallChat.layer,
	LinkChatIdentity.layer,
	UnlinkChatIdentity.layer,
	DisconnectChatWorkspace.layer,
	SaveChatFeatures.layer,
] as const
