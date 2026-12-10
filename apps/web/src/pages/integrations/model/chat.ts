import type { V2ChatConnectorList, V2ChatWorkspace } from "@maple/domain/http/v2"
import { ChatConnectorId, ChatWorkspaceId } from "@maple/primitives"
import { Effect, Option, Schema, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type * as Keyed from "@maple/views/data/keyed"
import { LoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { FeatureSwitchesModel, initFeatureSwitches } from "./feature-switches"

/** The `INTEGRATION_FEATURES.chat` switches of one workspace, as its card edits them. */
export const ChatFeatureSwitches = Schema.Struct({
	alertsEnabled: Schema.Boolean,
	directMessagesEnabled: Schema.Boolean,
	assistantEnabled: Schema.Boolean,
})

export type ChatFeatureSwitches = typeof ChatFeatureSwitches.Type

export const ChatFeatureFlag = Schema.Literals(["alertsEnabled", "directMessagesEnabled", "assistantEnabled"])

/** The workspace's switches as saved. */
export const savedChatFeatures = (workspace: V2ChatWorkspace): ChatFeatureSwitches => ({
	alertsEnabled: workspace.alerts_enabled,
	directMessagesEnabled: workspace.direct_messages_enabled,
	assistantEnabled: workspace.assistant_enabled,
})

/** The hub's status read for every chat connector at once. */
export const CHAT_STATUS_READ = {
	name: "LoadIntegrationsChatConnectors",
	read: (_refresh: boolean) =>
		Effect.flatMap(MapleApiV2Client, (client) => client.chatIntegration.connectors()),
}

/** The connector's entry in the list, if it answered. */
export const connectorStatusOf = (
	status: Keyed.Keyed<V2ChatConnectorList, LoadFailure>,
	connector: ChatConnectorId | null,
) =>
	Option.getOrNull(
		Option.map(AsyncData.getData(status.data), (response) =>
			Option.getOrNull(Arr.findFirst(response.data, (entry) => entry.id === connector)),
		),
	)

export const ChatCardModel = Schema.Struct({
	/** One write at a time across the card: `"install"`, `"identity"` or a workspace id. */
	busy: Schema.NullOr(Schema.String),
	confirmId: Schema.NullOr(ChatWorkspaceId),
	/** The account link or unlink in flight (its own action, apart from `busy`). */
	identityBusy: Schema.Boolean,
	/** The switches of `featuresWorkspaceId`, the one workspace a toggle is saving or failed on. */
	features: FeatureSwitchesModel(ChatFeatureSwitches),
	featuresWorkspaceId: Schema.NullOr(ChatWorkspaceId),
})

export type ChatCardModel = typeof ChatCardModel.Type

export const initChatCard = (): ChatCardModel => ({
	busy: null,
	confirmId: null,
	identityBusy: false,
	features: initFeatureSwitches,
	featuresWorkspaceId: null,
})
