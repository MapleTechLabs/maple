import type { McpToolCatalogEntry } from "@maple/domain/http"
import { Array as Arr, Option, Order, String as Str } from "effect"

export type McpToolGroupId =
	| "alerts"
	| "reliability"
	| "status"
	| "dashboards"
	| "errors"
	| "traces"
	| "logs"
	| "services"
	| "query"
	| "agents"
	| "sessions"
	| "infrastructure"
	| "security"
	| "probes"
	| "source"
	| "setup"
	| "search_console"
	| "other"

/** Display order, and each group's label. */
export const MCP_TOOL_GROUPS: ReadonlyArray<{ readonly id: McpToolGroupId; readonly label: string }> = [
	{ id: "alerts", label: "Alerts and on-call" },
	{ id: "reliability", label: "SLOs and uptime" },
	{ id: "status", label: "Status pages" },
	{ id: "dashboards", label: "Dashboards" },
	{ id: "errors", label: "Errors" },
	{ id: "traces", label: "Traces" },
	{ id: "logs", label: "Logs" },
	{ id: "services", label: "Services" },
	{ id: "query", label: "Query and metrics" },
	{ id: "agents", label: "AI agents" },
	{ id: "sessions", label: "Sessions and users" },
	{ id: "infrastructure", label: "Infrastructure" },
	{ id: "security", label: "Security" },
	{ id: "probes", label: "Dynamic probes" },
	{ id: "source", label: "Source code and CI" },
	{ id: "setup", label: "Ingest and setup" },
	{ id: "search_console", label: "Search Console" },
	{ id: "other", label: "Other" },
]

/**
 * Name tokens that place a tool, first match wins. The order settles overlaps:
 * `get_agent_session` is an agent tool, `list_error_incidents` an error tool, `get_session_traces`
 * a session tool, `onboarding_status_update` a setup tool.
 */
const RULES: ReadonlyArray<readonly [McpToolGroupId, ReadonlyArray<string>]> = [
	["agents", ["agent", "mcp", "evaluation", "evaluations"]],
	["sessions", ["session", "sessions", "user", "users"]],
	["errors", ["error", "errors", "issue", "issues", "fix", "investigation"]],
	["alerts", ["alert", "incident", "escalation", "maintenance", "oncall", "call"]],
	["reliability", ["slo", "slos", "uptime"]],
	["dashboards", ["dashboard", "dashboards", "widget", "widgets", "chart"]],
	["traces", ["trace", "traces", "span"]],
	["logs", ["log", "logs"]],
	["source", ["code", "ci", "commits", "pull"]],
	["infrastructure", ["infra", "railway", "vercel"]],
	["security", ["security"]],
	["probes", ["probe"]],
	["search_console", ["console"]],
	["setup", ["ingest", "setup", "integrations", "instrumentation", "scrape", "onboarding"]],
	["status", ["status"]],
	["services", ["service", "services", "periods", "route", "profile", "operations"]],
	["query", ["query", "data", "sql", "metric", "metrics", "attributes", "warehouse", "funnel", "product"]],
]

export function mcpToolGroupOf(name: string): McpToolGroupId {
	const tokens = new Set(Str.split("_")(Str.toLowerCase(name)))
	return Option.match(
		Arr.findFirst(RULES, ([, words]) => Arr.some(words, (word) => tokens.has(word))),
		{ onNone: (): McpToolGroupId => "other", onSome: ([id]) => id },
	)
}

export interface McpToolGroup {
	readonly id: McpToolGroupId
	readonly label: string
	readonly tools: ReadonlyArray<McpToolCatalogEntry>
}

const matches = (tool: McpToolCatalogEntry, needle: string) =>
	Arr.some([tool.name, tool.title, tool.description], (field) =>
		Str.includes(needle)(Str.toLowerCase(field)),
	)

/**
 * Tools grouped by topic in display order, empty groups dropped. Within a group reads come
 * before writes, then by name. `search` matches name, title or description.
 */
export function groupMcpTools(
	tools: ReadonlyArray<McpToolCatalogEntry>,
	search = "",
): ReadonlyArray<McpToolGroup> {
	const needle = Str.toLowerCase(Str.trim(search))
	const visible = needle === "" ? tools : Arr.filter(tools, (tool) => matches(tool, needle))
	return Arr.flatMap(MCP_TOOL_GROUPS, ({ id, label }) => {
		const members = Arr.filter(visible, (tool) => mcpToolGroupOf(tool.name) === id)
		if (members.length === 0) return []
		const sorted = Arr.sort(
			members,
			Order.combine(
				Order.flip(
					Order.mapInput(Order.Number, (tool: (typeof members)[number]) => Number(tool.readOnly)),
				),
				Order.mapInput(
					Order.make<string>((a, b) => Str.localeCompare(b)(a)),
					(tool: (typeof members)[number]) => tool.name,
				),
			),
		)
		return [{ id, label, tools: sorted }]
	})
}
