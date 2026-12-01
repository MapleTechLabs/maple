// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The MCP hub's reads: the resolved window, the server list, a server's overview, one tool, a
 * server's sessions and one session. Each goes through `ReadCache` under the key the Foldkit hub
 * built (field order included), so a hovered link warms it.
 */
import { Query } from "@effect/ui"
import { MCP_CLIENT_KINDS } from "@maple/domain/mcp-clients"
import {
	McpOverviewResponse,
	McpServersResponse,
	McpSessionResponse,
	McpSessionsResponse,
	McpToolResponse,
} from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getMcpOverview,
	getMcpServers,
	getMcpSession,
	getMcpSessions,
	getMcpTool,
} from "@maple/web-data/warehouse/mcp"
import { Clock, Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** Every MCP read; Try again and Reload invalidate it. */
export const McpTag = Query.Tag("mcp")

export const McpWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type McpWindow = typeof McpWindow.Type

/** The window the URL's range names; the first read snaps to the minute, a Reload reads up to now. */
export class ResolveMcpWindow extends Query.Service<ResolveMcpWindow>()("maple/ResolveMcpWindow", {
	args: {
		startTime: Schema.optional(Schema.String),
		endTime: Schema.optional(Schema.String),
		preset: Schema.String,
		timeZone: Schema.String,
		refreshVersion: Schema.Number,
	},
	success: McpWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

/** The request's inputs, as the request key spells them: everything but the org. */
const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

const windowFields = {
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	bucketSeconds: Schema.Number,
}
const selectionFields = {
	client: Schema.optional(Schema.String),
	kind: Schema.optional(Schema.Literals(MCP_CLIENT_KINDS)),
}

const read =
	<Args extends { readonly orgId: string }>() =>
	<S extends Schema.Top, E, R>(
		operation: string,
		schema: S,
		load: (data: Omit<Args, "orgId">) => Effect.Effect<S["Type"], E, R>,
	) =>
		cachedRead({
			operation,
			idleTtlMs: IdleTtl.mcp,
			schema,
			orgId: (args: Args) => args.orgId,
			input: (args: Args) => dataOf(args),
			load: (args: Args) => load(dataOf(args)),
		})

export const ServersArgs = Schema.Struct(windowFields)
export type ServersArgs = typeof ServersArgs.Type
export const ServersData = Schema.Struct(McpServersResponse.fields)
export type ServersData = typeof ServersData.Type

export const mcpServersRead = read<ServersArgs>()("getMcpServers", ServersData, (data) =>
	warehouseRead(Effect.map(getMcpServers({ data }), (response) => ({ servers: response.servers }))),
)

/** `/mcp-servers`: every service that answers MCP requests. */
export class GetMcpServers extends Query.Service<GetMcpServers>()("maple/GetMcpServers", {
	args: ServersArgs,
	success: ServersData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [McpTag],
}) {
	static readonly layer = this.toLayer(mcpServersRead.fetcher)
}

export const OverviewArgs = Schema.Struct({
	...windowFields,
	...selectionFields,
	service: Schema.String,
	search: Schema.optional(Schema.String),
	failingOnly: Schema.Boolean,
})
export type OverviewArgs = typeof OverviewArgs.Type
export const OverviewData = Schema.Struct(McpOverviewResponse.fields)
export type OverviewData = typeof OverviewData.Type

export const mcpOverviewRead = read<OverviewArgs>()("getMcpOverview", OverviewData, (data) =>
	warehouseRead(Effect.map(getMcpOverview({ data }), (response) => ({ ...response }))),
)

/** A server's tools page. */
export class GetMcpOverview extends Query.Service<GetMcpOverview>()("maple/GetMcpOverview", {
	args: OverviewArgs,
	success: OverviewData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [McpTag],
}) {
	static readonly layer = this.toLayer(mcpOverviewRead.fetcher)
}

export const ToolArgs = Schema.Struct({
	...windowFields,
	...selectionFields,
	service: Schema.String,
	tool: Schema.String,
	failingOnly: Schema.Boolean,
})
export type ToolArgs = typeof ToolArgs.Type
export const ToolData = Schema.Struct(McpToolResponse.fields)
export type ToolData = typeof ToolData.Type

export const mcpToolRead = read<ToolArgs>()("getMcpTool", ToolData, (data) =>
	warehouseRead(Effect.map(getMcpTool({ data }), (response) => ({ ...response }))),
)

/** One tool's page on a server. */
export class GetMcpTool extends Query.Service<GetMcpTool>()("maple/GetMcpTool", {
	args: ToolArgs,
	success: ToolData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [McpTag],
}) {
	static readonly layer = this.toLayer(mcpToolRead.fetcher)
}

export const SessionsArgs = OverviewArgs
export type SessionsArgs = OverviewArgs
export const SessionsData = Schema.Struct(McpSessionsResponse.fields)
export type SessionsData = typeof SessionsData.Type

export const mcpSessionsRead = read<SessionsArgs>()("getMcpSessions", SessionsData, (data) =>
	warehouseRead(Effect.map(getMcpSessions({ data }), (response) => ({ ...response }))),
)

/** A server's sessions. */
export class GetMcpSessions extends Query.Service<GetMcpSessions>()("maple/GetMcpSessions", {
	args: SessionsArgs,
	success: SessionsData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [McpTag],
}) {
	static readonly layer = this.toLayer(mcpSessionsRead.fetcher)
}

export const SessionArgs = Schema.Struct({
	...windowFields,
	service: Schema.String,
	sessionId: Schema.String,
})
export type SessionArgs = typeof SessionArgs.Type
export const SessionData = Schema.Struct(McpSessionResponse.fields)
export type SessionData = typeof SessionData.Type

export const mcpSessionRead = read<SessionArgs>()("getMcpSession", SessionData, (data) =>
	warehouseRead(Effect.map(getMcpSession({ data }), (response) => ({ ...response }))),
)

/** One session's requests. */
export class GetMcpSession extends Query.Service<GetMcpSession>()("maple/GetMcpSession", {
	args: SessionArgs,
	success: SessionData,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [McpTag],
}) {
	static readonly layer = this.toLayer(mcpSessionRead.fetcher)
}
