import { type FlowRunContext } from "@maple/alerting-core/flows"
import { AlertPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertIncidents,
	AlertRuleStates,
	Investigations,
	type AlertFlowRunRow,
} from "@maple/db/tables"
import { Array as Arr, Number as Num, Effect, Option, Ref, String as Str } from "effect"
import { wakeFlowRunsAfterCommit } from "./alert-flow-routing"
import {
	AlertFlowPorts,
	AlertFlowWorkflow,
	executeAlertFlowWorkflow,
	type AlertFlowPortsApi,
	type AlertFlowWorkflowPayload,
} from "./alert-flow-workflow"
import {
	PG_WORKFLOW_LEASE_RENEW_MS,
	runClaimedWorkflow,
	WorkflowActivityCommitter,
} from "./pg-workflow-engine"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import {
	type FlowAdvanceOptions,
	INCIDENT_POLL_MS,
	INVESTIGATION_POLL_MS,
	MINUTE,
	decodeInvestigationIdSync,
	decodeContext,
	signalKey,
	buildInvestigationPayload,
	noteReadFailure,
} from "./alert-flow-run-inputs"
import type { FlowCompletion } from "./alert-flow-completion"
import { insertFlowInvestigation } from "@maple/backend-errors/investigation-rows"

/**
 * Converts transient DB/RPC failures in `AlertFlowPorts` to defects so `PgWorkflowEngine`
 * never memoizes them as permanent activity errors and `AlertFlowRunner` retries on the
 * next tick.
 */
const dieOnPortFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> =>
	// oxlint-disable-next-line maple/no-effect-or-die -- AlertFlowPorts methods require E = never; transient DB/RPC failures must surface as defects so PgWorkflowEngine does not memoize them and AlertFlowRunner retries
	Effect.orDie(effect)

/** The durable engine journals individual activities and resumes the run from its immutable trigger. */
export const makeFlowAdvance = (
	{ dbExecute, runtime, alerts, starter, inputs }: FlowAdvanceOptions,
	database: DatabaseApi,
	handoffSuccessorEpisode: FlowCompletion["handoffSuccessorEpisode"],
) => {
	const { loadFacts, deployedWithin, gatherItem } = inputs
	return Effect.fn("AlertFlowRunner.advanceV2")(function* (run: AlertFlowRunRow, nowMs: number) {
		yield* Effect.annotateCurrentSpan({
			orgId: run.orgId,
			"maple.alert_flow.id": run.flowId,
			"maple.alert_flow.run_id": run.id,
			"maple.alert_flow.version": run.version,
			"maple.alert_flow.mode": run.mode,
			"maple.alert_flow.engine_version": run.engineVersion,
		})
		// Keep the replay seed immutable: only the trigger metadata from `run.contextJson` is
		// carried into `initialContext`, while `signals`, `gather`, and `diagnosis` start empty
		// so journaled deltas apply strictly along the DAG paths that produced them.
		const storedContext = decodeContext(run.contextJson)
		const triggerSeed = Option.isSome(storedContext)
			? storedContext.value.trigger
			: {
					signalNodeId: run.triggerNodeId,
					value: null,
					severity: "critical",
					groupKey: run.groupKey,
					labels: {},
				}
		const seedContext: FlowRunContext = {
			trigger: triggerSeed,
			signals: { [run.triggerNodeId]: { value: triggerSeed.value } },
			gather: {},
			diagnosis: null,
		}
		const payload: AlertFlowWorkflowPayload = {
			orgId: run.orgId,
			runId: run.id,
			flowId: run.flowId,
			version: run.version,
			mode: run.mode,
			groupKey: run.groupKey,
			triggerRuleId: run.triggerRuleId,
			triggerNodeId: run.triggerNodeId,
			startedAt: run.startedAt,
			initialContext: seedContext,
		}

		const ports: AlertFlowPortsApi = {
			loadFlowFacts: () => dieOnPortFailure(loadFacts(run)),
			readSignals: (_p, ruleIds) =>
				dieOnPortFailure(
					(Arr.isReadonlyArrayNonEmpty(ruleIds)
						? dbExecute((db) =>
								db.run(
									PG.from(AlertRuleStates)
										.select(
											"ruleId",
											"groupKey",
											"signalSince",
											"signalSeverity",
											"lastValue",
										)
										.where(($) => [$.orgId.eq(run.orgId), $.ruleId.in_(...ruleIds)]),
								),
							)
						: Effect.succeed([])
					).pipe(
						Effect.map((states) => ({
							signals: new Map(
								Arr.map(
									states,
									(s) => [signalKey(s.ruleId, s.groupKey), s.signalSince] as const,
								),
							),
							values: new Map(
								Arr.map(
									states,
									(s) =>
										[
											signalKey(s.ruleId, s.groupKey),
											{ value: s.lastValue, severity: s.signalSeverity },
										] as const,
								),
							),
						})),
					),
				),
			isTriggerBreaching: () =>
				dieOnPortFailure(
					dbExecute((db) =>
						db.run(
							PG.from(AlertRuleStates)
								.select("signalSince")
								.where(($) => [
									$.orgId.eq(run.orgId),
									$.ruleId.eq(run.triggerRuleId),
									$.groupKey.eq(run.groupKey),
								])
								.limit(1),
						),
					).pipe(
						Effect.map((rows) => {
							const since = rows[0]?.signalSince ?? null
							return since !== null && since === run.startedAt
						}),
					),
				),
			checkDeployInWindow: (orgId, serviceName, withinMinutes, atMs) =>
				dieOnPortFailure(
					deployedWithin(orgId, serviceName, withinMinutes, atMs).pipe(
						noteReadFailure("deploy_gate"),
					),
				),
			checkSilenced: (orgId, ruleId, groupKey, atMs) =>
				dieOnPortFailure(alerts.flowSilenced(orgId, ruleId, groupKey, atMs)),
			gatherItem: (orgId, item, atMs) => gatherItem(orgId, item, atMs),
			admitInvestigation: (p, flowName, ruleName, node, context, atMs) =>
				dieOnPortFailure(
					Effect.gen(function* () {
						const committer = yield* Effect.serviceOption(WorkflowActivityCommitter)
						const { subject, snapshot } = buildInvestigationPayload(
							p,
							flowName,
							ruleName,
							node,
							context,
						)
						const investigationId = decodeInvestigationIdSync(runtime.makeUuid())
						const admission = yield* starter.admit({
							orgId: p.orgId,
							nowMs: atMs,
							severity: snapshot.severity,
							annotations: { "maple.alert_flow.run_id": p.runId },
							spend: (db) =>
								Effect.gen(function* () {
									const held = yield* db.run(
										PG.from(AlertFlowRuns)
											.select("id")
											.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)])
											.forUpdate(),
									)
									if (held.length === 0) return false
									yield* insertFlowInvestigation(db, {
										orgId: p.orgId,
										investigationId,
										subject,
										snapshot,
										atMs,
									})
									yield* db.run(
										PG.update(AlertFlowRuns)
											.set({ investigationId })
											.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
									)
									yield* db.run(
										PG.insertInto(AlertFlowRunSteps)
											.values({
												orgId: p.orgId,
												runId: p.runId,
												nodeId: node.id,
												port: null,
												outcome: "waiting",
												detail: "investigating",
												outputJson: null,
												startedAt: atMs,
												endedAt: null,
											})
											.onConflictDoNothing(),
									)
									if (Option.isSome(committer)) {
										yield* committer.value.commitSuccessInTx(
											db,
											{ investigationId, startedAtMs: atMs },
											atMs,
										)
									}
									return true
								}),
						})
						if (admission.admitted && admission.value) {
							if (Option.isSome(committer)) {
								committer.value.confirmCommitted()
							}
							return { investigationId, startedAtMs: atMs }
						}
						return null
					}),
				),
			kickoffInvestigation: (p, flowName, ruleName, node, context, investigationId, atMs) =>
				dieOnPortFailure(
					Effect.gen(function* () {
						// Check persisted investigation status first so a replay after a finished or failed
						// turn returns the prior kickoff outcome without starting another autonomous turn.
						const existing = yield* dbExecute((db) =>
							db.run(
								PG.from(Investigations)
									.select("status")
									.where(($) => [$.orgId.eq(p.orgId), $.id.eq(investigationId)])
									.limit(1),
							),
						)
						const status = existing[0]?.status
						if (status === "diagnosed" || status === "inconclusive") {
							return "started" as const
						}
						if (status === "failed") {
							return "unavailable" as const
						}
						const { subject, snapshot } = buildInvestigationPayload(
							p,
							flowName,
							ruleName,
							node,
							context,
						)
						const res = yield* starter.startTurn({
							orgId: p.orgId,
							investigationId,
							subject,
							snapshot,
							startedBy: { kind: "producer", producer: "incident_triage" },
							nowMs: atMs,
							messageId: `alert-flow-kickoff:${investigationId}`,
							retryable: true,
						})
						if (!res.started && res.reason === "error") {
							// Transient `beginTurn` RPC failure: propagate so `dieOnPortFailure`
							// avoids journaling `"unavailable"` and the next tick retries cleanly
							// with the same deduplicated `messageId`.
							return yield* new AlertPersistenceError({
								message: "Alert flow investigation kickoff RPC failed transiently",
							})
						}
						// `res.started` is true for both a fresh start and an idempotent replay of the
						// same `messageId` (`duplicate: true`); `reason === "busy"` means a different
						// turn (e.g. a user chat message) holds the slot so this kickoff was not accepted.
						return res.started ? ("started" as const) : ("unavailable" as const)
					}),
				),
			readDiagnosis: (orgId, investigationId, node) =>
				dieOnPortFailure(inputs.readDiagnosis(orgId, investigationId, node)),
			act: (p, flowName, node, action, severity, context, atMs, idempotencyKey) => {
				if (p.mode === "shadow") {
					return Effect.succeed({
						outcome: "would_send" as const,
						detail: "shadow mode: nothing sent",
						incidentId: null,
						output: null,
					})
				}
				return dieOnPortFailure(
					alerts
						.flowAct(
							{
								orgId: p.orgId,
								flowId: p.flowId,
								flowName,
								runId: p.runId,
								nodeId: node.id,
								...Option.match(Option.fromUndefinedOr(idempotencyKey), {
									onNone: () => undefined,
									onSome: (idempotencyKey) => ({ idempotencyKey }),
								}),
								attempt: run.attempt,
								triggerRuleId: p.triggerRuleId,
								groupKey: p.groupKey,
								severity,
								value: context.trigger.value,
								detail: context.diagnosis?.headline ?? null,
								nowMs: atMs,
							},
							action,
						)
						.pipe(
							Effect.map((result) => {
								if (result.chainMissing)
									return {
										outcome: "failed" as const,
										detail: "page: the escalation chain no longer exists",
										incidentId: result.incidentId,
										output: null,
									}
								if (result.queued === null)
									return {
										outcome: "sent" as const,
										detail: `${node.kind}: sent on an earlier attempt`,
										incidentId: result.incidentId,
										output: null,
									}
								if (result.statusPage === "missing")
									return {
										outcome: "failed" as const,
										detail: "status_page: the page or component no longer exists",
										incidentId: result.incidentId,
										output: { statusPage: result.statusPage },
									}
								if (action.kind === "notify" && result.queued === 0)
									return {
										outcome: "failed" as const,
										detail: "notify: no enabled destination to send to",
										incidentId: result.incidentId,
										output: { queued: 0 },
									}
								if (result.statusPage === "unchanged")
									return {
										outcome: "passed" as const,
										detail: "status_page: the component is already on the incident",
										incidentId: result.incidentId,
										output: { statusPage: result.statusPage },
									}
								return {
									outcome: "sent" as const,
									detail: `${node.kind}: ${result.queued} queued`,
									incidentId: result.incidentId,
									output:
										action.kind === "notify"
											? { queued: result.queued }
											: result.statusPage !== null
												? { statusPage: result.statusPage }
												: null,
								}
							}),
						),
				)
			},
			readIncident: (orgId, runId) =>
				dieOnPortFailure(
					dbExecute((db) =>
						db.run(
							PG.from(AlertIncidents)
								.select("id", "status", "acknowledgedAt", "firstTriggeredAt")
								.where(($) => [$.orgId.eq(orgId), $.flowRunId.eq(runId)])
								.limit(1),
						),
					).pipe(Effect.map((rows) => rows[0] ?? null)),
				),
			countRepeatedIncidents: (orgId, flowId, withinMinutes, limit, atMs) =>
				dieOnPortFailure(
					dbExecute((db) =>
						db.run(
							PG.from(AlertIncidents)
								.select("id")
								.where(($) => [
									$.orgId.eq(orgId),
									$.flowId.eq(flowId),
									$.firstTriggeredAt.gte(
										Num.subtract(atMs, Num.multiply(withinMinutes, MINUTE)),
									),
								])
								.limit(limit),
						),
					).pipe(Effect.map((rows) => rows.length)),
				),
			resolveRunIncident: (orgId, runId, note, recovered) =>
				dieOnPortFailure(alerts.flowResolveRun(orgId, runId, note, recovered)),
			noteWaitingStep: (orgId, runId, step) =>
				dbExecute((db) =>
					db.run(
						PG.insertInto(AlertFlowRunSteps)
							.values({
								orgId,
								runId,
								nodeId: step.nodeId,
								port: step.port,
								outcome: step.outcome,
								detail: step.detail,
								outputJson: step.output,
								startedAt: step.startedAt,
								endedAt: step.endedAt,
							})
							.onConflictDoNothing(),
					),
				).pipe(Effect.asVoid, Effect.ignore),
		}

		const successorRunRef = yield* Ref.make<Option.Option<AlertFlowRunRow["id"]>>(Option.none())
		const outcome = yield* runClaimedWorkflow({
			database,
			now: runtime.now,
			run,
			decideAt: nowMs,
			workflow: AlertFlowWorkflow,
			payload,
			execute: executeAlertFlowWorkflow,
			onSuspend: (db, _row, earliestClockMs, decideAt) =>
				Effect.gen(function* () {
					const [incidents, pendingDeferreds] = yield* Effect.all([
						db.run(
							PG.from(AlertIncidents)
								.select("status")
								.where(($) => [$.orgId.eq(run.orgId), $.flowRunId.eq(run.id)])
								.limit(1),
						),
						db.run(
							PG.from(AlertFlowDeferreds)
								.select("name", "deliverAt")
								.where(($) => [$.runId.eq(run.id), $.completedAt.isNull()]),
						),
					])
					const incidentOpen = incidents[0]?.status === "open"
					const hasPendingInvestigate = Arr.some(
						pendingDeferreds,
						(d) =>
							Str.startsWith("DurableClock/investigate:")(d.name) ||
							(Str.startsWith("DurableClock/lifecycle:")(d.name) &&
								Str.includes(":investigate:")(d.name)),
					)
					const hasPendingCorrelate = Arr.some(pendingDeferreds, (d) =>
						Str.startsWith("DurableClock/correlate:")(d.name),
					)
					const hasPendingSignalWork = Arr.some(
						pendingDeferreds,
						(d) =>
							d.deliverAt !== null &&
							!Str.startsWith("DurableClock/unacked:")(d.name) &&
							!Str.startsWith("DurableClock/lifecycle:")(d.name),
					)
					const status =
						incidentOpen && !hasPendingSignalWork
							? ("incident_open" as const)
							: ("running" as const)
					const pollCeiling = Num.min(
						Num.min(
							hasPendingInvestigate
								? Num.sum(decideAt, INVESTIGATION_POLL_MS)
								: Number.POSITIVE_INFINITY,
							hasPendingCorrelate ? Num.sum(decideAt, MINUTE) : Number.POSITIVE_INFINITY,
						),
						incidentOpen ? Num.sum(decideAt, INCIDENT_POLL_MS) : Number.POSITIVE_INFINITY,
					)
					const computed = Num.min(earliestClockMs ?? Number.POSITIVE_INFINITY, pollCeiling)
					return {
						status,
						nextWakeAt: Number.isFinite(computed) ? computed : Num.sum(decideAt, MINUTE),
					}
				}),
			onEnded: (db, completedRun) =>
				handoffSuccessorEpisode(db, completedRun).pipe(
					Effect.flatMap((started) => Ref.set(successorRunRef, started)),
				),
			statusForSuccess: (v) => (v.acted ? "completed" : "suppressed"),
			leaseRenewMs: PG_WORKFLOW_LEASE_RENEW_MS,
		}).pipe(Effect.provideService(AlertFlowPorts, ports))

		if (outcome.outcome === "abandoned") {
			yield* Effect.logWarning("Alert flow run claim lost before its write").pipe(
				Effect.annotateLogs({ runId: run.id, attempt: run.attempt }),
			)
			return { acted: false, ended: false }
		}

		if ((outcome.outcome === "completed" || outcome.outcome === "cancelled") && outcome.written) {
			const successor = yield* Ref.get(successorRunRef)
			yield* wakeFlowRunsAfterCommit(run.orgId, Option.toArray(successor))
		}

		if (outcome.outcome === "completed") {
			const ended = outcome.written
			yield* Effect.annotateCurrentSpan({
				"maple.alert_flow.status": outcome.value.acted ? "completed" : "suppressed",
			})
			return { acted: outcome.written && outcome.value.acted && !run.acted, ended }
		}

		if (outcome.outcome === "cancelled") {
			yield* Effect.annotateCurrentSpan({ "maple.alert_flow.status": "cancelled" })
			return { acted: false, ended: outcome.written }
		}

		// Suspended: read `acted` straight from the fenced `onSuspend` update (no extra unfenced read).
		yield* Effect.annotateCurrentSpan({ "maple.alert_flow.status": outcome.status })
		return { acted: outcome.written && outcome.acted && !run.acted, ended: false }
	})
}
