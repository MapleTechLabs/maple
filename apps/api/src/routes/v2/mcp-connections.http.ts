import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import { MapleApiV2, isoTimestamp, paginateArray } from "@maple/domain/http/v2"
import type { V2McpConnection } from "@maple/domain/http/v2"
import { Effect, Array as Arr } from "effect"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import * as Policy from "@maple/domain/policy"
import { McpConnectionsService, type McpConnection } from "@maple/backend/services/auth/McpConnectionsService"
import { requirePerson } from "./require-person"

const toV2McpConnection = (connection: McpConnection): V2McpConnection => ({
	id: connection.id,
	object: "mcp_connection",
	client_name: connection.clientName,
	user_id: connection.userId,
	user_email: connection.userEmail,
	scopes: connection.scopes,
	connected_at: isoTimestamp(connection.connectedAt),
	last_refreshed_at: isoTimestamp(connection.lastRefreshedAt),
	expires_at: isoTimestamp(connection.expiresAt),
})

/** Admins manage every member's connections; anyone else only the ones they approved. */
const currentViewer = Effect.gen(function* () {
	const tenant = yield* CurrentTenant.Context
	const seesAll = Policy.can(tenant.permissions, "mcp_connections:view_all")
	// Without view_all the handler falls back to tenant.userId (personal OAuth connections),
	// which under an API key belongs to the key creator rather than the caller.
	if (!seesAll) yield* requirePerson
	return {
		orgId: tenant.orgId,
		viewer: {
			userId: tenant.userId,
			seesAll,
		},
	}
})

export const HttpV2McpConnectionsLive = HttpApiBuilder.group(MapleApiV2, "mcpConnections", (handlers) =>
	Effect.gen(function* () {
		const connections = yield* McpConnectionsService

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const { orgId, viewer } = yield* currentViewer
					const live = yield* connections.list(orgId, viewer)
					const page = yield* paginateArray(Arr.map(live, toV2McpConnection), query)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("revoke", ({ params }) =>
				Effect.gen(function* () {
					const { orgId, viewer } = yield* currentViewer
					const revoked = yield* connections.revoke(orgId, params.id, viewer)
					yield* recordHttpAudit("mcp_connection.revoked", {
						resourceId: revoked.id,
						affectedUserId: revoked.userId,
						metadata: { client_name: revoked.clientName },
					})
					return toV2McpConnection(revoked)
				}),
			)
	}),
)
