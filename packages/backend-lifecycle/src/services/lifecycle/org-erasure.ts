import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { Investigations, OrgErasures, PrReviewReplies, PrReviews, type OrgErasureRow } from "@maple/db/tables"
import { deleteInvestigationSessions } from "@maple/backend-errors/investigation-rows"
import { deleteReviewSessions, deleteReplySessions } from "@maple/backend-pr-review/conversation-rows"
import type { OrgErasureKind } from "@maple/domain/org-erasure"
import { WAREHOUSE_ERASURE_TARGETS, warehouseErasureRank } from "@maple/domain/tinybird/org-erasure-plan"
import { RETENTION_PERIODS } from "@maple/domain/retention"
import type { OrgId } from "@maple/primitives"
import { Number as Num, Array as Arr, Clock, Context, Duration, Effect, Option, Order, Schema } from "effect"
import {
	ChatSessions,
	MigrationUploadEraser,
	type ObjectPrefixEraser,
	ReplayBlobEraser,
	SourceMapEraser,
} from "@maple/backend-platform/bindings"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { describeCause } from "@maple/backend-platform/describe-cause"
import { migrationUploadOrgPrefix } from "@maple/backend-core/migration/import/object-key"
import { WarehouseDeleteClient } from "@maple/backend-core/warehouse/WarehouseDeleteClient"
import { replayRetentionPrefix } from "@maple/backend-observability/session-replays/ReplayBlobStore"
import { sourceMapOrgPrefix } from "@maple/backend-errors/sourcemaps/source-map-files"

/**
 * Erasing what a deleted organization left outside Postgres: its agent conversations (one
 * Durable Object each), its session-replay objects and its warehouse rows. The deletion queues one
 * `org_erasures` row per target before its purge drops the rows that name them; the org-eraser
 * Worker's cron drains them.
 */

/** Where the ingest gateway writes an org's replay chunks (`replayObjectKey`); the slash keeps `org_a` off `org_ab`. */
export const replayPrefix = (orgId: OrgId): string => `v1/${orgId}/`

/** Every prefix an org's replay chunks can sit under: the legacy one, then one per retention period. */
export const replayPrefixes = (orgId: OrgId): ReadonlyArray<string> => [
	replayPrefix(orgId),
	...Arr.map(RETENTION_PERIODS, (days) => `${replayRetentionPrefix(days)}${replayPrefix(orgId)}`),
]

const INSERT_CHUNK = 500

const insertErasures = (
	db: MapleDb,
	orgId: OrgId,
	now: number,
	targets: ReadonlyArray<readonly [OrgErasureKind, string]>,
) =>
	Effect.forEach(
		Arr.chunksOf(targets, INSERT_CHUNK),
		(chunk) =>
			db.run(
				PG.insertInto(OrgErasures)
					.values(
						Arr.map(chunk, ([kind, target]) => ({
							id: randomUUID(),
							orgId,
							kind,
							target,
							attempts: 0,
							lastError: null,
							nextAttemptAt: now,
							createdAt: now,
						})),
					)
					.onConflictDoNothing(),
			),
		{ discard: true },
	)

/** Queue the erasures that need no rows read: object prefixes and warehouse datasources. Re-queuing is a no-op. */
export const queueOrgErasures = (db: MapleDb, orgId: OrgId, now: number) =>
	Effect.gen(function* () {
		const targets: ReadonlyArray<readonly [OrgErasureKind, string]> = [
			...Arr.map(replayPrefixes(orgId), (prefix) => ["replay_blobs", prefix] as const),
			["source_maps", sourceMapOrgPrefix(orgId)],
			["migration_uploads", migrationUploadOrgPrefix(orgId)],
			...Arr.map(WAREHOUSE_ERASURE_TARGETS, (target) => ["warehouse", target.datasource] as const),
		]
		yield* insertErasures(db, orgId, now, targets)
		return targets.length
	})

export const namesConversations = (table: unknown): boolean =>
	table === Investigations || table === PrReviews || table === PrReviewReplies

/** Delete only the owning domain's rows and queue their sessions in the same transaction. */
export const purgeConversationRows = (db: MapleDb, table: unknown, orgId: OrgId, now: number) =>
	db.transaction(
		Effect.gen(function* () {
			const sessions = yield* table === Investigations
				? deleteInvestigationSessions(db, orgId)
				: table === PrReviews
					? deleteReviewSessions(db, orgId)
					: table === PrReviewReplies
						? deleteReplySessions(db, orgId)
						: Effect.succeed([])
			yield* insertErasures(
				db,
				orgId,
				now,
				Arr.map(sessions, (session) => ["chat_session", session] as const),
			)
			return sessions.length
		}),
	)

export class OrgErasureError extends Schema.TaggedError<OrgErasureError>()(
	"@maple/backend/org/OrgErasureError",
	{
		message: Schema.String,
		cause: Schema.Defect(),
		/** True when polling an in-flight warehouse delete job failed (distinct from the job itself failing). */
		pollFailure: Schema.optional(Schema.Boolean),
	},
) {}

/** Rows one tick takes on; the rest wait for the next. */
const DRAIN_BATCH = 50
/** Replay listing pages one target may delete per tick; a bigger org finishes over later ticks. */
const REPLAY_PAGES_PER_TICK = 20
const SESSION_CONCURRENCY = 4
/** Orgs with warehouse targets one tick looks at; each has one target per OrgId datasource. */
const WAREHOUSE_ORGS = 50
/** Delete jobs in flight at once across every org; the warehouse runs them one by one anyway. */
export const MAX_WAREHOUSE_JOBS = 2
/** Consecutive failed status polls before clearing `jobId` so a broken job cannot hold a slot forever. */
export const MAX_WAREHOUSE_STATUS_ATTEMPTS = 5
const MAX_BACKOFF = Duration.hours(24)

/** 5 minutes after the first failure, doubling to a day. */
export const erasureBackoffMs = (attempts: number): number =>
	Num.ReducerMin.combine(
		Num.multiply(Duration.toMillis(Duration.minutes(5)), 2 ** Num.ReducerMin.combine(attempts, 20)),
		Duration.toMillis(MAX_BACKOFF),
	)

/** "released": the step already gave its claim back, with whatever it wrote. */
type Outcome = "done" | "more" | "released"
const DONE: Outcome = "done"
const MORE: Outcome = "more"
const RELEASED: Outcome = "released"

const eraseChatSession = (row: OrgErasureRow): Effect.Effect<Outcome, OrgErasureError> =>
	Effect.gen(function* () {
		const sessions = yield* Effect.serviceOption(ChatSessions)
		// No binding means this host never ran a session, so there is nothing to erase.
		if (Option.isNone(sessions)) return DONE
		const erased = yield* sessions.value
			.session(row.target)
			.erase({ sessionId: row.target, orgId: row.orgId })
			.pipe(
				Effect.mapError(
					(error) => new OrgErasureError({ message: error.message, cause: error.cause }),
				),
			)
		if (!erased) {
			return yield* new OrgErasureError({ message: "The session refused the erase", cause: row.target })
		}
		return DONE
	})

/** Deletes the objects under the row's prefix, a bounded number of listing pages per tick. */
const erasePrefix = (
	row: OrgErasureRow,
	eraser: Option.Option<ObjectPrefixEraser>,
): Effect.Effect<Outcome, OrgErasureError> => {
	// No binding means this host never stored such objects, so there is nothing to erase.
	if (Option.isNone(eraser)) return Effect.succeed(DONE)
	const deletePage = eraser.value.deletePage
	const loop = (pagesLeft: number): Effect.Effect<Outcome, OrgErasureError> =>
		deletePage(row.target).pipe(
			Effect.mapError((error) => new OrgErasureError({ message: error.message, cause: error.cause })),
			Effect.flatMap((deleted) => {
				if (deleted === 0) return Effect.succeed<Outcome>("done")
				return pagesLeft <= 1 ? Effect.succeed<Outcome>("more") : loop(Num.decrement(pagesLeft))
			}),
		)
	return loop(REPLAY_PAGES_PER_TICK)
}

const eraseReplayBlobs = (row: OrgErasureRow) =>
	Effect.flatMap(Effect.serviceOption(ReplayBlobEraser), (eraser) => erasePrefix(row, eraser))

const eraseSourceMaps = (row: OrgErasureRow) =>
	Effect.flatMap(Effect.serviceOption(SourceMapEraser), (eraser) => erasePrefix(row, eraser))

const eraseMigrationUploads = (row: OrgErasureRow) =>
	Effect.flatMap(Effect.serviceOption(MigrationUploadEraser), (eraser) => erasePrefix(row, eraser))

/** A tick holds a row this long; past it, the row is free for the next tick to claim. */
export const ERASURE_LEASE_MS = Duration.toMillis(Duration.minutes(15))

/**
 * A row as this tick claimed it. Every later write matches the lease and `attempts` (and `jobId`
 * where it sets one), so a tick whose lease lapsed changes nothing a newer tick wrote.
 */
interface Claim {
	readonly row: OrgErasureRow
	readonly lease: number
}

/** Takes the row unless another tick holds it or changed it since it was read. */
const claimRow = (database: DatabaseApi, row: OrgErasureRow, now: number) =>
	database
		.execute((db) =>
			db.run(
				PG.update(OrgErasures)
					.set({ claimedUntil: Num.sum(now, ERASURE_LEASE_MS) })
					.where(($) => [
						$.id.eq(row.id),
						PG.or($.claimedUntil.isNull(), $.claimedUntil.lte(now)),
						$.attempts.eq(row.attempts),
						$.pollFailures.eq(row.pollFailures),
						row.jobId === null ? $.jobId.isNull() : $.jobId.eq(row.jobId),
					])
					.returning(($) => ({ id: $.id })),
			),
		)
		.pipe(
			Effect.map((rows) =>
				rows.length > 0
					? Option.some<Claim>({ row, lease: Num.sum(now, ERASURE_LEASE_MS) })
					: Option.none<Claim>(),
			),
		)

/** Applies `set` while this tick still holds the row as it last wrote it; false when it does not. */
const updateClaimed = (
	database: DatabaseApi,
	claim: Claim,
	jobId: string | null,
	set: Partial<
		Pick<
			OrgErasureRow,
			"jobId" | "claimedUntil" | "attempts" | "pollFailures" | "lastError" | "nextAttemptAt"
		>
	>,
) =>
	database
		.execute((db) =>
			db.run(
				PG.update(OrgErasures)
					.set(set)
					.where(($) => [
						$.id.eq(claim.row.id),
						$.claimedUntil.eq(claim.lease),
						$.attempts.eq(claim.row.attempts),
						jobId === null ? $.jobId.isNull() : $.jobId.eq(jobId),
					])
					.returning(($) => ({ id: $.id })),
			),
		)
		.pipe(Effect.map((rows) => rows.length > 0))

/** Deletes the finished row unless another tick took it over. */
const deleteClaimed = (database: DatabaseApi, claim: Claim) =>
	database.execute((db) =>
		db.run(
			PG.deleteFrom(OrgErasures).where(($) => [
				$.id.eq(claim.row.id),
				$.claimedUntil.eq(claim.lease),
				$.attempts.eq(claim.row.attempts),
			]),
		),
	)

/** Starts the datasource's delete job, then polls it on later ticks until it finishes. */
const eraseWarehouseRows = (claim: Claim, database: DatabaseApi) =>
	Effect.gen(function* () {
		const row = claim.row
		const client = yield* Effect.serviceOption(WarehouseDeleteClient)
		if (Option.isNone(client)) {
			return yield* new OrgErasureError({
				message: "No warehouse delete client on this host",
				cause: undefined,
			})
		}
		const failed = (error: { readonly message: string; readonly cause: unknown }) =>
			new OrgErasureError({ message: error.message, cause: error.cause })
		if (row.jobId === null) {
			const jobId = yield* client.value.submit(row.target, row.orgId).pipe(Effect.mapError(failed))
			// Reset consecutive poll failures for this newly accepted job without touching cumulative attempts.
			const recorded = yield* updateClaimed(database, claim, null, {
				jobId,
				pollFailures: 0,
				claimedUntil: null,
			})
			if (!recorded) {
				yield* Effect.logWarning("[org-erasure] Lease lost before the job was recorded").pipe(
					Effect.annotateLogs({ orgId: row.orgId, "maple.org_erasure.job_id": jobId }),
				)
			}
			return RELEASED
		}
		const state = yield* client.value.status(row.jobId).pipe(
			Effect.mapError(
				(error) =>
					new OrgErasureError({
						message: error.message,
						cause: error.cause,
						pollFailure: true,
					}),
			),
		)
		if (state._tag === "Pending") return MORE
		if (state._tag === "Done") return DONE
		// A failed job is started afresh after the backoff; a newer tick's job is left alone.
		yield* updateClaimed(database, claim, row.jobId, { jobId: null })
		return yield* new OrgErasureError({ message: state.message, cause: row.jobId })
	})

const eraseTarget = (claim: Claim, database: DatabaseApi) => {
	const row = claim.row
	switch (row.kind) {
		case "chat_session":
			return eraseChatSession(row)
		case "replay_blobs":
			return eraseReplayBlobs(row)
		case "source_maps":
			return eraseSourceMaps(row)
		case "migration_uploads":
			return eraseMigrationUploads(row)
		case "warehouse":
			return eraseWarehouseRows(claim, database)
	}
}

/**
 * Atomically calculates global warehouse capacity (`MAX_WAREHOUSE_JOBS`) and reserves due
 * warehouse erasure rows inside a single transaction (`FOR UPDATE` in `id` order) before any
 * outbound warehouse API calls run. Concurrent per-org entities therefore cannot over-subscribe
 * global warehouse slots.
 */
const claimDueWarehouseRows = (database: DatabaseApi, now: number, orgId?: OrgId) =>
	database.execute((db) =>
		db.transaction(
			Effect.gen(function* () {
				const allRows = yield* db.run(
					PG.from(OrgErasures)
						.select()
						.where(($) => [$.kind.eq("warehouse")])
						.orderBy(($) => [[$.id, "asc"]])
						.forUpdate(),
				)
				const inFlightCount = Arr.filter(
					allRows,
					(row) => row.jobId !== null || (row.claimedUntil !== null && row.claimedUntil > now),
				).length
				const dueInFlight = Arr.filter(
					allRows,
					(row) =>
						row.jobId !== null &&
						row.nextAttemptAt <= now &&
						(row.claimedUntil === null || row.claimedUntil <= now),
				)
				const slots = Num.ReducerMax.combine(0, Num.subtract(MAX_WAREHOUSE_JOBS, inFlightCount))
				let freshCandidates: ReadonlyArray<OrgErasureRow> = []
				if (slots > 0) {
					const eligibleFresh = Arr.filter(
						allRows,
						(row) =>
							row.jobId === null &&
							row.nextAttemptAt <= now &&
							(row.claimedUntil === null || row.claimedUntil <= now),
					)
					const firstDueByOrg = new Map<OrgId, number>()
					for (const row of eligibleFresh) {
						const prev = firstDueByOrg.get(row.orgId)
						if (prev === undefined || row.nextAttemptAt < prev) {
							firstDueByOrg.set(row.orgId, row.nextAttemptAt)
						}
					}
					const orgOrder = Order.combine(
						Order.mapInput(Order.Number, (entry: readonly [OrgId, number]) => entry[1]),
						Order.mapInput(Order.String, (entry: readonly [OrgId, number]) => entry[0]),
					)
					const orgs = Arr.take(
						Arr.map(Arr.sort([...firstDueByOrg.entries()], orgOrder), ([id]) => id),
						WAREHOUSE_ORGS,
					)
					const topRank = (candidateOrgId: OrgId) =>
						Arr.reduce(
							Arr.filter(allRows, (row) => row.orgId === candidateOrgId),
							0,
							(top, row) => Num.ReducerMax.combine(top, warehouseErasureRank(row.target)),
						)
					freshCandidates = Arr.take(
						Arr.flatMap(orgs, (candidateOrgId) =>
							Arr.filter(
								eligibleFresh,
								(row) =>
									row.orgId === candidateOrgId &&
									warehouseErasureRank(row.target) === topRank(candidateOrgId),
							),
						),
						slots,
					)
				}
				const selected = [...dueInFlight, ...freshCandidates]
				const targetRows =
					orgId === undefined ? selected : Arr.filter(selected, (row) => row.orgId === orgId)
				const lease = Num.sum(now, ERASURE_LEASE_MS)
				const maybeClaims = yield* Effect.forEach(targetRows, (row) =>
					db
						.run(
							PG.update(OrgErasures)
								.set({ claimedUntil: lease })
								.where(($) => [
									$.id.eq(row.id),
									PG.or($.claimedUntil.isNull(), $.claimedUntil.lte(now)),
									$.attempts.eq(row.attempts),
									$.pollFailures.eq(row.pollFailures),
									row.jobId === null ? $.jobId.isNull() : $.jobId.eq(row.jobId),
								])
								.returning(($) => ({ id: $.id })),
						)
						.pipe(
							Effect.map((updated) =>
								updated.length > 0
									? Option.some<Claim>({ row, lease })
									: Option.none<Claim>(),
							),
						),
				)
				const claims = Arr.getSomes(maybeClaims)
				return { dueCount: targetRows.length, claims }
			}),
		),
	)

/** Erases one claimed row and records the outcome; false when the erase failed. */
const eraseClaimed = (claim: Claim, database: DatabaseApi, now: number) => {
	const row = claim.row
	return eraseTarget(claim, database).pipe(
		Effect.flatMap((outcome) => {
			if (outcome === "done") return deleteClaimed(database, claim)
			// "more" gives the row back still due, resetting any transient poll-failure streak so
			// healthy polls don't accumulate toward abandoning an active warehouse job.
			if (outcome === "more")
				return updateClaimed(database, claim, row.jobId, {
					claimedUntil: null,
					...(row.kind === "warehouse" && row.pollFailures > 0 ? { pollFailures: 0 } : undefined),
				})
			return Effect.void
		}),
		Effect.as(true),
		Effect.catchTag("@maple/backend/org/OrgErasureError", (error) =>
			Effect.logWarning("[org-erasure] Erase failed; retrying later").pipe(
				Effect.annotateLogs({
					"maple.org_erasure.kind": row.kind,
					"maple.org_erasure.attempts": Num.increment(row.attempts),
					orgId: row.orgId,
					cause: describeCause(error.cause) ?? "",
				}),
				Effect.andThen(
					database.execute((db) =>
						Effect.gen(function* () {
							// After MAX_WAREHOUSE_STATUS_ATTEMPTS consecutive poll failures on an in-flight
							// warehouse job, clear jobId atomically alongside the backoff schedule so a dead
							// job cannot hold a global warehouse slot indefinitely.
							const isWarehousePoll =
								row.kind === "warehouse" && row.jobId !== null && error.pollFailure === true
							const nextPollFailures = isWarehousePoll ? Num.increment(row.pollFailures) : 0
							const dropStuckJob =
								isWarehousePoll && nextPollFailures >= MAX_WAREHOUSE_STATUS_ATTEMPTS
							// Poll failures back off on consecutive `pollFailures` rather than cumulative
							// `row.attempts` so a row with prior history still polls promptly and hits the
							// drop threshold instead of pinning a warehouse slot for a full day on the first blip.
							const retryAt = Num.sum(
								now,
								erasureBackoffMs(
									isWarehousePoll && !dropStuckJob ? row.pollFailures : row.attempts,
								),
							)
							// The lease is the guard here: a failed job already cleared its own jobId.
							const recorded = yield* db.run(
								PG.update(OrgErasures)
									.set({
										...(dropStuckJob
											? { jobId: null, pollFailures: 0 }
											: isWarehousePoll
												? { pollFailures: nextPollFailures }
												: row.kind === "warehouse" && row.pollFailures > 0
													? { pollFailures: 0 }
													: undefined),
										attempts: Num.increment(row.attempts),
										lastError: error.message,
										nextAttemptAt: retryAt,
										claimedUntil: null,
									})
									.where(($) => [
										$.id.eq(row.id),
										$.claimedUntil.eq(claim.lease),
										$.attempts.eq(row.attempts),
										$.pollFailures.eq(row.pollFailures),
									])
									.returning(($) => ({ id: $.id })),
							)
							// The org's other warehouse targets wait behind this one, so they wait as long.
							if (row.kind !== "warehouse" || recorded.length === 0) return
							yield* db.run(
								PG.update(OrgErasures)
									.set({ nextAttemptAt: retryAt })
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.kind.eq("warehouse"),
										$.nextAttemptAt.lt(retryAt),
									]),
							)
						}),
					),
				),
				Effect.as(false),
			),
		),
	)
}

const drainDueRows = (database: DatabaseApi, now: number, orgId?: OrgId) =>
	Effect.gen(function* () {
		const others = yield* database.execute((db) =>
			db.run(
				PG.from(OrgErasures)
					.select()
					.where(($) => [
						...(orgId === undefined ? [] : [$.orgId.eq(orgId)]),
						$.nextAttemptAt.lte(now),
						$.kind.neq("warehouse"),
						PG.or($.claimedUntil.isNull(), $.claimedUntil.lte(now)),
					])
					.orderBy(($) => [[$.nextAttemptAt, "asc"]])
					.limit(DRAIN_BATCH),
			),
		)
		const otherResults = yield* Effect.forEach(
			others,
			(row) =>
				Effect.flatMap(claimRow(database, row, now), (claim) =>
					Option.isNone(claim)
						? Effect.succeed(Option.none<boolean>())
						: Effect.asSome(eraseClaimed(claim.value, database, now)),
				),
			{ concurrency: SESSION_CONCURRENCY },
		)
		// Reserve warehouse capacity after the non-warehouse pass so global slots are not held idle.
		const warehouseNow = yield* Clock.currentTimeMillis
		const warehouse = yield* claimDueWarehouseRows(database, warehouseNow, orgId)
		const warehouseResults = yield* Effect.forEach(
			warehouse.claims,
			(claim) => Effect.asSome(eraseClaimed(claim, database, warehouseNow)),
			{ concurrency: SESSION_CONCURRENCY },
		)
		return {
			dueCount: Num.sum(others.length, warehouse.dueCount),
			results: [...otherResults, ...warehouseResults],
		}
	})

const PENDING_ORGS_PAGE_SIZE = 200
const PENDING_ORGS_MAX = 5_000

const fetchPages = <Row, E>(
	pageSize: number,
	maxRows: number,
	fetchPage: (offset: number, limit: number) => Effect.Effect<ReadonlyArray<Row>, E>,
): Effect.Effect<ReadonlyArray<Row>, E> => {
	const step = (offset: number, acc: ReadonlyArray<Row>): Effect.Effect<ReadonlyArray<Row>, E> =>
		acc.length >= maxRows
			? Effect.succeed(acc)
			: fetchPage(offset, pageSize).pipe(
					Effect.flatMap((page) => {
						const next = [...acc, ...page]
						return page.length < pageSize
							? Effect.succeed(next)
							: step(Num.sum(offset, page.length), next)
					}),
				)
	return step(0, [])
}

/** One invocation's database coordinates both global and per-organization erasure leases. */
export class OrgErasureDrain extends Context.Service<OrgErasureDrain>()(
	"@maple/backend/services/org/OrgErasureDrain",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			/**
			 * One drain tick: erase every due target. A finished one loses its row; one with more to delete
			 * is due again next tick; a failed erase keeps its error and backs off without stopping the tick.
			 */
			const drain = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const { dueCount, results } = yield* drainDueRows(database, now)
				const ran = Arr.getSomes(results)
				const failed = Arr.filter(ran, (ok) => !ok).length
				yield* Effect.annotateCurrentSpan({
					"maple.org_erasure.due": dueCount,
					"maple.org_erasure.skipped": Num.subtract(dueCount, ran.length),
					"maple.org_erasure.failed": failed,
				})
			}).pipe(
				Effect.tapCause((cause) =>
					Effect.logError("[org-erasure] drain tick failed").pipe(
						Effect.annotateLogs({ error: String(cause) }),
					),
				),
				Effect.withSpan("OrgErasure.tick"),
			)

			/**
			 * Single-org step for the Effect Cluster `OrgErasureEntity`. Drains one bounded chunk of
			 * `orgId`'s pending erasure rows (still enforcing the global `MAX_WAREHOUSE_JOBS` cap in Postgres)
			 * and returns the exact next epoch ms to wake, or `null` once every target for `orgId` is gone.
			 */
			const step = (orgId: OrgId) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis
					yield* drainDueRows(database, now, orgId)
					const remaining = yield* database.execute((db) =>
						db.run(
							PG.from(OrgErasures)
								.select("kind", "nextAttemptAt", "jobId")
								.where(($) => [$.orgId.eq(orgId)]),
						),
					)
					if (remaining.length === 0) return { nextAtMs: null }
					const after = yield* Clock.currentTimeMillis
					const minDue = Arr.reduce(remaining, Number.MAX_SAFE_INTEGER, (min, row) =>
						Num.ReducerMin.combine(min, row.nextAttemptAt),
					)
					if (minDue > after) return { nextAtMs: minDue }
					const hasOnlyWarehouse = Arr.every(remaining, (row) => row.kind === "warehouse")
					// Poll async warehouse deletes every minute; R2 pagination / chat sessions step every 15s.
					return { nextAtMs: Num.sum(after, hasOnlyWarehouse ? 60_000 : 15_000) }
				}).pipe(Effect.withSpan("OrgErasure.step", { attributes: { "maple.org_id": orgId } }))

			/** Distinct org IDs with pending erasure rows, paginated so hourly Cluster seeding never starves orgs past 200. */
			const pendingOrgs = Effect.gen(function* () {
				const rows = yield* fetchPages(PENDING_ORGS_PAGE_SIZE, PENDING_ORGS_MAX, (offset, limit) =>
					database.execute((db) =>
						db.run(
							PG.from(OrgErasures)
								.select(($) => ({ orgId: $.orgId, firstDue: PG.min($.nextAttemptAt) }))
								.groupBy("orgId")
								.orderBy(($) => [
									[PG.min($.nextAttemptAt), "asc"],
									[$.orgId, "asc"],
								])
								.limit(limit)
								.offset(offset),
						),
					),
				)
				return Arr.map(rows, (row) => row.orgId)
			})

			return { drain, step, pendingOrgs }
		}),
	},
) {}

export const runOrgErasures = Effect.flatMap(OrgErasureDrain.make, (worker) => worker.drain)
export const runOrgErasureStep = (orgId: OrgId) =>
	Effect.flatMap(OrgErasureDrain.make, (worker) => worker.step(orgId))
export const listPendingErasureOrgs = Effect.flatMap(OrgErasureDrain.make, (worker) => worker.pendingOrgs)
