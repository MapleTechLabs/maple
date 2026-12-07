/**
 * Postgres-backed `effect/workflow` engine (`WorkflowEngine.Encoded`) for alert flow runs.
 *
 * Replaces `effect/cluster`'s long-lived `Sharding.layer` daemons (which assume persistent runner
 * processes and session-pinned advisory locks incompatible with Cloudflare Workers + Hyperdrive)
 * with a per-run, single-DB transactional journal over `@maple-dev/effect-orm`:
 *
 * - Prefetches `alert_flow_activities` and `alert_flow_deferreds` in one round-trip per claimed run
 *   so replaying completed steps costs zero extra queries.
 * - Commits every activity's encoded `Exit` fenced on `alert_flow_runs.attempt` (`FOR UPDATE`).
 *   Activities annotated with `PgWorkflowTransactional` execute their domain writes, read-model
 *   projections, and journal insert in one single Postgres transaction.
 * - Persists all timers (`DurableClock.InMemoryThreshold = Duration.zero`) in `alert_flow_deferreds`
 *   with `ON CONFLICT DO NOTHING` so replays never shift deadlines.
 * - Renews the run lease while active and abandons the attempt cleanly (`instance.abandoned = true`)
 *   if another tick takes over, skipping durable finalizers so the new owner replays cleanly.
 */
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import {
	AlertFlowActivities,
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertFlowRunSteps,
	type AlertFlowRunRow,
} from "@maple/db/tables"
import type { AlertFlowStepOutcome } from "@maple/domain/alert-flows"
import {
	AlertPersistenceError,
	type AlertFlowId,
	type AlertFlowRunId,
	type AlertFlowRunStatus,
	type OrgId,
} from "@maple/domain/http"
import {
	Array as Arr,
	Cause,
	Context,
	Duration,
	Effect,
	Exit,
	Fiber,
	Option,
	Schedule,
	Schema,
	String as Str,
} from "effect"
import type { Scope } from "effect"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { msToSqlTimestamp } from "@maple/backend/platform/time"
import { makePersistenceError } from "./alert-persistence"

/** Lease duration for a claimed v2 run; renewed every `PG_WORKFLOW_LEASE_RENEW_MS` while executing. */
export const PG_WORKFLOW_LEASE_MS = 60_000
export const PG_WORKFLOW_LEASE_RENEW_MS = 20_000

export const INTERRUPT_SIGNAL_NAME = "Workflow/InterruptSignal"

export const InterruptSignalPayload = Schema.Struct({
	reason: Schema.String,
	resolveIncident: Schema.Boolean,
})
export type InterruptSignalPayload = typeof InterruptSignalPayload.Type

export const InterruptSignalDeferred = DurableDeferred.make(INTERRUPT_SIGNAL_NAME, {
	success: InterruptSignalPayload,
})

/**
 * Mark an `Activity` with `.annotate(PgWorkflowTransactional, true)` so `PgWorkflowEngine`
 * opens the fenced `FOR UPDATE` Postgres transaction around the activity body itself, providing
 * `CurrentWorkflowTx` so domain writes, step projections, and the journal row commit atomically.
 */
export const PgWorkflowTransactional = Context.Reference<boolean>(
	"@maple/backend/alerts/PgWorkflowTransactional",
	{ defaultValue: () => false },
)

/** Open Postgres transaction handle provided inside `PgWorkflowTransactional` activities. */
export class CurrentWorkflowTx extends Context.Service<CurrentWorkflowTx, MapleDb>()(
	"@maple/backend/alerts/CurrentWorkflowTx",
) {}

/**
 * Allows an activity that manages its own fenced transaction (like `AlertsService.flowAct`,
 * which runs read-only prep before taking `FOR UPDATE` on `alert_flow_runs`) to persist its
 * `alert_flow_activities` journal row inside that exact same transaction — true single-tx
 * atomicity with zero nested connections.
 */
export class WorkflowActivityCommitter extends Context.Service<
	WorkflowActivityCommitter,
	{
		readonly commitSuccessInTx: (
			db: MapleDb,
			encodedSuccessValue: unknown,
			nowMs: number,
		) => Effect.Effect<void, MapleDbError>
	}
>()("@maple/backend/alerts/WorkflowActivityCommitter") {}

export interface StepProjectionWrite {
	readonly nodeId: string
	readonly port: string | null
	readonly outcome: AlertFlowStepOutcome
	readonly detail: string | null
	readonly output: Record<string, unknown> | null
	readonly startedAt: number
	readonly endedAt: number | null
}

/**
 * Optional per-activity projection hook: an activity (transactional or external-read) can attach a
 * step-log write and/or context snapshot to be committed atomically with its journal row.
 */
export class WorkflowActivityProjection extends Context.Service<
	WorkflowActivityProjection,
	{
		readonly setStep: (step: StepProjectionWrite) => void
		readonly setContext: (context: Record<string, unknown>) => void
	}
>()("@maple/backend/alerts/WorkflowActivityProjection") {}

/** Metadata for a running v2 workflow execution, available to activities (e.g., `decideAt`). */
export interface PgWorkflowExecutionMeta {
	readonly orgId: OrgId
	readonly runId: AlertFlowRunId
	readonly attempt: number
	readonly decideAt: number
}

export class CurrentWorkflowMeta extends Context.Service<
	CurrentWorkflowMeta,
	PgWorkflowExecutionMeta
>()("@maple/backend/alerts/CurrentWorkflowMeta") {}

const StoredExitSchema = Schema.toCodecJson(
	Schema.Exit(Schema.Unknown, Schema.Unknown, Schema.Defect()),
)
const normalizeForJson = (exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> =>
	Exit.map(exit, (value) => (value === undefined ? null : value))
const encodeStoredExit = (exit: Exit.Exit<unknown, unknown>) =>
	Schema.encodeEffect(StoredExitSchema)(normalizeForJson(exit))
const decodeStoredExit = Schema.decodeUnknownEffect(StoredExitSchema)

const InterruptExitSchema = Schema.toCodecJson(
	Schema.Exit(InterruptSignalPayload, Schema.Never, Schema.Defect()),
)
const encodeInterruptExit = Schema.encodeEffect(InterruptExitSchema)
const decodeInterruptExit = Schema.decodeUnknownEffect(InterruptExitSchema)

const activityCacheKey = (name: string, attempt: number) => `${name}\u0000${attempt}`

/**
 * Extracts a node id from a clock name formatted as `<kind>:<nodeId>` or `<kind>:<nodeId>:<suffix>`
 * (e.g. `wait:confirm`, `correlate:join`, `investigate:inv`, `unacked:esc`).
 */
export const nodeIdFromClockName = (clockName: string): string | null => {
	const stripped = Str.startsWith("DurableClock/")(clockName)
		? Str.slice("DurableClock/".length)(clockName)
		: clockName
	const parts = Str.split(stripped, ":")
	const kind = parts[0]
	const nodeId = parts[1]
	if (
		nodeId !== undefined &&
		nodeId.length > 0 &&
		(kind === "wait" || kind === "correlate" || kind === "investigate" || kind === "unacked")
	)
		return nodeId
	return null
}

const upsertStepProjection = (
	db: MapleDb,
	orgId: OrgId,
	runId: AlertFlowRunId,
	step: StepProjectionWrite,
) =>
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
	)

class WorkflowLeaseLostError {
	readonly _tag = "WorkflowLeaseLostError"
}

/**
 * Persists a deferred completion (first completion wins) and wakes the run so the next tick
 * processes it promptly. Safe to call from any producer (rule tick, API, investigation submit).
 */
export const completeFlowDeferred = <
	Success extends Schema.Codec<any, any, never, never>,
	Error extends Schema.Codec<any, any, never, never>,
>(
	db: MapleDb,
	options: {
		readonly orgId: OrgId
		readonly runId: AlertFlowRunId
		readonly deferred: DurableDeferred.DurableDeferred<Success, Error>
		readonly exit: Exit.Exit<Success["Type"], Error["Type"]>
		readonly nowMs: number
	},
): Effect.Effect<void, MapleDbError> =>
	Effect.gen(function* () {
		const exitSchema = Schema.toCodecJson(
			Schema.Exit(options.deferred.successSchema, options.deferred.errorSchema, Schema.Defect()),
		)
		const stored = yield* Effect.orDie(Schema.encodeEffect(exitSchema)(options.exit))
		const nodeId = nodeIdFromClockName(options.deferred.name)
		yield* db.execute(
			Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
				values (${options.orgId}, ${options.runId}, ${options.deferred.name}, ${nodeId}, ${JSON.stringify(stored)}::jsonb, null, ${msToSqlTimestamp(options.nowMs)}::timestamptz, ${msToSqlTimestamp(options.nowMs)}::timestamptz)
				on conflict (run_id, name) do update
				set exit_json = case when alert_flow_deferreds.completed_at is null then excluded.exit_json else alert_flow_deferreds.exit_json end,
					completed_at = coalesce(alert_flow_deferreds.completed_at, excluded.completed_at)`,
		)
		yield* db.execute(
			Orm.sql`update alert_flow_runs
				set next_wake_at = least(coalesce(next_wake_at, ${msToSqlTimestamp(options.nowMs)}::timestamptz), ${msToSqlTimestamp(options.nowMs)}::timestamptz),
					updated_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz
				where org_id = ${options.orgId}
				  and id = ${options.runId}
				  and status in ('running', 'incident_open')`,
		)
	})

/**
 * Completes a deferred by raw name on every active run matching a filter. Used when producers
 * (like `closeSignalEpisode`) only know `(orgId, triggerRuleId, groupKey)` or `(orgId, flowId)`.
 */
export const completeDeferredForActiveRuns = <
	Success extends Schema.Codec<any, any, never, never>,
	Error extends Schema.Codec<any, any, never, never>,
>(
	db: MapleDb,
	options: {
		readonly orgId: OrgId
		readonly runIds: ReadonlyArray<AlertFlowRunId>
		readonly deferred: DurableDeferred.DurableDeferred<Success, Error>
		readonly exit: Exit.Exit<Success["Type"], Error["Type"]>
		readonly nowMs: number
	},
): Effect.Effect<void, MapleDbError> =>
	Arr.isReadonlyArrayEmpty(options.runIds)
		? Effect.void
		: Effect.forEach(
				options.runIds,
				(runId) =>
					completeFlowDeferred(db, {
						orgId: options.orgId,
						runId,
						deferred: options.deferred,
						exit: options.exit,
						nowMs: options.nowMs,
					}),
				{ discard: true },
			)

/**
 * Records `Workflow/InterruptSignal` for one run and wakes it (optionally bumping `attempt` to
 * fence an in-flight tick immediately). First interrupt reason wins.
 */
export const interruptFlowRun = (
	db: MapleDb,
	options: {
		readonly orgId: OrgId
		readonly runId: AlertFlowRunId
		readonly reason: string
		readonly resolveIncident: boolean
		readonly nowMs: number
		readonly bumpAttempt?: boolean
	},
): Effect.Effect<void, MapleDbError> =>
	Effect.gen(function* () {
		const stored = yield* Effect.orDie(
			encodeInterruptExit(
				Exit.succeed({ reason: options.reason, resolveIncident: options.resolveIncident }),
			),
		)
		yield* db.run(
			PG.insertInto(AlertFlowDeferreds)
				.values({
					orgId: options.orgId,
					runId: options.runId,
					name: INTERRUPT_SIGNAL_NAME,
					nodeId: null,
					exitJson: stored,
					deliverAt: null,
					createdAt: options.nowMs,
					completedAt: options.nowMs,
				})
				.onConflictDoNothing(),
		)
		if (options.bumpAttempt) {
			yield* db.execute(
				Orm.sql`update alert_flow_runs
					set attempt = attempt + 1, claimed_at = null,
						next_wake_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz,
						updated_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz
					where org_id = ${options.orgId}
					  and id = ${options.runId}
					  and status in ('running', 'incident_open')`,
			)
		} else {
			yield* db.execute(
				Orm.sql`update alert_flow_runs
					set next_wake_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz,
						updated_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz
					where org_id = ${options.orgId}
					  and id = ${options.runId}
					  and status in ('running', 'incident_open')`,
			)
		}
	})

/**
 * Records `Workflow/InterruptSignal` on every active run of `flowId`, bumps `attempt` to fence any
 * tick currently holding them, and wakes them for the runner's durable finalizer to resolve open
 * incidents and mark them cancelled.
 */
export const interruptFlowRunsForFlow = (
	db: MapleDb,
	options: {
		readonly orgId: OrgId
		readonly flowId: AlertFlowId
		readonly reason: string
		readonly resolveIncident: boolean
		readonly nowMs: number
	},
): Effect.Effect<void, MapleDbError> =>
	Effect.gen(function* () {
		const active = yield* db.run(
			PG.from(AlertFlowRuns)
				.select("id")
				.where(($) => [
					$.orgId.eq(options.orgId),
					$.flowId.eq(options.flowId),
					$.status.in_("running", "incident_open"),
				]),
		)
		if (Arr.isReadonlyArrayEmpty(active)) return
		const stored = yield* Effect.orDie(
			encodeInterruptExit(
				Exit.succeed({ reason: options.reason, resolveIncident: options.resolveIncident }),
			),
		)
		yield* Effect.forEach(
			active,
			(row) =>
				db.run(
					PG.insertInto(AlertFlowDeferreds)
						.values({
							orgId: options.orgId,
							runId: row.id,
							name: INTERRUPT_SIGNAL_NAME,
							nodeId: null,
							exitJson: stored,
							deliverAt: null,
							createdAt: options.nowMs,
							completedAt: options.nowMs,
						})
						.onConflictDoNothing(),
				),
			{ discard: true },
		)
		yield* db.execute(
			Orm.sql`update alert_flow_runs
				set attempt = attempt + 1, claimed_at = null,
					next_wake_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz,
					updated_at = ${msToSqlTimestamp(options.nowMs)}::timestamptz
				where org_id = ${options.orgId}
				  and flow_id = ${options.flowId}
				  and status in ('running', 'incident_open')`,
		)
	})

/** Reads the persisted `InterruptSignalPayload` from a `WorkflowEngine` inside a finalizer. */
export const readInterruptReason = (
	fallback: string,
): Effect.Effect<InterruptSignalPayload, never, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance> =>
	Effect.gen(function* () {
		const engine = yield* WorkflowEngine.WorkflowEngine
		const found = yield* engine.deferredResult(InterruptSignalDeferred)
		if (Option.isSome(found) && Exit.isSuccess(found.value)) return found.value.value
		return { reason: fallback, resolveIncident: true }
	})

export type PgWorkflowRunOutcome<Success> =
	| { readonly outcome: "abandoned" }
	| {
			readonly outcome: "suspended"
			readonly written: boolean
			readonly status: "running" | "incident_open"
			readonly nextWakeAt: number
	  }
	| {
			readonly outcome: "completed"
			readonly written: boolean
			readonly value: Success
	  }
	| {
			readonly outcome: "cancelled"
			readonly written: boolean
			readonly reason: string
	  }

interface DeferredEntry {
	exit: Exit.Exit<unknown, unknown> | null
	deliverAt: number | null
	nodeId: string | null
	createdAt: number
}

export interface RunClaimedWorkflowInput<
	Name extends string,
	Payload extends Workflow.AnyStructSchema,
	Success extends Schema.Top,
	Error extends Schema.Top,
	R,
> {
	readonly database: DatabaseApi
	readonly now: Effect.Effect<number>
	readonly run: AlertFlowRunRow
	readonly decideAt: number
	readonly workflow: Workflow.Workflow<Name, Payload, Success, Error>
	readonly payload: Payload["Type"]
	readonly execute: (
		payload: Payload["Type"],
		executionId: string,
	) => Effect.Effect<Success["Type"], Error["Type"], R>
	/** Computes persisted status + fallback wake ceiling when the workflow suspends. */
	readonly onSuspend: (
		db: MapleDb,
		run: AlertFlowRunRow,
		earliestClockMs: number | null,
		decideAt: number,
	) => Effect.Effect<
		{ readonly status: "running" | "incident_open"; readonly nextWakeAt: number },
		MapleDbError
	>
	/** Maps a successful workflow value to its terminal `AlertFlowRunStatus`. */
	readonly statusForSuccess: (value: Success["Type"]) => "completed" | "suppressed"
	/** Optional lease renewal interval; pass `null` to disable (e.g. deterministic clock tests). */
	readonly leaseRenewMs?: number | null
}

/**
 * Executes one claimed `alert_flow_runs` row against an `effect/workflow` definition until it
 * completes, suspends on a durable clock/deferred, is interrupted, or loses its lease.
 */
export const runClaimedWorkflow = <
	Name extends string,
	Payload extends Workflow.AnyStructSchema,
	Success extends Schema.Top,
	Error extends Schema.Top,
	R,
>(
	input: RunClaimedWorkflowInput<Name, Payload, Success, Error, R>,
): Effect.Effect<
	PgWorkflowRunOutcome<Success["Type"]>,
	AlertPersistenceError | Error["Type"],
	Exclude<
		R,
		| WorkflowEngine.WorkflowEngine
		| WorkflowEngine.WorkflowInstance
		| Workflow.Execution<Name>
		| CurrentWorkflowMeta
		| CurrentWorkflowTx
		| WorkflowActivityProjection
		| WorkflowActivityCommitter
		| Scope.Scope
	>
> =>
	Effect.scoped(
		Effect.gen(function* () {
			const dbExecute = makeDbExecute(input.database, "PgWorkflowEngine", makePersistenceError)
			const run = input.run
			const runId = run.id
			const orgId = run.orgId
			const attempt = run.attempt
			const decideAt = input.decideAt

			// 1. Single round-trip prefetch of all journaled activities and deferreds for this run.
			const [activityRows, deferredRows] = yield* dbExecute((db) =>
				Effect.all([
					db.run(
						PG.from(AlertFlowActivities)
							.select("name", "attempt", "exitJson")
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)]),
					),
					db.run(
						PG.from(AlertFlowDeferreds)
							.select("name", "nodeId", "exitJson", "deliverAt", "createdAt", "completedAt")
							.where(($) => [$.orgId.eq(orgId), $.runId.eq(runId)]),
					),
				]),
			)

			const activityCache = new Map<string, Exit.Exit<unknown, unknown>>()
			for (const row of activityRows) {
				const decoded = yield* Effect.orDie(decodeStoredExit(row.exitJson))
				activityCache.set(activityCacheKey(row.name, row.attempt), decoded)
			}

			const deferredCache = new Map<string, DeferredEntry>()
			for (const row of deferredRows) {
				const decoded =
					row.completedAt === null || row.exitJson === null
						? null
						: yield* Effect.orDie(decodeStoredExit(row.exitJson))
				deferredCache.set(row.name, {
					exit: decoded,
					deliverAt: row.deliverAt,
					nodeId: row.nodeId,
					createdAt: row.createdAt,
				})
			}

			let abandoned = false
			let earliestPendingWakeMs: number | null = null
			const notePendingWake = (ms: number) => {
				earliestPendingWakeMs =
					earliestPendingWakeMs === null ? ms : Math.min(earliestPendingWakeMs, ms)
			}

			const lockRunRow = (db: MapleDb) =>
				Effect.gen(function* () {
					const held = yield* db.run(
						PG.from(AlertFlowRuns)
							.select("id")
							.where(($) => [
								$.id.eq(runId),
								$.attempt.eq(attempt),
								$.status.in_("running", "incident_open"),
							])
							.forUpdate(),
					)
					if (held.length === 0) return yield* Effect.fail(new WorkflowLeaseLostError())
				})

			const hasInterruptSignal = (): boolean => {
				const entry = deferredCache.get(INTERRUPT_SIGNAL_NAME)
				return entry !== undefined && entry.exit !== null
			}

			const persistDeferredClockCompletion = (name: string, entry: DeferredEntry) =>
				Effect.gen(function* () {
					const stored = yield* Effect.orDie(encodeStoredExit(Exit.succeed(null)))
					const ok = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* lockRunRow(db)
								yield* db.run(
									PG.update(AlertFlowDeferreds)
										.set({ exitJson: stored, completedAt: decideAt })
										.where(($) => [
											$.runId.eq(runId),
											$.name.eq(name),
											$.completedAt.isNull(),
										]),
								)
								return true
							}).pipe(
								Effect.catchIf(
									(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
									() => Effect.succeed(false),
								),
							),
						),
					)
					if (!ok) {
						abandoned = true
						return false
					}
					entry.exit = Exit.succeed(null)
					return true
				})

			const capturedContext = yield* Effect.context<
				Exclude<
					R,
					| WorkflowEngine.WorkflowEngine
					| WorkflowEngine.WorkflowInstance
					| Workflow.Execution<Name>
					| CurrentWorkflowMeta
					| CurrentWorkflowTx
					| WorkflowActivityProjection
					| WorkflowActivityCommitter
					| Scope.Scope
				>
			>()
			const instance = WorkflowEngine.WorkflowInstance.initial(input.workflow, runId)

			const abandonRun = (): Effect.Effect<never> =>
				Effect.suspend(() => {
					abandoned = true
					instance.abandoned = true
					instance.suspended = false
					return Effect.interrupt
				})

			const encodedEngine: WorkflowEngine.Encoded = {
				register: () => Effect.void,
				execute: () => Effect.die("Nested Workflow.execute is not supported by PgWorkflowEngine"),
				poll: () => Effect.succeed(Option.none()),
				interrupt: () =>
					dbExecute((db) =>
						interruptFlowRun(db, {
							orgId,
							runId,
							reason: "interrupted",
							resolveIncident: true,
							nowMs: decideAt,
						}),
					).pipe(Effect.orDie),
				interruptUnsafe: () =>
					dbExecute((db) =>
						interruptFlowRun(db, {
							orgId,
							runId,
							reason: "interrupted",
							resolveIncident: true,
							nowMs: decideAt,
							bumpAttempt: true,
						}),
					).pipe(Effect.orDie),
				resume: () => Effect.void,

				activityExecute: (activity, activityAttempt) =>
					Effect.gen(function* (): Effect.fn.Return<
						Workflow.Result<unknown, unknown>,
						never,
						WorkflowEngine.WorkflowInstance
					> {
						const key = activityCacheKey(activity.name, activityAttempt)
						const cached = activityCache.get(key)
						if (cached !== undefined) {
							return new Workflow.Complete({ exit: cached })
						}

						// Pending interrupt replays only to rebuild compensations/finalizers;
						// once `instance.interrupted` is set, cleanup activities run normally.
						if (!instance.interrupted && hasInterruptSignal()) {
							return new Workflow.Suspended({})
						}

						const isTransactional = Context.get(activity.annotations, PgWorkflowTransactional)
						const activityInstance = WorkflowEngine.WorkflowInstance.initial(
							instance.workflow,
							instance.executionId,
						)
						activityInstance.interrupted = instance.interrupted

						let pendingStep: StepProjectionWrite | null = null
						let pendingContext: Record<string, unknown> | null = null
						let committedInCallerTx: Exit.Exit<unknown, unknown> | null = null
						const projectionService = WorkflowActivityProjection.of({
							setStep: (step) => {
								pendingStep = step
							},
							setContext: (ctx) => {
								pendingContext = ctx
							},
						})

						const commitProjectionsAndJournal = (
							db: MapleDb,
							exit: Exit.Exit<unknown, unknown>,
							nowMs: number,
						) =>
							Effect.gen(function* () {
								const stored = yield* Effect.orDie(encodeStoredExit(exit))
								yield* db.run(
									PG.insertInto(AlertFlowActivities)
										.values({
											orgId,
											runId,
											name: activity.name,
											attempt: activityAttempt,
											exitJson: stored,
											createdAt: nowMs,
										})
										.onConflictDoNothing(),
								)
								if (pendingStep !== null) {
									yield* upsertStepProjection(db, orgId, runId, pendingStep)
								}
								if (pendingContext !== null) {
									yield* db.run(
										PG.update(AlertFlowRuns)
											.set({ contextJson: pendingContext, updatedAt: nowMs })
											.where(($) => [$.id.eq(runId), $.attempt.eq(attempt)]),
									)
								}
							})

						const committerService = WorkflowActivityCommitter.of({
							commitSuccessInTx: (db, encodedSuccessValue, nowMs) =>
								Effect.gen(function* () {
									const exit = Exit.succeed(encodedSuccessValue)
									yield* commitProjectionsAndJournal(db, exit, nowMs)
									committedInCallerTx = exit
								}),
						})

						const runActivityBody = (tx?: MapleDb): Effect.Effect<Workflow.Result<unknown, unknown>> =>
							(activity.executeEncoded as Effect.Effect<unknown, unknown, unknown>).pipe(
								Workflow.intoResult,
								Effect.provideContext(capturedContext),
								Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
								Effect.provideService(WorkflowEngine.WorkflowInstance, activityInstance),
								Effect.provideService(Activity.CurrentAttempt, activityAttempt),
								Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
								Effect.provideService(CurrentWorkflowMeta, meta),
								Effect.provideService(WorkflowActivityProjection, projectionService),
								Effect.provideService(WorkflowActivityCommitter, committerService),
								tx === undefined ? (eff) => eff : Effect.provideService(CurrentWorkflowTx, tx),
							) as Effect.Effect<Workflow.Result<unknown, unknown>>

						if (isTransactional) {
							const nowMs = yield* input.now
							const txResult = yield* dbExecute((db) =>
								db.transaction(
									Effect.gen(function* () {
										yield* lockRunRow(db)
										const existing = yield* db.run(
											PG.from(AlertFlowActivities)
												.select("exitJson")
												.where(($) => [
													$.runId.eq(runId),
													$.name.eq(activity.name),
													$.attempt.eq(activityAttempt),
												])
												.limit(1),
										)
										const prior = existing[0]
										if (prior !== undefined) {
											const exit = yield* Effect.orDie(decodeStoredExit(prior.exitJson))
											return {
												_tag: "Committed" as const,
												result: new Workflow.Complete({ exit }),
											}
										}
										const result = yield* runActivityBody(db)
										if (result._tag === "Suspended") {
											return { _tag: "Suspended" as const, result }
										}
										// Do not permanently memoize defects or interrupts: let the tick retry cleanly.
										if (
											Exit.isFailure(result.exit) &&
											(Cause.hasDies(result.exit.cause) || Cause.hasInterrupts(result.exit.cause))
										) {
											return { _tag: "TransientFailure" as const, cause: result.exit.cause }
										}
										yield* commitProjectionsAndJournal(db, result.exit, nowMs)
										return { _tag: "Committed" as const, result }
									}).pipe(
										Effect.catchIf(
											(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
											() => Effect.succeed({ _tag: "LeaseLost" as const }),
										),
									),
								),
							).pipe(Effect.orDie)

							if (txResult._tag === "LeaseLost") return yield* abandonRun()
							if (txResult._tag === "TransientFailure")
								return yield* Effect.failCause(txResult.cause).pipe(Effect.orDie)
							if (txResult._tag === "Suspended") return txResult.result
							activityCache.set(key, txResult.result.exit)
							return txResult.result
						}

						// Non-transactional activity: run external I/O outside Postgres, then fence-commit result
						// (unless the activity already committed its journal row inside its own fenced tx).
						const result = yield* runActivityBody()
						if (result._tag === "Suspended") return result
						if (
							Exit.isFailure(result.exit) &&
							(Cause.hasDies(result.exit.cause) || Cause.hasInterrupts(result.exit.cause))
						) {
							return yield* Effect.failCause(result.exit.cause).pipe(Effect.orDie)
						}
						if (committedInCallerTx !== null) {
							activityCache.set(key, committedInCallerTx)
							return new Workflow.Complete({ exit: committedInCallerTx })
						}

						const nowMs = yield* input.now
						const committed = yield* dbExecute((db) =>
							db.transaction(
								Effect.gen(function* () {
									yield* lockRunRow(db)
									const existing = yield* db.run(
										PG.from(AlertFlowActivities)
											.select("exitJson")
											.where(($) => [
												$.runId.eq(runId),
												$.name.eq(activity.name),
												$.attempt.eq(activityAttempt),
											])
											.limit(1),
									)
									const prior = existing[0]
									if (prior !== undefined) {
										const exit = yield* Effect.orDie(decodeStoredExit(prior.exitJson))
										return { _tag: "Committed" as const, exit }
									}
									yield* commitProjectionsAndJournal(db, result.exit, nowMs)
									return { _tag: "Committed" as const, exit: result.exit }
								}).pipe(
									Effect.catchIf(
										(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
										() => Effect.succeed({ _tag: "LeaseLost" as const }),
									),
								),
							),
						).pipe(Effect.orDie)

						if (committed._tag === "LeaseLost") return yield* abandonRun()
						activityCache.set(key, committed.exit)
						return new Workflow.Complete({ exit: committed.exit })
					}),

				deferredResult: Effect.fnUntraced(function* (deferred) {
					const entry = deferredCache.get(deferred.name)
					if (entry === undefined) return Option.none()
					if (entry.exit !== null) return Option.some(entry.exit)
					if (entry.deliverAt !== null) {
						if (entry.deliverAt <= decideAt) {
							const ok = yield* persistDeferredClockCompletion(deferred.name, entry).pipe(
								Effect.orDie,
							)
							if (!ok) return yield* abandonRun()
							return Option.some(Exit.succeed(null) as Exit.Exit<unknown, unknown>)
						}
						notePendingWake(entry.deliverAt)
					}
					return Option.none()
				}),

				deferredDone: Effect.fnUntraced(function* ({ deferredName, exit }) {
					const existing = deferredCache.get(deferredName)
					if (existing !== undefined && existing.exit !== null) return
					const nowMs = yield* input.now
					const stored = yield* Effect.orDie(encodeStoredExit(exit))
					const ok = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* lockRunRow(db)
								const nodeId = nodeIdFromClockName(deferredName)
								yield* db.execute(
									Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
										values (${orgId}, ${runId}, ${deferredName}, ${nodeId}, ${JSON.stringify(stored)}::jsonb, null, ${msToSqlTimestamp(nowMs)}::timestamptz, ${msToSqlTimestamp(nowMs)}::timestamptz)
										on conflict (run_id, name) do update
										set exit_json = case when alert_flow_deferreds.completed_at is null then excluded.exit_json else alert_flow_deferreds.exit_json end,
											completed_at = coalesce(alert_flow_deferreds.completed_at, excluded.completed_at)`,
								)
								return true
							}).pipe(
								Effect.catchIf(
									(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
									() => Effect.succeed(false),
								),
							),
						),
					).pipe(Effect.orDie)
					if (!ok) return yield* abandonRun()
					deferredCache.set(deferredName, {
						exit,
						deliverAt: existing?.deliverAt ?? null,
						nodeId: existing?.nodeId ?? nodeIdFromClockName(deferredName),
						createdAt: existing?.createdAt ?? nowMs,
					})
				}),

				scheduleClock: Effect.fnUntraced(function* (_workflow, { clock }) {
					const name = clock.deferred.name
					const existing = deferredCache.get(name)
					if (existing !== undefined) {
						if (existing.exit === null && existing.deliverAt !== null && existing.deliverAt > decideAt) {
							notePendingWake(existing.deliverAt)
						}
						return
					}
					const deliverAt = decideAt + Math.ceil(Duration.toMillis(clock.duration))
					const nodeId = nodeIdFromClockName(clock.name)
					const ok = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* lockRunRow(db)
								yield* db.execute(
									Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
										values (${orgId}, ${runId}, ${name}, ${nodeId}, null, ${msToSqlTimestamp(deliverAt)}::timestamptz, ${msToSqlTimestamp(decideAt)}::timestamptz, null)
										on conflict (run_id, name) do nothing`,
								)
								const rows = yield* db.run(
									PG.from(AlertFlowDeferreds)
										.select("exitJson", "deliverAt", "nodeId", "createdAt", "completedAt")
										.where(($) => [$.runId.eq(runId), $.name.eq(name)])
										.limit(1),
								)
								return rows[0] ?? null
							}).pipe(
								Effect.catchIf(
									(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
									() => Effect.succeed("lease_lost" as const),
								),
							),
						),
					).pipe(Effect.orDie)
					if (ok === "lease_lost") return yield* abandonRun()
					if (ok !== null) {
						const exit =
							ok.completedAt === null || ok.exitJson === null
								? null
								: yield* Effect.orDie(decodeStoredExit(ok.exitJson))
						deferredCache.set(name, {
							exit,
							deliverAt: ok.deliverAt,
							nodeId: ok.nodeId,
							createdAt: ok.createdAt,
						})
						if (exit === null && ok.deliverAt !== null && ok.deliverAt > decideAt) {
							notePendingWake(ok.deliverAt)
						}
					}
				}),
			}

			const meta: PgWorkflowExecutionMeta = { orgId, runId, attempt, decideAt }
			const engine = WorkflowEngine.makeUnsafe(encodedEngine)

			const workflowEffect: Effect.Effect<
				Workflow.Result<Success["Type"], Error["Type"]>,
				never,
				never
			> = (
				input.execute(input.payload, runId) as Effect.Effect<
					Success["Type"],
					Error["Type"],
					unknown
				>
			).pipe(
				Effect.onExit(() => {
					if (abandoned || instance.abandoned) return Effect.void
					if (!hasInterruptSignal()) return Effect.void
					if (instance.interrupted) return Effect.void
					instance.interrupted = true
					instance.suspended = false
					return Effect.withFiber((fiber) => Effect.interruptible(Fiber.interrupt(fiber)))
				}),
				Workflow.intoResult,
				Effect.provideContext(capturedContext),
				Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
				Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
				Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
				Effect.provideService(CurrentWorkflowMeta, meta),
			) as Effect.Effect<Workflow.Result<Success["Type"], Error["Type"]>, never, never>

			// Fork workflow so a background lease renewal fiber can interrupt it if the lease is lost.
			const workflowFiber = yield* Effect.forkScoped(workflowEffect)

			const renewMs = input.leaseRenewMs === undefined ? PG_WORKFLOW_LEASE_RENEW_MS : input.leaseRenewMs
			const renewalFiber =
				renewMs === null
					? null
					: yield* Effect.gen(function* () {
							const nowMs = yield* input.now
							const renewed = yield* dbExecute((db) =>
								db.run(
									PG.update(AlertFlowRuns)
										.set({ claimedAt: nowMs })
										.where(($) => [
											$.id.eq(runId),
											$.attempt.eq(attempt),
											$.status.in_("running", "incident_open"),
										])
										.returning("id"),
								),
							).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly id: AlertFlowRunId }>))
							if (renewed.length === 0) {
								abandoned = true
								instance.abandoned = true
								instance.suspended = false
								yield* Fiber.interrupt(workflowFiber)
							}
						}).pipe(
							Effect.repeat(Schedule.spaced(Duration.millis(renewMs))),
							Effect.delay(Duration.millis(renewMs)),
							Effect.forkScoped,
						)

			const fiberExit = yield* Fiber.await(workflowFiber)
			if (renewalFiber !== null) yield* Fiber.interrupt(renewalFiber)

			if (abandoned || instance.abandoned) {
				return { outcome: "abandoned" as const }
			}

			if (Exit.isFailure(fiberExit)) {
				// External interrupt (e.g. lane deadline) or unexpected defect: propagate up.
				return yield* Effect.failCause(fiberExit.cause)
			}

			const workflowResult = fiberExit.value
			const finishNow = yield* input.now

			// Pending waiting tokens for `AlertFlowRunDocument.waiting` read-model compatibility.
			const waitingTokens = Arr.flatMap([...deferredCache.values()], (entry) =>
				entry.exit === null && entry.deliverAt !== null && entry.nodeId !== null
					? [
							{
								nodeId: entry.nodeId,
								enteredAtMs: entry.createdAt,
								wakeAtMs: entry.deliverAt,
							},
						]
					: [],
			)

			if (workflowResult._tag === "Suspended") {
				const suspended = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockRunRow(db)
							const suspendState = yield* input.onSuspend(
								db,
								run,
								earliestPendingWakeMs,
								decideAt,
							)
							const rows = yield* db.run(
								PG.update(AlertFlowRuns)
									.set({
										status: suspendState.status,
										nextWakeAt: suspendState.nextWakeAt,
										claimedAt: null,
										failures: 0,
										tokensJson: { tokens: waitingTokens, visited: [] },
										updatedAt: finishNow,
									})
									.where(($) => [
										$.id.eq(runId),
										$.attempt.eq(attempt),
										$.status.in_("running", "incident_open"),
									])
									.returning("id"),
							)
							return {
								written: rows.length > 0,
								status: suspendState.status,
								nextWakeAt: suspendState.nextWakeAt,
							}
						}).pipe(
							Effect.catchIf(
								(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
								() =>
									Effect.succeed({
										written: false,
										status: "running" as const,
										nextWakeAt: decideAt,
									}),
							),
						),
					),
				)
				if (!suspended.written) return { outcome: "abandoned" as const }
				return {
					outcome: "suspended" as const,
					written: true,
					status: suspended.status,
					nextWakeAt: suspended.nextWakeAt,
				}
			}

			// Workflow.Complete
			if (Exit.isSuccess(workflowResult.exit)) {
				const value = workflowResult.exit.value
				const terminalStatus: AlertFlowRunStatus = input.statusForSuccess(value)
				const written = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const rows = yield* db.run(
								PG.update(AlertFlowRuns)
									.set({
										status: terminalStatus,
										endedAt: finishNow,
										nextWakeAt: null,
										claimedAt: null,
										failures: 0,
										tokensJson: { tokens: [], visited: [] },
										updatedAt: finishNow,
									})
									.where(($) => [
										$.id.eq(runId),
										$.attempt.eq(attempt),
										$.status.in_("running", "incident_open"),
									])
									.returning("id"),
							)
							return rows.length > 0
						}),
					),
				)
				return { outcome: "completed" as const, written, value }
			}

			// Workflow.Complete with Failure exit
			if (instance.interrupted) {
				const signal = deferredCache.get(INTERRUPT_SIGNAL_NAME)
				let reason = "cancelled"
				if (signal?.exit !== null && signal?.exit !== undefined) {
					const storedSignal = yield* Effect.orDie(encodeStoredExit(signal.exit))
					const decodedSignal = yield* decodeInterruptExit(storedSignal).pipe(
						Effect.orElseSucceed(() => Exit.succeed({ reason: "cancelled", resolveIncident: true })),
					)
					if (Exit.isSuccess(decodedSignal)) reason = decodedSignal.value.reason
				}
				const written = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const rows = yield* db.run(
								PG.update(AlertFlowRuns)
									.set({
										status: "cancelled",
										endedAt: finishNow,
										nextWakeAt: null,
										claimedAt: null,
										failures: 0,
										tokensJson: { tokens: [], visited: [] },
										updatedAt: finishNow,
									})
									.where(($) => [
										$.id.eq(runId),
										$.attempt.eq(attempt),
										$.status.in_("running", "incident_open"),
									])
									.returning("id"),
							)
							return rows.length > 0
						}),
					),
				)
				return { outcome: "cancelled" as const, written, reason }
			}

			// Real failure / defect from workflow body: re-fail so runner increments `failures` and retries.
			return yield* Effect.failCause(workflowResult.exit.cause)
		}),
	)
