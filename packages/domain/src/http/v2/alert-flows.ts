import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { AlertFlowId, AlertFlowRunId } from "@maple/primitives"
import { AlertForbiddenError, AlertPersistenceError } from "../alerts"
import {
	AlertFlowDescription,
	AlertFlowInvalidError,
	AlertFlowIssue,
	AlertFlowMode,
	AlertFlowName,
	AlertFlowNotFoundError,
	AlertFlowRunNotFoundError,
	AlertFlowRunStatus,
	AlertFlowsDisabledError,
	AlertFlowStepOutcome,
	makeAlertFlowSchemas,
} from "../alert-flows"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp, wireExample } from "./envelopes"
import { V2ParameterInvalid } from "./errors"
import { V2ManagedWarehouseErrors } from "./query-errors"
import { PublicId, PublicIdPrefixes } from "./public-id"
import { publicErrors } from "./public-error"
import {
	AlertDestinationPublicId,
	AlertIncidentPublicId,
	AlertRulePublicId,
	EscalationChainPublicId,
	InvestigationPublicId,
} from "./resource-ids"
import { StatusPageComponentPublicId, StatusPagePublicId } from "./status-pages"
import { EndpointAccess, handlerChecks, requires } from "../endpoint-access"

export const AlertFlowPublicId = PublicId(PublicIdPrefixes.alertFlow, AlertFlowId)
export const AlertFlowRunPublicId = PublicId(PublicIdPrefixes.alertFlowRun, AlertFlowRunId)

/** The graph on the wire: the same document, with public ids (`alrt_…`, `dest_…`) in place of UUIDs. */
const wire = makeAlertFlowSchemas({
	rule: AlertRulePublicId,
	destination: AlertDestinationPublicId,
	chain: EscalationChainPublicId,
	statusPage: StatusPagePublicId,
	component: StatusPageComponentPublicId,
})

export const V2AlertFlowGraph = wire.graph.annotate({
	identifier: "AlertFlowGraph",
	title: "Alert flow graph",
	description:
		'Nodes and the edges between their ports. Edges are `{ from: "<node_id>.<port>", to: "<node_id>" }`; a bare node id means its `out` port. Ports: correlate `met`/`not_met`, gate `pass`/`suppressed`, wait `holds`/`recovered` (or `out` without recheck), investigate `diagnosis`/`timeout`, branch one per path id plus `otherwise`, end none, everything else `out`. A node runs at most once per run, so two edges into one node merge. No loops.',
})
export type V2AlertFlowGraph = typeof V2AlertFlowGraph.Type

const exampleGraph = {
	nodes: [
		{ id: "errors", kind: "signal", rule_id: "alrt_pJsL1o13V4GRjetnBTaWLv" },
		{ id: "latency", kind: "signal", rule_id: "alrt_8Wv5nE2qkTgNqM3ZJ7fYxu" },
		{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: [] },
		{
			id: "not_deploying",
			kind: "gate",
			conditions: [{ type: "deploy", service_name: "checkout", within_minutes: 15 }],
		},
		{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
		{ id: "page", kind: "page", escalation_chain_id: "esc_gQtGH2s65G6a7sJmuayXL6", severity: "critical" },
	],
	edges: [
		{ from: "errors", to: "both" },
		{ from: "latency", to: "both" },
		{ from: "both.met", to: "not_deploying" },
		{ from: "not_deploying.pass", to: "confirm" },
		{ from: "confirm.holds", to: "page" },
	],
} as const

const V2AlertFlowIssue = AlertFlowIssue.annotate({
	identifier: "AlertFlowIssue",
	title: "Alert flow issue",
	description:
		"A problem with a graph. `node_id` names the node to fix, or is `null` for the graph as a whole.",
})

const flowExample = {
	id: "aflow_5hJ2kVtQm8nXcR3yLpWz9A",
	object: "alert_flow",
	name: "Checkout outage, correlated",
	description: null,
	enabled: true,
	mode: "live",
	version: 3,
	graph: exampleGraph,
	rule_ids: ["alrt_pJsL1o13V4GRjetnBTaWLv", "alrt_8Wv5nE2qkTgNqM3ZJ7fYxu"],
	summary: "errors: Checkout error rate breaches\n  both: all its signals breach within 10m",
	warnings: [],
	created_at: "2026-12-01T09:00:00.000Z",
	updated_at: "2026-12-01T09:00:00.000Z",
	last_run: {
		id: "afrun_Bq7cN1vXk2mJ8sRtYw4LpE",
		status: "completed",
		started_at: "2026-12-01T10:12:00.000Z",
	},
} as const

export const V2AlertFlowLastRun = Schema.Struct({
	id: AlertFlowRunPublicId,
	status: AlertFlowRunStatus,
	started_at: Timestamp,
}).annotate({ identifier: "AlertFlowLastRun", title: "Alert Flow Last Run" })

export const V2AlertFlow = Schema.Struct({
	id: AlertFlowPublicId,
	object: Schema.Literal("alert_flow").annotate({ description: 'Always `"alert_flow"`.' }),
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	enabled: Schema.Boolean.annotate({
		description: "A disabled flow starts no runs and its rules notify on their own again.",
	}),
	mode: AlertFlowMode,
	version: Schema.Number.annotate({
		description: "Bumped by every graph change. A run keeps the version it started on.",
	}),
	graph: V2AlertFlowGraph,
	rule_ids: Schema.Array(AlertRulePublicId).annotate({
		description:
			"Rules the signal nodes read. While the flow is enabled and live these rules still evaluate but open no incident of their own: the flow decides. A shadow flow leaves them alerting.",
	}),
	summary: Schema.String.annotate({ description: "The graph as indented sentences, one node per line." }),
	warnings: Schema.Array(V2AlertFlowIssue),
	created_at: Timestamp,
	updated_at: Timestamp,
	last_run: Schema.NullOr(V2AlertFlowLastRun).annotate({
		description: "The flow's latest run, or null when it has never run.",
	}),
}).annotate({
	identifier: "AlertFlow",
	title: "Alert Flow",
	description:
		"A multi-step alert: when its signal rules breach, a run walks the graph (correlate, gate, wait, gather, investigate, branch) and takes actions (notify, page, status page). One incident per run.",
	examples: [wireExample(flowExample)],
})
export type V2AlertFlow = typeof V2AlertFlow.Type

export const V2AlertFlowCreateParams = Schema.Struct({
	name: AlertFlowName,
	description: Schema.optionalKey(Schema.NullOr(AlertFlowDescription)),
	enabled: Schema.optionalKey(Schema.Boolean),
	mode: Schema.optionalKey(
		AlertFlowMode.annotate({
			description:
				"Defaults to `shadow`: the flow records what it would send until switched to `live`.",
		}),
	),
	graph: V2AlertFlowGraph,
}).annotate({
	identifier: "AlertFlowCreateParams",
	title: "Create alert flow",
	description:
		"Fails with an `invalid_request_error` listing every issue when the graph is malformed or names a rule, destination, chain or status page your organization does not have.",
	examples: [wireExample({ name: flowExample.name, graph: exampleGraph })],
})
export type V2AlertFlowCreateParams = typeof V2AlertFlowCreateParams.Type

export const V2AlertFlowUpdateParams = Schema.Struct({
	name: Schema.optionalKey(AlertFlowName),
	description: Schema.optionalKey(Schema.NullOr(AlertFlowDescription)),
	enabled: Schema.optionalKey(Schema.Boolean),
	mode: Schema.optionalKey(AlertFlowMode),
	graph: Schema.optionalKey(
		V2AlertFlowGraph.annotate({ description: "Replaces the whole graph and bumps `version`." }),
	),
}).annotate({
	identifier: "AlertFlowUpdateParams",
	title: "Update alert flow",
	description:
		"Omitted fields are unchanged. Runs already under way finish on the version they started with.",
	examples: [wireExample({ mode: "shadow" })],
})
export type V2AlertFlowUpdateParams = typeof V2AlertFlowUpdateParams.Type

export const V2AlertFlowValidateParams = Schema.Struct({ graph: V2AlertFlowGraph }).annotate({
	identifier: "AlertFlowValidateParams",
	title: "Validate alert flow graph",
	examples: [wireExample({ graph: exampleGraph })],
})

export const V2AlertFlowValidation = Schema.Struct({
	object: Schema.Literal("alert_flow_validation"),
	valid: Schema.Boolean,
	issues: Schema.Array(V2AlertFlowIssue),
	warnings: Schema.Array(V2AlertFlowIssue),
	summary: Schema.String,
}).annotate({
	identifier: "AlertFlowValidation",
	title: "Alert flow validation",
	description: "Every issue that would refuse a save, warnings that would not, and the graph as sentences.",
	examples: [
		wireExample({
			object: "alert_flow_validation",
			valid: true,
			issues: [],
			warnings: [],
			summary: flowExample.summary,
		}),
	],
})
export type V2AlertFlowValidation = typeof V2AlertFlowValidation.Type

export const V2AlertFlowBacktestParams = Schema.Struct({
	graph: V2AlertFlowGraph,
	days: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 14 })).annotate({
			description: "Days of past checks to replay, 1 to 14. Defaults to 7.",
		}),
	),
}).annotate({
	identifier: "AlertFlowBacktestParams",
	title: "Backtest alert flow graph",
	description: "Takes a graph rather than a saved flow, so a draft can be backtested before it is saved.",
	examples: [wireExample({ graph: exampleGraph, days: 7 })],
})
export type V2AlertFlowBacktestParams = typeof V2AlertFlowBacktestParams.Type

export const V2AlertFlowBacktest = Schema.Struct({
	object: Schema.Literal("alert_flow_backtest"),
	days: Schema.Number,
	runs: Schema.Number.annotate({
		description: "Runs the flow would have started: signal breach episodes, one per group at a time.",
	}),
	incidents_opened: Schema.Number.annotate({
		description: "Runs that reached a notify, page or status page node.",
	}),
	rule_incidents: Schema.Number.annotate({
		description:
			"Incidents the signal rules would have opened on their own, one per breach episode per group.",
	}),
	nodes: Schema.Array(Schema.Struct({ node_id: Schema.String, reached: Schema.Number })).annotate({
		description: "Runs that reached each node.",
	}),
	edges: Schema.Array(
		Schema.Struct({ from: Schema.String, to: Schema.String, count: Schema.Number }),
	).annotate({ description: "Runs that took each edge, in graph order." }),
	stopped: Schema.Array(
		Schema.Struct({ node_id: Schema.String, port: Schema.String, count: Schema.Number }),
	).annotate({
		description:
			"Where runs that never acted stopped: an output leading nowhere, or an end node (`port` is its outcome).",
	}),
	notes: Schema.Array(Schema.String).annotate({
		description: "What the replay could not simulate (investigations, acknowledgements, silences).",
	}),
}).annotate({
	identifier: "AlertFlowBacktest",
	title: "Alert flow backtest",
	description:
		"What a graph would have done over past checks of its signal rules. No side effects: investigations and gathers are not run.",
	examples: [
		wireExample({
			object: "alert_flow_backtest",
			days: 7,
			runs: 4,
			incidents_opened: 1,
			rule_incidents: 9,
			nodes: [{ node_id: "errors", reached: 4 }],
			edges: [{ from: "errors", to: "both", count: 4 }],
			stopped: [{ node_id: "confirm", port: "recovered", count: 3 }],
			notes: [],
		}),
	],
})
export type V2AlertFlowBacktest = typeof V2AlertFlowBacktest.Type

export const V2AlertFlowDeleteResponse = Schema.Struct({
	id: AlertFlowPublicId,
	object: Schema.Literal("alert_flow"),
	deleted: Schema.Literal(true),
}).annotate({
	identifier: "AlertFlowDeleteResponse",
	title: "Alert flow delete response",
	examples: [wireExample({ id: flowExample.id, object: "alert_flow", deleted: true })],
})
export type V2AlertFlowDeleteResponse = typeof V2AlertFlowDeleteResponse.Type

export const V2AlertFlowRunStep = Schema.Struct({
	node_id: Schema.String,
	port: Schema.NullOr(Schema.String).annotate({
		description: "The output the node took, or `null` while it waits.",
	}),
	outcome: AlertFlowStepOutcome,
	detail: Schema.NullOr(Schema.String),
	output: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
	started_at: Timestamp,
	ended_at: Schema.NullOr(Timestamp),
}).annotate({ identifier: "AlertFlowRunStep", title: "Alert flow run step" })

const runExample = {
	id: "afrun_Bq7cN1vXk2mJ8sRtYw4LpE",
	object: "alert_flow_run",
	flow_id: flowExample.id,
	version: 3,
	mode: "live",
	status: "running",
	group_key: "/api/pay",
	trigger_rule_id: "alrt_pJsL1o13V4GRjetnBTaWLv",
	trigger_node_id: "errors",
	incident_id: null,
	investigation_id: null,
	waiting: [{ node_id: "confirm", wake_at: "2026-12-01T09:05:00.000Z" }],
	context: {},
	steps: [
		{
			node_id: "errors",
			port: "out",
			outcome: "passed",
			detail: "8.7% for 5m",
			output: null,
			started_at: "2026-12-01T09:02:00.000Z",
			ended_at: "2026-12-01T09:02:00.000Z",
		},
	],
	started_at: "2026-12-01T09:02:00.000Z",
	ended_at: null,
} as const

export const V2AlertFlowRun = Schema.Struct({
	id: AlertFlowRunPublicId,
	object: Schema.Literal("alert_flow_run"),
	flow_id: AlertFlowPublicId,
	version: Schema.Number,
	mode: AlertFlowMode,
	status: AlertFlowRunStatus,
	group_key: Schema.String,
	trigger_rule_id: AlertRulePublicId,
	trigger_node_id: Schema.String,
	incident_id: Schema.NullOr(AlertIncidentPublicId),
	investigation_id: Schema.NullOr(InvestigationPublicId),
	waiting: Schema.Array(Schema.Struct({ node_id: Schema.String, wake_at: Timestamp })),
	context: Schema.Record(Schema.String, Schema.Unknown).annotate({
		description: "What branches read: trigger values, signal values, gathered counts, the diagnosis.",
	}),
	steps: Schema.Array(V2AlertFlowRunStep),
	started_at: Timestamp,
	ended_at: Schema.NullOr(Timestamp),
}).annotate({
	identifier: "AlertFlowRun",
	title: "Alert Flow Run",
	description: "One walk through a flow, started when a signal breached for a group.",
	examples: [wireExample(runExample)],
})
export type V2AlertFlowRun = typeof V2AlertFlowRun.Type

const [forbidden, persistence, notFound, runNotFound, invalid, disabled] = publicErrors(
	AlertForbiddenError,
	AlertPersistenceError,
	AlertFlowNotFoundError,
	AlertFlowRunNotFoundError,
	AlertFlowInvalidError,
	AlertFlowsDisabledError,
)

export class V2AlertFlowsApiGroup extends HttpApiGroup.make("alertFlows")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: ListQuery,
			success: ListOf(V2AlertFlow).annotate({ identifier: "AlertFlowList", title: "Alert flow list" }),
			error: [V2ParameterInvalid.schema, persistence, disabled],
		})
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listAlertFlows",
					summary: "List alert flows",
					description:
						"Returns your organization's alert flows by name. Requires the `alerts:read` scope.",
				}),
			)
			.annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: AlertFlowPublicId },
			success: V2AlertFlow,
			error: [notFound, persistence, disabled],
		})
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getAlertFlow",
					summary: "Retrieve an alert flow",
					description: "Returns one flow by its `aflow_…` ID. Requires the `alerts:read` scope.",
				}),
			)
			.annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.post("validate", "/validate", {
			payload: V2AlertFlowValidateParams,
			success: V2AlertFlowValidation,
			error: [persistence, disabled],
		})
			.annotateMerge(
				OpenApi.annotations({
					identifier: "validateAlertFlow",
					summary: "Validate an alert flow graph",
					description:
						"Checks a graph without saving it: structure, and that every rule, destination, chain and status page exists in your organization. Requires the `alerts:read` scope.",
				}),
			)
			.annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.post("backtest", "/backtest", {
			payload: V2AlertFlowBacktestParams,
			success: V2AlertFlowBacktest,
			error: [invalid, persistence, disabled, ...V2ManagedWarehouseErrors],
		})
			.annotateMerge(
				OpenApi.annotations({
					identifier: "backtestAlertFlow",
					summary: "Backtest an alert flow graph",
					description:
						"Replays the graph over the last `days` of its signal rules' checks and reports runs, incidents, per-node and per-edge counts, and where runs stopped, against the incidents the rules would open on their own. Requires the `alerts:read` scope.",
				}),
			)
			.annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.post("create", "/", {
			payload: V2AlertFlowCreateParams,
			success: V2AlertFlow,
			error: [forbidden, invalid, persistence, disabled],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "createAlertFlow",
				summary: "Create an alert flow",
				description:
					"Creates a flow. A new flow starts in shadow; its signal rules stop opening incidents of their own while it is enabled and live. Requires a role that can manage alerts and the `alerts:write` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.patch("update", "/:id", {
			params: { id: AlertFlowPublicId },
			payload: V2AlertFlowUpdateParams,
			success: V2AlertFlow,
			error: [forbidden, invalid, notFound, persistence, disabled],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "updateAlertFlow",
				summary: "Update an alert flow",
				description:
					"Changes the name, mode, enabled state or graph. Requires the `alerts:write` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/:id", {
			params: { id: AlertFlowPublicId },
			success: V2AlertFlowDeleteResponse,
			error: [forbidden, notFound, persistence, disabled],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "deleteAlertFlow",
				summary: "Delete an alert flow",
				description:
					"Deletes a flow and cancels its runs. Open incidents it opened stay open until resolved. Requires the `alerts:write` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.get("listRuns", "/:id/runs", {
			params: { id: AlertFlowPublicId },
			query: ListQuery,
			success: ListOf(V2AlertFlowRun).annotate({
				identifier: "AlertFlowRunList",
				title: "Alert flow run list",
			}),
			error: [V2ParameterInvalid.schema, notFound, persistence, disabled],
		})
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listAlertFlowRuns",
					summary: "List a flow's runs",
					description: "Most recent first. Requires the `alerts:read` scope.",
				}),
			)
			.annotate(EndpointAccess, requires("telemetry:read")),
	)
	.prefix("/v2/alerts/flows")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Alert Flows",
			description:
				"Multi-step alerts built from alert rules: correlate signals, hold off during deploys, confirm, gather context, investigate, then route to the right people.",
		}),
	)
	.annotate(EndpointAccess, handlerChecks("alerts:manage")) {}

export class V2AlertFlowRunsApiGroup extends HttpApiGroup.make("alertFlowRuns")
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: AlertFlowRunPublicId },
			success: V2AlertFlowRun,
			error: [runNotFound, persistence, disabled],
		})
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getAlertFlowRun",
					summary: "Retrieve an alert flow run",
					description: "Returns one run with every step it took. Requires the `alerts:read` scope.",
				}),
			)
			.annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.post("cancel", "/:id/cancel", {
			params: { id: AlertFlowRunPublicId },
			success: V2AlertFlowRun,
			error: [forbidden, runNotFound, persistence, disabled],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "cancelAlertFlowRun",
				summary: "Cancel an alert flow run",
				description:
					"Stops a run where it is. An incident it opened stays open. Requires the `alerts:write` scope.",
			}),
		),
	)
	.prefix("/v2/alerts/flow_runs")
	.middleware(AuthorizationV2)
	.annotateMerge(OpenApi.annotations({ title: "Alert Flow Runs", description: "Runs of alert flows." }))
	.annotate(EndpointAccess, handlerChecks("alerts:manage")) {}
