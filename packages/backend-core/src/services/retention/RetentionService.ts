import * as PG from "@maple-dev/effect-orm/postgres"
import * as Orm from "@maple-dev/effect-orm/database"
import { Migrations, OrgRetentionPolicies, Sources } from "@maple/db/tables"
import { RetentionInvalidError, RetentionPersistenceError, SourceNotFoundError } from "@maple/domain/http"
import {
	DEFAULT_RETENTION_DAYS,
	hasRetentionOverrides,
	isAdjustableRetentionSignal,
	organizationRetentionDays,
	readHorizonDays,
	RETENTION_PERIODS,
	RETENTION_SIGNALS,
	type RetentionDaysBySignal,
	RetentionOverrides,
	type RetentionSignal,
	RetentionSignal as RetentionSignalSchema,
	sourceRetentionDays,
} from "@maple/domain/retention"
import type { OrgId, SourceId, UserId } from "@maple/primitives"
import { EdgeCacheService, sharedAcrossPartitions } from "@maple/cache"
import type { MapleDb } from "@maple/db/client"
import { Number as Num, Array as Arr, Clock, Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { setSourceRetention } from "@maple/backend-core/org/source-mutations"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"

/** A source that keeps at least one signal for a period of its own. */
export interface SourceRetention {
	readonly sourceId: SourceId
	readonly overrides: RetentionOverrides
	readonly days: RetentionDaysBySignal
}

/** An organization's retention as stored and as it resolves. */
export interface RetentionPolicy {
	/** What the organization set; a signal left out uses the default. */
	readonly overrides: RetentionOverrides
	/** What a source with no override of its own keeps. */
	readonly days: RetentionDaysBySignal
	/** How far back a read of each signal may reach: the longest any source keeps it. */
	readonly readHorizonDays: RetentionDaysBySignal
	readonly sources: ReadonlyArray<SourceRetention>
	/** Whether the organization has a policy row or a source override: then every signal's reads are bounded. */
	readonly bounded: boolean
}

/** How far back reads of an organization may reach, as the read path needs it. */
export interface RetentionReadHorizon {
	/** Days per signal: the longest any source keeps it. */
	readonly days: RetentionDaysBySignal
	/**
	 * The signals whose reads are bounded, in `RETENTION_SIGNALS` order: every signal once the
	 * organization has touched retention, none before (its rows all hold the default periods).
	 */
	readonly configured: ReadonlyArray<RetentionSignal>
	/**
	 * When history was imported within the last day. The import writes days that are long over, which
	 * query results cached before it don't hold, so caches of results keep apart what is read after it.
	 */
	readonly importedAtMs?: number | undefined
}

/** What an organization that never set retention reads: the defaults, with no signal bounded by policy. */
export const DEFAULT_READ_HORIZON: RetentionReadHorizon = { days: DEFAULT_RETENTION_DAYS, configured: [] }

/** The read horizon of a policy: every signal bounded at its horizon once the organization has a policy. */
export const readHorizonOf = (policy: {
	readonly bounded: boolean
	readonly readHorizonDays: RetentionDaysBySignal
}): RetentionReadHorizon => ({
	days: policy.readHorizonDays,
	configured: policy.bounded ? RETENTION_SIGNALS : [],
})

/** Whether two sets of overrides set the same period for every signal. */
const sameOverrides = (a: RetentionOverrides, b: RetentionOverrides): boolean =>
	Arr.every(RETENTION_SIGNALS, (signal) => a[signal] === b[signal])

/** The shared cache bucket of read horizons: one entry, every organization with a policy or a new import. */
export const READ_HORIZON_CACHE_BUCKET = "retention-read-horizons"
export const READ_HORIZON_CACHE_KEY = "configured"

/** The read horizons of every organization in that entry, as the shared cache holds them. */
const CachedReadHorizons = Schema.Struct({
	/** When the policies were read from Postgres, by the clock of the isolate that read them. */
	readAtMs: Schema.Number,
	orgs: Schema.Array(
		Schema.Struct({
			orgId: Schema.String,
			days: Schema.Struct({
				traces: Schema.Number,
				logs: Schema.Number,
				metrics: Schema.Number,
				sessions: Schema.Number,
				events: Schema.Number,
				profiles: Schema.Number,
			}),
			configured: Schema.Array(RetentionSignalSchema),
			importedAtMs: Schema.optional(Schema.Number),
		}),
	),
})

/** The longest a query result is cached: by then nothing from before an import is left. */
const IMPORT_MATTERS_MS = 86_400_000
/** The last rows of an import can be read this long after it finished. */
const IMPORT_SETTLES_MS = 300_000

/** How long the read horizons are served before the policies are read again. */
export const READ_HORIZON_TTL_MS = 60_000
/** After a failed policy read, how long the fallback is served before the next attempt. */
export const READ_HORIZON_RETRY_MS = 10_000
/** A read waits this long for the policies, then carries on with the fallback. */
export const READ_HORIZON_LOAD_TIMEOUT_MS = 2_000
/** A write this much older than a snapshot is in it, whatever two isolates' clocks disagree by. */
export const READ_HORIZON_WRITE_SKEW_MS = 5_000
/** How often a read on an isolate that holds nothing yet looks for the load under way. */
const READ_HORIZON_COLD_POLL_MS = 5
/** A refresh marker older than this is from a fiber that never cleared it. */
const READ_HORIZON_REFRESH_STALE_MS = 10_000

/** The read horizons an isolate holds: every organization with a policy, as last read. */
export interface ReadHorizonMemoState {
	known: { readonly byOrg: Map<string, RetentionReadHorizon>; readonly freshUntil: number } | undefined
	refreshStartedAt: number | undefined
	/** This isolate's own policy writes, kept until a snapshot read after them is loaded. */
	readonly written: Map<string, { readonly horizon: RetentionReadHorizon; readonly atMs: number }>
	/** Read-backs after a write, numbered as they start, and the latest started per organization. */
	readBacks: number
	readonly latestReadBack: Map<string, number>
}
export const makeReadHorizonMemo = (): ReadHorizonMemoState => ({
	known: undefined,
	refreshStartedAt: undefined,
	written: new Map(),
	readBacks: 0,
	latestReadBack: new Map(),
})
const isolateReadHorizonMemo = makeReadHorizonMemo()

/**
 * One per isolate by default, so it outlives the service instance: cron lanes and many
 * requests build a new instance each time. Tests provide their own, one per simulated isolate.
 */
export class ReadHorizonMemo extends Context.Reference<ReadHorizonMemoState>(
	"@maple/backend/services/retention/ReadHorizonMemo",
	{ defaultValue: () => isolateReadHorizonMemo },
) {}

/** A retention write: what was set before and after it, from its own transaction, and the policy after. */
export interface RetentionWrite {
	readonly before: RetentionOverrides
	readonly after: RetentionOverrides
	readonly policy: RetentionPolicy
	/** False when the update set what was already stored: nothing was written. */
	readonly changed: boolean
}

/** Serializes an org's retention writes within their transaction. */
const lockRetention = (db: MapleDb, orgId: OrgId) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext('retention'))`)

export interface RetentionServiceApi {
	readonly get: (orgId: OrgId) => Effect.Effect<RetentionPolicy, RetentionPersistenceError>
	/**
	 * The organization's read horizon from a per-isolate cache, for the read path. It never
	 * fails or waits long: an unreadable policy serves the last known horizon, else the defaults.
	 */
	readonly readHorizon: (orgId: OrgId) => Effect.Effect<RetentionReadHorizon>
	/** Replaces what the organization set. It applies to data ingested from now on. */
	readonly setOrganization: (
		orgId: OrgId,
		userId: UserId,
		overrides: RetentionOverrides,
	) => Effect.Effect<RetentionPolicy, RetentionPersistenceError | RetentionInvalidError>
	/**
	 * Changes what the organization set from what is stored, under a per-org lock, so two
	 * concurrent edits of different signals both land. Returns what was set before.
	 */
	readonly updateOrganization: (
		orgId: OrgId,
		userId: UserId,
		update: (current: RetentionOverrides) => RetentionOverrides,
	) => Effect.Effect<RetentionWrite, RetentionPersistenceError | RetentionInvalidError>
	/** {@link updateOrganization} for one source. */
	readonly updateSource: (
		orgId: OrgId,
		userId: UserId,
		sourceId: SourceId,
		update: (current: RetentionOverrides) => RetentionOverrides,
	) => Effect.Effect<
		RetentionWrite,
		RetentionPersistenceError | RetentionInvalidError | SourceNotFoundError
	>
	/** Replaces one source's overrides; an empty set makes it inherit again. */
	readonly setSource: (
		orgId: OrgId,
		userId: UserId,
		sourceId: SourceId,
		overrides: RetentionOverrides,
	) => Effect.Effect<
		RetentionPolicy,
		RetentionPersistenceError | RetentionInvalidError | SourceNotFoundError
	>
}

const toPersistenceError = makePersistenceErrorMapper(
	RetentionPersistenceError,
	"Retention persistence failed",
)

const NO_OVERRIDES: RetentionOverrides = {}

const decodeOverrides = Schema.decodeUnknownEffect(RetentionOverrides)

/** Periods a caller may store: one of `RETENTION_PERIODS`, for signals whose period can change. */
const validOverrides = (input: RetentionOverrides) =>
	decodeOverrides(input).pipe(
		Effect.mapError(
			() =>
				new RetentionInvalidError({
					message: `Retention must be one of ${Arr.join(Arr.map(RETENTION_PERIODS, String), ", ")} days`,
				}),
		),
		Effect.filterOrFail(
			(overrides) =>
				Arr.every(
					RETENTION_SIGNALS,
					(signal) => isAdjustableRetentionSignal(signal) || overrides[signal] === undefined,
				),
			() =>
				new RetentionInvalidError({
					message:
						"Session replays and product events keep their default period and can't be changed yet",
				}),
		),
	)

export class RetentionService extends Context.Service<RetentionService, RetentionServiceApi>()(
	"@maple/backend/services/retention/RetentionService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			// Shared by every caller of the org, so never filed under a caller's cache partition.
			const edgeCache = yield* Effect.map(EdgeCacheService, sharedAcrossPartitions)
			const dbExecute = makeDbExecute(database, "RetentionService", toPersistenceError)

			// The org's periods and its sources' are read from one snapshot, so the horizon
			// is never worked out from two different commits.
			const readPolicy = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId) {
				const policies = yield* db.run(
					PG.from(OrgRetentionPolicies)
						.select(($) => ({ retentionDays: $.retentionDays }))
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				)
				const sourceRows = yield* db.run(
					PG.from(Sources)
						.select(($) => ({ id: $.id, retentionDays: $.retentionDays }))
						.where(($) => [$.orgId.eq(orgId)])
						.orderBy(["id", "asc"]),
				)
				const overrides = policies[0]?.retentionDays ?? NO_OVERRIDES
				const overridden = Arr.filter(sourceRows, (row) => hasRetentionOverrides(row.retentionDays))
				yield* Effect.annotateCurrentSpan({
					"result.rowCount": sourceRows.length,
					"maple.retention.source_overrides": overridden.length,
				})
				return {
					overrides,
					days: organizationRetentionDays(overrides),
					readHorizonDays: readHorizonDays(
						overrides,
						Arr.map(overridden, (row) => row.retentionDays),
					),
					sources: Arr.map(overridden, (row) => ({
						sourceId: row.id,
						overrides: row.retentionDays,
						days: sourceRetentionDays(overrides, row.retentionDays),
					})),
					bounded: policies.length > 0 || overridden.length > 0,
				} satisfies RetentionPolicy
			})

			const get = Effect.fn("RetentionService.get")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				return yield* dbExecute((db) =>
					db.transaction(readPolicy(db, orgId), {
						isolationLevel: "repeatable read",
						accessMode: "read only",
					}),
				)
			})

			// Every organization that set a period, in one snapshot. The read path asks for
			// this instead of one policy per org, so a fan-out over many orgs costs one read.
			const readConfigured = Effect.fn("RetentionService.readConfigured")(function* () {
				const readAtMs = yield* Clock.currentTimeMillis
				const { policies, sources, imports } = yield* dbExecute((db) =>
					db.transaction(
						Effect.all({
							policies: db.run(
								PG.from(OrgRetentionPolicies).select(($) => ({
									orgId: $.orgId,
									retentionDays: $.retentionDays,
								})),
							),
							sources: db.run(
								PG.from(Sources)
									.select(($) => ({ orgId: $.orgId, retentionDays: $.retentionDays }))
									.where(($) => [$.retentionDays.neq(NO_OVERRIDES)]),
							),
							imports: db.run(
								PG.from(Migrations)
									.select(($) => ({
										orgId: $.orgId,
										finishedAt: $.importFinishedAt,
										stoppedAt: $.stoppedAt,
									}))
									.where(($) => [
										PG.or(
											$.importFinishedAt.gte(Num.subtract(readAtMs, IMPORT_MATTERS_MS)),
											$.stoppedAt.gte(Num.subtract(readAtMs, IMPORT_MATTERS_MS)),
										),
									]),
							),
						}),
						{ isolationLevel: "repeatable read", accessMode: "read only" },
					),
				)
				const sourcesByOrg = Arr.groupBy(sources, (row) => row.orgId)
				const overridesByOrg = new Map(Arr.map(policies, (row) => [row.orgId, row.retentionDays]))
				// One that was stopped brought data too.
				const ends = Arr.map(imports, ({ orgId, finishedAt, stoppedAt }) => ({
					orgId,
					endedAt: Num.max(finishedAt ?? stoppedAt ?? 0, stoppedAt ?? finishedAt ?? 0),
				}))
				// Twice per import: as it finishes, and once its last rows can be read.
				const importedByOrg = new Map(
					Arr.map(
						Arr.sortWith(ends, ({ endedAt }) => endedAt, Num.Order),
						({ orgId, endedAt }) => {
							const settledAt = Num.sum(endedAt, IMPORT_SETTLES_MS)
							return [orgId, readAtMs < settledAt ? endedAt : settledAt]
						},
					),
				)
				const orgIds = Arr.dedupe([
					...Arr.map(policies, (row) => row.orgId),
					...Arr.map(sources, (row) => row.orgId),
					...importedByOrg.keys(),
				])
				const orgs = Arr.filter(
					Arr.map(orgIds, (orgId) => {
						const overrides = overridesByOrg.get(orgId) ?? NO_OVERRIDES
						const sourceOverrides = Arr.map(sourcesByOrg[orgId] ?? [], (row) => row.retentionDays)
						const horizon = readHorizonOf({
							bounded: overridesByOrg.has(orgId) || sourceOverrides.length > 0,
							readHorizonDays: readHorizonDays(overrides, sourceOverrides),
						})
						return {
							orgId,
							days: horizon.days,
							configured: horizon.configured,
							...Option.match(Option.fromUndefinedOr(importedByOrg.get(orgId)), {
								onNone: () => undefined,
								onSome: (importedAtMs) => ({ importedAtMs }),
							}),
						}
					}),
					(org) => org.configured.length > 0 || "importedAtMs" in org,
				)
				yield* Effect.annotateCurrentSpan({ "result.rowCount": orgs.length })
				return { readAtMs, orgs }
			})

			// The isolate's copy of the whole set. A set past `freshUntil` stays as the last known.
			const state = yield* ReadHorizonMemo
			const horizonOf = (orgId: OrgId) => state.known?.byOrg.get(orgId) ?? DEFAULT_READ_HORIZON
			// A write knows only the policy. When history was imported stays as it was read.
			const setWritten = (
				byOrg: Map<string, RetentionReadHorizon>,
				orgId: string,
				horizon: RetentionReadHorizon,
			) => {
				const importedAtMs = byOrg.get(orgId)?.importedAtMs
				if (importedAtMs !== undefined) byOrg.set(orgId, { ...horizon, importedAtMs })
				else if (horizon.configured.length > 0) byOrg.set(orgId, horizon)
				else byOrg.delete(orgId)
			}
			// A snapshot read before one of this isolate's writes must not undo it, whichever
			// isolate read it. A write the snapshot is sure to hold is forgotten.
			const withWrites = (byOrg: Map<string, RetentionReadHorizon>, readAtMs: number) => {
				state.written.forEach((write, orgId) => {
					if (Num.sum(write.atMs, READ_HORIZON_WRITE_SKEW_MS) < readAtMs) {
						state.written.delete(orgId)
						return
					}
					setWritten(byOrg, orgId, write.horizon)
				})
				return byOrg
			}

			const loadReadHorizons = Effect.fn("RetentionService.loadReadHorizons")(function* (
				nowMs: number,
			) {
				// A new isolate asks the shared cache before Postgres, unless it is mid fan-out.
				yield* edgeCache
					.getOrCompute(
						{
							bucket: READ_HORIZON_CACHE_BUCKET,
							key: READ_HORIZON_CACHE_KEY,
							ttlSeconds: Num.divideUnsafe(READ_HORIZON_TTL_MS, 1000),
							schema: CachedReadHorizons,
							skipReadWhenSlotsHeld: true,
						},
						readConfigured(),
					)
					.pipe(
						Effect.timeoutOrElse({
							duration: Duration.millis(READ_HORIZON_LOAD_TIMEOUT_MS),
							orElse: () =>
								Effect.fail(
									new RetentionPersistenceError({
										message: "Retention policies took too long to read",
									}),
								),
						}),
						Effect.tap((result) =>
							Effect.annotateCurrentSpan({
								"maple.retention.read_horizon.source": result.hit ? "edge_cache" : "postgres",
								"maple.retention.read_horizon.orgs": result.value.orgs.length,
							}),
						),
						Effect.map((result) => {
							state.known = {
								byOrg: withWrites(
									new Map(
										Arr.map(result.value.orgs, ({ orgId, ...horizon }) => [
											orgId,
											horizon,
										]),
									),
									result.value.readAtMs,
								),
								freshUntil: Num.sum(nowMs, READ_HORIZON_TTL_MS),
							}
						}),
						// A telemetry read must not fail or stall on the policy read: the last known
						// horizons, else the defaults, held from now so a slow database is not asked per read.
						Effect.catchTag("@maple/http/retention/RetentionPersistenceError", (error) =>
							Effect.gen(function* () {
								const failedAtMs = yield* Clock.currentTimeMillis
								yield* Effect.annotateCurrentSpan({
									"maple.retention.read_horizon.source":
										state.known === undefined ? "defaults" : "last_known",
									"maple.retention.read_horizon.error": error.message,
								})
								state.known = {
									byOrg: withWrites(
										state.known?.byOrg ?? new Map<string, RetentionReadHorizon>(),
										0,
									),
									freshUntil: Num.sum(failedAtMs, READ_HORIZON_RETRY_MS),
								}
							}),
						),
						Effect.ensuring(
							Effect.sync(() => {
								state.refreshStartedAt = undefined
							}),
						),
					)
			})

			// No span of its own: a hit is a clock read and a map lookup on every warehouse read.
			const readHorizonAfter = (orgId: OrgId, polls: number): Effect.Effect<RetentionReadHorizon> =>
				Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
					// While another fiber reads the policies, the rest never start a read of their own
					// and never wait on that fiber: it may belong to another request, and its
					// connection with it. They keep the last known horizons, or with none yet they
					// look again shortly, since the defaults would let a bounded org read too far.
					const startedAt = state.refreshStartedAt
					const loading =
						startedAt !== undefined &&
						Num.subtract(nowMs, startedAt) < READ_HORIZON_REFRESH_STALE_MS
					if (state.known !== undefined && (loading || nowMs < state.known.freshUntil)) {
						return Effect.succeed(horizonOf(orgId))
					}
					if (
						loading &&
						Num.multiply(polls, READ_HORIZON_COLD_POLL_MS) < READ_HORIZON_LOAD_TIMEOUT_MS
					) {
						return Effect.flatMap(Effect.sleep(Duration.millis(READ_HORIZON_COLD_POLL_MS)), () =>
							readHorizonAfter(orgId, Num.increment(polls)),
						)
					}
					// Marked here, in the same step as the check, so the next reader sees it.
					state.refreshStartedAt = nowMs
					return Effect.map(loadReadHorizons(nowMs), () => horizonOf(orgId))
				})
			const readHorizon = (orgId: OrgId) => readHorizonAfter(orgId, 0)

			/**
			 * A write is read back by its own instance at once. The shared entry is dropped, so
			 * the others follow as their own copy expires, within the TTL.
			 *
			 * Two writes to one organization can commit side by side, each from a snapshot
			 * without the other, so the policy is read again after the commit and the
			 * read-back that started last is the one kept. A read-back that fails or runs
			 * out of time publishes nothing: the next read loads the policies afresh.
			 */
			const rememberPolicy = (orgId: OrgId, written: RetentionPolicy) =>
				Effect.gen(function* () {
					state.readBacks = Num.increment(state.readBacks)
					const readBack = state.readBacks
					state.latestReadBack.set(orgId, readBack)
					const committed = yield* get(orgId).pipe(
						Effect.timeoutOption(Duration.millis(READ_HORIZON_LOAD_TIMEOUT_MS)),
						Effect.orElseSucceed(() => Option.none<RetentionPolicy>()),
					)
					if (state.latestReadBack.get(orgId) === readBack) {
						if (Option.isSome(committed)) {
							const horizon = readHorizonOf(committed.value)
							state.written.set(orgId, { horizon, atMs: yield* Clock.currentTimeMillis })
							if (state.known !== undefined) setWritten(state.known.byOrg, orgId, horizon)
						} else {
							state.written.delete(orgId)
							if (state.known !== undefined)
								state.known = { byOrg: state.known.byOrg, freshUntil: 0 }
						}
					}
					yield* edgeCache.invalidate({
						bucket: READ_HORIZON_CACHE_BUCKET,
						key: READ_HORIZON_CACHE_KEY,
					})
					return Option.getOrElse(committed, () => written)
				})

			// A write that changed nothing is not remembered: no cache to drop, no horizon moved.
			const afterWrite = (orgId: OrgId, written: RetentionWrite) =>
				written.changed
					? Effect.map(rememberPolicy(orgId, written.policy), (policy): RetentionWrite => ({
							...written,
							policy,
						}))
					: Effect.succeed(written)

			const updateOrganization = Effect.fn("RetentionService.updateOrganization")(function* (
				orgId: OrgId,
				userId: UserId,
				update: (current: RetentionOverrides) => RetentionOverrides,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "tenant.userId": userId })
				const now = yield* Clock.currentTimeMillis
				// The read, the write and the policy it returns commit together under the org's lock.
				const written = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockRetention(db, orgId)
							const stored = yield* db.run(
								PG.from(OrgRetentionPolicies)
									.select(($) => ({ retentionDays: $.retentionDays }))
									.where(($) => [$.orgId.eq(orgId)])
									.limit(1),
							)
							const before = stored[0]?.retentionDays ?? NO_OVERRIDES
							const overrides = yield* validOverrides(update(before))
							// Setting nothing new writes nothing; an org with no row and nothing set stays without one.
							if (sameOverrides(before, overrides)) {
								return {
									before,
									after: overrides,
									policy: yield* readPolicy(db, orgId),
									changed: false,
								}
							}
							yield* db.run(
								PG.insertInto(OrgRetentionPolicies)
									.values({
										orgId,
										retentionDays: overrides,
										createdAt: now,
										updatedAt: now,
										updatedBy: userId,
									})
									.onConflictDoUpdate({
										target: ["orgId"],
										set: () => ({
											retentionDays: overrides,
											updatedAt: now,
											updatedBy: userId,
										}),
									}),
							)
							return {
								before,
								after: overrides,
								policy: yield* readPolicy(db, orgId),
								changed: true,
							}
						}),
					),
				)
				return yield* afterWrite(orgId, written)
			})

			const updateSource = Effect.fn("RetentionService.updateSource")(function* (
				orgId: OrgId,
				userId: UserId,
				sourceId: SourceId,
				update: (current: RetentionOverrides) => RetentionOverrides,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.source.id": sourceId,
				})
				const now = yield* Clock.currentTimeMillis
				const written = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockRetention(db, orgId)
							const stored = yield* db.run(
								PG.from(Sources)
									.select(($) => ({ retentionDays: $.retentionDays }))
									.where(($) => [$.orgId.eq(orgId), $.id.eq(sourceId)])
									.limit(1),
							)
							const row = stored[0]
							if (row === undefined) {
								return yield* new SourceNotFoundError({
									sourceId,
									message: "Source not found",
								})
							}
							const overrides = yield* validOverrides(update(row.retentionDays))
							if (sameOverrides(row.retentionDays, overrides)) {
								return {
									before: row.retentionDays,
									after: overrides,
									policy: yield* readPolicy(db, orgId),
									changed: false,
								}
							}
							// The org row marks the org as bounded, so it stays so once every source inherits again.
							yield* db.run(
								PG.insertInto(OrgRetentionPolicies)
									.values({
										orgId,
										retentionDays: NO_OVERRIDES,
										createdAt: now,
										updatedAt: now,
										updatedBy: userId,
									})
									.onConflictDoNothing(),
							)
							yield* setSourceRetention(db, orgId, sourceId, overrides, userId, now)
							return {
								before: row.retentionDays,
								after: overrides,
								policy: yield* readPolicy(db, orgId),
								changed: true,
							}
						}),
					),
				)
				return yield* afterWrite(orgId, written)
			})

			/** Replaces what the organization set. */
			const setOrganization = (orgId: OrgId, userId: UserId, overrides: RetentionOverrides) =>
				Effect.map(
					updateOrganization(orgId, userId, () => overrides),
					(written) => written.policy,
				)

			/** Replaces one source's overrides; an empty set makes it inherit again. */
			const setSource = (
				orgId: OrgId,
				userId: UserId,
				sourceId: SourceId,
				overrides: RetentionOverrides,
			) =>
				Effect.map(
					updateSource(orgId, userId, sourceId, () => overrides),
					(written) => written.policy,
				)

			return {
				get,
				readHorizon,
				setOrganization,
				setSource,
				updateOrganization,
				updateSource,
			} satisfies RetentionServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}

/** A fresh per-build read horizon memo for tests, mirroring one per isolate. */
export const TestReadHorizonMemoLive = Layer.sync(ReadHorizonMemo, makeReadHorizonMemo)
