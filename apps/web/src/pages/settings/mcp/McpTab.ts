/**
 * The MCP tab: connect a client, the connected OAuth clients and the tool catalog. Shared by
 * `/settings/mcp` and `/mcp`.
 */
import { McpConnectionPublicId, V2McpConnection } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { toast } from "../../../app-requests"
import { ListMcpConnections, ListMcpTools, McpConnectionsTag } from "../../../queries/mcp-settings"
import { CreateApiKey } from "../keys/create-key"
import { mcpTabView } from "./view"

export const McpTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The clock, read once on entry: 0 until then. */
	nowMs: Schema.Number,
	timeZone: Schema.String,
})
export type McpTabProps = typeof McpTabProps.Type

export const McpTabModel = Schema.Struct({
	client: Schema.String,
	/** The MCP key the dialog created, spliced into the snippets. */
	createdSecret: Schema.NullOr(Schema.String),
	isCreateKeyOpen: Schema.Boolean,
	revoking: Schema.NullOr(V2McpConnection),
	isRevokeOpen: Schema.Boolean,
	isRevoking: Schema.Boolean,
	toolSearch: Schema.String,
	/** Groups whose open state differs from the default (the first three open). */
	flippedGroups: Schema.Array(Schema.String),
	expandedGroups: Schema.Array(Schema.String),
})
export type McpTabModel = typeof McpTabModel.Type

export const MCP_TAB_ENTRY: McpTabModel = {
	client: "claude-code",
	createdSecret: null,
	isCreateKeyOpen: false,
	revoking: null,
	isRevokeOpen: false,
	isRevoking: false,
	toolSearch: "",
	flippedGroups: [],
	expandedGroups: [],
}

export const McpTabMessage = UiSchema.TaggedEnum({
	SelectedClient: { value: Schema.String },
	ClickedCreateMcpKey: {},
	ClosedCreateKey: {},
	CreatedKey: { secret: Schema.String },
	FailedCreateKey: { title: Schema.String, description: Schema.String },
	ClickedRevoke: { connectionId: McpConnectionPublicId },
	ClosedRevoke: {},
	ClickedConfirmRevoke: {},
	SucceededRevoke: {},
	FailedRevoke: { failure: LoadFailure },
	ChangedToolSearch: { value: Schema.String },
	ClickedClearToolSearch: {},
	ToggledToolGroup: { groupId: Schema.String },
	ClickedShowAllTools: { groupId: Schema.String },
	ClickedRetryConnections: {},
	ClickedRetryTools: {},
})
export type McpTabMessage = typeof McpTabMessage.Type

/** Re-reads the connected MCP clients after a failure. */
export class RetryMcpConnections extends Command.Service<RetryMcpConnections>()("mcp/RetryConnections", {
	invalidates: () => [McpConnectionsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Re-reads the MCP tool catalog after a failure. */
export class RetryMcpTools extends Command.Service<RetryMcpTools>()("mcp/RetryTools", {
	invalidates: () => [ListMcpTools],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Signs a client out; the connection list reads again. */
export class RevokeMcpConnection extends Command.Service<RevokeMcpConnection>()("mcp/RevokeConnection", {
	args: { connectionId: McpConnectionPublicId },
	success: McpTabMessage,
	invalidates: () => [McpConnectionsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ connectionId }) =>
				client.mcpConnections.revoke({ params: { id: connectionId } }).pipe(
					Effect.match({
						onSuccess: () => McpTabMessage.SucceededRevoke(),
						onFailure: (error) => McpTabMessage.FailedRevoke({ failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

const toggled = (values: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
	values.includes(value) ? Arr.filter(values, (entry) => entry !== value) : [...values, value]

export const McpTabDef = Html.component({
	name: "McpTab",
	props: McpTabProps,
	model: McpTabModel,
	message: McpTabMessage,
	queries: {
		connections: { query: ListMcpConnections, args: ({ props }) => ({ orgId: props.orgId }) },
		tools: { query: ListMcpTools, args: ({ props }) => ({ orgId: props.orgId }) },
	},
})

type McpTabImpl = Parameters<typeof McpTabDef.make>[0]

const update: McpTabImpl["update"] = {
	SelectedClient: ($, { value }) => $.evolve({ client: value }),
	ClickedCreateMcpKey: ($) => $.evolve({ isCreateKeyOpen: true }),
	ClosedCreateKey: ($) => $.evolve({ isCreateKeyOpen: false }),
	CreatedKey: ($, { secret }) => $.evolve({ createdSecret: secret }),
	FailedCreateKey: ($, { title, description }) => $.run(toast("error", title, description)),
	ClickedRevoke: ($, { connectionId }) =>
		Option.match(
			AsyncResult.isSuccess($.queries.connections)
				? Arr.findFirst($.queries.connections.value, (row) => row.id === connectionId)
				: Option.none(),
			{
				onNone: () => $.model,
				onSome: (connection) => $.evolve({ revoking: connection, isRevokeOpen: true }),
			},
		),
	ClosedRevoke: ($) => ($.model.isRevoking ? $.model : $.evolve({ isRevokeOpen: false })),
	ClickedConfirmRevoke: ($) =>
		$.model.isRevoking || $.model.revoking === null
			? $.model
			: $.evolve({ isRevoking: true }).run(
					RevokeMcpConnection.make({ connectionId: $.model.revoking.id }),
				),
	SucceededRevoke: ($) =>
		$.evolve({ isRevoking: false, isRevokeOpen: false }).run(toast("success", "Client signed out")),
	FailedRevoke: ($, { failure }) =>
		$.evolve({ isRevoking: false }).run(toast("error", "Couldn't revoke the client", failure.message)),
	ChangedToolSearch: ($, { value }) => $.evolve({ toolSearch: value }),
	ClickedClearToolSearch: ($) => $.evolve({ toolSearch: "" }),
	ToggledToolGroup: ($, { groupId }) =>
		Str.trim($.model.toolSearch) !== ""
			? $.model
			: $.evolve({ flippedGroups: toggled($.model.flippedGroups, groupId) }),
	ClickedShowAllTools: ($, { groupId }) =>
		$.evolve({ expandedGroups: toggled($.model.expandedGroups, groupId) }),
	ClickedRetryConnections: ($) => $.run(RetryMcpConnections.make({})),
	ClickedRetryTools: ($) => $.run(RetryMcpTools.make({})),
}

const view: McpTabImpl["view"] = (h, model) => mcpTabView(h, model, h.props, h.queries)

export const McpTab = McpTabDef.make({ init: () => MCP_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededMcpTab = (seed: Partial<McpTabModel>) =>
	McpTabDef.make({ init: () => ({ ...MCP_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const mcpTabLayers = [
	ListMcpConnections.layer,
	ListMcpTools.layer,
	RetryMcpConnections.layer,
	RetryMcpTools.layer,
	RevokeMcpConnection.layer,
	CreateApiKey.layer,
] as const
