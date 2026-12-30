/** The destination dialog's reads: chat connectors and channels, and the org's Linear connection and teams. */
import { V2ChatConnector, V2ChatDestination } from "@maple/domain/http/v2"
import { ChatWorkspaceId } from "@maple/primitives"
import { Command, Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import { listChatConnectors } from "../../pages/alerts/model/shared/commands"
import { ListOrgMembers } from "../../queries/oncall"
import { MapleApiV2Client, MapleInternalApiClient } from "../../platform/api-clients"

/** Every read of the chat connectors; a connect attempt re-reads it. */
export const ChatConnectorsTag = Query.Tag("chatConnectors")
/** Every read of a workspace's channels; Refresh re-reads it. */
export const ChatChannelsTag = Query.Tag("chatChannels")
/** The Linear connection and its teams; Check again and a finished connect re-read both. */
export const LinearTag = Query.Tag("linearConnection")

/** The chat connectors and their linked workspaces, Slack first; a failed read lists none. */
export class ListChatConnectors extends Query.Service<ListChatConnectors>()("maple/ListChatConnectors", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2ChatConnector),
	staleTime: "30 seconds",
	tags: [ChatConnectorsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) => () => listChatConnectors.pipe(Effect.provideService(MapleApiV2Client, client)),
		),
	)
}

/** One linked workspace's channels the Maple bot can post to. */
export class ListChatChannels extends Query.Service<ListChatChannels>()("maple/ListChatChannels", {
	args: { orgId: Schema.String, workspaceId: ChatWorkspaceId },
	success: Schema.Array(V2ChatDestination),
	error: LoadFailure,
	staleTime: "5 minutes",
	tags: [ChatChannelsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ workspaceId }) =>
					client.chatIntegration.destinations({ params: { id: workspaceId } }).pipe(
						Effect.mapBoth({
							onSuccess: (response) => response.destinations,
							onFailure: toLoadFailure,
						}),
					),
		),
	)
}

export const LinearStatus = Schema.Struct({
	connected: Schema.Boolean,
	revoked: Schema.Boolean,
	workspaceName: Schema.NullOr(Schema.String),
})
export type LinearStatus = typeof LinearStatus.Type
export const LinearTeam = Schema.Struct({ id: Schema.String, key: Schema.String, name: Schema.String })
export type LinearTeam = typeof LinearTeam.Type

/** Teams are listed only from a live connection: a revoked grant has nothing to list. */
export const isUsable = (status: LinearStatus): boolean => status.connected && !status.revoked

/** The org's Linear connection; read on every mount, since it may have been connected since. */
export class ReadLinearStatus extends Query.Service<ReadLinearStatus>()("maple/ReadLinearStatus", {
	args: { orgId: Schema.String },
	success: LinearStatus,
	error: LoadFailure,
	staleTime: "0 seconds",
	tags: [LinearTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) => () =>
				client.integrations.linearStatus().pipe(
					Effect.mapBoth({
						onSuccess: (status) => ({
							connected: status.connected,
							revoked: status.revoked,
							workspaceName: status.workspaceName,
						}),
						onFailure: toLoadFailure,
					}),
				),
		),
	)
}

/** The connected Linear workspace's teams. */
export class ListLinearTeams extends Query.Service<ListLinearTeams>()("maple/ListLinearTeams", {
	args: { orgId: Schema.String },
	success: Schema.Array(LinearTeam),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [LinearTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) => () =>
				client.integrations.linearTeams().pipe(
					Effect.mapBoth({
						onSuccess: (response) =>
							Arr.map(response.teams, (team) => ({
								id: team.id,
								key: team.key,
								name: team.name,
							})),
						onFailure: toLoadFailure,
					}),
				),
		),
	)
}

/** Reads the chat connectors again: a connect attempt looks for the workspace it linked. */
export class RefreshChatConnectors extends Command.Service<RefreshChatConnectors>()(
	"destinationDialog/RefreshChatConnectors",
	{ invalidates: () => [ChatConnectorsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RefreshChatChannels extends Command.Service<RefreshChatChannels>()(
	"destinationDialog/RefreshChatChannels",
	{ invalidates: () => [ChatChannelsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the Linear connection and its teams again. */
export class RefreshLinear extends Command.Service<RefreshLinear>()("destinationDialog/RefreshLinear", {
	invalidates: () => [LinearTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the org's members again after a failure. */
export class RefreshOrgMembers extends Command.Service<RefreshOrgMembers>()(
	"destinationDialog/RefreshOrgMembers",
	{ invalidates: () => [ListOrgMembers] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const destinationDataLayers = [
	ListChatConnectors.layer,
	ListChatChannels.layer,
	ListOrgMembers.layer,
	ReadLinearStatus.layer,
	ListLinearTeams.layer,
	RefreshChatConnectors.layer,
	RefreshChatChannels.layer,
	RefreshLinear.layer,
	RefreshOrgMembers.layer,
] as const
