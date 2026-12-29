import * as PG from "@maple-dev/effect-orm/postgres"
import {
	OrgClickHouseSchemaApplyRuns,
	OrgClickHouseSettings,
	type OrgClickHouseSettingsRow,
} from "@maple/db/tables"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { OrgId } from "@maple/domain/http"
import { Clock, Context, Duration, Effect, Number as Num, Option, Schema } from "effect"
import { Database, type DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { transitionRow } from "@maple/backend-platform/transition-row"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { toOrgClickHousePersistenceError } from "./OrgClickHouseRuntimeConfig"

/**
 * A queued/running apply-run row whose `updatedAt` is older than this is
 * treated as abandoned and may be reclaimed by a new applySchema call. The
 * workflow touches the row on every durable step, so half an hour of silence
 * means the instance died somewhere its catch could not reach.
 */
const STALE_APPLY_RUN_MS = Duration.toMillis(Duration.minutes(30))

/** A newer applySchema reclaimed the org's run row, so this instance stops writing and migrating. */
export class SchemaApplyRunSupersededError extends Schema.TaggedError<SchemaApplyRunSupersededError>()(
	"@maple/api/workflows/SchemaApplyRunSupersededError",
	{ message: Schema.String, orgId: OrgId, runId: Schema.String },
) {}

export type RunPatch = Partial<{
	status: "queued" | "running" | "succeeded" | "failed"
	phase: string | null
	currentMigration: number | null
	stepsTotal: number | null
	stepsDone: number | null
	appliedVersions: ReadonlyArray<number> | null
	skipped: unknown
	errorMessage: string | null
	startedAt: number | null
	finishedAt: number | null
}>

/** The database a schema version was read from or applied to. */
export type ClickHouseDestination = Pick<OrgClickHouseSettingsRow, "chUrl" | "chDatabase">

type RunStatus = "queued" | "running" | "succeeded" | "failed"

/** One writer for connection settings, schema claims and durable workflow progress. */
export class ClickHouseSettingsStore extends Context.Service<ClickHouseSettingsStore>()(
	"@maple/backend/services/org/ClickHouseSettingsStore",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			// Request handlers retry contention and expose the domain error. Durable steps own their retries.
			const dbExecute = makeDbExecute(
				database,
				"OrgClickHouseSettingsService",
				toOrgClickHousePersistenceError,
			)
			const readSettings = (db: MapleDb, orgId: OrgId) =>
				db.run(
					PG.from(OrgClickHouseSettings)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				)
			const selectActiveRow = Effect.fn("OrgClickHouseSettingsService.selectActiveRow")(function* (
				orgId: OrgId,
			) {
				const rows = yield* dbExecute((db) => readSettings(db, orgId))
				return Option.fromNullishOr(rows[0])
			})

			// Credential changes never replace a concurrent workflow's schema version or the original creator.
			// Switching destination (URL or database) atomically clears schemaVersion so an unmigrated target
			// is never marked ready until schema apply confirms it.
			const save = ({
				orgId,
				createdAt,
				createdBy,
				schemaVersion,
				...changes
			}: PG.InsertRowOf<typeof OrgClickHouseSettings>) =>
				dbExecute((db) =>
					db.run(
						PG.insertInto(OrgClickHouseSettings)
							.values({ orgId, createdAt, createdBy, schemaVersion, ...changes })
							.onConflictDoUpdate({
								target: ["orgId"],
								set: (existing, excluded) => ({
									...changes,
									schemaVersion: PG.caseWhen(
										[
											[
												PG.and(
													existing.chUrl.eq(excluded.chUrl),
													existing.chDatabase.eq(excluded.chDatabase),
												),
												existing.schemaVersion,
											],
										],
										PG.typedValue(PG.nullable(PG.text), null),
									),
								}),
							}),
					),
				)
			const remove = (orgId: OrgId) =>
				dbExecute((db) =>
					db.run(PG.deleteFrom(OrgClickHouseSettings).where(($) => [$.orgId.eq(orgId)])),
				)
			// The org may have switched destination meanwhile; the new one has not been migrated.
			const stampSchemaVersion = (
				db: MapleDb,
				orgId: OrgId,
				schemaVersion: string,
				now: number,
				destination: ClickHouseDestination,
			) =>
				db.run(
					PG.update(OrgClickHouseSettings)
						.set({
							schemaVersion,
							syncStatus: "connected",
							lastSyncAt: now,
							lastSyncError: null,
							updatedAt: now,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							$.chUrl.eq(destination.chUrl),
							$.chDatabase.eq(destination.chDatabase),
						]),
				)
			const recordSchemaVersion = (
				orgId: OrgId,
				version: string,
				now: number,
				destination: ClickHouseDestination,
			) => dbExecute((db) => stampSchemaVersion(db, orgId, version, now, destination))

			const claim = (orgId: OrgId, runId: string, now: number) => {
				const queued = {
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
				}
				return dbExecute((db) =>
					db.run(
						PG.insertInto(OrgClickHouseSchemaApplyRuns)
							.values({ orgId, ...queued, createdAt: now })
							.onConflictDoUpdate({
								target: ["orgId"],
								where: ($) =>
									PG.or(
										$.status.notIn("queued", "running"),
										$.updatedAt.lt(Num.subtract(now, STALE_APPLY_RUN_MS)),
									),
								set: queued,
							})
							.returning("orgId"),
					),
				)
			}
			const releaseQueued = (orgId: OrgId, runId: string, now: number, message: string) =>
				database.execute((db) =>
					db.run(
						PG.update(OrgClickHouseSchemaApplyRuns)
							.set({
								status: "failed",
								errorMessage: message,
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
			const status = (orgId: OrgId) =>
				dbExecute((db) =>
					db.run(
						PG.from(OrgClickHouseSchemaApplyRuns)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)

			/** Binding a workflow claim performs no I/O or clock reads on replay. */
			const forRun = (orgId: OrgId, runId: string) => {
				/**
				 * Stamps `updatedAt` from the clock, so it only ever runs inside a step (or on the failure path).
				 * Fenced on the run id and a live status: a reclaimed or settled run fails it as superseded.
				 */
				const update = (patch: RunPatch) =>
					Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis
						yield* transitionRow<RunStatus, { readonly orgId: OrgId }, DatabaseError, never>(
							{
								table: "org_clickhouse_schema_apply_runs",
								id: orgId,
								from: ["queued", "running"],
								to: patch.status ?? "running",
							},
							(from) =>
								database.execute((db) =>
									db.run(
										PG.update(OrgClickHouseSchemaApplyRuns)
											.set({ ...patch, updatedAt: now })
											.where(($) => [
												$.orgId.eq(orgId),
												$.workflowInstanceId.eq(runId),
												$.status.in_(...from),
											])
											.returning("orgId"),
									),
								),
						)
					}).pipe(
						Effect.catchTag("@maple/backend/TransitionConflictError", (conflict) =>
							Effect.fail(
								new SchemaApplyRunSupersededError({
									message: conflict.message,
									orgId,
									runId,
								}),
							),
						),
					)

				const settings = database.execute((db) => readSettings(db, orgId))
				// A failed run can be replaced immediately after its progress update.
				// Hold its claim through the settings write so a retry cannot race it.
				const writeSettings = <A>(
					statuses: readonly [RunStatus, ...RunStatus[]],
					write: (db: MapleDb) => Effect.Effect<A, MapleDbError>,
				) =>
					database.execute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const claim = yield* db.run(
									PG.from(OrgClickHouseSchemaApplyRuns)
										.select("orgId")
										.where(($) => [
											$.orgId.eq(orgId),
											$.workflowInstanceId.eq(runId),
											$.status.in_(...statuses),
										])
										.forUpdate(),
								)
								if (claim.length === 0)
									return yield* new SchemaApplyRunSupersededError({
										message: "Schema apply run no longer owns the settings update",
										orgId,
										runId,
									})
								return yield* write(db)
							}),
						),
					)
				// A database error can mean a rollback or a lost commit response. In either
				// case only this run may report the error, never after it succeeded, and only on the
				// destination it ran against (none when it failed before loading one).
				const recordError = (
					finishedAt: number,
					message: string,
					transition: "confirmed" | "unconfirmed",
					destination: Option.Option<ClickHouseDestination>,
				) =>
					writeSettings(
						transition === "confirmed" ? ["failed"] : ["queued", "running", "failed"],
						(db) =>
							db.run(
								PG.update(OrgClickHouseSettings)
									.set({
										syncStatus: "error",
										lastSyncError: message,
										updatedAt: finishedAt,
									})
									.where(($) => [
										$.orgId.eq(orgId),
										...Option.match(destination, {
											onNone: () => [],
											onSome: ({ chUrl, chDatabase }) => [
												$.chUrl.eq(chUrl),
												$.chDatabase.eq(chDatabase),
											],
										}),
									]),
							),
					)
				const recordSuccess = (
					stampedAt: number,
					version: string,
					destination: ClickHouseDestination,
				) =>
					writeSettings(["running"], (db) =>
						stampSchemaVersion(db, orgId, version, stampedAt, destination),
					)
				return { orgId, update, settings, recordError, recordSuccess }
			}
			return {
				selectActiveRow,
				save,
				remove,
				recordSchemaVersion,
				claim,
				releaseQueued,
				status,
				forRun,
			}
		}),
	},
) {}

export type ClickHouseSettingsStoreApi = Context.Service.Shape<typeof ClickHouseSettingsStore>
export type RunFence = ReturnType<ClickHouseSettingsStoreApi["forRun"]>
