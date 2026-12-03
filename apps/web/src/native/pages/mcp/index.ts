// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resolveWindow } from "../../../data/time-range"
import { defineNativePage, type NativePageSpec } from "../../island"
import { preloadQuery } from "../../queries/define"
import { GetMcpOverview, GetMcpServers, GetMcpSession, GetMcpSessions, GetMcpTool } from "../../queries/mcp"
import { McpSessionPage, McpSessionProps, sessionArgs } from "./McpSessionPage"
import { McpSessionsPage, McpSessionsProps, sessionsArgs } from "./McpSessionsPage"
import { McpToolPage, McpToolProps, toolArgs } from "./McpToolPage"
import { McpServerPage, McpServerProps, overviewArgs } from "./McpServerPage"
import { McpServersPage, McpServersProps } from "./McpServersPage"
import { DEFAULT_MCP_PRESET, type Search, SERVERS_CRUMB, windowArgs } from "./shared"

/** The window a link's search resolves to, as the page resolves it on entry. */
const linkWindow = (search: Search, timeZone: string, nowMs: number) =>
	resolveWindow(
		{
			startTime: search.startTime,
			endTime: search.endTime,
			preset: search.timePreset ?? DEFAULT_MCP_PRESET,
			snap: true,
			timeZone,
		},
		nowMs,
	)

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const mcpServersPageSpec: NativePageSpec<"McpServers", McpServersProps> = {
	routes: ["McpServers"],
	propsSchema: McpServersProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "MCP servers", isPageHeading: true }],
	// A link warms the server list.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		return [preloadQuery(GetMcpServers, { orgId, ...windowArgs(window) })]
	},
}

/** `/mcp-servers`: one instance per org; search changes arrive as props. */
export const serversPage = defineNativePage("McpServers", McpServersPage, mcpServersPageSpec)

export const mcpServerPageSpec: NativePageSpec<"McpServer", McpServerProps> = {
	routes: ["McpServer"],
	propsSchema: McpServerProps,
	props: (route, envelope) => ({ service: route.serviceName, search: route.search, ...envelope }),
	breadcrumbs: [SERVERS_CRUMB],
	// A link warms the server's overview.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		return [preloadQuery(GetMcpOverview, overviewArgs(orgId, route.serviceName, route.search, window))]
	},
}

/** `/mcp-servers/$service`: one instance across servers; route changes arrive as props. */
export const serverPage = defineNativePage("McpServer", McpServerPage, mcpServerPageSpec)

export const mcpToolPageSpec: NativePageSpec<"McpServerTool", McpToolProps> = {
	routes: ["McpServerTool"],
	propsSchema: McpToolProps,
	props: (route, envelope) => ({
		service: route.serviceName,
		tool: route.toolName,
		search: route.search,
		...envelope,
	}),
	breadcrumbs: [SERVERS_CRUMB],
	// A link warms the tool's read.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		return [
			preloadQuery(
				GetMcpTool,
				toolArgs(orgId, route.serviceName, route.toolName, route.search, window),
			),
		]
	},
}

/** `/mcp-servers/$service/tools/$tool`: one instance across tools; route changes arrive as props. */
export const toolPage = defineNativePage("McpServerTool", McpToolPage, mcpToolPageSpec)

export const mcpSessionsPageSpec: NativePageSpec<"McpServerSessions", McpSessionsProps> = {
	routes: ["McpServerSessions"],
	propsSchema: McpSessionsProps,
	props: (route, envelope) => ({ service: route.serviceName, search: route.search, ...envelope }),
	breadcrumbs: [SERVERS_CRUMB],
	// A link warms the server's sessions.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		return [preloadQuery(GetMcpSessions, sessionsArgs(orgId, route.serviceName, route.search, window))]
	},
}

/** `/mcp-servers/$service/sessions`: one instance across servers; route changes arrive as props. */
export const sessionsPage = defineNativePage("McpServerSessions", McpSessionsPage, mcpSessionsPageSpec)

export const mcpSessionPageSpec: NativePageSpec<"McpServerSession", McpSessionProps> = {
	routes: ["McpServerSession"],
	propsSchema: McpSessionProps,
	props: (route, envelope) => ({
		service: route.serviceName,
		sessionId: route.sessionId,
		search: route.search,
		...envelope,
	}),
	breadcrumbs: [SERVERS_CRUMB],
	// A link warms the session's requests.
	preload: (route, envelope, nowMs) => {
		const { orgId, timeZone } = envelope.context
		const window = linkWindow(route.search, timeZone, nowMs)
		return [preloadQuery(GetMcpSession, sessionArgs(orgId, route.serviceName, route.sessionId, window))]
	},
}

/** `/mcp-servers/$service/sessions/$sessionId`: route changes arrive as props. */
export const sessionPage = defineNativePage("McpServerSession", McpSessionPage, mcpSessionPageSpec)
