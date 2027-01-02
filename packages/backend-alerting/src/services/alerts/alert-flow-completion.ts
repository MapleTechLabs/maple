import { type AlertSeverity } from "@maple/domain/http"
import { AlertFlowRunId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertFlowRuns, AlertFlows, AlertRuleStates, type AlertFlowRunRow } from "@maple/db/tables"
import { Effect, Option, Schema } from "effect"
import { startFlowRun, wakeFlowRunsAfterCommit } from "./alert-flow-routing"
import { lockFlowGroupSlot } from "./pg-workflow-engine"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import { decodeContext, type FlowDbExecute } from "./alert-flow-run-inputs"

const decodeRunIdSync = Schema.decodeUnknownSync(AlertFlowRunId)
const decodeSeverity = (raw: string | null): AlertSeverity => (raw === "warning" ? "warning" : "critical")

export const makeFlowCompletion = (dbExecute: FlowDbExecute, runtime: AlertRuntimeApi) => {
	/**
	 * Starts a successor run inside the caller's terminal transaction (already holding
	 * `lockFlowGroupSlot`) when a newer breach episode is open on the same `(flow, group)`.
	 */
	const handoffSuccessorEpisode = (db: MapleDb, completedRun: AlertFlowRunRow) =>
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
			if (episodeStart === null || episodeStart === completedRun.startedAt)
				return Option.none<AlertFlowRunRow["id"]>()
			const flows = yield* db.run(
				PG.from(AlertFlows)
					.select("id", "version", "mode", "graphJson", "enabled")
					.where(($) => [$.orgId.eq(completedRun.orgId), $.id.eq(completedRun.flowId)])
					.limit(1),
			)
			const flow = flows[0]
			if (flow === undefined || !flow.enabled) return Option.none<AlertFlowRunRow["id"]>()
			return yield* startFlowRun(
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
					labels: Option.match(decodeContext(completedRun.contextJson), {
						onNone: () => ({}),
						onSome: (context) => context.trigger.labels,
					}),
					nowMs: episodeStart,
				},
				() => decodeRunIdSync(runtime.makeUuid()),
			)
		})

	/** A cancelled run or a newer lease always wins over a tick giving up after repeated failures. */
	const failRun = (run: AlertFlowRunRow, endedAt: number) =>
		Effect.gen(function* () {
			const nowMs = yield* runtime.now
			const ended = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockFlowGroupSlot(db, run.flowId, run.groupKey)
						const rows = yield* db.run(
							PG.update(AlertFlowRuns)
								.set({
									status: "failed",
									nextWakeAt: null,
									endedAt,
									claimedAt: null,
									failures: 0,
									updatedAt: nowMs,
								})
								.where(($) => [
									$.id.eq(run.id),
									$.attempt.eq(run.attempt),
									// A run cancelled meanwhile stays cancelled.
									$.status.in_("running", "incident_open"),
								])
								.returning("id"),
						)
						return rows.length > 0
							? { written: true, successor: yield* handoffSuccessorEpisode(db, run) }
							: { written: false, successor: Option.none<AlertFlowRunRow["id"]>() }
					}),
				),
			)
			if (!ended.written)
				yield* Effect.logWarning("Alert flow run claim lost before its write").pipe(
					Effect.annotateLogs({ runId: run.id, attempt: run.attempt }),
				)
			yield* wakeFlowRunsAfterCommit(run.orgId, Option.toArray(ended.successor))
		})

	return { handoffSuccessorEpisode, failRun }
}
export type FlowCompletion = ReturnType<typeof makeFlowCompletion>
