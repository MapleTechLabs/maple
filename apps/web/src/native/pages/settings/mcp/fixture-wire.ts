// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The MCP tab's data as the API returns it, for its baselines, tests and lab entry. */
import { McpToolCatalogEntry } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes, V2ApiKeyWithSecret, V2McpConnection } from "@maple/domain/http/v2"
import { Array as Arr, Schema } from "effect"

export const MCP_NOW = Date.UTC(2026, 9, 20, 12)

export const mcpConnection = (overrides: Readonly<Record<string, unknown>> = {}) =>
	Schema.decodeSync(V2McpConnection)({
		id: "mcpc_p12S8T8agEHUkYc825nMz6",
		object: "mcp_connection",
		client_name: "Claude Code",
		user_id: "user_2Nk8mXqPfR3yZ1aB4cD5eF6g",
		user_email: "david@acme.com",
		scopes: ["mcp:tools"],
		connected_at: "2026-09-30T12:00:00.000Z",
		last_refreshed_at: "2026-10-17T08:00:00.000Z",
		expires_at: "2026-12-29T12:00:00.000Z",
		...overrides,
	})

export const mcpConnections = () => [
	mcpConnection(),
	mcpConnection({
		id: encodePublicId(PublicIdPrefixes.mcpConnection, "0199a062-0000-7000-8000-000000000022"),
		client_name: "Cursor",
		user_email: null,
		user_id: "user_cursor",
	}),
]

const tool = (name: string, readOnly = true) =>
	Schema.decodeSync(McpToolCatalogEntry)({
		name,
		title: name,
		description: `What ${name} does, in a sentence long enough to be truncated in a narrow column.`,
		readOnly,
		destructive: false,
	})

/** Tools in five groups; Errors holds six, so it shows "Show 2 more". */
export const mcpTools = () => [
	...Arr.map(
		[
			"list_error_issues",
			"get_error_issue",
			"find_errors",
			"resolve_issue",
			"triage_issues",
			"fix_error",
		],
		(name, index) => tool(name, index < 3),
	),
	tool("list_alert_rules"),
	tool("create_alert_rule", false),
	tool("list_dashboards"),
	tool("search_traces"),
	tool("search_logs"),
	tool("whoami"),
]

export const createdMcpKey = () =>
	Schema.decodeSync(V2ApiKeyWithSecret)({
		id: encodePublicId(PublicIdPrefixes.apiKey, "0199a062-0000-7000-8000-000000000021"),
		object: "api_key",
		name: "Claude",
		description: null,
		key_prefix: "maple_mcp_ab12",
		kind: "mcp",
		scopes: null,
		created_at: "2026-10-20T12:00:00.000Z",
		expires_at: null,
		last_used_at: null,
		revoked: false,
		revoked_at: null,
		created_by: "user_2Nk8mXqPfR3yZ1aB4cD5eF6g",
		created_by_email: null,
		secret: "maple_mcp_ab12_secretsecretsecret",
	})
