/**
 * Advances alert flow runs (docs/multi-step-alerts-plan.md). Each tick claims due runs under a
 * lease, walks their tokens through the graph with the pure decisions in
 * `@maple/alerting-core/flows`, and writes the run back fenced by its claim's `attempt`. Actions go
 * through `AlertsService.flowAct`, which is idempotent per run, so a lost lease never pages twice.
 */
import { AlertPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, type AlertFlowRunRow } from "@maple/db/tables"
import { Array as Arr, Cause, Context, Effect, Layer, Option } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makePersistenceError } from "./alert-persistence"
import { AlertRuntime } from "./AlertRuntime"
import { AlertsService } from "./AlertsService"
import { PG_WORKFLOW_LEASE_MS } from "./pg-workflow-engine"
import { makeFlowCompletion } from "./alert-flow-completion"
import { makeFlowRunInputs } from "./alert-flow-run-inputs"
import { makeFlowAdvanceV1 } from "./alert-flow-advance-v1"
import { makeFlowAdvanceV2 } from "./alert-flow-advance-v2"

export { classifyDiagnosis } from "./alert-flow-run-inputs"

export const FLOW_RUNS_PER_TICK = 100
/** A claim older than this is abandoned and another tick may take the run (renewed every 20s on v2). */
export const FLOW_RUN_LEASE_MS = PG_WORKFLOW_LEASE_MS
/**
 * A wake due this close after the tick is decided now, at its wake time: ticks are a minute apart,
 * so a one minute wait set by the last tick would otherwise slip to the tick after next.
 */
export const FLOW_WAKE_SLACK_MS = 15_000
/** Advances in a row that may fail before the run is given up as failed. */
const MAX_FAILURES = 10

export interface AlertFlowTickResult {
	readonly claimed: number
	readonly acted: number
	readonly ended: number
	readonly failed: number
}

export interface AlertFlowRunnerApi {
	readonly runTick: Effect.Effect<AlertFlowTickResult, AlertPersistenceError>
}

export class AlertFlowRunner extends Context.Service<AlertFlowRunner, AlertFlowRunnerApi>()(
	"@maple/backend/services/alerts/AlertFlowRunner",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const runtime = yield* AlertRuntime
			const alerts = yield* AlertsService
			const starter = yield* InvestigationStarter
			const warehouse = yield* WarehouseQueryService
			const dbExecute = makeDbExecute(database, "AlertFlowRunner", makePersistenceError)

			const { finish, handoffSuccessorEpisode } = makeFlowCompletion(dbExecute, runtime)
			const inputs = makeFlowRunInputs(dbExecute, warehouse)
			const options = { dbExecute, runtime, alerts, starter, inputs }
			const advance = makeFlowAdvanceV1(options, finish)
			const advanceV2 = makeFlowAdvanceV2(options, database, handoffSuccessorEpisode)

			const selectDue = (nowMs: number) =>
				dbExecute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("id", "attempt", "nextWakeAt")
							.where(($) => [
								$.status.in_("running", "incident_open"),
								$.nextWakeAt.lte(nowMs + FLOW_WAKE_SLACK_MS),
								$.claimedAt.isNull().or($.claimedAt.lt(nowMs - FLOW_RUN_LEASE_MS)),
							])
							.orderBy(["nextWakeAt", "asc"], ["id", "asc"])
							.limit(FLOW_RUNS_PER_TICK),
					),
				)

			/** Claims one run right before it is advanced, so its lease starts when its work does. */
			const claim = (due: { readonly id: AlertFlowRunRow["id"]; readonly attempt: number }) =>
				Effect.gen(function* () {
					const nowMs = yield* runtime.now
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.update(AlertFlowRuns)
								.set({ claimedAt: nowMs, attempt: due.attempt + 1 })
								.where(($) => [
									$.id.eq(due.id),
									$.attempt.eq(due.attempt),
									$.status.in_("running", "incident_open"),
									$.claimedAt.isNull().or($.claimedAt.lt(nowMs - FLOW_RUN_LEASE_MS)),
								])
								.returning(),
						),
					)
					const run = Arr.head(rows)
					// Decide at the wake it was picked up for, never earlier than now.
					const wakeAt = Option.match(run, {
						onNone: () => null,
						onSome: (claimed) => claimed.nextWakeAt,
					})
					const decideAt =
						wakeAt === null
							? nowMs
							: Math.max(nowMs, Math.min(wakeAt, nowMs + FLOW_WAKE_SLACK_MS))
					return { run, nowMs: decideAt }
				})

			const runTick = Effect.gen(function* () {
				const tickStart = yield* runtime.now
				const due = yield* selectDue(tickStart)
				const results = yield* Effect.forEach(
					due,
					(next) =>
						Effect.gen(function* () {
							const { run: claimed, nowMs } = yield* claim(next)
							if (Option.isNone(claimed))
								return { claimed: false, acted: false, ended: false, failed: false }
							const run = claimed.value
							// Anything that fails past the claim is this run's failure alone: the batch goes on.
							const step = Effect.gen(function* () {
								if (run.failures >= MAX_FAILURES) {
									// A run given up on still closes what it opened (looked up by flowRunId, never orphaned).
									yield* alerts.flowResolveRun(
										run.orgId,
										run.id,
										"Resolved: the alert flow run failed to advance and was stopped",
									)
									yield* finish(
										run,
										{ status: "failed", nextWakeAt: null, endedAt: nowMs },
										[],
									)
									return { claimed: true, acted: false, ended: true, failed: true }
								}
								const result =
									run.engineVersion >= 2
										? yield* advanceV2(run, nowMs)
										: yield* advance(run, nowMs)
								return { ...result, claimed: true, failed: false }
							})
							return yield* step.pipe(
								Effect.catchCauseIf(
									(cause) => !Cause.hasInterruptsOnly(cause),
									(cause) =>
										Effect.gen(function* () {
											yield* Effect.logError("Alert flow run failed to advance").pipe(
												Effect.annotateLogs({
													runId: run.id,
													error: summarizeCause(cause),
												}),
											)
											// Counted and released, so the next tick retries it without waiting out the lease.
											yield* dbExecute((db) =>
												db.run(
													PG.update(AlertFlowRuns)
														.set({ failures: run.failures + 1, claimedAt: null })
														.where(($) => [
															$.id.eq(run.id),
															$.attempt.eq(run.attempt),
														]),
												),
											).pipe(Effect.ignore)
											return {
												claimed: true,
												acted: false,
												ended: false,
												failed: true,
											}
										}),
								),
								Effect.onInterrupt(() =>
									// Release the claim without counting a failure so an interrupted
									// run is picked up on the next tick instead of waiting out its lease.
									dbExecute((db) =>
										db.run(
											PG.update(AlertFlowRuns)
												.set({ claimedAt: null })
												.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
										),
									).pipe(Effect.ignore),
								),
							)
						}).pipe(
							// One span per run: four advance at once under the tick.
							Effect.withSpan("AlertFlowRunner.runOne", {
								attributes: { "maple.alert_flow.run_id": next.id },
							}),
						),
					{ concurrency: 4 },
				)
				const result: AlertFlowTickResult = {
					claimed: Arr.filter(results, (r) => r.claimed).length,
					acted: Arr.filter(results, (r) => r.acted).length,
					ended: Arr.filter(results, (r) => r.ended).length,
					failed: Arr.filter(results, (r) => r.failed).length,
				}
				yield* Effect.annotateCurrentSpan({
					"maple.alert_flow.claimed": result.claimed,
					"maple.alert_flow.acted": result.acted,
					"maple.alert_flow.failed": result.failed,
				})
				return result
			}).pipe(Effect.withSpan("AlertFlowRunner.runTick"))

			return { runTick } satisfies AlertFlowRunnerApi
		}),
	},
) {
	/** Needs `AlertsService` from the caller, so it shares the tick's instance. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(InvestigationStarter.layer, WarehouseQueryService.layer)),
	)
}
