import type { AlertFlowStepOutcome } from "@maple/domain/alert-flows"
import { type AlertSeverity } from "@maple/domain/http"
import { AlertFlowRunId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertFlows,
	AlertRuleStates,
	type AlertFlowRunRow,
} from "@maple/db/tables"
import { Effect, Schema } from "effect"
import { startFlowRun } from "./alert-flow-routing"
import { lockFlowGroupSlot } from "./pg-workflow-engine"
import type { AlertRuntimeApi } from "./AlertRuntime"
import { type FlowDbExecute } from "./alert-flow-run-inputs"

const decodeRunIdSync = Schema.decodeUnknownSync(AlertFlowRunId)
const decodeSeverity = (raw: string | null): AlertSeverity => (raw === "warning" ? "warning" : "critical")

export interface StepWrite {
	readonly nodeId: string
	readonly port: string | null
	readonly outcome: AlertFlowStepOutcome
	readonly detail: string | null
	readonly output: Record<string, unknown> | null
	readonly startedAt: number
	readonly endedAt: number | null
}

export const makeFlowCompletion = (dbExecute: FlowDbExecute, runtime: AlertRuntimeApi) => {
	/**
	 * Starts a successor run inside the caller's terminal transaction (already holding
	 * `lockFlowGroupSlot`) when a newer breach episode is open on the same `(flow, group)`.
	 */
	const handoffSuccessorEpisode = (
		db: MapleDb,
		completedRun: AlertFlowRunRow,
		labels: Readonly<Record<string, string>>,
	) =>
		Effect.gen(function* () {
			const states = yield* db.run(
				PG.from(AlertRuleStates)
					.select("signalSince", "signalSeverity", "lastValue")
					.where(($) => [
						$.orgId.eq(completedRun.orgId),
						$.ruleId.eq(completedRun.triggerRuleId),
						$.groupKey.eq(completedRun.groupKey),
					])
					.limit(1),
			)
			const state = states[0]
			const episodeStart = state?.signalSince ?? null
			if (episodeStart === null || episodeStart === completedRun.startedAt) return
			const flows = yield* db.run(
				PG.from(AlertFlows)
					.select("id", "version", "mode", "graphJson", "enabled")
					.where(($) => [$.orgId.eq(completedRun.orgId), $.id.eq(completedRun.flowId)])
					.limit(1),
			)
			const flow = flows[0]
			if (flow === undefined || !flow.enabled) return
			yield* startFlowRun(
				db,
				{
					id: flow.id,
					version: flow.version,
					mode: flow.mode,
					graph: flow.graphJson,
				},
				{
					orgId: completedRun.orgId,
					ruleId: completedRun.triggerRuleId,
					groupKey: completedRun.groupKey,
					severity: decodeSeverity(state?.signalSeverity ?? null),
					value: state?.lastValue ?? null,
					labels,
					nowMs: episodeStart,
				},
				() => decodeRunIdSync(runtime.makeUuid()),
			)
		})

	/** Writes the run back if this tick still holds its claim; the steps go with it. */
	const finish = (
		run: AlertFlowRunRow,
		update: Partial<
			Pick<
				AlertFlowRunRow,
				| "status"
				| "nextWakeAt"
				| "endedAt"
				| "tokensJson"
				| "contextJson"
				| "incidentId"
				| "investigationId"
				| "acted"
			>
		>,
		steps: ReadonlyArray<StepWrite>,
		handoffLabels?: Readonly<Record<string, string>>,
	) =>
		Effect.gen(function* () {
			const nowMs = yield* runtime.now
			const isTerminal =
				update.status === "completed" ||
				update.status === "suppressed" ||
				update.status === "cancelled" ||
				update.status === "failed"
			const written = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						if (isTerminal) {
							yield* lockFlowGroupSlot(db, run.flowId, run.groupKey)
						}
						const rows = yield* db.run(
							PG.update(AlertFlowRuns)
								.set({ ...update, claimedAt: null, failures: 0, updatedAt: nowMs })
								.where(($) => [
									$.id.eq(run.id),
									$.attempt.eq(run.attempt),
									// A run cancelled meanwhile stays cancelled.
									$.status.in_("running", "incident_open"),
								])
								.returning("id"),
						)
						if (rows.length === 0) return false
						yield* Effect.forEach(
							steps,
							(step) =>
								db.run(
									PG.insertInto(AlertFlowRunSteps)
										.values({
											orgId: run.orgId,
											runId: run.id,
											nodeId: step.nodeId,
											port: step.port,
											outcome: step.outcome,
											detail: step.detail,
											outputJson: step.output,
											startedAt: step.startedAt,
											endedAt: step.endedAt,
										})
										.onConflictDoUpdate({
											target: ["runId", "nodeId"],
											set: {
												port: step.port,
												outcome: step.outcome,
												detail: step.detail,
												outputJson: step.output,
												endedAt: step.endedAt,
											},
										}),
								),
							{ discard: true },
						)
						if (handoffLabels !== undefined) {
							yield* handoffSuccessorEpisode(db, run, handoffLabels)
						}
						return true
					}),
				),
			)
			if (!written)
				yield* Effect.logWarning("Alert flow run claim lost before its write").pipe(
					Effect.annotateLogs({ runId: run.id, attempt: run.attempt }),
				)
			return written
		})

	return { handoffSuccessorEpisode, finish }
}
export type FlowCompletion = ReturnType<typeof makeFlowCompletion>
