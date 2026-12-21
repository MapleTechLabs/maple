import { can, denialFor, type Grants, type Permission } from "@maple/domain/policy"
import { Array as Arr, Option } from "effect"
import { MCP_TOOL_MODULES } from "../mcp/tool-modules.generated"

/**
 * The tools that build dashboards, retired names included. Read off the generated module list, not
 * the registry, so the apply route and the session can ask without loading every tool.
 */
export const DASHBOARD_AUTHORING_TOOLS: ReadonlySet<string> = new Set(
	Arr.map(
		Arr.filter(MCP_TOOL_MODULES, (entry) => entry.permission === "dashboards:edit"),
		(entry) => entry.name,
	),
)

/**
 * What deciding a proposed call of `tool` needs: building a dashboard is `dashboards:edit`, so an
 * analyst may approve one, and every other change is acting through Maple AI (`ai:act`).
 */
export const approvalPermission = (tool: string): Permission =>
	DASHBOARD_AUTHORING_TOOLS.has(tool) ? "dashboards:edit" : "ai:act"

const TOOL_PERMISSIONS = new Map(
	Arr.map(MCP_TOOL_MODULES, (entry) => [entry.name, entry.permission] as const),
)

/** What running `tool` itself needs, or undefined for a name no module defines (a glob, say). */
export const toolPermissionOf = (tool: string) => TOOL_PERMISSIONS.get(tool)

// A probe targets a service and environment across the deployment. It cannot
// confine collection or the follow-up to a subset of service namespaces.
export const probeApprovalDenial = (permissions: Grants, namespaces?: ReadonlyArray<string>) => {
	if (namespaces !== undefined) return "Probe approvals require access to all service namespaces."
	const missing = Arr.findFirst(
		["probes:manage", "telemetry:read", "probes:read", "ai:act", "ai:ask", "investigations:run"] as const,
		(permission) => !can(permissions, permission),
	)
	return Option.isSome(missing) ? denialFor(missing.value).message : undefined
}
