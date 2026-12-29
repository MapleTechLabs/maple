/**
 * Advances alert flow runs (docs/multi-step-alerts-plan.md). Each wake claims its run under a
 * lease and replays its journaled workflow. Each activity commits its effects under the
 * claim's attempt so losing a lease cannot page twice.
 */
import { AlertPersistenceError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertFlowRuns, type AlertFlowRunRow } from "@maple/db/tables"
import { Number as Num, Array as Arr, Cause, Context, Effect, Layer, Option } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { AlertIncidentLifecycle } from "./AlertIncidentLifecycle"
import { AlertRuntime } from "@maple/backend-notifications/AlertRuntime"
import { PG_WORKFLOW_LEASE_MS } from "./pg-workflow-engine"
import { makeFlowCompletion } from "./alert-flow-completion"
import { makeFlowRunInputs } from "./alert-flow-run-inputs"
import { makeFlowAdvance } from "./alert-flow-advance"

export { classifyDiagnosis } from "./alert-flow-run-inputs"

/** A claim older than this is abandoned and another wake may take the run (renewed every 20s). */
export const FLOW_RUN_LEASE_MS = PG_WORKFLOW_LEASE_MS
/** A run due this close after a wake is decided now, at its due time, not put off to another wake. */
export const FLOW_WAKE_SLACK_MS = 15_000
/** Advances in a row that may fail before the run is given up as failed. */
const MAX_FAILURES = 10

export interface AlertFlowRunnerApi {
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

			const advanceClaimed = (run: AlertFlowRunRow, nowMs: number) =>
				Effect.gen(function* () {
					if (run.failures >= MAX_FAILURES) {
						yield* alerts.flowResolveRun(
							run.orgId,
							run.id,
							"Resolved: the alert flow run failed to advance and was stopped",
							false,
						)
						yield* failRun(run, nowMs)
						return
					}
					yield* advance(run, nowMs)
				}).pipe(
					Effect.catchCauseIf(
						(cause) => !Cause.hasInterruptsOnly(cause),
						(cause) =>
							Effect.gen(function* () {
								yield* Effect.logError("Alert flow run failed to advance").pipe(
									Effect.annotateLogs({ runId: run.id, error: summarizeCause(cause) }),
								)
								yield* dbExecute((db) =>
									db.run(
										PG.update(AlertFlowRuns)
											.set({
												failures: Num.increment(run.failures),
												claimedAt: null,
											})
											.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
									),
								).pipe(Effect.ignore)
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
						yield* advanceClaimed(claimed.value, nowMs)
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

			return { advanceById } satisfies AlertFlowRunnerApi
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
