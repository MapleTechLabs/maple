import { AlertFlowGraph } from "@maple/domain/alert-flows"
import {
	AlertDestinationId,
	AlertFlowId,
	AlertFlowRunId,
	AlertIncidentId,
	AlertRuleId,
} from "@maple/domain/http"
import type {
	V2AlertFlow,
	V2AlertFlowBacktest,
	V2AlertFlowRun,
	V2EscalationChain,
} from "@maple/domain/http/v2"
import { Array as Arr, Schema, String as Str } from "effect"
import { destinationRow, INCIDENT_ID, ruleId, ruleRow } from "../../kit/alert-test-rows"
import { chainOf, chainUuid } from "../shared/escalation-test-fixtures"
import type { StatusPageTarget } from "./data"

// Fixtures for the alert flow pages: the approved mockup's flow over a small org, one run of it,
// and a broken copy. Shared by the scene tests and the lab.

export const RULES = [
	ruleRow(1, { name: "Checkout error rate" }),
	ruleRow(2, { name: "Payments p99 latency" }),
	ruleRow(3, { name: "Checkout availability", signal_type: "slo_burn_rate" }),
]

export const DESTINATION_IDS = {
	payments: "0199a001-0000-7000-8000-000000000101",
	checkout: "0199a001-0000-7000-8000-000000000102",
} as const

export const DESTINATIONS = [
	destinationRow({
		id: DESTINATION_IDS.payments,
		name: "Slack #payments",
		type: "chat",
		config_json: { summary: "#payments", channelLabel: "#payments", chatConnector: "slack" },
	}),
	destinationRow({
		id: DESTINATION_IDS.checkout,
		name: "Slack #checkout",
		type: "chat",
		config_json: { summary: "#checkout", channelLabel: "#checkout", chatConnector: "slack" },
	}),
]

export const CHAINS: ReadonlyArray<V2EscalationChain> = [
	chainOf({ n: 1, name: "Checkout primary", steps: [{ destinations: [1], wait: 10 }] }),
	chainOf({ n: 2, name: "Eng leads", steps: [{ destinations: [2], wait: 15 }] }),
]

export const STATUS_PAGES: ReadonlyArray<StatusPageTarget> = [
	{
		id: "0199a010-0000-7000-8000-000000000001",
		name: "Acme status",
		components: [
			{ id: "0199a011-0000-7000-8000-000000000001", name: "Checkout" },
			{ id: "0199a011-0000-7000-8000-000000000002", name: "Payments" },
		],
	},
]

const decodeGraph = Schema.decodeUnknownSync(AlertFlowGraph)

/** The mockup's flow: two correlated signals, a gate, a wait, investigate, a branch, then route. */
export const OUTAGE_GRAPH = decodeGraph({
	nodes: [
		{ id: "errors", kind: "signal", rule_id: ruleId(1) },
		{ id: "latency", kind: "signal", rule_id: ruleId(2) },
		{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: ["http.route"] },
		{
			id: "not_deploying",
			kind: "gate",
			conditions: [
				{ type: "deploy", service_name: "checkout", within_minutes: 15 },
				{ type: "maintenance" },
			],
		},
		{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
		{
			id: "context",
			kind: "gather",
			items: [
				{ type: "top_failing_routes", limit: 5 },
				{ type: "recent_deploys", limit: 3 },
			],
		},
		{
			id: "investigate",
			kind: "investigate",
			timeout_minutes: 5,
			classify: { question: "Where is the fault?", choices: ["upstream_provider", "our_code"] },
		},
		{
			id: "route",
			kind: "branch",
			paths: [
				{
					id: "upstream",
					when: [{ field: "diagnosis.classification", op: "eq", value: "upstream_provider" }],
				},
			],
		},
		{
			id: "tell_payments",
			kind: "notify",
			destination_ids: [DESTINATION_IDS.payments],
			severity: "warning",
		},
		{ id: "page", kind: "page", escalation_chain_id: chainUuid(1), severity: "critical" },
		{ id: "recovered", kind: "end", outcome: "recovered" },
	],
	edges: [
		{ from: "errors", to: "both" },
		{ from: "latency", to: "both" },
		{ from: "both.met", to: "not_deploying" },
		{ from: "not_deploying.pass", to: "confirm" },
		{ from: "confirm.holds", to: "context" },
		{ from: "confirm.recovered", to: "recovered" },
		{ from: "context", to: "investigate" },
		{ from: "investigate.diagnosis", to: "route" },
		{ from: "investigate.timeout", to: "page" },
		{ from: "route.upstream", to: "tell_payments" },
		{ from: "route.otherwise", to: "page" },
	],
})

/** The flow with two mistakes: a notify with nothing picked, and the investigation cut off. */
export const BROKEN_GRAPH = decodeGraph({
	nodes: [
		...OUTAGE_GRAPH.nodes,
		{
			id: "notify",
			kind: "notify",
			destination_ids: ["00000000-0000-0000-0000-000000000000"],
			severity: "critical",
		},
	],
	edges: [
		...Arr.filter(OUTAGE_GRAPH.edges, (edge) => edge.from !== "context"),
		{ from: "route.upstream", to: "notify" },
	],
})

export const FLOW_ID = Schema.decodeSync(AlertFlowId)("0199a020-0000-7000-8000-000000000001")
const SECOND_FLOW_ID = Schema.decodeSync(AlertFlowId)("0199a020-0000-7000-8000-000000000002")
const rule = Schema.decodeSync(AlertRuleId)

export const FLOW: V2AlertFlow = {
	id: FLOW_ID,
	object: "alert_flow",
	name: "Checkout outage",
	description: null,
	enabled: true,
	mode: "live",
	version: 3,
	graph: OUTAGE_GRAPH,
	rule_ids: [rule(ruleId(1)), rule(ruleId(2))],
	summary: "",
	warnings: [],
	created_at: "2026-11-28T09:00:00.000Z",
	updated_at: "2026-12-01T09:00:00.000Z",
	last_run: {
		id: Schema.decodeSync(AlertFlowRunId)("0199a021-0000-7000-8000-000000000001"),
		status: "incident_open",
		started_at: "2026-12-01T09:02:00.000Z",
	},
}

export const FLOWS: ReadonlyArray<V2AlertFlow> = [
	FLOW,
	{
		...FLOW,
		id: SECOND_FLOW_ID,
		name: "Payments webhooks, repeat offender",
		enabled: false,
		version: 1,
		graph: decodeGraph({
			nodes: [
				{ id: "trigger", kind: "signal", rule_id: ruleId(2) },
				{
					id: "notify",
					kind: "notify",
					destination_ids: [DESTINATION_IDS.payments],
					severity: "warning",
				},
			],
			edges: [{ from: "trigger", to: "notify" }],
		}),
		rule_ids: [rule(ruleId(2))],
		updated_at: "2026-11-30T16:20:00.000Z",
		last_run: null,
	},
]

const at = (minute: number, second = 0) =>
	`2026-12-01T09:${Str.padStart(2, "0")(String(2 + minute))}:${Str.padStart(2, "0")(String(second))}.000Z`

export const RUN: V2AlertFlowRun = {
	id: Schema.decodeSync(AlertFlowRunId)("0199a021-0000-7000-8000-000000000001"),
	object: "alert_flow_run",
	flow_id: FLOW_ID,
	version: 3,
	mode: "live",
	status: "incident_open",
	group_key: "/api/pay",
	trigger_rule_id: rule(ruleId(1)),
	trigger_node_id: "errors",
	incident_id: Schema.decodeSync(AlertIncidentId)(INCIDENT_ID),
	investigation_id: null,
	waiting: [],
	context: {
		trigger: { value: 0.087, severity: "critical", group_key: "/api/pay" },
		signals: { errors: { value: 0.087 }, latency: { value: 1.41 } },
		gather: { context: { count: 5 } },
		diagnosis: {
			status: "diagnosed",
			classification: "our_code",
			confidence: "high",
			headline: "A bad deploy of checkout 2.41",
		},
	},
	steps: [
		{
			node_id: "errors",
			port: "out",
			outcome: "passed",
			detail: "8.7% for 5m on /api/pay",
			output: null,
			started_at: at(0),
			ended_at: at(0),
		},
		{
			node_id: "latency",
			port: "out",
			outcome: "passed",
			detail: "p99 1.41s",
			output: null,
			started_at: at(0, 40),
			ended_at: at(0, 40),
		},
		{
			node_id: "both",
			port: "met",
			outcome: "passed",
			detail: "Both within 1m, matched on /api/pay",
			output: null,
			started_at: at(0, 40),
			ended_at: at(0, 42),
		},
		{
			node_id: "not_deploying",
			port: "pass",
			outcome: "passed",
			detail: "No checkout deploy in 15m",
			output: null,
			started_at: at(0, 42),
			ended_at: at(0, 42),
		},
		{
			node_id: "confirm",
			port: "holds",
			outcome: "passed",
			detail: "Still 7.9% after 3m",
			output: null,
			started_at: at(0, 42),
			ended_at: at(3, 42),
		},
		{
			node_id: "context",
			port: "out",
			outcome: "passed",
			detail: "5 routes, 3 deploys",
			output: { count: 5 },
			started_at: at(3, 42),
			ended_at: at(4, 3),
		},
		{
			node_id: "investigate",
			port: "diagnosis",
			outcome: "passed",
			detail: "our_code, high confidence",
			output: null,
			started_at: at(4, 3),
			ended_at: at(8, 5),
		},
		{
			node_id: "route",
			port: "otherwise",
			outcome: "passed",
			detail: "No path matched",
			output: null,
			started_at: at(8, 5),
			ended_at: at(8, 5),
		},
		{
			node_id: "page",
			port: "out",
			outcome: "sent",
			detail: "Paged Checkout primary at critical",
			output: null,
			started_at: at(8, 5),
			ended_at: at(8, 9),
		},
	],
	started_at: at(0),
	ended_at: null,
}

export const FIXTURE_DESTINATION = Schema.decodeSync(AlertDestinationId)(DESTINATION_IDS.checkout)

/** A 7-day replay of the outage flow: 41 error-rate breaches, 6 with payments slow too, 3 pages. */
export const BACKTEST: V2AlertFlowBacktest = {
	object: "alert_flow_backtest",
	days: 7,
	runs: 41,
	incidents_opened: 3,
	rule_incidents: 50,
	nodes: [
		{ node_id: "errors", reached: 41 },
		{ node_id: "latency", reached: 9 },
		{ node_id: "both", reached: 41 },
		{ node_id: "not_deploying", reached: 6 },
		{ node_id: "confirm", reached: 4 },
		{ node_id: "recovered", reached: 1 },
		{ node_id: "context", reached: 3 },
		{ node_id: "investigate", reached: 3 },
		{ node_id: "route", reached: 3 },
		{ node_id: "tell_payments", reached: 0 },
		{ node_id: "page", reached: 3 },
	],
	edges: [
		{ from: "errors", to: "both", count: 41 },
		{ from: "latency", to: "both", count: 9 },
		{ from: "both.met", to: "not_deploying", count: 6 },
		{ from: "not_deploying.pass", to: "confirm", count: 4 },
		{ from: "confirm.holds", to: "context", count: 3 },
		{ from: "confirm.recovered", to: "recovered", count: 1 },
		{ from: "context", to: "investigate", count: 3 },
		{ from: "investigate.diagnosis", to: "route", count: 3 },
		{ from: "investigate.timeout", to: "page", count: 0 },
		{ from: "route.upstream", to: "tell_payments", count: 0 },
		{ from: "route.otherwise", to: "page", count: 3 },
	],
	stopped: [
		{ node_id: "both", port: "not_met", count: 35 },
		{ node_id: "not_deploying", port: "suppressed", count: 2 },
	],
	notes: [
		"Investigations are not run: runs take their diagnosis output, and branches on diagnosis take otherwise.",
	],
}
