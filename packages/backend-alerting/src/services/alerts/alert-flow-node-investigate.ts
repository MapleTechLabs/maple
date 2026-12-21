/**
 * Durable evaluator for `investigate` nodes in `AlertFlowWorkflow`.
 */
import { decideInvestigate, type FlowDiagnosisFacts } from "@maple/alerting-core/flows"
import type { AlertFlowNodeOf } from "@maple/domain/alert-flows"
import { Duration, Effect, Exit, Number as Num, Option, Schema } from "effect"
import { Activity, DurableClock, DurableDeferred, WorkflowEngine } from "effect/workflow"
import {
	activityNameFor,
	applyDelta,
	attachProjection,
	currentDecisionNow,
	MINUTE,
	type ActiveNodeInput,
	type NodeEval,
	type ValueProvenance,
	type WorkflowNodeEnv,
	type WorkflowRuntimeContext,
} from "./alert-flow-context"
import {
	AdmitResultSchema,
	AlertFlowWorkflow,
	investigationDoneDeferred,
	InvestigationDonePayload,
	NodeActivityResultSchema,
} from "./alert-flow-deferreds"

const TIMEOUT_DIAGNOSIS: FlowDiagnosisFacts = {
	status: "timeout",
	confidence: null,
	severity: null,
	classification: null,
	headline: null,
	suspectedCause: null,
}

const recordUnavailableInvestigation = (
	activityName: string,
	nodeId: string,
	startedAtOverride: number | null,
	input: ActiveNodeInput,
	nextDiagMeta: ValueProvenance,
) =>
	Effect.gen(function* () {
		const nextContext = applyDelta(input.context, { diagnosis: TIMEOUT_DIAGNOSIS })
		yield* Activity.make({
			name: activityName,
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const detail = "no investigation: the daily budget or the agent was unavailable"
				yield* attachProjection(
					{
						nodeId,
						port: "timeout",
						outcome: "passed",
						detail,
						output: null,
						startedAt: startedAtOverride ?? nowMs,
						endedAt: nowMs,
					},
					nextContext,
				)
				return {
					port: "timeout",
					outcome: "passed" as const,
					detail,
					acted: false,
					incidentId: null,
				}
			}),
		})
		return {
			activated: true,
			takenPort: "timeout",
			acted: input.upstreamActed,
			incidentId: input.upstreamIncidentId,
			context: nextContext,
			signalMeta: input.upstreamSignalMeta,
			diagnosisMeta: nextDiagMeta,
		} satisfies NodeEval
	})

export const runInvestigateNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"investigate">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, executionId, facts, ports } = runtime
		const {
			phase,
			context,
			upstreamSignalMeta,
			upstreamDiagnosisMeta,
			upstreamActed,
			upstreamIncidentId,
		} = input
		const actName = (base: string) => activityNameFor(phase, base, node.id)
		const ruleName = facts.ruleNames.get(payload.triggerRuleId) ?? "an alert rule"
		const nextDiagMeta: ValueProvenance = {
			nodeId: node.id,
			depth: Num.increment(upstreamDiagnosisMeta?.depth ?? 0),
		}

		// Step 1 (transactional): admit quota & insert Investigations row once per node.
		const admitted = yield* Activity.make({
			name: actName(`inv:${node.id}:admit`),
			success: AdmitResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const started = yield* ports.admitInvestigation(
					payload,
					facts.flowName,
					ruleName,
					node,
					context,
					nowMs,
				)
				if (started !== null) {
					yield* attachProjection({
						nodeId: node.id,
						port: null,
						outcome: "waiting",
						detail: "investigating",
						output: null,
						startedAt: nowMs,
						endedAt: null,
					})
				}
				return started
			}),
		})

		if (admitted === null) {
			return yield* recordUnavailableInvestigation(
				actName(`inv:${node.id}:refused`),
				node.id,
				null,
				input,
				nextDiagMeta,
			)
		}

		// Step 2 (non-transactional DO RPC): kick off the turn and inspect its result!
		const kickoff = yield* Activity.make({
			name: actName(`inv:${node.id}:kickoff`),
			success: Schema.Literals(["started", "unavailable"]),
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				return yield* ports.kickoffInvestigation(
					payload,
					facts.flowName,
					ruleName,
					node,
					context,
					admitted.investigationId,
					nowMs,
				)
			}),
		})

		if (kickoff === "unavailable") {
			return yield* recordUnavailableInvestigation(
				actName(`inv:${node.id}:unavailable`),
				node.id,
				admitted.startedAtMs,
				input,
				nextDiagMeta,
			)
		}

		// Step 3: await diagnosis deferred raced against timeout clock (with live check before suspend).
		const invDeferred = investigationDoneDeferred(actName(node.id))
		const engine = yield* WorkflowEngine.WorkflowEngine
		const deadline = Num.sum(admitted.startedAtMs, Num.multiply(node.timeout_minutes, MINUTE))
		const priorInv = yield* engine.deferredResult(invDeferred)
		if (Option.isNone(priorInv)) {
			const nowMs = yield* currentDecisionNow
			const read = yield* ports.readDiagnosis(payload.orgId, admitted.investigationId, node)
			if (read.status === "failed") {
				yield* engine.deferredDone(invDeferred, {
					workflowName: AlertFlowWorkflow._tag,
					executionId,
					deferredName: invDeferred.name,
					exit: Exit.succeed({
						outcome: "timeout" as const,
						detail: "investigation failed to complete",
					}),
				})
			} else if (read.status === "done") {
				const decision = decideInvestigate(node, admitted.startedAtMs, nowMs, read.landedAtMs)
				if (decision.kind === "take") {
					yield* engine.deferredDone(invDeferred, {
						workflowName: AlertFlowWorkflow._tag,
						executionId,
						deferredName: invDeferred.name,
						exit: Exit.succeed(
							decision.port === "diagnosis"
								? { outcome: "diagnosis" as const, diagnosis: read.diagnosis }
								: { outcome: "timeout" as const, detail: "no diagnosis in time" },
						),
					})
				}
			} else if (nowMs >= deadline) {
				yield* engine.deferredDone(invDeferred, {
					workflowName: AlertFlowWorkflow._tag,
					executionId,
					deferredName: invDeferred.name,
					exit: Exit.succeed({
						outcome: "timeout" as const,
						detail: "no diagnosis in time",
					}),
				})
			}
		}

		const settledInv = yield* engine.deferredResult(invDeferred)
		const invResult: InvestigationDonePayload = Option.isSome(settledInv)
			? yield* settledInv.value
			: yield* DurableDeferred.raceAll({
					name: actName(`inv:${node.id}:race`),
					success: InvestigationDonePayload,
					error: Schema.Never,
					effects: [
						DurableDeferred.await(invDeferred),
						Effect.gen(function* () {
							const nowMs = yield* currentDecisionNow
							const remaining = Num.ReducerMax.combine(0, Num.subtract(deadline, nowMs))
							if (remaining > 0) {
								yield* DurableClock.sleep({
									name: actName(`investigate:${node.id}`),
									duration: Duration.millis(remaining),
								})
							}
							// Final check at the deadline: a diagnosis that landed <= deadline still wins!
							const read = yield* ports.readDiagnosis(
								payload.orgId,
								admitted.investigationId,
								node,
							)
							if (read.status === "done" && read.landedAtMs <= deadline) {
								return {
									outcome: "diagnosis" as const,
									diagnosis: read.diagnosis,
								}
							}
							return {
								outcome: "timeout" as const,
								detail: "no diagnosis in time",
							}
						}),
					],
				})

		// Retire the investigation timeout clock once settled so waitingTokens and
		// poll-ceiling scheduling no longer treat this finished investigation as pending.
		const invClock = DurableClock.make({
			name: actName(`investigate:${node.id}`),
			duration: Duration.zero,
		})
		yield* engine.deferredDone(invClock.deferred, {
			workflowName: AlertFlowWorkflow._tag,
			executionId,
			deferredName: invClock.deferred.name,
			exit: Exit.succeed(undefined),
		})

		const diagnosis: FlowDiagnosisFacts =
			invResult.outcome === "diagnosis" ? invResult.diagnosis : TIMEOUT_DIAGNOSIS
		const nextContext = applyDelta(context, { diagnosis })
		const port = invResult.outcome === "diagnosis" ? "diagnosis" : "timeout"
		const detail =
			invResult.outcome === "diagnosis"
				? (invResult.diagnosis.headline ?? "diagnosis complete")
				: invResult.detail

		yield* Activity.make({
			name: actName(`inv:${node.id}:record`),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				yield* attachProjection(
					{
						nodeId: node.id,
						port,
						outcome: "passed",
						detail,
						output: null,
						startedAt: admitted.startedAtMs,
						endedAt: nowMs,
					},
					nextContext,
				)
				return {
					port,
					outcome: "passed" as const,
					detail,
					acted: false,
					incidentId: null,
				}
			}),
		})
		return {
			activated: true,
			takenPort: port,
			acted: upstreamActed,
			incidentId: upstreamIncidentId,
			context: nextContext,
			signalMeta: upstreamSignalMeta,
			diagnosisMeta: nextDiagMeta,
		}
	})
