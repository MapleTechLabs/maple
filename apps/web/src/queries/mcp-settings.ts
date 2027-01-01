/** The MCP settings reads: the org's OAuth client connections and the MCP tool catalog. */
import { McpToolCatalogEntry } from "@maple/domain/http"
import { V2McpConnection } from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleAiClient, MapleApiV2Client } from "../platform/api-clients"
import { readAllPages } from "../platform/read-all-pages"

/** Every read of MCP connections; a revoke invalidates it. */
export const McpConnectionsTag = Query.Tag("mcpConnections")

/** Every connected OAuth client the viewer may see, page by page (every member's with `mcp_connections:view_all`). */
export class ListMcpConnections extends Query.Service<ListMcpConnections>()("maple/ListMcpConnections", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2McpConnection),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [McpConnectionsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () =>
				readAllPages((cursor) => client.mcpConnections.list({ query: { limit: 100, cursor } })).pipe(
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** What a connected client can do. */
export class ListMcpTools extends Query.Service<ListMcpTools>()("maple/ListMcpTools", {
	args: { orgId: Schema.String },
	success: Schema.Array(McpToolCatalogEntry),
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleAiClient
			return () =>
				client.mcpTools
					.list()
					.pipe(Effect.mapBoth({ onSuccess: (catalog) => catalog.tools, onFailure: toLoadFailure }))
		}),
	)
}
