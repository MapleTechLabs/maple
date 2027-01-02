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
	Number as Num,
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
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"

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

/** JSON-serializable activity payload persisted by a caller-owned transaction. */
export type WorkflowActivityEncodedValue = Record<string, unknown> | string | number | boolean | null

/**
 * Allows an activity that manages its own fenced transaction (like `AlertsService.flowAct`,
 * which runs read-only prep before taking `FOR UPDATE` on `alert_flow_runs`) to persist its
 * `alert_flow_activities` journal row inside that exact same transaction — true single-tx
 * atomicity with zero nested connections.
 */
export class WorkflowActivityCommitter extends Context.Service<
	WorkflowActivityCommitter,
	{
		/**
		 * Writes the activity journal row (and attached projections) inside the caller's Postgres
		 * transaction. Must be paired with `confirmCommitted()` only AFTER that transaction commits,
		 * so a rolled-back or retried transaction can never fool the engine into replaying uncommitted state.
		 */
		readonly commitSuccessInTx: (
			db: MapleDb,
			encodedSuccessValue: WorkflowActivityEncodedValue,
			nowMs: number,
		) => Effect.Effect<void, MapleDbError>
		/** Marks the last `commitSuccessInTx` call as durably committed after the caller's tx finishes. */
		readonly confirmCommitted: () => void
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

export class CurrentWorkflowMeta extends Context.Service<CurrentWorkflowMeta, PgWorkflowExecutionMeta>()(
	"@maple/backend/alerts/CurrentWorkflowMeta",
) {}

const StoredExitSchema = Schema.toCodecJson(Schema.Exit(Schema.Unknown, Schema.Unknown, Schema.Defect()))
const UnknownJsonStringSchema = Schema.fromJsonString(Schema.Unknown)
const StringArrayJsonSchema = Schema.fromJsonString(Schema.Array(Schema.String))
const normalizeForJson = (exit: Exit.Exit<unknown, unknown>): Exit.Exit<unknown, unknown> =>
	Exit.map(exit, (value) => (value === undefined ? null : value))

/**
 * Central `orDie` helper for the `WorkflowEngine.Encoded` boundary, whose method contracts require
 * `E = never` and where DB/codec failures must surface as defects so `PgWorkflowEngine` does not
 * memoize them and `AlertFlowRunner` retries cleanly.
 */
const dieOnEngineFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> =>
	// oxlint-disable-next-line maple/no-effect-or-die -- WorkflowEngine.Encoded requires E = never; transient DB/codec failures must surface as defects so they are never memoized and AlertFlowRunner retries
	Effect.orDie(effect)

const encodeStoredExit = (exit: Exit.Exit<unknown, unknown>) =>
	dieOnEngineFailure(Schema.encodeEffect(StoredExitSchema)(normalizeForJson(exit)))
const encodeStoredExitJsonString = (exit: Exit.Exit<unknown, unknown>) =>
	encodeStoredExit(exit).pipe(
		Effect.flatMap((stored) => dieOnEngineFailure(Schema.encodeEffect(UnknownJsonStringSchema)(stored))),
	)
const decodeStoredExit = (raw: unknown) =>
	dieOnEngineFailure(Schema.decodeUnknownEffect(StoredExitSchema)(raw))

const InterruptExitSchema = Schema.toCodecJson(
	Schema.Exit(InterruptSignalPayload, Schema.Never, Schema.Defect()),
)
const encodeInterruptExit = (exit: Exit.Exit<InterruptSignalPayload>) =>
	dieOnEngineFailure(Schema.encodeEffect(InterruptExitSchema)(exit))
const encodeInterruptExitJsonString = (exit: Exit.Exit<InterruptSignalPayload>) =>
	encodeInterruptExit(exit).pipe(
		Effect.flatMap((stored) => dieOnEngineFailure(Schema.encodeEffect(UnknownJsonStringSchema)(stored))),
	)
const decodeInterruptExit = Schema.decodeUnknownEffect(InterruptExitSchema)

/** Extracts the stored interrupt reason from an `alert_flow_deferreds.exit_json` value, or returns `fallback`. */
export const decodeInterruptSignalReason = (rawExitJson: unknown, fallback: string): string => {
	const decoded = Schema.decodeUnknownOption(InterruptExitSchema)(rawExitJson)
	if (Option.isSome(decoded) && Exit.isSuccess(decoded.value)) {
		return decoded.value.value.reason
	}
	return fallback
}

class UnsupportedNestedWorkflowError extends Schema.TaggedError<UnsupportedNestedWorkflowError>()(
	"@maple/backend/alerts/UnsupportedNestedWorkflowError",
	{ message: Schema.String },
) {}

const activityCacheKey = (name: string, attempt: number) => `${name}\u0000${attempt}`

/**
 * Extracts a node id from a clock name formatted as `<kind>:<nodeId>`, `<kind>:<nodeId>:<suffix>`,
 * or `lifecycle:<eventId>:<kind>:<nodeId>` (e.g. `wait:confirm`, `correlate:join`,
 * `investigate:inv`, `unacked:esc`, `lifecycle:res:wait:confirm`).
 */
export const nodeIdFromClockName = (clockName: string): string | null => {
	const stripped = Str.startsWith("DurableClock/")(clockName)
		? Str.slice("DurableClock/".length)(clockName)
		: clockName
	const parts = Str.split(stripped, ":")
	const offset = parts[0] === "lifecycle" ? 2 : 0
	const kind = parts[offset]
	const nodeId = parts[Num.increment(offset)]
	if (
		nodeId !== undefined &&
		nodeId.length > 0 &&
		(kind === "wait" || kind === "correlate" || kind === "investigate" || kind === "unacked")
	)
		return nodeId
	return null
}

const upsertStepProjection = (db: MapleDb, orgId: OrgId, runId: AlertFlowRunId, step: StepProjectionWrite) =>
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

type TransactionalRollbackOutcome =
	| { readonly _tag: "Suspended"; readonly result: Workflow.Result<unknown, unknown> }
	| { readonly _tag: "TransientFailure"; readonly cause: Cause.Cause<unknown> }

class WorkflowTxRollbackError {
	readonly _tag = "WorkflowTxRollbackError"
	constructor(readonly outcome: TransactionalRollbackOutcome) {}
}

type PureCodecSchema = Schema.Top & {
	readonly EncodingServices: never
	readonly DecodingServices: never
}

const encodeDeferredExitJsonString = <Success extends PureCodecSchema, Error extends PureCodecSchema>(
	deferred: DurableDeferred.DurableDeferred<Success, Error>,
	exit: Exit.Exit<Success["Type"], Error["Type"]>,
): Effect.Effect<string> => {
	const exitSchema = Schema.toCodecJson(
		Schema.Exit(deferred.successSchema, deferred.errorSchema, Schema.Defect()),
	)
	return dieOnEngineFailure(Schema.encodeEffect(exitSchema)(exit)).pipe(
		Effect.flatMap((stored) => dieOnEngineFailure(Schema.encodeEffect(UnknownJsonStringSchema)(stored))),
	)
}

/**
 * Serializes active-slot handoff between `openSignalEpisode` and terminal run completion for one
 * `(flowId, groupKey)` so a new breach episode can never be missed while an older run completes.
 */
export const lockFlowGroupSlot = (db: MapleDb, flowId: AlertFlowId, groupKey: string) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${flowId}), hashtext(${groupKey}))`)

/**
 * Persists a deferred completion (first completion wins) and wakes the run so the next tick
 * processes it promptly. Safe to call from any producer (rule tick, API, investigation submit).
 */
export const completeFlowDeferred = <Success extends PureCodecSchema, Error extends PureCodecSchema>(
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
		const storedJson = yield* encodeDeferredExitJsonString(options.deferred, options.exit)
		const nodeId = nodeIdFromClockName(options.deferred.name)
		const nowTs = msToSqlTimestamp(options.nowMs)
		yield* db.execute(
			Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
				values (${options.orgId}, ${options.runId}, ${options.deferred.name}, ${nodeId}, ${storedJson}::jsonb, null, ${nowTs}::timestamptz, ${nowTs}::timestamptz)
				on conflict (run_id, name) do update
				set exit_json = case when alert_flow_deferreds.completed_at is null then excluded.exit_json else alert_flow_deferreds.exit_json end,
					completed_at = coalesce(alert_flow_deferreds.completed_at, excluded.completed_at)`,
		)
		yield* db.execute(
			Orm.sql`update alert_flow_runs
				set next_wake_at = least(coalesce(next_wake_at, ${nowTs}::timestamptz), ${nowTs}::timestamptz),
					updated_at = ${nowTs}::timestamptz
				where org_id = ${options.orgId}
				  and id = ${options.runId}
				  and status in ('running', 'incident_open')`,
		)
	})

/**
 * Completes a deferred in bulk for every active run in `runIds` using two set-based SQL
 * statements (no per-run round trips).
 */
export const completeDeferredForActiveRuns = <Success extends PureCodecSchema, Error extends PureCodecSchema>(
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
		: Effect.gen(function* () {
				const storedJson = yield* encodeDeferredExitJsonString(options.deferred, options.exit)
				const nodeId = nodeIdFromClockName(options.deferred.name)
				const nowTs = msToSqlTimestamp(options.nowMs)
				const runIdsJson = yield* dieOnEngineFailure(
					Schema.encodeEffect(StringArrayJsonSchema)(options.runIds),
				)
				yield* db.execute(
					Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
						select ${options.orgId}, target.run_id, ${options.deferred.name}, ${nodeId}, ${storedJson}::jsonb, null, ${nowTs}::timestamptz, ${nowTs}::timestamptz
						from jsonb_array_elements_text(${runIdsJson}::jsonb) as target(run_id)
						on conflict (run_id, name) do update
						set exit_json = case when alert_flow_deferreds.completed_at is null then excluded.exit_json else alert_flow_deferreds.exit_json end,
							completed_at = coalesce(alert_flow_deferreds.completed_at, excluded.completed_at)`,
				)
				yield* db.execute(
					Orm.sql`update alert_flow_runs
						set next_wake_at = least(coalesce(next_wake_at, ${nowTs}::timestamptz), ${nowTs}::timestamptz),
							updated_at = ${nowTs}::timestamptz
						where org_id = ${options.orgId}
						  and id in (select jsonb_array_elements_text(${runIdsJson}::jsonb))
						  and status in ('running', 'incident_open')`,
				)
			})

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
		const stored = yield* encodeInterruptExit(
			Exit.succeed({ reason: options.reason, resolveIncident: options.resolveIncident }),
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
 * Records `Workflow/InterruptSignal` on every active run of `flowId` in a single set-based SQL
 * insert, then bumps `attempt` to fence any tick currently holding them and wakes them for the
 * runner's durable finalizer to resolve open incidents and mark them cancelled.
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
): Effect.Effect<ReadonlyArray<AlertFlowRunId>, MapleDbError> =>
	Effect.gen(function* () {
		const storedJson = yield* encodeInterruptExitJsonString(
			Exit.succeed({ reason: options.reason, resolveIncident: options.resolveIncident }),
		)
		const nowTs = msToSqlTimestamp(options.nowMs)
		yield* db.execute(
			Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
				select org_id, id, ${INTERRUPT_SIGNAL_NAME}, null, ${storedJson}::jsonb, null, ${nowTs}::timestamptz, ${nowTs}::timestamptz
				from alert_flow_runs
				where org_id = ${options.orgId}
				  and flow_id = ${options.flowId}
				  and status in ('running', 'incident_open')
				on conflict (run_id, name) do nothing`,
		)
		yield* db.execute(
			Orm.sql`update alert_flow_runs
				set attempt = attempt + 1, claimed_at = null,
					next_wake_at = ${nowTs}::timestamptz,
					updated_at = ${nowTs}::timestamptz
				where org_id = ${options.orgId}
				  and flow_id = ${options.flowId}
				  and status in ('running', 'incident_open')`,
		)
		const rows = yield* db.run(
			PG.from(AlertFlowRuns)
				.select("id")
				.where(($) => [
					$.orgId.eq(options.orgId),
					$.flowId.eq(options.flowId),
					$.status.in_("running", "incident_open"),
				]),
		)
		return Arr.map(rows, (row) => row.id)
	})

const RawInterruptSignalDeferred = DurableDeferred.make(INTERRUPT_SIGNAL_NAME, {
	success: Schema.Unknown,
})

/**
 * Reads an explicit durable `Workflow/InterruptSignal` from the `WorkflowEngine`.
 * Returns `Option.none()` when no durable interrupt signal exists (e.g. a lane-deadline timeout
 * or worker shutdown), so finalizers can distinguish explicit cancellation from infra interrupts.
 */
export const readDurableInterruptSignal = (
	fallbackReason: string,
): Effect.Effect<
	Option.Option<InterruptSignalPayload>,
	never,
	WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
> =>
	Effect.gen(function* () {
		const engine = yield* WorkflowEngine.WorkflowEngine
		const instance = yield* WorkflowEngine.WorkflowInstance
		const found = yield* engine.deferredResult(RawInterruptSignalDeferred)
		if (Option.isSome(found)) {
			if (Exit.isSuccess(found.value)) {
				const decoded = Schema.decodeUnknownOption(InterruptSignalPayload)(found.value.value)
				if (Option.isSome(decoded)) return decoded
			}
			return Option.some({ reason: fallbackReason, resolveIncident: true })
		}
		// `WorkflowEngine.layerMemory.interrupt` sets `instance.interrupted = true` directly,
		// whereas external infrastructure interrupts (e.g. lane-deadline timeouts) leave it `false`.
		if (instance.interrupted) {
			return Option.some({ reason: fallbackReason, resolveIncident: true })
		}
		return Option.none()
	})

/** Reads the persisted `InterruptSignalPayload` from a `WorkflowEngine` inside a finalizer. */
export const readInterruptReason = (
	fallback: string,
): Effect.Effect<
	InterruptSignalPayload,
	never,
	WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance
> =>
	readDurableInterruptSignal(fallback).pipe(
		Effect.map(Option.getOrElse(() => ({ reason: fallback, resolveIncident: true }))),
	)

export type PgWorkflowRunOutcome<Success> =
	| { readonly outcome: "abandoned" }
	| {
			readonly outcome: "suspended"
			readonly written: boolean
			readonly acted: boolean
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
	/** Runs inside the transaction that ends the run, completed or cancelled, after its row is terminal. */
	readonly onEnded?: (
		db: MapleDb,
		run: AlertFlowRunRow,
		finishNow: number,
	) => Effect.Effect<void, MapleDbError>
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
			yield* Effect.forEach(
				activityRows,
				(row) =>
					decodeStoredExit(row.exitJson).pipe(
						Effect.tap((decoded) =>
							Effect.sync(() => {
								activityCache.set(activityCacheKey(row.name, row.attempt), decoded)
							}),
						),
					),
				{ discard: true },
			)

			const deferredCache = new Map<string, DeferredEntry>()
			yield* Effect.forEach(
				deferredRows,
				(row) =>
					Effect.gen(function* () {
						const decoded =
							row.completedAt === null || row.exitJson === null
								? null
								: yield* decodeStoredExit(row.exitJson)
						deferredCache.set(row.name, {
							exit: decoded,
							deliverAt: row.deliverAt,
							nodeId: row.nodeId,
							createdAt: row.createdAt,
						})
					}),
				{ discard: true },
			)

			let abandoned = false
			let earliestPendingWakeMs: number | null = null
			const notePendingWake = (ms: number) => {
				earliestPendingWakeMs =
					earliestPendingWakeMs === null ? ms : Num.ReducerMin.combine(earliestPendingWakeMs, ms)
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
					const stored = yield* encodeStoredExit(Exit.succeed(null))
					const outcome = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								yield* lockRunRow(db)
								const updated = yield* db.run(
									PG.update(AlertFlowDeferreds)
										.set({ exitJson: stored, completedAt: decideAt })
										.where(($) => [
											$.runId.eq(runId),
											$.name.eq(name),
											$.completedAt.isNull(),
										])
										.returning("name"),
								)
								if (updated.length > 0) {
									return { _tag: "ClockWon" as const }
								}
								// A producer completed the deferred after our prefetch: preserve its stored exit.
								const existing = yield* db.run(
									PG.from(AlertFlowDeferreds)
										.select("exitJson", "completedAt")
										.where(($) => [$.runId.eq(runId), $.name.eq(name)])
										.limit(1),
								)
								const row = existing[0]
								return {
									_tag: "AlreadyCompleted" as const,
									exitJson:
										row !== undefined && row.completedAt !== null ? row.exitJson : null,
								}
							}).pipe(
								Effect.catchIf(
									(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
									() => Effect.succeed({ _tag: "LeaseLost" as const }),
								),
							),
						),
					)
					if (outcome._tag === "LeaseLost") {
						abandoned = true
						return null
					}
					const winnerExit: Exit.Exit<unknown, unknown> =
						outcome._tag === "AlreadyCompleted" && outcome.exitJson !== null
							? yield* decodeStoredExit(outcome.exitJson)
							: Exit.succeed(null)
					entry.exit = winnerExit
					return winnerExit
				})

			const capturedContext =
				yield* Effect.context<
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

			const rethrowNonTypedCause = (cause: Cause.Cause<unknown>): Effect.Effect<never> => {
				const nonFail = Arr.filter(
					cause.reasons,
					(reason): reason is Cause.Die | Cause.Interrupt => !Cause.isFailReason(reason),
				)
				return Effect.failCause(Cause.fromReasons(nonFail))
			}

			const persistAndCacheInterrupt = (bumpAttempt: boolean) =>
				Effect.gen(function* () {
					const storedRow = yield* dieOnEngineFailure(
						dbExecute((db) =>
							Effect.gen(function* () {
								yield* interruptFlowRun(db, {
									orgId,
									runId,
									reason: "interrupted",
									resolveIncident: true,
									nowMs: decideAt,
									bumpAttempt,
								})
								const rows = yield* db.run(
									PG.from(AlertFlowDeferreds)
										.select("exitJson", "deliverAt", "nodeId", "createdAt", "completedAt")
										.where(($) => [$.runId.eq(runId), $.name.eq(INTERRUPT_SIGNAL_NAME)])
										.limit(1),
								)
								return rows[0] ?? null
							}),
						),
					)
					const existingSignal = deferredCache.get(INTERRUPT_SIGNAL_NAME)
					if (
						(existingSignal === undefined || existingSignal.exit === null) &&
						storedRow !== null &&
						storedRow.completedAt !== null &&
						storedRow.exitJson !== null
					) {
						const decoded = yield* decodeStoredExit(storedRow.exitJson)
						deferredCache.set(INTERRUPT_SIGNAL_NAME, {
							exit: decoded,
							deliverAt: storedRow.deliverAt,
							nodeId: storedRow.nodeId,
							createdAt: storedRow.createdAt,
						})
					}
				})

			const encodedEngine: WorkflowEngine.Encoded = {
				register: () => Effect.void,
				execute: () =>
					// oxlint-disable-next-line maple/no-effect-die -- nested Workflow.execute is unsupported by PgWorkflowEngine invariant
					Effect.die(
						new UnsupportedNestedWorkflowError({
							message: "Nested Workflow.execute is not supported by PgWorkflowEngine",
						}),
					),
				poll: () => Effect.succeedNone,
				interrupt: () => persistAndCacheInterrupt(false),
				interruptUnsafe: () => persistAndCacheInterrupt(true),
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
						let pendingCallerTxCommit: Exit.Exit<unknown, unknown> | null = null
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
								const stored = yield* encodeStoredExit(exit)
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
									committedInCallerTx = null
									pendingCallerTxCommit = null
									yield* commitProjectionsAndJournal(db, exit, nowMs)
									pendingCallerTxCommit = exit
								}),
							confirmCommitted: () => {
								if (pendingCallerTxCommit !== null) {
									committedInCallerTx = pendingCallerTxCommit
								}
							},
						})

						const runActivityBody = (
							tx?: MapleDb,
						): Effect.Effect<Workflow.Result<unknown, unknown>> => {
							// oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- WorkflowEngine.Encoded receives type-erased Activity.Any whose executeEncoded carries any error/requirements
							const provided = Workflow.intoResult(activity.executeEncoded).pipe(
								Effect.provideContext(capturedContext),
								Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
								Effect.provideService(WorkflowEngine.WorkflowInstance, activityInstance),
								Effect.provideService(Activity.CurrentAttempt, activityAttempt),
								Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
								Effect.provideService(CurrentWorkflowMeta, meta),
								Effect.provideService(WorkflowActivityProjection, projectionService),
								Effect.provideService(WorkflowActivityCommitter, committerService),
								tx === undefined
									? (eff) => eff
									: Effect.provideService(CurrentWorkflowTx, tx),
							)
							return provided as Effect.Effect<Workflow.Result<unknown, unknown>>
						}

						if (isTransactional) {
							const nowMs = yield* input.now
							const txResult = yield* dieOnEngineFailure(
								dbExecute((db) =>
									db
										.transaction(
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
													const exit = yield* decodeStoredExit(prior.exitJson)
													return {
														_tag: "Committed" as const,
														result: new Workflow.Complete({ exit }),
													}
												}
												const result = yield* runActivityBody(db)
												// Fail inside `db.transaction` on Suspended, defect, or interrupt so Postgres
												// rolls back any partial `CurrentWorkflowTx` domain writes without journaling.
												if (result._tag === "Suspended") {
													return yield* Effect.fail(
														new WorkflowTxRollbackError({
															_tag: "Suspended",
															result,
														}),
													)
												}
												if (
													Exit.isFailure(result.exit) &&
													(Cause.hasDies(result.exit.cause) ||
														Cause.hasInterrupts(result.exit.cause))
												) {
													return yield* Effect.fail(
														new WorkflowTxRollbackError({
															_tag: "TransientFailure",
															cause: result.exit.cause,
														}),
													)
												}
												yield* commitProjectionsAndJournal(db, result.exit, nowMs)
												return { _tag: "Committed" as const, result }
											}),
										)
										.pipe(
											Effect.catchIf(
												(e): e is WorkflowLeaseLostError =>
													e instanceof WorkflowLeaseLostError,
												() => Effect.succeed({ _tag: "LeaseLost" as const }),
											),
											Effect.catchIf(
												(e): e is WorkflowTxRollbackError =>
													e instanceof WorkflowTxRollbackError,
												(e) => Effect.succeed(e.outcome),
											),
										),
								),
							)

							if (txResult._tag === "LeaseLost") return yield* abandonRun()
							if (txResult._tag === "TransientFailure")
								return yield* rethrowNonTypedCause(txResult.cause)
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
							return yield* rethrowNonTypedCause(result.exit.cause)
						}
						if (committedInCallerTx !== null) {
							activityCache.set(key, committedInCallerTx)
							return new Workflow.Complete({ exit: committedInCallerTx })
						}

						const nowMs = yield* input.now
						const committed = yield* dieOnEngineFailure(
							dbExecute((db) =>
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
											const exit = yield* decodeStoredExit(prior.exitJson)
											return { _tag: "Committed" as const, exit }
										}
										yield* commitProjectionsAndJournal(db, result.exit, nowMs)
										return { _tag: "Committed" as const, exit: result.exit }
									}).pipe(
										Effect.catchIf(
											(e): e is WorkflowLeaseLostError =>
												e instanceof WorkflowLeaseLostError,
											() => Effect.succeed({ _tag: "LeaseLost" as const }),
										),
									),
								),
							),
						)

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
							const winnerExit = yield* dieOnEngineFailure(
								persistDeferredClockCompletion(deferred.name, entry),
							)
							if (winnerExit === null) return yield* abandonRun()
							return Option.some(winnerExit)
						}
						notePendingWake(entry.deliverAt)
					}
					return Option.none()
				}),

				deferredDone: Effect.fnUntraced(function* ({ deferredName, exit }) {
					const existing = deferredCache.get(deferredName)
					if (existing !== undefined && existing.exit !== null) return
					const nowMs = yield* input.now
					const storedJson = yield* encodeStoredExitJsonString(exit)
					const nowTs = msToSqlTimestamp(nowMs)
					const persisted = yield* dieOnEngineFailure(
						dbExecute((db) =>
							db.transaction(
								Effect.gen(function* () {
									yield* lockRunRow(db)
									const nodeId = nodeIdFromClockName(deferredName)
									yield* db.execute(
										Orm.sql`insert into alert_flow_deferreds (org_id, run_id, name, node_id, exit_json, deliver_at, created_at, completed_at)
											values (${orgId}, ${runId}, ${deferredName}, ${nodeId}, ${storedJson}::jsonb, null, ${nowTs}::timestamptz, ${nowTs}::timestamptz)
											on conflict (run_id, name) do update
											set exit_json = case when alert_flow_deferreds.completed_at is null then excluded.exit_json else alert_flow_deferreds.exit_json end,
												completed_at = coalesce(alert_flow_deferreds.completed_at, excluded.completed_at)`,
									)
									const rows = yield* db.run(
										PG.from(AlertFlowDeferreds)
											.select(
												"exitJson",
												"deliverAt",
												"nodeId",
												"createdAt",
												"completedAt",
											)
											.where(($) => [$.runId.eq(runId), $.name.eq(deferredName)])
											.limit(1),
									)
									return rows[0] ?? null
								}).pipe(
									Effect.catchIf(
										(e): e is WorkflowLeaseLostError =>
											e instanceof WorkflowLeaseLostError,
										() => Effect.succeed("lease_lost" as const),
									),
								),
							),
						),
					)
					if (persisted === "lease_lost") return yield* abandonRun()
					const winnerExit =
						persisted !== null && persisted.completedAt !== null && persisted.exitJson !== null
							? yield* decodeStoredExit(persisted.exitJson)
							: exit
					deferredCache.set(deferredName, {
						exit: winnerExit,
						deliverAt: persisted?.deliverAt ?? existing?.deliverAt ?? null,
						nodeId: persisted?.nodeId ?? existing?.nodeId ?? nodeIdFromClockName(deferredName),
						createdAt: persisted?.createdAt ?? existing?.createdAt ?? nowMs,
					})
				}),

				scheduleClock: Effect.fnUntraced(function* (_workflow, { clock }) {
					const name = clock.deferred.name
					const existing = deferredCache.get(name)
					if (existing !== undefined) {
						if (
							existing.exit === null &&
							existing.deliverAt !== null &&
							existing.deliverAt > decideAt
						) {
							notePendingWake(existing.deliverAt)
						}
						return
					}
					const deliverAt = Num.sum(decideAt, Math.ceil(Duration.toMillis(clock.duration)))
					const nodeId = nodeIdFromClockName(clock.name)
					const ok = yield* dieOnEngineFailure(
						dbExecute((db) =>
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
											.select(
												"exitJson",
												"deliverAt",
												"nodeId",
												"createdAt",
												"completedAt",
											)
											.where(($) => [$.runId.eq(runId), $.name.eq(name)])
											.limit(1),
									)
									return rows[0] ?? null
								}).pipe(
									Effect.catchIf(
										(e): e is WorkflowLeaseLostError =>
											e instanceof WorkflowLeaseLostError,
										() => Effect.succeed("lease_lost" as const),
									),
								),
							),
						),
					)
					if (ok === "lease_lost") return yield* abandonRun()
					if (ok !== null) {
						const exit =
							ok.completedAt === null || ok.exitJson === null
								? null
								: yield* decodeStoredExit(ok.exitJson)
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

			const workflowResultEffect = input.execute(input.payload, runId).pipe(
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
			)
			// oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- R excludes Workflow.Execution/CurrentWorkflowTx/WorkflowActivity* which are only consumed inside activityExecute or provided above
			const workflowEffect = workflowResultEffect as Effect.Effect<
				Workflow.Result<Success["Type"], Error["Type"]>
			>

			// Fork workflow so a background lease renewal fiber can interrupt it if the lease is lost.
			const workflowFiber = yield* Effect.forkScoped(workflowEffect)

			const renewMs = input.leaseRenewMs === undefined ? PG_WORKFLOW_LEASE_RENEW_MS : input.leaseRenewMs
			const renewalFiber =
				renewMs === null
					? null
					: yield* Effect.gen(function* () {
							const nowMs = yield* input.now
							const renewedExit = yield* Effect.exit(
								dbExecute((db) =>
									db.run(
										PG.update(AlertFlowRuns)
											.set({ claimedAt: nowMs })
											.where(($) => [
												$.id.eq(runId),
												$.attempt.eq(attempt),
												$.status.in_("running", "incident_open"),
												$.claimedAt.gte(Num.subtract(nowMs, PG_WORKFLOW_LEASE_MS)),
											])
											.returning("id"),
									),
								),
							)
							// Keep looping on transient DB errors; only abandon when the update succeeds
							// with zero rows (meaning `attempt` or `status` actually moved).
							if (Exit.isFailure(renewedExit)) {
								yield* Effect.logWarning(
									"Alert flow run lease renewal failed; keeping run alive until next heartbeat",
								).pipe(Effect.annotateLogs({ runId, attempt }))
								return
							}
							if (renewedExit.value.length === 0) {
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
							// Detect any deferred completed by a producer after our prefetch and before
							// taking the run lock so we do not overwrite a prompt wake with a later clock.
							const completedInDb = yield* db.run(
								PG.from(AlertFlowDeferreds)
									.select("name")
									.where(($) => [$.runId.eq(runId), $.completedAt.isNotNull()]),
							)
							const hasUnseenCompletion = Arr.some(
								completedInDb,
								(row) => deferredCache.get(row.name)?.exit == null,
							)
							const effectiveNextWakeAt = hasUnseenCompletion
								? finishNow
								: suspendState.nextWakeAt
							const rows = yield* db.run(
								PG.update(AlertFlowRuns)
									.set({
										status: suspendState.status,
										nextWakeAt: effectiveNextWakeAt,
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
									.returning("id", "acted"),
							)
							const updatedRow = rows[0]
							return {
								written: updatedRow !== undefined,
								acted: updatedRow?.acted ?? false,
								status: suspendState.status,
								nextWakeAt: effectiveNextWakeAt,
							}
						}).pipe(
							Effect.catchIf(
								(e): e is WorkflowLeaseLostError => e instanceof WorkflowLeaseLostError,
								() =>
									Effect.succeed({
										written: false,
										acted: false,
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
					acted: suspended.acted,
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
							yield* lockFlowGroupSlot(db, run.flowId, run.groupKey)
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
							if (rows.length > 0 && input.onEnded !== undefined) {
								yield* input.onEnded(db, run, finishNow)
							}
							return rows.length > 0
						}),
					),
				)
				return { outcome: "completed" as const, written, value }
			}

			// Workflow.Complete with Failure exit: only mark the run terminally cancelled when
			// cancellation completed cleanly (interrupt-only). If a cleanup finalizer failed or died,
			// propagate its cause so the runner retries cleanup instead of orphaning the incident.
			if (instance.interrupted && Cause.hasInterruptsOnly(workflowResult.exit.cause)) {
				const signal = deferredCache.get(INTERRUPT_SIGNAL_NAME)
				let reason = "cancelled"
				if (signal?.exit !== null && signal?.exit !== undefined) {
					const storedSignal = yield* encodeStoredExit(signal.exit)
					const decodedSignal = yield* decodeInterruptExit(storedSignal).pipe(
						Effect.orElseSucceed(() =>
							Exit.succeed({ reason: "cancelled", resolveIncident: true }),
						),
					)
					if (Exit.isSuccess(decodedSignal)) reason = decodedSignal.value.reason
				}
				const written = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockFlowGroupSlot(db, run.flowId, run.groupKey)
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
							if (rows.length > 0 && input.onEnded !== undefined) {
								yield* input.onEnded(db, run, finishNow)
							}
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
