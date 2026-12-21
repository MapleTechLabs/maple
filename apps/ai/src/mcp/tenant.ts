import { Context, Option } from "effect"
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
		...Option.match(Option.fromUndefinedOr(tenant.namespaces), {
			onNone: () => undefined,
			onSome: (namespaces) => ({ namespaces }),
		}),
		authMode: tenant.authMode,
		...Option.match(Option.fromUndefinedOr(tenant.scopes), {
			onNone: () => undefined,
			onSome: (scopes) => ({ scopes }),
		}),
		...Option.match(Option.fromUndefinedOr(tenant.impersonation), {
			onNone: () => undefined,
			onSome: (impersonation) => ({ impersonation }),
		}),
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
