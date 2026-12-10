import { Context } from "effect"
import { CurrentTenant, type TenantContext } from "@maple/domain/http"

/** The tenant every MCP tool call runs under, provided per call by the executor. */
export class CurrentMcpTenant extends Context.Service<CurrentMcpTenant, TenantContext>()(
	"@maple/ai/mcp/CurrentMcpTenant",
) {}

/** Project an MCP/chat `TenantContext` to the request `TenantSchema` expected by `provideRequestTenant`. */
export const toRequestTenantSchema = (tenant: TenantContext): CurrentTenant.TenantSchema =>
	new CurrentTenant.TenantSchema({
		orgId: tenant.orgId,
		userId: tenant.userId,
		roles: tenant.roles,
		permissions: tenant.permissions,
		...(tenant.namespaces !== undefined ? { namespaces: tenant.namespaces } : undefined),
		authMode: tenant.authMode,
		...(tenant.scopes !== undefined ? { scopes: tenant.scopes } : undefined),
		...(tenant.impersonation !== undefined ? { impersonation: tenant.impersonation } : undefined),
	})

/**
 * Adapter-local copy of the authenticated HTTP tenant.
 *
 * Effect's low-level MCP `addTool` contract only permits `McpServerClient` in a
 * handler's requirements, so it cannot express the `CurrentMcpTenant` service
 * installed by the outer HTTP middleware. A reference has a typed default and
 * therefore adds no requirement; the middleware overrides it for the request,
 * and the public MCP adapter passes the value to the closed executor explicitly.
 */
export class CurrentMcpRequestTenant extends Context.Reference<TenantContext | undefined>(
	"@maple/ai/mcp/CurrentMcpRequestTenant",
	{ defaultValue: () => undefined },
) {}
