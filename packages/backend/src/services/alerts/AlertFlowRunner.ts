/**
 * Advances alert flow runs (docs/multi-step-alerts-plan.md). Each tick claims due runs under a
 * lease and replays their journaled workflow. Each activity commits its effects under the
 * claim's attempt so losing a lease cannot page twice.
 */
import { AlertPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, type AlertFlowRunRow } from "@maple/db/tables"
import { Number as Num, Array as Arr, Cause, Context, Effect, Layer, Option } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makePersistenceError } from "./alert-persistence"
import { AlertIncidentLifecycle } from "./AlertIncidentLifecycle"
import { AlertRuntime } from "./AlertRuntime"
import { PG_WORKFLOW_LEASE_MS } from "./pg-workflow-engine"
import { makeFlowCompletion } from "./alert-flow-completion"
import { makeFlowRunInputs } from "./alert-flow-run-inputs"
import { makeFlowAdvance } from "./alert-flow-advance"

export { classifyDiagnosis } from "./alert-flow-run-inputs"

export const FLOW_RUNS_PER_TICK = 100
/** A claim older than this is abandoned and another tick may take the run (renewed every 20s). */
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
	/**
	 * Single-run advance for the Effect Cluster `AlertFlowRunEntity`. Keeps `PgWorkflowEngine`
	 * as the authoritative transactional state/journal engine and returns the exact next epoch ms
	 * to wake (or `null` when the run is terminal or waiting on an external event with no timer).
	 */
	readonly advanceById: (
		orgId: AlertFlowRunRow["orgId"],
		runId: AlertFlowRunRow["id"],
		options?: { readonly force?: boolean },
	) => Effect.Effect<{ readonly nextWakeAt: number | null }, AlertPersistenceError>
}

export class AlertFlowRunner extends Context.Service<AlertFlowRunner, AlertFlowRunnerApi>()(
	"@maple/backend/services/alerts/AlertFlowRunner",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const runtime = yield* AlertRuntime
			const alerts = yield* AlertIncidentLifecycle
			const starter = yield* InvestigationStarter
			const warehouse = yield* WarehouseQueryService
			const dbExecute = makeDbExecute(database, "AlertFlowRunner", makePersistenceError)

			const { failRun, handoffSuccessorEpisode } = makeFlowCompletion(dbExecute, runtime)
			const inputs = makeFlowRunInputs(dbExecute, warehouse)
			const options = { dbExecute, runtime, alerts, starter, inputs }
			const advance = makeFlowAdvance(options, database, handoffSuccessorEpisode)

			const selectDue = (nowMs: number) =>
				dbExecute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("id", "attempt", "nextWakeAt")
							.where(($) => [
								$.status.in_("running", "incident_open"),
								$.nextWakeAt.lte(Num.sum(nowMs, FLOW_WAKE_SLACK_MS)),
								$.claimedAt
									.isNull()
									.or($.claimedAt.lt(Num.subtract(nowMs, FLOW_RUN_LEASE_MS))),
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
								.set({ claimedAt: nowMs, attempt: Num.increment(due.attempt) })
								.where(($) => [
									$.id.eq(due.id),
									$.attempt.eq(due.attempt),
									$.status.in_("running", "incident_open"),
									$.claimedAt
										.isNull()
										.or($.claimedAt.lt(Num.subtract(nowMs, FLOW_RUN_LEASE_MS))),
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
							: Num.ReducerMax.combine(
									nowMs,
									Num.ReducerMin.combine(wakeAt, Num.sum(nowMs, FLOW_WAKE_SLACK_MS)),
								)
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
									yield* failRun(run, nowMs)
									return { claimed: true, acted: false, ended: true, failed: true }
								}
								const result = yield* advance(run, nowMs)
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
														.set({
															failures: Num.increment(run.failures),
															claimedAt: null,
														})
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

			const advanceById: AlertFlowRunnerApi["advanceById"] = Effect.fn("AlertFlowRunner.advanceById")(
				function* (
					orgId: AlertFlowRunRow["orgId"],
					runId: AlertFlowRunRow["id"],
					advanceOptions?: { readonly force?: boolean },
				) {
					const tickStart = yield* runtime.now
					const [due] = yield* dbExecute((db) =>
						db.run(
							PG.from(AlertFlowRuns)
								.select("id", "attempt", "status", "nextWakeAt", "claimedAt")
								.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
								.limit(1),
						),
					)
					if (due === undefined || (due.status !== "running" && due.status !== "incident_open")) {
						return { nextWakeAt: null }
					}
					if (
						advanceOptions?.force !== true &&
						due.nextWakeAt !== null &&
						due.nextWakeAt > Num.sum(tickStart, FLOW_WAKE_SLACK_MS)
					) {
						return { nextWakeAt: due.nextWakeAt }
					}
					const { run: claimed, nowMs } = yield* claim({ id: due.id, attempt: due.attempt })
					if (Option.isSome(claimed)) {
						const run = claimed.value
						const step = Effect.gen(function* () {
							if (run.failures >= MAX_FAILURES) {
								yield* alerts.flowResolveRun(
									run.orgId,
									run.id,
									"Resolved: the alert flow run failed to advance and was stopped",
								)
								yield* failRun(run, nowMs)
								return
							}
							yield* advance(run, nowMs)
						})
						yield* step.pipe(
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
										yield* dbExecute((db) =>
											db.run(
												PG.update(AlertFlowRuns)
													.set({
														failures: Num.increment(run.failures),
														claimedAt: null,
													})
													.where(($) => [
														$.id.eq(run.id),
														$.attempt.eq(run.attempt),
													]),
											),
										).pipe(Effect.ignore)
										// Re-fail after persisting the incremented failure count so the
										// `AlertFlowRunner.advanceById` span closes with error status and
										// the entity boundary schedules a retry wake.
										return yield* Effect.failCause(cause)
									}),
							),
							Effect.onInterrupt(() =>
								dbExecute((db) =>
									db.run(
										PG.update(AlertFlowRuns)
											.set({ claimedAt: null })
											.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
									),
								).pipe(Effect.ignore),
							),
						)
					}
					const [refreshed] = yield* dbExecute((db) =>
						db.run(
							PG.from(AlertFlowRuns)
								.select("status", "nextWakeAt")
								.where(($) => [$.orgId.eq(orgId), $.id.eq(runId)])
								.limit(1),
						),
					)
					if (
						refreshed === undefined ||
						(refreshed.status !== "running" && refreshed.status !== "incident_open")
					) {
						return { nextWakeAt: null }
					}
					return { nextWakeAt: refreshed.nextWakeAt }
				},
			)

			return { runTick, advanceById } satisfies AlertFlowRunnerApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				InvestigationStarter.layer,
				WarehouseQueryService.layer,
				AlertIncidentLifecycle.layer,
			),
		),
	)
}
