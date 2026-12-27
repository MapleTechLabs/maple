/** Reports for the Agent feedback tab's tests and lab. */
import { AgentFeedbackListResponse, type AgentFeedbackReport } from "@maple/domain/http"
import { Array as Arr, Number as Num, Schema } from "effect"

export const FEEDBACK_NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

const minutesAgo = (minutes: number) => Num.subtract(FEEDBACK_NOW, Num.multiply(minutes, 60_000))
const idOf = (index: number) => `00000000-0000-4000-8000-00000000000${index}`

const FERNWAY = { id: "org_fernway", name: "Fernway" }
const NORTHWIND = { id: "org_northwind", name: "Northwind Logistics" }
/** The organization directory did not answer for this one. */
const UNNAMED = { id: "org_2kXbQh7TmVn4", name: null }

const claudeCode = { type: "coding_agent", name: "claude-code", model: "claude-opus-5-5", version: "2.4.1" }

const base = {
	userId: "user_reporter",
	impact: null,
	details: null,
	relatedTo: null,
	agent: claudeCode,
	source: "mcp",
	done: null,
}

const page = Schema.decodeUnknownSync(AgentFeedbackListResponse)({
	nextCursor: null,
	reports: [
		{
			...base,
			id: idOf(1),
			organization: FERNWAY,
			kind: "bug",
			impact: "blocking",
			summary: "run_sql rejects a valid query with a trailing comment",
			reason: "I needed the number of failed checkouts per region for an incident summary and had to fall back to three separate query_data calls.",
			details:
				"Sent:\nSELECT count() FROM traces WHERE StatusCode = 'Error' -- per region\n\nGot \"syntax error near end of input\". Without the comment the same query works.",
			relatedTo: "run_sql",
			createdAt: minutesAgo(12),
		},
		{
			...base,
			id: idOf(2),
			organization: NORTHWIND,
			kind: "feature_request",
			impact: "degraded",
			summary: "Compare two deployments in one call",
			reason: "Checking a release means calling service_deployments and then compare_periods with hand-computed windows.",
			relatedTo: "compare_periods",
			agent: { type: "autonomous_agent", name: null, model: null, version: null },
			createdAt: minutesAgo(95),
		},
		{
			...base,
			id: idOf(3),
			organization: UNNAMED,
			kind: "documentation",
			impact: "minor",
			summary: "search_traces does not say which environments its filter accepts",
			reason: "I guessed `prod` and got an empty list, then found `production` in explore_attributes.",
			relatedTo: "search_traces",
			createdAt: minutesAgo(240),
		},
		{
			...base,
			id: idOf(4),
			organization: FERNWAY,
			kind: "improvement",
			summary: "Return the trace link with every error group",
			reason: "I build the link by hand from the trace ID each time.",
			relatedTo: "find_errors",
			agent: { ...claudeCode, name: "cursor", model: null, version: "3.1.0" },
			createdAt: minutesAgo(1700),
		},
		{
			...base,
			id: idOf(5),
			organization: NORTHWIND,
			kind: "praise",
			summary: "diagnose_service found the slow dependency on the first call",
			reason: "It named the query and the deploy that introduced it.",
			relatedTo: "diagnose_service",
			createdAt: minutesAgo(4300),
		},
	],
})

const doneBy = { at: minutesAgo(120), by: { id: "user_ada", name: "Ada Lovelace" } }

export const FEEDBACK_PAGE: AgentFeedbackListResponse = page
export const FEEDBACK_REPORTS: ReadonlyArray<AgentFeedbackReport> = page.reports
/** What the Done view lists for Northwind alone. */
export const FEEDBACK_DONE_PAGE = Schema.decodeSync(AgentFeedbackListResponse)({
	nextCursor: null,
	reports: Arr.map(
		Arr.filter(page.reports, (report) => report.organization.id === NORTHWIND.id),
		(report) => ({ ...report, done: doneBy }),
	),
})
