import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertFlowGraph,
	AlertFlowMode,
	AlertFlowRunStatus,
	AlertFlowStepOutcome,
} from "@maple/domain/alert-flows"
import {
	AlertFlowId,
	AlertFlowRunId,
	AlertIncidentId,
	AlertRuleId,
	InvestigationId,
	OrgId,
} from "@maple/primitives"
import { Schema } from "effect"

/**
 * Multi-step alert flows (docs/multi-step-alerts-plan.md). The row holds the current graph; every
 * save also writes an `alert_flow_versions` row, and a run reads the version it started on.
 */
export const AlertFlows = PG.table("alert_flows", {
	columns: {
		id: PG.brand(PG.text, AlertFlowId),
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		name: PG.text,
		description: PG.nullable(PG.text),
		enabled: PG.column(PG.bool, { default: true }),
		mode: PG.brand(PG.text, AlertFlowMode),
		version: PG.column(PG.int4, { default: 1 }),
		graphJson: PG.column(PG.jsonb(AlertFlowGraph), { name: "graph_json" }),
		/** Rules the graph's signal nodes read, kept beside the graph so the scheduler can index them. */
		ruleIdsJson: PG.column(PG.jsonb(Schema.Array(AlertRuleId)), { name: "rule_ids_json", default: [] }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
		createdBy: PG.column(PG.text, { name: "created_by" }),
		updatedBy: PG.column(PG.text, { name: "updated_by" }),
	},
	primaryKey: ["id"],
	indexes: [PG.index("alert_flows_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

export type AlertFlowRow = PG.SelectRowOf<typeof AlertFlows>

export const AlertFlowVersions = PG.table("alert_flow_versions", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		flowId: PG.column(PG.brand(PG.text, AlertFlowId), { name: "flow_id" }),
		version: PG.int4,
		graphJson: PG.column(PG.jsonb(AlertFlowGraph), { name: "graph_json" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		createdBy: PG.column(PG.text, { name: "created_by" }),
	},
	primaryKey: { columns: ["flowId", "version"], name: "alert_flow_versions_flow_id_version_pk" },
	indexes: [PG.index("alert_flow_versions_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

export type AlertFlowVersionRow = PG.SelectRowOf<typeof AlertFlowVersions>

/** Token positions (`FlowTokenState` in `@maple/alerting-core/flows`). */
export const AlertFlowRunTokens = Schema.Struct({
	tokens: Schema.Array(
		Schema.Struct({ nodeId: Schema.String, enteredAtMs: Schema.Number, wakeAtMs: Schema.Number }),
	),
	visited: Schema.Array(Schema.String),
})

const alertFlowRunsColumns = {
	id: PG.brand(PG.text, AlertFlowRunId),
	orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
	flowId: PG.column(PG.brand(PG.text, AlertFlowId), { name: "flow_id" }),
	version: PG.int4,
	mode: PG.brand(PG.text, AlertFlowMode),
	/** The triggering signal's group; one active run per (flow, group). */
	groupKey: PG.column(PG.text, { name: "group_key" }),
	triggerRuleId: PG.column(PG.brand(PG.text, AlertRuleId), { name: "trigger_rule_id" }),
	triggerNodeId: PG.column(PG.text, { name: "trigger_node_id" }),
	status: PG.brand(PG.text, AlertFlowRunStatus),
	tokensJson: PG.column(PG.jsonb(AlertFlowRunTokens), { name: "tokens_json" }),
	/** `FlowRunContext`: what branches and templates read. Readers tolerate older shapes. */
	contextJson: PG.column(PG.jsonb(Schema.Record(Schema.String, Schema.Unknown)), { name: "context_json" }),
	incidentId: PG.column(PG.nullable(PG.brand(PG.text, AlertIncidentId)), { name: "incident_id" }),
	investigationId: PG.column(PG.nullable(PG.brand(PG.text, InvestigationId)), { name: "investigation_id" }),
	/** Earliest token wake-up; null once no token is left. The tick claims rows whose time has come. */
	nextWakeAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "next_wake_at" }),
	/** Lease: a tick owns the run until this plus the lease. `attempt` fences every write. */
	claimedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "claimed_at" }),
	attempt: PG.column(PG.int4, { default: 0 }),
	/** Advances in a row that failed; reset by every successful write. Not the fence. */
	failures: PG.column(PG.int4, { default: 0 }),
	acted: PG.column(PG.bool, { default: false }),
	/** 1 = legacy token runner, 2 = effect/workflow Postgres engine. */
	engineVersion: PG.column(PG.int4, { name: "engine_version", default: 1 }),
	startedAt: PG.column(PG.timestamptzMillis, { name: "started_at" }),
	endedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "ended_at" }),
	updatedAt: PG.column(PG.timestamptzMillis, { name: "updated_at" }),
}
type AlertFlowRunsColumns = PG.ColumnsOf<typeof alertFlowRunsColumns>

export const AlertFlowRuns = PG.table("alert_flow_runs", {
	columns: alertFlowRunsColumns,
	primaryKey: ["id"],
	indexes: [
		PG.index("alert_flow_runs_org_flow_idx", ["orgId", "flowId", "startedAt"]),
		PG.index("alert_flow_runs_incident_idx", ["incidentId"]),
		// Active diagnosis wake lookup from `InvestigationService.submitDiagnosis`.
		PG.index("alert_flow_runs_investigation_idx", ["orgId", "investigationId"], {
			where: `"investigation_id" is not null and "status" in ('running', 'incident_open')`,
		}),
		// The tick's scan: active runs only.
		PG.index("alert_flow_runs_due_idx", ["nextWakeAt"], {
			where: `"status" in ('running', 'incident_open')`,
		}),
		PG.uniqueIndex<AlertFlowRunsColumns>("alert_flow_runs_active_group_idx", ["flowId", "groupKey"], {
			where: ($) => $.status.in_("running", "incident_open"),
		}),
	],
	tenantColumn: "orgId",
})

export type AlertFlowRunRow = PG.SelectRowOf<typeof AlertFlowRuns>

/** What a node did in a run, for the run view and the canvas overlay. Written once per node. */
export const AlertFlowRunSteps = PG.table("alert_flow_run_steps", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		runId: PG.column(PG.brand(PG.text, AlertFlowRunId), { name: "run_id" }),
		nodeId: PG.column(PG.text, { name: "node_id" }),
		/** The port taken; null while waiting or when the node failed. */
		port: PG.nullable(PG.text),
		outcome: PG.brand(PG.text, AlertFlowStepOutcome),
		/** One line for the run view: "deploy of checkout 6m ago", "sent to #payments". */
		detail: PG.nullable(PG.text),
		outputJson: PG.column(PG.nullable(PG.jsonb(Schema.Record(Schema.String, Schema.Unknown))), {
			name: "output_json",
		}),
		startedAt: PG.column(PG.timestamptzMillis, { name: "started_at" }),
		endedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "ended_at" }),
	},
	primaryKey: { columns: ["runId", "nodeId"], name: "alert_flow_run_steps_run_id_node_id_pk" },
	indexes: [PG.index("alert_flow_run_steps_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

export type AlertFlowRunStepRow = PG.SelectRowOf<typeof AlertFlowRunSteps>

/**
 * Durable activity journal for v2 (`effect/workflow`) alert flow runs. Each completed activity
 * commits its encoded Exit here in the same fenced transaction as its domain writes and step log,
 * so retries replay memoized results instead of re-running side effects or re-evaluating gates.
 */
export const AlertFlowActivities = PG.table("alert_flow_activities", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		runId: PG.column(PG.brand(PG.text, AlertFlowRunId), { name: "run_id" }),
		name: PG.text,
		attempt: PG.int4,
		exitJson: PG.column(PG.jsonb(Schema.Unknown), { name: "exit_json" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
	},
	primaryKey: { columns: ["runId", "name", "attempt"], name: "alert_flow_activities_pk" },
	indexes: [PG.index("alert_flow_activities_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

export type AlertFlowActivityRow = PG.SelectRowOf<typeof AlertFlowActivities>

/**
 * Durable clocks, external event deferreds (diagnosis, resolve, ack, correlated breach), and
 * interrupt signals for v2 (`effect/workflow`) alert flow runs.
 */
export const AlertFlowDeferreds = PG.table("alert_flow_deferreds", {
	columns: {
		orgId: PG.column(PG.brand(PG.text, OrgId), { name: "org_id" }),
		runId: PG.column(PG.brand(PG.text, AlertFlowRunId), { name: "run_id" }),
		name: PG.text,
		/** Optional node id waiting on this clock/deferred, for `AlertFlowRunDocument.waiting`. */
		nodeId: PG.column(PG.nullable(PG.text), { name: "node_id" }),
		exitJson: PG.column(PG.nullable(PG.jsonb(Schema.Unknown)), { name: "exit_json" }),
		/** When a durable clock fires; null for event-driven deferreds. */
		deliverAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "deliver_at" }),
		createdAt: PG.column(PG.timestamptzMillis, { name: "created_at" }),
		completedAt: PG.column(PG.nullable(PG.timestamptzMillis), { name: "completed_at" }),
	},
	primaryKey: { columns: ["runId", "name"], name: "alert_flow_deferreds_pk" },
	indexes: [PG.index("alert_flow_deferreds_org_idx", ["orgId"])],
	tenantColumn: "orgId",
})

export type AlertFlowDeferredRow = PG.SelectRowOf<typeof AlertFlowDeferreds>
