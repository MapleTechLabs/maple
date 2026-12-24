/**
 * Durable evaluator for `correlate` nodes in `AlertFlowWorkflow`.
 */
import {
	decideCorrelate,
	nodeById,
	predecessors,
	type FlowRunContext,
	type SignalState,
} from "@maple/alerting-core/flows"
import type { AlertFlowNodeOf } from "@maple/domain/alert-flows"
import { Array as Arr, Duration, Effect, Exit, Number as Num, Option, Record as Rec, Schema } from "effect"
import { Activity, DurableClock, DurableDeferred, WorkflowEngine } from "effect/workflow"
import {
	applyDelta,
	attachProjection,
	breachOf,
	currentDecisionNow,
	MINUTE,
	type ActiveNodeInput,
	type NodeEval,
	type WorkflowNodeEnv,
	type WorkflowRuntimeContext,
} from "./alert-flow-context"
import {
	AlertFlowWorkflow,
	correlateOutcomeDeferred,
	CorrelateOutcomePayload,
	NodeActivityResultSchema,
} from "./alert-flow-deferreds"

const evaluateCorrelateSignals = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"correlate">,
	context: FlowRunContext,
	windowMs: number,
	nowMs: number,
) =>
	Effect.gen(function* () {
		const { payload, graph, signalRuleIds, ports } = runtime
		const sameGroup = Arr.isReadonlyArrayNonEmpty(node.match_groups_on)
		const sigFacts = yield* ports.readSignals(
			payload,
			signalRuleIds,
			Num.subtract(payload.startedAt, windowMs),
		)
		const inputs = Arr.flatMap(predecessors(graph, node.id), (id): ReadonlyArray<SignalState> => {
			const input = nodeById(graph, id)
			return input?.kind === "signal"
				? [
						{
							nodeId: id,
							breachedSinceMs:
								breachOf(sigFacts, input.rule_id, payload.groupKey, sameGroup)?.since ?? null,
						},
					]
				: []
		})
		const decision = decideCorrelate(node, inputs, payload.startedAt, nowMs)
		if (decision.kind !== "take") return null

		const signalsDelta: Record<string, { readonly value: number | null }> = {}
		if (decision.port === "met") {
			for (const id of predecessors(graph, node.id)) {
				const input = nodeById(graph, id)
				if (input?.kind !== "signal") continue
				const breach = breachOf(sigFacts, input.rule_id, payload.groupKey, sameGroup)
				if (breach === null) {
					if (context.signals[id] === undefined) signalsDelta[id] = { value: null }
				} else {
					signalsDelta[id] = {
						value: sigFacts.values.get(breach.key)?.value ?? null,
					}
				}
			}
		}
		return {
			port: decision.port === "met" ? ("met" as const) : ("not_met" as const),
			signals: signalsDelta,
		} satisfies CorrelateOutcomePayload
	})

export const runCorrelateNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"correlate">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, executionId, ports } = runtime
		const { context, upstreamSignalMeta, upstreamDiagnosisMeta, upstreamActed, upstreamIncidentId } =
			input
		const corrDeferred = correlateOutcomeDeferred(node.id)
		const windowMs = Num.multiply(node.within_minutes, MINUTE)
		const deadline = Num.sum(payload.startedAt, windowMs)
		const engine = yield* WorkflowEngine.WorkflowEngine

		// Live check before suspending so each poll evaluates without writing journal noise.
		const alreadySettled = yield* engine.deferredResult(corrDeferred)
		if (Option.isNone(alreadySettled)) {
			const nowMs = yield* currentDecisionNow
			const outcome = yield* evaluateCorrelateSignals(runtime, node, context, windowMs, nowMs)
			if (outcome !== null) {
				yield* engine.deferredDone(corrDeferred, {
					workflowName: AlertFlowWorkflow._tag,
					executionId,
					deferredName: corrDeferred.name,
					exit: Exit.succeed(outcome),
				})
			} else {
				yield* ports.noteWaitingStep(payload.orgId, payload.runId, {
					nodeId: node.id,
					port: null,
					outcome: "waiting",
					detail: "waiting for the other signals",
					output: null,
					startedAt: payload.startedAt,
					endedAt: null,
				})
			}
		}

		const settledCorr = yield* engine.deferredResult(corrDeferred)
		const corrOutcome: CorrelateOutcomePayload = Option.isSome(settledCorr)
			? yield* settledCorr.value
			: yield* DurableDeferred.raceAll({
					name: `correlate:${node.id}:race`,
					success: CorrelateOutcomePayload,
					error: Schema.Never,
					effects: [
						DurableDeferred.await(corrDeferred),
						Effect.gen(function* () {
							const nowMs = yield* currentDecisionNow
							const remaining = Num.ReducerMax.combine(0, Num.subtract(deadline, nowMs))
							if (remaining > 0) {
								yield* DurableClock.sleep({
									name: `correlate:${node.id}`,
									duration: Duration.millis(remaining),
								})
							}
							// Re-check once at the deadline in case the sibling signal arrived on the final tick.
							const finalOutcome = yield* evaluateCorrelateSignals(
								runtime,
								node,
								context,
								windowMs,
								deadline,
							)
							return finalOutcome !== null && finalOutcome.port === "met"
								? finalOutcome
								: { port: "not_met" as const, signals: {} }
						}),
					],
				})

		// Retire any scheduled correlate clock once the decision settles so waitingTokens
		// and onSuspend's 1m correlate poll do not keep treating this node as pending.
		const corrClock = DurableClock.make({
			name: `correlate:${node.id}`,
			duration: Duration.zero,
		})
		yield* engine.deferredDone(corrClock.deferred, {
			workflowName: AlertFlowWorkflow._tag,
			executionId,
			deferredName: corrClock.deferred.name,
			exit: Exit.succeed(undefined),
		})

		const nextContext = applyDelta(context, { signals: corrOutcome.signals })
		const nextSignalMeta = new Map(upstreamSignalMeta)
		for (const sigId of Rec.keys(corrOutcome.signals)) {
			nextSignalMeta.set(sigId, {
				nodeId: node.id,
				depth: Num.increment(upstreamSignalMeta.get(sigId)?.depth ?? 0),
			})
		}
		yield* Activity.make({
			name: `node:${node.id}:record`,
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const outcome = corrOutcome.port === "met" ? ("passed" as const) : ("suppressed" as const)
				const detail =
					corrOutcome.port !== "met"
						? "the other signals stayed healthy"
						: node.mode === "any"
							? "a signal breaching"
							: "all signals breaching"
				yield* attachProjection(
					{
						nodeId: node.id,
						port: corrOutcome.port,
						outcome,
						detail,
						output: null,
						startedAt: payload.startedAt,
						endedAt: nowMs,
					},
					nextContext,
				)
				return {
					port: corrOutcome.port,
					outcome,
					detail,
					acted: false,
					incidentId: null,
				}
			}),
		})
		return {
			activated: true,
			takenPort: corrOutcome.port,
			acted: upstreamActed,
			incidentId: upstreamIncidentId,
			context: nextContext,
			signalMeta: nextSignalMeta,
			diagnosisMeta: upstreamDiagnosisMeta,
		}
	})
