import type { AlertFlowGraph, AlertFlowNode } from "@maple/domain/alert-flows"
import type { AlertRuleDocument } from "@maple/domain/http"
import { Array as Arr, Option } from "effect"
import { UNSET_CHAIN, UNSET_DESTINATION, UNSET_RULE } from "./graph"

// Flow templates: starting graphs whose signals, destinations and chains the person picks.
// Not demo data: every reference is unset until chosen.

export interface FlowTemplate {
	readonly id: string
	readonly name: string
	readonly description: string
	readonly graph: AlertFlowGraph
}

export const FLOW_TEMPLATES: ReadonlyArray<FlowTemplate> = [
	{
		id: "correlated-outage",
		name: "Correlated outage",
		description: "Page once when two signals breach within 10 minutes of each other, not twice.",
		graph: {
			nodes: [
				{ id: "errors", kind: "signal", rule_id: UNSET_RULE },
				{ id: "latency", kind: "signal", rule_id: UNSET_RULE },
				{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: [] },
				{ id: "page", kind: "page", escalation_chain_id: UNSET_CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "errors", to: "both" },
				{ from: "latency", to: "both" },
				{ from: "both.met", to: "page" },
			],
		},
	},
	{
		id: "confirm-before-paging",
		name: "Confirm before paging",
		description: "Skip deploys and maintenance, wait 3 minutes, and page only if it still holds.",
		graph: {
			nodes: [
				{ id: "trigger", kind: "signal", rule_id: UNSET_RULE },
				{
					id: "not_deploying",
					kind: "gate",
					conditions: [
						{ type: "deploy", service_name: null, within_minutes: 15 },
						{ type: "maintenance" },
					],
				},
				{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
				{ id: "page", kind: "page", escalation_chain_id: UNSET_CHAIN, severity: "critical" },
				{ id: "recovered", kind: "end", outcome: "recovered" },
			],
			edges: [
				{ from: "trigger", to: "not_deploying" },
				{ from: "not_deploying.pass", to: "confirm" },
				{ from: "confirm.holds", to: "page" },
				{ from: "confirm.recovered", to: "recovered" },
			],
		},
	},
	{
		id: "investigate-then-route",
		name: "Investigate, then route",
		description: "Gather context, run an investigation, and route on what it finds.",
		graph: {
			nodes: [
				{ id: "trigger", kind: "signal", rule_id: UNSET_RULE },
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
					classify: {
						question: "Is the cause an upstream provider?",
						choices: ["upstream", "ours"],
					},
				},
				{
					id: "route",
					kind: "branch",
					paths: [
						{
							id: "upstream",
							when: [{ field: "diagnosis.classification", op: "eq", value: "upstream" }],
						},
					],
				},
				{
					id: "tell_team",
					kind: "notify",
					destination_ids: [UNSET_DESTINATION],
					severity: "warning",
				},
				{ id: "page", kind: "page", escalation_chain_id: UNSET_CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "trigger", to: "context" },
				{ from: "context", to: "investigate" },
				{ from: "investigate.diagnosis", to: "route" },
				{ from: "investigate.timeout", to: "page" },
				{ from: "route.upstream", to: "tell_team" },
				{ from: "route.otherwise", to: "page" },
			],
		},
	},
	{
		id: "repeat-offender",
		name: "Repeat offender",
		description: "Notify as usual, and page when this flow opens 3 incidents in a day.",
		graph: {
			nodes: [
				{ id: "trigger", kind: "signal", rule_id: UNSET_RULE },
				{ id: "notify", kind: "notify", destination_ids: [UNSET_DESTINATION], severity: "warning" },
				{
					id: "repeats",
					kind: "incident_event",
					event: { type: "repeated", count: 3, within_minutes: 1440 },
				},
				{ id: "page", kind: "page", escalation_chain_id: UNSET_CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "trigger", to: "notify" },
				{ from: "repeats", to: "page" },
			],
		},
	},
]

export const templateById = (id: string): FlowTemplate | undefined =>
	Option.getOrUndefined(Arr.findFirst(FLOW_TEMPLATES, (template) => template.id === id))

/**
 * A flow doing what `rule` does today: the rule as its signal, wired to a notify node per tier with
 * that tier's destinations at its severity, and a page node for a tier that starts a chain.
 */
export const graphFromRule = (rule: AlertRuleDocument): AlertFlowGraph => {
	const tiers = Arr.map(rule.thresholds, (tier) => {
		const notify: ReadonlyArray<AlertFlowNode> = Arr.isReadonlyArrayNonEmpty(tier.destinationIds)
			? [
					{
						id: `notify_${tier.severity}`,
						kind: "notify",
						destination_ids: tier.destinationIds,
						severity: tier.severity,
					},
				]
			: []
		const chain = tier.escalationChainId ?? null
		const page: ReadonlyArray<AlertFlowNode> =
			chain === null
				? []
				: [
						{
							id: `page_${tier.severity}`,
							kind: "page",
							escalation_chain_id: chain,
							severity: tier.severity,
						},
					]
		return [...notify, ...page]
	})
	const actions = Arr.flatten(tiers)
	const steps: ReadonlyArray<AlertFlowNode> = Arr.isReadonlyArrayNonEmpty(actions)
		? actions
		: [{ id: "notify", kind: "notify", destination_ids: [UNSET_DESTINATION], severity: rule.severity }]
	return {
		nodes: [{ id: "trigger", kind: "signal", rule_id: rule.id }, ...steps],
		edges: Arr.map(steps, (step) => ({ from: "trigger", to: step.id })),
	}
}
