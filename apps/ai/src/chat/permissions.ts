/** The rulesets Maple's chat agents run under. */
import { PermissionRule, type PermissionRuleset } from "@maple/domain/permission"
import { MCP_TOOL_MODULES } from "../mcp/tool-modules.generated"
import type { McpToolPermission } from "../mcp/tools/types"
import { Array as Arr } from "effect"

/** Registered tools only, in catalog order (excluding retired aliases), read without loading `registry.ts`. */
const REGISTERED_TOOLS = Arr.filter(MCP_TOOL_MODULES, (entry) => entry.name === entry.tool)

/**
 * Every tool that changes org data (`hints.readOnly: false`). The chat gates them behind approval,
 * and they are the only tools an approval may apply (`ChatSession.settleProposal`).
 */
export const MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set(
	Arr.map(
		Arr.filter(REGISTERED_TOOLS, (entry) => !entry.readOnly),
		(entry) => entry.name,
	),
)

/** Every read-only tool and the permission it asks for, which the chat checks before offering it. */
export const READ_TOOL_PERMISSIONS: ReadonlyArray<{
	readonly name: string
	readonly permission: McpToolPermission
}> = Arr.map(
	Arr.filter(REGISTERED_TOOLS, (entry) => entry.readOnly),
	(entry) => ({ name: entry.name, permission: entry.permission }),
)

/**
 * Today's behaviour, expressed as data: everything runs, mutations stop and ask.
 *
 * Sorted so the ruleset is stable across builds — it is a value that will end up in logs and,
 * eventually, in a settings UI diff.
 */
export const DEFAULT_RULESET: PermissionRuleset = [
	new PermissionRule({ tool: "*", action: "allow" }),
	...Arr.map([...MUTATING_TOOL_NAMES].sort(), (tool) => new PermissionRule({ tool, action: "ask" })),
]

/**
 * Read-only: deny everything, then name the tools that are allowed.
 *
 * Deliberately an allowlist of *concrete registered names* rather than `deny "*"` plus `allow
 * "get_*"` globs. A mutating tool added next month is denied by default under this ruleset instead
 * of slipping through whatever glob happened to match its name.
 *
 * Denial is stronger than approval-gating and, for an unattended run, it is the only thing that
 * works: a gated tool is still announced to the model with a real schema, so an autonomous pass
 * spends a tool call discovering that nobody is there to approve it, and since 2026-09 a returned
 * failure counts toward `repeatedFailureLimit`. An unoffered tool cannot be called at all.
 */
export const READ_ONLY_RULESET: PermissionRuleset = [
	new PermissionRule({ tool: "*", action: "deny" }),
	...Arr.map(
		Arr.map(
			Arr.filter(REGISTERED_TOOLS, (entry) => !MUTATING_TOOL_NAMES.has(entry.name)),
			(entry) => entry.name,
		).sort(),
		(tool) => new PermissionRule({ tool, action: "allow" }),
	),
]

/**
 * What the pull request reviewer may call, by name.
 *
 * The diff tools, the sandbox and source tools for context, and the read-only telemetry tools the
 * rubric needs: whether the touched service reports at all, which operations it already has spans
 * for, and whether an attribute key the diff introduces exists in the org's data under another
 * spelling. Nothing that writes, and nothing that reads alerts, dashboards or issues: a review has
 * no use for them and every unused schema is prompt the model pays for on each call.
 */
export const PR_REVIEW_TOOLS: ReadonlyArray<string> = [
	"pr_changed_files",
	"pr_context",
	"pr_file_diff",
	"sandbox_grep",
	"sandbox_list_files",
	"sandbox_read_file",
	"sandbox_exec",
	"search_source_code",
	"read_source_file",
	"list_services",
	"get_service_top_operations",
	"explore_attributes",
	"search_traces",
	"service_map",
	"list_metrics",
	"audit_setup",
	"get_instrumentation_recommendations",
	// Production facts the kickoff states: traffic per route, deploys, and the errors in changed files.
	"route_usage",
	"service_deployments",
	"find_errors",
	"error_detail",
]

/**
 * What the reviewer may call on a public repository, where its comment is world-readable: the diff,
 * the sandbox and the source, and no telemetry. Every telemetry tool returns strings anyone holding
 * the org's ingest key can write (service, span, attribute and error text), so none is offered.
 */
export const PR_REVIEW_PUBLIC_TOOLS: ReadonlyArray<string> = [
	"pr_changed_files",
	"pr_context",
	"pr_file_diff",
	"sandbox_grep",
	"sandbox_list_files",
	"sandbox_read_file",
	"sandbox_exec",
	"search_source_code",
	"read_source_file",
]

export const allowOnly = (tools: ReadonlyArray<string>): PermissionRuleset => [
	new PermissionRule({ tool: "*", action: "deny" }),
	...Arr.map([...tools].sort(), (tool) => new PermissionRule({ tool, action: "allow" })),
]

/** A follow-up may read the report and its trace evidence, never queue another change. */
export const PROBE_FOLLOW_UP_RULESET = allowOnly(["get_investigation", "inspect_trace", "inspect_span"])

/**
 * The reviewer's tools and nothing else. A reply to a review thread runs under it too: it reads what
 * a review reads, and its only writes are its own completion tools.
 */
export const PR_REVIEW_RULESET: PermissionRuleset = allowOnly(PR_REVIEW_TOOLS)

/** The reviewer's and the reply's ruleset on a public repository. */
export const PR_REVIEW_PUBLIC_RULESET: PermissionRuleset = allowOnly(PR_REVIEW_PUBLIC_TOOLS)

/** The unattended rulesets of an agent that posts to a pull request, by where it posts. */
export const PR_REVIEW_RULESETS = {
	public: PR_REVIEW_PUBLIC_RULESET,
	private: PR_REVIEW_RULESET,
} as const
