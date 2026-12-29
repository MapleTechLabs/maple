/**
 * Effect service port (`AlertFlowPorts`) and step/diagnosis fact types for `AlertFlowWorkflow`.
 */
import type { FlowDiagnosisFacts, FlowRunContext } from "@maple/alerting-core/flows"
import type {
	AlertFlowGatherItem,
	AlertFlowGraph,
	AlertFlowNode,
	AlertFlowNodeOf,
	AlertFlowStepOutcome,
} from "@maple/domain/alert-flows"
import type { AlertFlowId, AlertFlowRunId, AlertIncidentId, AlertRuleId, OrgId } from "@maple/domain/http"
import type { InvestigationId } from "@maple/primitives"
import { Context, type Effect } from "effect"
import type { AlertFlowWorkflowPayload } from "./alert-flow-deferreds"
import type { StepProjectionWrite } from "./pg-workflow-engine"

export interface LoadedFlowFacts {
	readonly graph: AlertFlowGraph
	readonly flowName: string
	readonly ruleNames: ReadonlyMap<string, string>
	readonly stopReason: string | null
}

export interface SignalFacts {
	/** `signal_since` (or recent breach start within correlation window) by `${ruleId}\u0000${groupKey}`. */
	readonly signals: ReadonlyMap<string, number | null>
	readonly values: ReadonlyMap<string, { readonly value: number | null; readonly severity: string | null }>
}

export interface IncidentFact {
	readonly id: AlertIncidentId
	readonly status: string
	readonly acknowledgedAt: number | null
	readonly firstTriggeredAt: number
}

export type DiagnosisReadResult =
	| { readonly status: "pending" }
	| { readonly status: "failed" }
	| {
			readonly status: "done"
			readonly diagnosis: FlowDiagnosisFacts
			readonly landedAtMs: number
	  }

export type FlowActStepAction =
	| {
			readonly kind: "notify"
			readonly destinationIds: ReadonlyArray<AlertFlowNodeOf<"notify">["destination_ids"][number]>
	  }
	| { readonly kind: "page"; readonly chainId: AlertFlowNodeOf<"page">["escalation_chain_id"] }
	| {
			readonly kind: "status_page"
			readonly pageId: AlertFlowNodeOf<"status_page">["status_page_id"]
			readonly componentId: AlertFlowNodeOf<"status_page">["component_id"]
			readonly status: AlertFlowNodeOf<"status_page">["status"]
	  }

export interface FlowActStepOutcome {
	readonly outcome: AlertFlowStepOutcome
	readonly detail: string
	readonly incidentId: string | null
	readonly output: Record<string, unknown> | null
}

export interface AlertFlowPortsApi {
	readonly loadFlowFacts: (payload: AlertFlowWorkflowPayload) => Effect.Effect<LoadedFlowFacts | null>
	readonly readSignals: (
		payload: AlertFlowWorkflowPayload,
		ruleIds: ReadonlyArray<AlertRuleId>,
		sinceMs: number,
	) => Effect.Effect<SignalFacts>
	readonly isTriggerBreaching: (payload: AlertFlowWorkflowPayload) => Effect.Effect<boolean>
	readonly checkDeployInWindow: (
		orgId: OrgId,
		serviceName: string | null,
		withinMinutes: number,
		nowMs: number,
	) => Effect.Effect<boolean>
	readonly checkSilenced: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
		nowMs: number,
	) => Effect.Effect<{ readonly silenced: boolean; readonly maintenance: boolean }>
	readonly gatherItem: (
		orgId: OrgId,
		item: AlertFlowGatherItem,
		nowMs: number,
	) => Effect.Effect<{ readonly type: string; readonly lines: ReadonlyArray<string> }>
	readonly admitInvestigation: (
		payload: AlertFlowWorkflowPayload,
		flowName: string,
		ruleName: string,
		node: AlertFlowNodeOf<"investigate">,
		context: FlowRunContext,
		nowMs: number,
	) => Effect.Effect<{ readonly investigationId: InvestigationId; readonly startedAtMs: number } | null>
	readonly kickoffInvestigation: (
		payload: AlertFlowWorkflowPayload,
		flowName: string,
		ruleName: string,
		node: AlertFlowNodeOf<"investigate">,
		context: FlowRunContext,
		investigationId: InvestigationId,
		nowMs: number,
	) => Effect.Effect<"started" | "unavailable">
	readonly readDiagnosis: (
		orgId: OrgId,
		investigationId: InvestigationId,
		node: AlertFlowNodeOf<"investigate">,
	) => Effect.Effect<DiagnosisReadResult>
	readonly act: (
		payload: AlertFlowWorkflowPayload,
		flowName: string,
		node: AlertFlowNode,
		action: FlowActStepAction,
		severity: "warning" | "critical",
		context: FlowRunContext,
		nowMs: number,
		idempotencyKey?: string,
	) => Effect.Effect<FlowActStepOutcome>
	readonly readIncident: (orgId: OrgId, runId: AlertFlowRunId) => Effect.Effect<IncidentFact | null>
	readonly countRepeatedIncidents: (
		orgId: OrgId,
		flowId: AlertFlowId,
		withinMinutes: number,
		limit: number,
		nowMs: number,
	) => Effect.Effect<number>
	/** `recovered`: the trigger is back within its threshold, not ended for another reason. */
	readonly resolveRunIncident: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		note: string,
		recovered: boolean,
	) => Effect.Effect<void>
	/** Records a waiting step projection (best-effort, non-journaled) when a node suspends. */
	readonly noteWaitingStep: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		step: StepProjectionWrite,
	) => Effect.Effect<void>
}

export class AlertFlowPorts extends Context.Service<AlertFlowPorts, AlertFlowPortsApi>()(
	"@maple/backend/alerts/AlertFlowPorts",
) {}
