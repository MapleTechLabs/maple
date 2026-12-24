/** Alert flow reads: the org's flows, one flow, its runs, one run, and the status pages a step can open. */
import { ACTIVE_ALERT_FLOW_RUN_STATUSES } from "@maple/domain/alert-flows"
import { AlertFlowId, AlertFlowRunId } from "@maple/domain/http"
import { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { Command, Query } from "effect/ui"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	listFlowRuns,
	listFlows,
	listStatusPageTargets,
	retrieveFlow,
	retrieveFlowRun,
	StatusPageTarget,
} from "../pages/alerts/model/flows/data"
import { StatusPagesTag } from "./status-pages"

/** Every read of alert flows and their runs; a flow write invalidates it. */
export const AlertFlowsTag = Query.Tag("alertFlows")

/** Every flow the org has, each with its latest run. */
export class ListAlertFlows extends Query.Service<ListAlertFlows>()("maple/ListAlertFlows", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2AlertFlow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(() => listFlows)
}

/** One flow. */
export class RetrieveAlertFlow extends Query.Service<RetrieveAlertFlow>()("maple/RetrieveAlertFlow", {
	args: { orgId: Schema.String, flowId: AlertFlowId },
	success: V2AlertFlow,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(({ flowId }) => retrieveFlow(flowId))
}

/** A flow's newest runs, newest first. */
export class ListAlertFlowRuns extends Query.Service<ListAlertFlowRuns>()("maple/ListAlertFlowRuns", {
	args: { orgId: Schema.String, flowId: AlertFlowId, limit: Schema.Number },
	success: Schema.Array(V2AlertFlowRun),
	error: LoadFailure,
	staleTime: "15 seconds",
	tags: [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(({ flowId, limit }) => listFlowRuns(flowId, limit))
}

/** One run, with its steps. */
/**
 * A run that is waiting or diagnosing moves on by itself. Judged by the last run that loaded, so one
 * failed refresh does not end the polling.
 */
export const flowRunRefetchInterval = (result: AsyncResult.AsyncResult<V2AlertFlowRun, LoadFailure>) =>
	Option.exists(AsyncResult.value(result), (run) =>
		Arr.some(ACTIVE_ALERT_FLOW_RUN_STATUSES, (status) => status === run.status),
	)
		? "15 seconds"
		: undefined

export class RetrieveAlertFlowRun extends Query.Service<RetrieveAlertFlowRun>()(
	"maple/RetrieveAlertFlowRun",
	{
		args: { orgId: Schema.String, runId: AlertFlowRunId },
		success: V2AlertFlowRun,
		error: LoadFailure,
		staleTime: "15 seconds",
		refetchInterval: flowRunRefetchInterval,
		tags: [AlertFlowsTag],
	},
) {
	static readonly layer = this.toLayer(({ runId }) => retrieveFlowRun(runId))
}

/** Each status page with its components, for the status page step's pickers. */
export class ListStatusPageTargets extends Query.Service<ListStatusPageTargets>()(
	"maple/ListStatusPageTargets",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(StatusPageTarget),
		error: LoadFailure,
		staleTime: "60 seconds",
		tags: [StatusPagesTag],
	},
) {
	static readonly layer = this.toLayer(() => listStatusPageTargets)
}

/** Reads the flows again (Try again, or after a write elsewhere). */
export class RefreshAlertFlows extends Command.Service<RefreshAlertFlows>()("alertFlows/Refresh", {
	invalidates: () => [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
