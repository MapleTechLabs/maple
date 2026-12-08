import { humanize } from "../humanize"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Array as Arr, String as Str } from "effect"

/** Strips the `mcp__<server>__` prefix MCP tools arrive with. */
export const normalizeToolName = (toolName: string): string => Str.replace(/^mcp__.+?__/, "")(toolName)

const TOOL_LABELS = new Map<string, string>([
	// observability / diagnostics
	["system_health", "System Health"],
	["diagnose_service", "Diagnose Service"],
	["list_services", "List Services"],
	["service_map", "Service map"],
	["get_service_top_operations", "Top Operations"],
	["profile_hotspots", "Profile Hotspots"],
	["explore_attributes", "Explore Attributes"],
	["describe_warehouse_tables", "Describe Tables"],
	["get_instrumentation_recommendations", "Instrumentation Tips"],
	// traces
	["search_traces", "Search Traces"],
	["find_slow_traces", "Find Slow Traces"],
	["inspect_trace", "Inspect Trace"],
	["inspect_span", "Inspect Span"],
	// logs
	["search_logs", "Search Logs"],
	["mine_log_patterns", "Mine Log Patterns"],
	["compare_log_patterns", "Compare Log Patterns"],
	// errors
	["find_errors", "Find Errors"],
	["error_detail", "Error Detail"],
	["list_error_issues", "List Error Issues"],
	["list_error_incidents", "List Error Incidents"],
	["list_error_issue_events", "Error Issue Events"],
	["get_investigation", "Get Investigation"],
	["claim_error_issue", "Claim Issue"],
	["release_error_issue", "Release Issue"],
	["transition_error_issue", "Transition Issue"],
	["transition_error_issues", "Transition Issues"],
	["comment_on_error_issue", "Comment on Issue"],
	["set_issue_severity", "Set Issue Severity"],
	["propose_fix", "Propose Fix"],
	// metrics & charts
	["list_metrics", "List Metrics"],
	["query_data", "Query Data"],
	["inspect_chart_data", "Inspect Chart Data"],
	["compare_periods", "Compare Periods"],
	["compare_operations", "Compare Operations"],
	// dashboards
	["list_dashboards", "List Dashboards"],
	["get_dashboard", "Get Dashboard"],
	["create_dashboard", "Create Dashboard"],
	["update_dashboard", "Update Dashboard"],
	["delete_dashboard", "Delete Dashboard"],
	["add_dashboard_widget", "Add Widget"],
	["update_dashboard_widget", "Update Widget"],
	["remove_dashboard_widget", "Remove Widget"],
	["reorder_dashboard_widgets", "Reorder Widgets"],
	["replace_dashboard_widgets", "Replace Widgets"],
	// alerts & incidents
	["list_alert_rules", "List Alert Rules"],
	["list_alert_destinations", "List Alert Destinations"],
	["manage_alert_destination", "Manage Alert Destination"],
	["get_alert_rule", "Get Alert Rule"],
	["create_alert_rule", "Create Alert Rule"],
	["update_alert_rule", "Update Alert Rule"],
	["delete_alert_rule", "Delete Alert Rule"],
	["list_alert_silences", "List Alert Silences"],
	["manage_alert_silence", "Manage Alert Silence"],
	["create_alert_silence", "Create Alert Silence"],
	["end_alert_silence", "End Alert Silence"],
	["list_alert_incidents", "List Alert Incidents"],
	["list_alert_checks", "List Alert Checks"],
	["preview_alert_rule", "Preview Alert Rule"],
	["get_incident_timeline", "Incident Timeline"],
	["list_escalation_chains", "List Escalation Chains"],
	["manage_escalation_chain", "Manage Escalation Chain"],
	["create_escalation_chain", "Create Escalation Chain"],
	["update_escalation_chain", "Update Escalation Chain"],
	["delete_escalation_chain", "Delete Escalation Chain"],
	["list_alert_flows", "List Alert Flows"],
	["get_alert_flow", "Get Alert Flow"],
	["validate_alert_flow", "Validate Alert Flow"],
	["upsert_alert_flow", "Save Alert Flow"],
	["backtest_alert_flow", "Backtest Alert Flow"],
	["list_alert_flow_runs", "List Alert Flow Runs"],
	["get_alert_flow_run", "Get Alert Flow Run"],
	["list_oncall_schedules", "List On-Call Schedules"],
	["who_is_on_call", "Who Is On Call"],
	["manage_oncall_schedule", "Manage On-Call Schedule"],
	["create_oncall_schedule", "Create On-Call Schedule"],
	["update_oncall_schedule", "Update On-Call Schedule"],
	["delete_oncall_schedule", "Delete On-Call Schedule"],
	["create_oncall_override", "Create On-Call Override"],
	["delete_oncall_override", "Delete On-Call Override"],
	["get_error_notification_policy", "Notification Policy"],
	["update_error_notification_policy", "Notification Policy"],
	// sessions
	["search_sessions", "Search Sessions"],
	["get_session_traces", "Session Traces"],
	["get_session_transcript", "Session Transcript"],
	// agent sessions (AI/LLM agent traces)
	["list_agent_sessions", "Agent Sessions"],
	["get_agent_session", "Agent Session"],
	["get_agent_session_transcript", "Agent Session Transcript"],
	["get_agent_tools_overview", "Agent Tool Usage"],
	["get_agent_tool_error", "Agent Tool Error"],
	["list_evaluations", "Evaluations"],
	["get_evaluation_scores", "Evaluation Scores"],
	// misc
	["run_sql", "Run SQL"],
	["register_agent", "Register Agent"],
	["send_maple_feedback", "Send Feedback"],
	["get_event", "Get Event"],
])

const TOOL_ICONS = new Map<string, IconName>([
	["system_health", "PulseIcon"],
	["diagnose_service", "PulseIcon"],
	["list_services", "ServerIcon"],
	["service_map", "NetworkNodesIcon"],
	["get_service_top_operations", "ChartBarTrendUpIcon"],
	["profile_hotspots", "FireIcon"],
	["explore_attributes", "TagIcon"],
	["describe_warehouse_tables", "DatabaseIcon"],
	["get_instrumentation_recommendations", "BoltIcon"],
	["search_traces", "NetworkNodesIcon"],
	["find_slow_traces", "ClockIcon"],
	["inspect_trace", "MagnifierIcon"],
	["inspect_span", "MagnifierIcon"],
	["search_logs", "DatabaseIcon"],
	["mine_log_patterns", "DatabaseIcon"],
	["compare_log_patterns", "DatabaseIcon"],
	["find_errors", "CircleXmarkIcon"],
	["error_detail", "CircleWarningIcon"],
	["list_error_issues", "FireIcon"],
	["list_error_incidents", "FireIcon"],
	["list_error_issue_events", "FireIcon"],
	["get_investigation", "PulseIcon"],
	["claim_error_issue", "FireIcon"],
	["release_error_issue", "FireIcon"],
	["transition_error_issue", "FireIcon"],
	["transition_error_issues", "FireIcon"],
	["comment_on_error_issue", "ChatBubbleSparkleIcon"],
	["set_issue_severity", "AlertWarningIcon"],
	["propose_fix", "BoltIcon"],
	["list_metrics", "ChartBarIcon"],
	["query_data", "ChartLineIcon"],
	["inspect_chart_data", "ChartLineIcon"],
	["compare_periods", "ClockIcon"],
	["compare_operations", "ClockIcon"],
	["list_dashboards", "GridIcon"],
	["get_dashboard", "GridIcon"],
	["create_dashboard", "GridSquareCirclePlusIcon"],
	["update_dashboard", "PencilIcon"],
	["delete_dashboard", "TrashIcon"],
	["add_dashboard_widget", "GridSquareCirclePlusIcon"],
	["update_dashboard_widget", "PencilIcon"],
	["remove_dashboard_widget", "TrashIcon"],
	["reorder_dashboard_widgets", "SlidersIcon"],
	["replace_dashboard_widgets", "GridIcon"],
	["list_alert_rules", "BellIcon"],
	["list_alert_destinations", "BellIcon"],
	["manage_alert_destination", "BellIcon"],
	["get_alert_rule", "BellIcon"],
	["create_alert_rule", "BellIcon"],
	["update_alert_rule", "BellIcon"],
	["delete_alert_rule", "TrashIcon"],
	["list_alert_silences", "BellIcon"],
	["manage_alert_silence", "BellIcon"],
	["create_alert_silence", "BellIcon"],
	["end_alert_silence", "BellIcon"],
	["list_alert_incidents", "AlertWarningIcon"],
	["list_alert_checks", "CircleCheckIcon"],
	["preview_alert_rule", "HistoryIcon"],
	["get_incident_timeline", "HistoryIcon"],
	["list_escalation_chains", "BellIcon"],
	["manage_escalation_chain", "BellIcon"],
	["create_escalation_chain", "BellIcon"],
	["update_escalation_chain", "BellIcon"],
	["delete_escalation_chain", "TrashIcon"],
	["list_alert_flows", "BellIcon"],
	["get_alert_flow", "BellIcon"],
	["validate_alert_flow", "BellIcon"],
	["upsert_alert_flow", "BellIcon"],
	["backtest_alert_flow", "HistoryIcon"],
	["list_alert_flow_runs", "BellIcon"],
	["get_alert_flow_run", "BellIcon"],
	["list_oncall_schedules", "BellIcon"],
	["who_is_on_call", "BellIcon"],
	["manage_oncall_schedule", "BellIcon"],
	["create_oncall_schedule", "BellIcon"],
	["update_oncall_schedule", "BellIcon"],
	["delete_oncall_schedule", "TrashIcon"],
	["create_oncall_override", "BellIcon"],
	["delete_oncall_override", "TrashIcon"],
	["get_error_notification_policy", "BellIcon"],
	["update_error_notification_policy", "BellIcon"],
	["run_sql", "DatabaseIcon"],
	["search_sessions", "HistoryIcon"],
	["get_session_traces", "HistoryIcon"],
	["get_session_transcript", "ChatBubbleSparkleIcon"],
	["list_agent_sessions", "ChatBubbleSparkleIcon"],
	["get_agent_session", "ChatBubbleSparkleIcon"],
	["get_agent_session_transcript", "ChatBubbleSparkleIcon"],
	["get_agent_tools_overview", "ChartBarTrendUpIcon"],
	["get_agent_tool_error", "FireIcon"],
	["list_evaluations", "ChartBarTrendUpIcon"],
	["get_evaluation_scores", "ChartBarTrendUpIcon"],
	["register_agent", "IdBadgeIcon"],
	["send_maple_feedback", "ChatBubbleSparkleIcon"],
	["get_event", "CircleInfoIcon"],
])

export const toolLabel = (toolName: string): string => {
	const name = normalizeToolName(toolName)
	return TOOL_LABELS.get(name) ?? humanize(name)
}

export const toolIcon = (toolName: string): IconName =>
	TOOL_ICONS.get(normalizeToolName(toolName)) ?? "CodeIcon"

/** Verbs that survive being turned into a present participle. */
const LABEL_VERBS = new Set([
	"Add",
	"Claim",
	"Comment",
	"Compare",
	"Create",
	"Delete",
	"Describe",
	"Diagnose",
	"Explore",
	"Find",
	"Get",
	"Inspect",
	"List",
	"Mine",
	"Propose",
	"Query",
	"Register",
	"Release",
	"Remove",
	"Reorder",
	"Replace",
	"Run",
	"Search",
	"Set",
	"Transition",
	"Update",
])

const IRREGULAR_PARTICIPLE = new Map([
	["Get", "Getting"],
	["Run", "Running"],
	["Set", "Setting"],
])

const participle = (verb: string): string =>
	IRREGULAR_PARTICIPLE.get(verb) ??
	(Str.endsWith("e")(verb) ? `${Str.slice(0, -1)(verb)}ing` : `${verb}ing`)

/** A title-cased word lowered for sentence case; acronyms (`SQL`, `CI`) keep their capitals. */
const lowerWord = (word: string): string =>
	word.length > 1 && word === Str.toUpperCase(word) ? word : Str.toLowerCase(word)

/** What a running call is doing, in sentence case: `Searching traces`, `Checking system health`. */
export const toolActivity = (toolName: string): string => {
	const label = toolLabel(toolName)
	const [first, ...rest] = Str.split(" ")(label)
	if (!LABEL_VERBS.has(first))
		return Arr.join(["Checking", ...Arr.map(Str.split(" ")(label), lowerWord)], " ")
	return Arr.join([participle(first), ...Arr.map(rest, lowerWord)], " ")
}
