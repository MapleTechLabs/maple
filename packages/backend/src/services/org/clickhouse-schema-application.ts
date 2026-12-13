import { randomUUID } from "node:crypto"
import type * as Policy from "@maple/domain/policy"
import {
	OrgClickHouseApplySchemaStarted,
	OrgClickHouseApplySchemaStatus,
	OrgClickHouseSettingsPersistenceError,
	type OrgClickHouseSettingsForbiddenError,
	type OrgClickHouseSettingsValidationError,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import { OrgClickHouseSchemaApplyRuns } from "@maple/db/tables"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Duration, Effect, Number as Num, Option, Schema } from "effect"
import type { SchemaApplyWorkflow } from "@maple/backend/platform/bindings"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import type { makeDbExecute } from "@maple/backend/platform/db-execute"

const SkippedEntries = Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String }))
const decodeSkippedEntriesOption = Schema.decodeUnknownOption(SkippedEntries)

/**
 * The run row's `skipped` jsonb, written by the schema-apply workflow as
 * `{ id, reason }` entries (non-gating migrations and optional features it
 * could not apply). Exposed on the status response: a "succeeded" run that
 * silently skipped a failed view recreation left the cluster without that
 * writer, and nothing else tells the operator to re-apply. Lenient — an
 * unrecognised shape (old rows, nulls) reads as no skips.
 */
export const decodeSkippedEntries = (
	value: unknown,
): ReadonlyArray<{ readonly id: string; readonly reason: string }> =>
	Option.getOrElse(decodeSkippedEntriesOption(value), () => [])

/**
 * A queued/running apply-run row whose `updatedAt` is older than this is
 * treated as abandoned and may be reclaimed by a new applySchema call. The
 * workflow touches the row on every durable step, so half an hour of silence
 * means the instance died somewhere its catch could not reach.
 */
const STALE_APPLY_RUN_MS = Duration.toMillis(Duration.minutes(30))

// The migration runner + backfill chunking now live in the background
// schema-apply Workflow (apps/api/src/workflows/ClickHouseSchemaApplyWorkflow.run.ts),
// which `applySchema` kicks off. The `_maple_schema_migrations` bookkeeping
// protocol is shared with `@maple/clickhouse-cli`.

export const makeSchemaApplication = ({
	database,
	dbExecute,
	requireAdmin,
	requireActiveRow,
	schemaApplyWorkflow,
}: {
	readonly database: DatabaseApi
	readonly dbExecute: ReturnType<typeof makeDbExecute<OrgClickHouseSettingsPersistenceError>>
	readonly requireAdmin: (
		permissions: Policy.Grants,
	) => Effect.Effect<void, OrgClickHouseSettingsForbiddenError>
	readonly requireActiveRow: (
		orgId: OrgId,
	) => Effect.Effect<unknown, OrgClickHouseSettingsValidationError | OrgClickHouseSettingsPersistenceError>
	readonly schemaApplyWorkflow: Option.Option<typeof SchemaApplyWorkflow.Service>
}) => {
	// Kick off the background schema-apply Workflow. The heavy work (chunked
	// backfill migrations + snapshot-diff reconcile) runs there so it never
	// hits the Worker request budget; the client polls `applySchemaStatus`.
	const applySchema = Effect.fn("OrgClickHouseSettingsService.applySchema")(function* (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
	) {
		yield* Effect.annotateCurrentSpan("orgId", orgId)
		yield* Effect.annotateCurrentSpan("tenant.userId", userId)
		yield* requireAdmin(permissions)
		yield* requireActiveRow(orgId)

		// Resolve the binding BEFORE claiming: a missing binding must not leave
		// a queued row behind that every later attempt reads as already_running.
		if (Option.isNone(schemaApplyWorkflow)) {
			return yield* new OrgClickHouseSettingsPersistenceError({
				message: "Schema-apply workflow binding unavailable",
			})
		}
		const workflow = schemaApplyWorkflow.value

		// Atomic claim: the conflict-update is gated so exactly one of two
		// concurrent applySchema calls wins (interleaved workflow instances
		// would race destructive DROP/TRUNCATE/backfill migrations). A
		// queued/running row that stopped updating for STALE_APPLY_RUN_MS is
		// reclaimable: the workflow stamps progress on every step and heartbeats
		// long ones, so a silent stall that long means the instance died.
		const now = yield* Clock.currentTimeMillis
		// The run id fences every progress write: an instance reclaimed as stale finds it
		// replaced and stops instead of writing over (or migrating under) the new run.
		const runId = yield* Effect.sync(() => randomUUID())
		const claimed = yield* dbExecute((db) =>
			db.run(
				PG.insertInto(OrgClickHouseSchemaApplyRuns)
					.values({
						orgId,
						workflowInstanceId: runId,
						status: "queued",
						phase: "queued",
						currentMigration: null,
						stepsTotal: null,
						stepsDone: null,
						appliedVersions: null,
						skipped: null,
						errorMessage: null,
						startedAt: null,
						finishedAt: null,
						createdAt: now,
						updatedAt: now,
					})
					.onConflictDoUpdate({
						target: ["orgId"],
						where: ($) =>
							PG.or(
								$.status.notIn("queued", "running"),
								$.updatedAt.lt(Num.subtract(now, STALE_APPLY_RUN_MS)),
							),
						set: {
							workflowInstanceId: runId,
							status: "queued",
							phase: "queued",
							currentMigration: null,
							stepsTotal: null,
							stepsDone: null,
							appliedVersions: null,
							skipped: null,
							errorMessage: null,
							startedAt: null,
							finishedAt: null,
							updatedAt: now,
						},
					})
					.returning("orgId"),
			),
		)
		if (claimed.length === 0) {
			return new OrgClickHouseApplySchemaStarted({ status: "already_running" })
		}

		yield* workflow.create({ orgId, runId }).pipe(
			Effect.mapError(
				(error) =>
					new OrgClickHouseSettingsPersistenceError({
						message: `Failed to start schema-apply workflow: ${error.message}`,
					}),
			),
			// No workflow exists to move the claim off "queued", so release it
			// here (best-effort) — otherwise the org is wedged on already_running
			// until manual database repair.
			Effect.tapError((error) =>
				database
					.execute((db) =>
						db.run(
							PG.update(OrgClickHouseSchemaApplyRuns)
								.set({
									status: "failed",
									errorMessage: error.message,
									finishedAt: now,
									updatedAt: now,
								})
								.where(($) => [
									$.orgId.eq(orgId),
									$.workflowInstanceId.eq(runId),
									$.status.eq("queued"),
								]),
						),
					)
					.pipe(Effect.ignore),
			),
		)

		return new OrgClickHouseApplySchemaStarted({ status: "started" })
	})

	const applySchemaStatus = Effect.fn("OrgClickHouseSettingsService.applySchemaStatus")(function* (
		orgId: OrgId,
		permissions: Policy.Grants,
	) {
		yield* Effect.annotateCurrentSpan("orgId", orgId)
		yield* requireAdmin(permissions)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(OrgClickHouseSchemaApplyRuns)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		const row = rows[0]
		if (row === undefined) {
			return new OrgClickHouseApplySchemaStatus({
				status: "idle",
				phase: null,
				currentMigration: null,
				stepsTotal: null,
				stepsDone: null,
				appliedVersions: [],
				skipped: [],
				errorMessage: null,
				startedAt: null,
				finishedAt: null,
			})
		}
		let appliedVersions: ReadonlyArray<number> = []
		if (Arr.isArray(row.appliedVersions)) {
			appliedVersions = Arr.map(row.appliedVersions, (v) => Number(v))
		}
		const status =
			row.status === "queued" ||
			row.status === "running" ||
			row.status === "succeeded" ||
			row.status === "failed"
				? row.status
				: "idle"
		return new OrgClickHouseApplySchemaStatus({
			status,
			phase: row.phase ?? null,
			currentMigration: row.currentMigration ?? null,
			stepsTotal: row.stepsTotal ?? null,
			stepsDone: row.stepsDone ?? null,
			appliedVersions,
			skipped: decodeSkippedEntries(row.skipped),
			errorMessage: row.errorMessage ?? null,
			startedAt: row.startedAt,
			finishedAt: row.finishedAt,
		})
	})

	return { applySchema, applySchemaStatus }
}
