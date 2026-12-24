/**
 * Durable evaluators for entry (`signal`, `incident_event`), control (`end`, `gate`, `wait`,
 * `gather`, `branch`), and action (`notify`, `page`, `status_page`) nodes in `AlertFlowWorkflow`.
 */
import { decideBranch, decideWait, firstHoldingGate, type FlowRunContext } from "@maple/alerting-core/flows"
import type { AlertFlowNodeOf } from "@maple/domain/alert-flows"
import {
	Array as Arr,
	Deferred,
	Duration,
	Effect,
	Exit,
	Number as Num,
	Option,
	Record as Rec,
	Schema,
} from "effect"
import { Activity, DurableClock, DurableDeferred, WorkflowEngine } from "effect/workflow"
import {
	activityNameFor,
	applyDelta,
	attachProjection,
	currentDecisionNow,
	emptySignalMeta,
	MINUTE,
	type ActiveNodeInput,
	type NodeEval,
	type WorkflowNodeEnv,
	type WorkflowRuntimeContext,
} from "./alert-flow-context"
import {
	AlertFlowWorkflow,
	IncidentResolvedDeferred,
	NodeActivityResultSchema,
	repeatedFiredDeferred,
} from "./alert-flow-deferreds"
import type { FlowActStepAction, IncidentFact } from "./alert-flow-ports"

export const runSignalEntryNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"signal">,
	baseContext: FlowRunContext,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, facts } = runtime
		const res = yield* Activity.make({
			name: `node:${node.id}`,
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const detail = `${facts.ruleNames.get(node.rule_id) ?? "rule"} breached (${payload.initialContext.trigger.value ?? "no value"})`
				yield* attachProjection(
					{
						nodeId: node.id,
						port: "out",
						outcome: "passed",
						detail,
						output: null,
						startedAt: payload.startedAt,
						endedAt: nowMs,
					},
					baseContext,
				)
				return {
					port: "out",
					outcome: "passed" as const,
					detail,
					acted: false,
					incidentId: null,
				}
			}),
		})
		return {
			activated: true,
			takenPort: res.port,
			acted: false,
			incidentId: null,
			context: baseContext,
			signalMeta: emptySignalMeta,
			diagnosisMeta: null,
		}
	})

export const runIncidentEventNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"incident_event">,
	incident: IncidentFact,
): Effect.Effect<boolean, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, executionId, ports } = runtime
		const event = node.event
		if (event.type === "resolved") {
			if (incident.status !== "resolved") return false
			yield* Activity.make({
				name: `node:${node.id}`,
				success: NodeActivityResultSchema,
				execute: Effect.gen(function* () {
					const nowMs = yield* currentDecisionNow
					yield* attachProjection({
						nodeId: node.id,
						port: "out",
						outcome: "passed",
						detail: null,
						output: null,
						startedAt: nowMs,
						endedAt: nowMs,
					})
					return {
						port: "out",
						outcome: "passed" as const,
						detail: null,
						acted: false,
						incidentId: incident.id,
					}
				}),
			})
			return true
		}
		if (event.type === "repeated") {
			const engine = yield* WorkflowEngine.WorkflowEngine
			const repDeferred = repeatedFiredDeferred(node.id)
			const alreadyFired = yield* engine.deferredResult(repDeferred)
			let firedAtMs: number
			if (Option.isSome(alreadyFired)) {
				const payloadExit = yield* alreadyFired.value
				firedAtMs = payloadExit.firedAtMs
			} else {
				const nowMs = yield* currentDecisionNow
				const count = yield* ports.countRepeatedIncidents(
					payload.orgId,
					payload.flowId,
					event.within_minutes,
					event.count,
					nowMs,
				)
				if (count < event.count) {
					// Below threshold: do NOT journal `false`; wait on incident resolution so every
					// subsequent poll/wake while the incident stays open re-checks the threshold.
					yield* DurableDeferred.await(IncidentResolvedDeferred)
					return false
				}
				// Persist the positive decision FIRST as the single durable source of truth,
				// then project the step row from it so a crash in between cannot recount or skip.
				yield* engine.deferredDone(repDeferred, {
					workflowName: AlertFlowWorkflow._tag,
					executionId,
					deferredName: repDeferred.name,
					exit: Exit.succeed({ firedAtMs: nowMs }),
				})
				firedAtMs = nowMs
			}
			yield* Activity.make({
				name: `node:${node.id}`,
				success: NodeActivityResultSchema,
				execute: Effect.gen(function* () {
					yield* attachProjection({
						nodeId: node.id,
						port: "out",
						outcome: "passed",
						detail: null,
						output: null,
						startedAt: firedAtMs,
						endedAt: firedAtMs,
					})
					return {
						port: "out",
						outcome: "passed" as const,
						detail: null,
						acted: false,
						incidentId: incident.id,
					}
				}),
			})
			return true
		}
		// event.type === "unacknowledged": race durable clock against IncidentResolvedDeferred.
		const dueAt = Num.sum(incident.firstTriggeredAt, Num.multiply(event.after_minutes, MINUTE))
		const winner = yield* DurableDeferred.raceAll({
			name: `unacked:${node.id}:race`,
			success: Schema.Literals(["due", "resolved"]),
			error: Schema.Never,
			effects: [
				DurableDeferred.await(IncidentResolvedDeferred).pipe(Effect.as("resolved" as const)),
				Effect.gen(function* () {
					const nowMs = yield* currentDecisionNow
					const remaining = Num.ReducerMax.combine(0, Num.subtract(dueAt, nowMs))
					if (remaining > 0) {
						yield* DurableClock.sleep({
							name: `unacked:${node.id}`,
							duration: Duration.millis(remaining),
						})
					}
					return "due" as const
				}),
			],
		})
		// Retire any scheduled unacknowledged clock once the race settles so waitingTokens
		// and nextWakeAt do not keep treating this node as pending after resolution wins.
		const engine = yield* WorkflowEngine.WorkflowEngine
		const unackClock = DurableClock.make({
			name: `unacked:${node.id}`,
			duration: Duration.zero,
		})
		yield* engine.deferredDone(unackClock.deferred, {
			workflowName: AlertFlowWorkflow._tag,
			executionId,
			deferredName: unackClock.deferred.name,
			exit: Exit.succeed(undefined),
		})
		if (winner === "resolved") return false
		return yield* Activity.make({
			name: `node:${node.id}:check_unack`,
			success: Schema.Boolean,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const current = yield* ports.readIncident(payload.orgId, payload.runId)
				const stillUnacked =
					current !== null && current.status === "open" && current.acknowledgedAt === null
				if (stillUnacked) {
					yield* attachProjection({
						nodeId: node.id,
						port: "out",
						outcome: "passed",
						detail: null,
						output: null,
						startedAt: nowMs,
						endedAt: nowMs,
					})
				}
				return stillUnacked
			}),
		})
	})

export const runEndNode = (
	node: AlertFlowNodeOf<"end">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const res = yield* Activity.make({
			name: activityNameFor(input.phase, `node:${node.id}`, node.id),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const outcome = node.outcome === "suppressed" ? ("suppressed" as const) : ("passed" as const)
				const detail = `stopped: ${node.outcome}`
				yield* attachProjection({
					nodeId: node.id,
					port: null,
					outcome,
					detail,
					output: null,
					startedAt: nowMs,
					endedAt: nowMs,
				})
				return { port: "", outcome, detail, acted: false, incidentId: null }
			}),
		})
		return {
			activated: true,
			takenPort: res.port,
			acted: input.upstreamActed,
			incidentId: input.upstreamIncidentId,
			context: input.context,
			signalMeta: input.upstreamSignalMeta,
			diagnosisMeta: input.upstreamDiagnosisMeta,
		}
	})

export const runGateNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"gate">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, ports } = runtime
		const res = yield* Activity.make({
			name: activityNameFor(input.phase, `node:${node.id}`, node.id),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const deploys = yield* Effect.forEach(node.conditions, (condition) =>
					condition.type === "deploy"
						? ports
								.checkDeployInWindow(
									payload.orgId,
									condition.service_name,
									condition.within_minutes,
									nowMs,
								)
								.pipe(
									Effect.map(
										(hit) =>
											[
												`${condition.service_name ?? ""}|${condition.within_minutes}`,
												hit,
											] as const,
									),
								)
						: Effect.succeed(null),
				)
				const deployed = new Map(Arr.flatMap(deploys, (entry) => (entry === null ? [] : [entry])))
				const needsSilence = Arr.some(
					node.conditions,
					(c) => c.type === "silence" || c.type === "maintenance",
				)
				const silence = needsSilence
					? yield* ports.checkSilenced(
							payload.orgId,
							payload.triggerRuleId,
							payload.groupKey,
							nowMs,
						)
					: { silenced: false, maintenance: false }
				const holding = firstHoldingGate(
					node,
					{
						deployInWindow: (service, within) =>
							deployed.get(`${service ?? ""}|${within}`) ?? false,
						maintenanceOpen: silence.maintenance,
						silenced: silence.silenced,
					},
					input.context,
					nowMs,
				)
				const port = holding === null ? "pass" : "suppressed"
				const outcome = holding === null ? ("passed" as const) : ("suppressed" as const)
				const detail = holding === null ? "no condition holds" : `held back: ${holding.type}`
				yield* attachProjection({
					nodeId: node.id,
					port,
					outcome,
					detail,
					output: null,
					startedAt: nowMs,
					endedAt: nowMs,
				})
				return { port, outcome, detail, acted: false, incidentId: null }
			}),
		})
		return {
			activated: true,
			takenPort: res.port,
			acted: input.upstreamActed,
			incidentId: input.upstreamIncidentId,
			context: input.context,
			signalMeta: input.upstreamSignalMeta,
			diagnosisMeta: input.upstreamDiagnosisMeta,
		}
	})

export const runWaitNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"wait">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, executionId, ports } = runtime
		const actName = (base: string) => activityNameFor(input.phase, base, node.id)
		const enteredAt = yield* Activity.make({
			name: actName(`wait:${node.id}:enter`),
			success: Schema.Number,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				yield* attachProjection({
					nodeId: node.id,
					port: null,
					outcome: "waiting",
					detail: `waiting ${node.minutes}m`,
					output: null,
					startedAt: nowMs,
					endedAt: null,
				})
				return nowMs
			}),
		})
		const waitDeadline = Num.sum(enteredAt, Num.multiply(node.minutes, MINUTE))
		const waitNowMs = yield* currentDecisionNow
		const waitRemaining = Num.ReducerMax.combine(0, Num.subtract(waitDeadline, waitNowMs))
		if (waitRemaining > 0) {
			yield* DurableClock.sleep({
				name: actName(`wait:${node.id}`),
				duration: Duration.millis(waitRemaining),
			})
		} else {
			// Deadline already reached: retire any previously scheduled clock row so
			// `waitingTokens` and `onSuspend` do not keep treating this wait as pending.
			const waitClock = DurableClock.make({
				name: actName(`wait:${node.id}`),
				duration: Duration.zero,
			})
			const waitEngine = yield* WorkflowEngine.WorkflowEngine
			yield* waitEngine.deferredDone(waitClock.deferred, {
				workflowName: AlertFlowWorkflow._tag,
				executionId,
				deferredName: waitClock.deferred.name,
				exit: Exit.succeed(undefined),
			})
		}
		const res = yield* Activity.make({
			name: actName(`wait:${node.id}:recheck`),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const stillBreaching = node.recheck ? yield* ports.isTriggerBreaching(payload) : true
				const decision = decideWait(
					node,
					enteredAt,
					Num.ReducerMax.combine(nowMs, Num.sum(enteredAt, Num.multiply(node.minutes, MINUTE))),
					stillBreaching,
				)
				const port = decision.kind === "take" ? decision.port : "out"
				const outcome = port === "recovered" ? ("suppressed" as const) : ("passed" as const)
				const detail = !node.recheck
					? `waited ${node.minutes}m`
					: port === "recovered"
						? "recovered while waiting"
						: "still breaching"
				yield* attachProjection({
					nodeId: node.id,
					port,
					outcome,
					detail,
					output: null,
					startedAt: enteredAt,
					endedAt: nowMs,
				})
				return { port, outcome, detail, acted: false, incidentId: null }
			}),
		})
		return {
			activated: true,
			takenPort: res.port,
			acted: input.upstreamActed,
			incidentId: input.upstreamIncidentId,
			context: input.context,
			signalMeta: input.upstreamSignalMeta,
			diagnosisMeta: input.upstreamDiagnosisMeta,
		}
	})

export const runGatherNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"gather">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, ports } = runtime
		const res = yield* Activity.make({
			name: activityNameFor(input.phase, `node:${node.id}`, node.id),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const items = yield* Effect.forEach(node.items, (item) =>
					ports.gatherItem(payload.orgId, item, nowMs),
				)
				const count = Arr.reduce(items, 0, (sum, item) => Num.sum(sum, item.lines.length))
				const gatherDelta = { [node.id]: { count } }
				const nextContext = applyDelta(input.context, { gather: gatherDelta })
				yield* attachProjection(
					{
						nodeId: node.id,
						port: "out",
						outcome: "passed",
						detail: `${count} items`,
						output: Rec.fromEntries(Arr.map(items, (item) => [item.type, item.lines] as const)),
						startedAt: nowMs,
						endedAt: nowMs,
					},
					nextContext,
				)
				return {
					port: "out",
					outcome: "passed" as const,
					detail: `${count} items`,
					acted: false,
					incidentId: null,
					gatherDelta,
				}
			}),
		})
		return {
			activated: true,
			takenPort: res.port,
			acted: input.upstreamActed,
			incidentId: input.upstreamIncidentId,
			context: applyDelta(
				input.context,
				Option.match(Option.fromUndefinedOr(res.gatherDelta), {
					onNone: () => ({}),
					onSome: (gather) => ({ gather }),
				}),
			),
			signalMeta: input.upstreamSignalMeta,
			diagnosisMeta: input.upstreamDiagnosisMeta,
		}
	})

export const runBranchNode = (
	node: AlertFlowNodeOf<"branch">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const res = yield* Activity.make({
			name: activityNameFor(input.phase, `node:${node.id}`, node.id),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const port = decideBranch(node, input.context)
				const nowMs = yield* currentDecisionNow
				const detail = `took ${port}`
				yield* attachProjection({
					nodeId: node.id,
					port,
					outcome: "passed",
					detail,
					output: null,
					startedAt: nowMs,
					endedAt: nowMs,
				})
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
			takenPort: res.port,
			acted: input.upstreamActed,
			incidentId: input.upstreamIncidentId,
			context: input.context,
			signalMeta: input.upstreamSignalMeta,
			diagnosisMeta: input.upstreamDiagnosisMeta,
		}
	})

export const runActionNode = (
	runtime: WorkflowRuntimeContext,
	node: AlertFlowNodeOf<"notify"> | AlertFlowNodeOf<"page"> | AlertFlowNodeOf<"status_page">,
	input: ActiveNodeInput,
): Effect.Effect<NodeEval, never, WorkflowNodeEnv> =>
	Effect.gen(function* () {
		const { payload, facts, ports, incidentOpenedGate } = runtime
		const { phase, context, upstreamSignalMeta, upstreamDiagnosisMeta, upstreamIncidentId } = input
		const action: FlowActStepAction =
			node.kind === "notify"
				? { kind: "notify", destinationIds: node.destination_ids }
				: node.kind === "page"
					? { kind: "page", chainId: node.escalation_chain_id }
					: {
							kind: "status_page",
							pageId: node.status_page_id,
							componentId: node.component_id,
							status: node.status,
						}
		const severity = node.kind === "status_page" ? "critical" : node.severity
		const phaseActKey =
			phase.sharedAcrossPhases !== null && phase.sharedAcrossPhases.has(node.id)
				? `${phase.key}:${node.id}`
				: undefined
		const res = yield* Activity.make({
			name: activityNameFor(phase, `act:${node.id}`, node.id),
			success: NodeActivityResultSchema,
			execute: Effect.gen(function* () {
				const nowMs = yield* currentDecisionNow
				const acted = yield* ports.act(
					payload,
					facts.flowName,
					node,
					action,
					severity,
					context,
					nowMs,
					phaseActKey,
				)
				yield* attachProjection({
					nodeId: node.id,
					port: "out",
					outcome: acted.outcome,
					detail: acted.detail,
					output: acted.output,
					startedAt: nowMs,
					endedAt: nowMs,
				})
				return {
					port: "out",
					outcome: acted.outcome,
					detail: acted.detail,
					acted: true,
					incidentId: acted.incidentId,
				}
			}),
		})

		const resolvedIncidentId = res.incidentId ?? upstreamIncidentId
		if (payload.mode !== "shadow" && resolvedIncidentId !== null) {
			yield* Deferred.succeed(incidentOpenedGate, resolvedIncidentId)
		}

		return {
			activated: true,
			takenPort: "out",
			acted: true,
			incidentId: resolvedIncidentId,
			context,
			signalMeta: upstreamSignalMeta,
			diagnosisMeta: upstreamDiagnosisMeta,
		}
	})
