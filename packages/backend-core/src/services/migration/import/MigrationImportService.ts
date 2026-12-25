// The poller's turn on one migration: finds services that went live, then imports what may be
// imported, a bounded amount per turn. Everything it knows is in the tables, so a turn that dies is
// repeated by the next one from the last batch the gateway took.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationDays,
	MigrationFiles,
	MigrationPullRequests,
	Migrations,
	MigrationServices,
	MigrationTools,
	type MigrationFileRow,
	type MigrationRow,
	type MigrationServiceRow,
} from "@maple/db/tables"
import {
	MIGRATION_DAY_MS,
	type MigrationFileSignal,
	type MigrationImportState,
	MigrationUnavailableError,
} from "@maple/domain/migration/model"
import { historyEndsOf, utcDayOf } from "@maple/domain/migration/history-range"
import { firstLiveAt, movingServices, serviceLiveSince } from "@maple/domain/migration/next-step"
import type { RetentionDaysBySignal } from "@maple/domain/retention"
import type { MigrationId, OrgId } from "@maple/primitives"
import { MigrationUploadBucket } from "@maple/backend-platform/bindings"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Number as Num,
	Option,
	Ref,
	Result,
	Stream,
	String as Str,
} from "effect"
import { MigrationEmailService } from "../MigrationEmailService"
import { decodeMigrationLine } from "./check-file"
import {
	isExpired,
	loadImportedDays,
	nextCountAt,
	readImportedCounts,
	saveImportedCounts,
	weeksOf,
} from "./count-imported"
import { isPageView } from "./events-to-rows"
import { migrationFileLines } from "./file-lines"
import type { GatewayAnswer } from "./gateway"
import { type MigrationActivityLine, writeActivity } from "../migration-activity"
import { finishWhenDone } from "../migration-end"
import { type ImportBatch, MigrationBatchImporter } from "./MigrationBatchImporter"
import {
	claimFile,
	countRefusedFiles,
	dropFilesOfDay,
	dropMissingFile,
	failFile,
	finishFile,
	forgetObjects,
	loadFilesOfDay,
	saveFileProgress,
	sumImportedFiles,
} from "./import-files"
import { type ImportDay, keyOf, planImport } from "./import-plan"
import { loadImportedBefore, readKnownDays, saveKnownDays } from "./known-days"
import { liveSearchOf, nextFull, readLiveServices, saveLiveServices } from "./live-detection"
import { migrationUploadPrefix } from "./object-key"

const SECOND_MS = 1000
const MINUTE_MS = 60_000

/** Outlives the longest turn: the entity ends one after 4 minutes. */
const LEASE_MS = Num.multiply(5, MINUTE_MS)
/** After this long no further batch is started. */
const TURN_MS = Num.multiply(2, MINUTE_MS)
/**
 * Between two turns of an import. A turn takes at most one day per signal, and the warehouse refuses
 * an insert of more than 30 days, so days must not reach it faster than it writes them.
 */
const NEXT_DAY_MS = Num.multiply(15, SECOND_MS)
/** Before the next try of a turn that could not begin. */
const RETRY_MS = MINUTE_MS
/** While the import waits for uploads, for the last services or for a warehouse that does not answer. */
const WAIT_MS = Num.multiply(5, MINUTE_MS)
/** Between two tries while the plan takes no more, or of the rest of an ended migration's days. */
const LIMIT_RETRY_MS = Num.multiply(10, MINUTE_MS)
const BACKOFF_MAX_MS = Num.multiply(60, MINUTE_MS)
/** How long the rest of a begun day is tried after the end of its migration. */
const FINISH_DAYS_FOR_MS = MIGRATION_DAY_MS
/** Failures in a row before the import gives up: about four hours of a gateway that is down. */
const MAX_OUTAGES = 8
/** Batches refused in a row before the import gives up. A single one is skipped, so it never blocks the rest. */
const MAX_REFUSED_BATCHES = 5

const BATCH_RECORDS = 2000
const BATCH_CHARS = 2_000_000
const ISSUES_PER_BATCH = 50

const earliest = (a: number | null, b: number | null) => (a === null || b === null ? (a ?? b) : Num.min(a, b))

/** A minute, doubled per failure in a row, up to an hour. */
const backoffMs = (failures: number) => Num.min(BACKOFF_MAX_MS, Num.multiply(MINUTE_MS, 2 ** failures))

const isEnded = ({ finishedAt, stoppedAt }: MigrationRow) => finishedAt !== null || stoppedAt !== null

export interface MigrationImportServiceApi {
	/** One turn. Answers when the next one is due, or null when nothing is left to wait for. */
	readonly run: (
		orgId: OrgId,
		id: MigrationId,
	) => Effect.Effect<{ readonly nextAtMs: number | null }, MigrationUnavailableError>
}

/** Why a turn stops before everything is imported. `null` goes on. */
type Stop =
	| { readonly _tag: "TimeIsUp" }
	| { readonly _tag: "Paused" }
	/** The agent is sending the day again, or has to: nothing more of it until it is complete. */
	| { readonly _tag: "DayChanged" }
	| Exclude<GatewayAnswer, { readonly _tag: "Taken" }>
	| null

/** Runs these one after the other, until one says why to stop. */
const untilStopped = <A, E, E2>(steps: Stream.Stream<A, E>, run: (step: A) => Effect.Effect<Stop, E2>) =>
	steps.pipe(
		Stream.mapEffect(run),
		Stream.filter((stop) => stop !== null),
		Stream.runHead,
		Effect.map(Option.getOrNull),
	)

const SIGNAL_WORDS = {
	logs: ["log", "logs"],
	traces: ["span", "spans"],
	metrics: ["metric point", "metric points"],
	events: ["event", "events"],
	issues: ["issue", "issues"],
} as const satisfies Record<MigrationFileSignal, readonly [string, string]>

const amount = (count: number) => count.toLocaleString("en-US")
const amountOf = (count: number, signal: MigrationFileSignal) =>
	`${amount(count)} ${SIGNAL_WORDS[signal][count === 1 ? 0 : 1]}`

/** Page views have a path of their own at the gateway. A batch is one request, so each has its own checkpoint. */
const eventBatchesOf = (lines: ReadonlyArray<string>) => {
	const [pageViews, others] = Arr.partition(lines, (line) =>
		Result.match(decodeMigrationLine("events", line), {
			onFailure: () => false,
			onSuccess: (record) => record.type === "event" && isPageView(record),
		})
			? Result.succeed(line)
			: Result.fail(line),
	)
	return Arr.filter([pageViews, others], (batch) => batch.length > 0)
}

/** Groups a file's lines the same way every time, so "batch 7" means the same lines after a restart. */
const batchesOf = (compressed: Uint8Array, signal: MigrationFileSignal) =>
	Stream.suspend(() => {
		let open: Array<string> = []
		let chars = 0
		const maxRecords = signal === "issues" ? ISSUES_PER_BATCH : BATCH_RECORDS
		const close = () => {
			const batch = open
			open = []
			chars = 0
			return batch
		}
		return migrationFileLines(compressed).pipe(
			Stream.map(({ lines }) => {
				const full: Array<ReadonlyArray<string>> = []
				Arr.forEach(lines, ({ text }) => {
					if (text === null) return
					open.push(text)
					chars = Num.sum(chars, text.length)
					if (open.length >= maxRecords || chars >= BATCH_CHARS) full.push(close())
				})
				return full
			}),
			Stream.flattenIterable,
			Stream.concat(Stream.suspend(() => (open.length > 0 ? Stream.succeed(close()) : Stream.empty))),
			Stream.map((batch) => (signal === "events" ? eventBatchesOf(batch) : [batch])),
			Stream.flattenIterable,
			Stream.zipWithIndex,
		)
	})

/** Enough reasons to act on. The rest of a file is rarely refused for new ones. */
const REASONS_MAX_CHARS = 1000

/** The importer's progress in words, for the file's `error`: why records of it are missing in Maple. */
const withRefusals = (error: string | null, refusals: ReadonlyArray<string>): string | null =>
	Arr.reduce(refusals, error, (text, reason) => {
		if (text === null) return reason
		return Str.includes(reason)(text) || text.length > REASONS_MAX_CHARS ? text : `${text} ${reason}`
	})

/** Migrations that need a turn from time to time: open ones, and ended ones with files left to delete. */
export const listDueMigrations = (db: MapleDb) =>
	Effect.gen(function* () {
		const open = yield* db.run(
			PG.from(Migrations)
				.select("orgId", "id")
				.where(($) => [$.finishedAt.isNull(), $.stoppedAt.isNull()]),
		)
		const ended = yield* db.run(
			PG.from(MigrationFiles, "f")
				.innerJoin(Migrations, "m", (file, migration) => file.migrationId.eq(migration.id))
				.select(($) => ({ orgId: $.orgId, id: $.migrationId }))
				.where(($) => [
					$.objectKey.isNotNull(),
					PG.or($.m.finishedAt.isNotNull(), $.m.stoppedAt.isNotNull()),
				])
				.groupBy("orgId", "id"),
		)
		return [...open, ...ended]
	})

export class MigrationImportService extends Context.Service<
	MigrationImportService,
	MigrationImportServiceApi
>()("@maple/backend/migration/MigrationImportService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const batches = yield* MigrationBatchImporter
		const bucket = yield* MigrationUploadBucket
		const emails = yield* MigrationEmailService
		const featureFlags = yield* OrganizationFeatureFlagsService
		const retention = yield* RetentionService
		const warehouse = yield* WarehouseQueryService
		const unavailable = (operation: string) => (error: { readonly message: string }) =>
			new MigrationUnavailableError({ message: error.message, operation, cause: error })
		const dbExecute = makeDbExecute(database, "MigrationImportService", unavailable("postgres"))

		const updateMigration = (migration: MigrationRow, set: PG.UpdateSetOf<typeof Migrations>) =>
			dbExecute((db) =>
				db.run(
					PG.update(Migrations)
						.set(set)
						.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
				),
			)

		/** Moves the import on, unless a person paused or ended it meanwhile. Answers whether it did. */
		const moveImport = (
			migration: MigrationRow,
			from: ReadonlyArray<MigrationImportState>,
			set: PG.UpdateSetOf<typeof Migrations>,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(Migrations)
						.set(set)
						.where(($) => [
							$.orgId.eq(migration.orgId),
							$.id.eq(migration.id),
							$.importState.in_(...from),
							$.finishedAt.isNull(),
							$.stoppedAt.isNull(),
						])
						.returning("id"),
				),
			).pipe(Effect.map((rows) => rows.length > 0))

		const tell = (migration: MigrationRow, line: MigrationActivityLine) =>
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				dbExecute((db) => writeActivity(db, migration, "maple", now, [line])),
			)

		/** Removes every stored file of a migration that is over. */
		const cleanUp = Effect.fn("MigrationImport.cleanUp")(function* (migration: MigrationRow) {
			const prefix = migrationUploadPrefix(migration.orgId, migration.id)
			const deletePage: Effect.Effect<number, MigrationUnavailableError> = bucket
				.list({ prefix, limit: 1000 })
				.pipe(
					Effect.flatMap(({ objects, truncated }) =>
						Effect.as(
							bucket.delete(Arr.map(objects, (object) => object.key)),
							truncated ? objects.length : 0,
						),
					),
					Effect.mapError(unavailable("bucket")),
				)
			yield* Effect.repeat(deletePage, { until: (left) => left === 0 })
			yield* dbExecute((db) => forgetObjects(db, migration))
		})

		const claim = (orgId: OrgId, id: MigrationId, now: number) =>
			dbExecute((db) =>
				db.run(
					PG.update(Migrations)
						.set({ leaseUntil: Num.sum(now, LEASE_MS) })
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(id),
							PG.or($.leaseUntil.isNull(), $.leaseUntil.lt(now)),
						])
						.returning(),
				),
			).pipe(Effect.map(Arr.head))

		const release = (migration: MigrationRow) =>
			dbExecute((db) =>
				db.run(
					PG.update(Migrations)
						.set({ leaseUntil: null })
						.where(($) => [
							$.orgId.eq(migration.orgId),
							$.id.eq(migration.id),
							// Not the lease of a turn that began after this one's ran out.
							$.leaseUntil.eq(migration.leaseUntil ?? 0),
						]),
				),
			).pipe(
				Effect.catch((error) =>
					Effect.logWarning("Migration import: the lease was not given back and runs out", error),
				),
			)

		const loadFacts = (migration: MigrationRow) =>
			dbExecute((db) =>
				Effect.all({
					tools: db.run(
						PG.from(MigrationTools)
							.select()
							.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
					),
					services: db.run(
						PG.from(MigrationServices)
							.select()
							.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
					),
					pullRequests: db.run(
						PG.from(MigrationPullRequests)
							.select()
							.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
					),
					completeDays: db.run(
						PG.from(MigrationDays)
							.select("tool", "signal", "day")
							.where(($) => [
								$.orgId.eq(migration.orgId),
								$.migrationId.eq(migration.id),
								$.parts.isNotNull(),
							]),
					),
					pending: db.run(
						PG.from(MigrationFiles)
							.select("tool", "signal", "day", "state")
							.where(($) => [
								$.orgId.eq(migration.orgId),
								$.migrationId.eq(migration.id),
								$.state.neq("imported"),
							])
							.groupBy("tool", "signal", "day", "state"),
					),
				}),
			)

		const deleteObject = (file: MigrationFileRow) =>
			file.objectKey === null
				? Effect.void
				: // What stays behind is removed when the migration ends.
					bucket
						.delete([file.objectKey])
						.pipe(
							Effect.catch((error) =>
								Effect.logWarning("Deleting an imported migration file failed").pipe(
									Effect.annotateLogs({ cause: error.message }),
								),
							),
						)

		/** Later migrations leave these days out, so a person has to know that they are not whole. */
		const tellPartial = (migration: MigrationRow, days: ReadonlyArray<ImportDay>) =>
			Effect.forEach(
				// Issues are sent whole again each time.
				Arr.filter(days, ({ signal }) => signal !== "issues"),
				({ signal, day }) =>
					tell(migration, {
						tone: "warn",
						text: `Only a part of the ${signal} of ${day} is in Maple`,
					}),
				{ discard: true },
			)

		const dropDay = (migration: MigrationRow, day: ImportDay, now: number) =>
			Effect.gen(function* () {
				const { files, isPartial } = yield* dbExecute((db) =>
					db.transaction(dropFilesOfDay(db, migration, day, now)),
				)
				yield* Effect.forEach(files, deleteObject, { discard: true })
				if (isPartial) yield* tellPartial(migration, [day])
			})

		const withFound = <A extends { readonly service: string }>(
			services: ReadonlyArray<MigrationServiceRow>,
			found: ReadonlyArray<A>,
			change: (found: A) => Partial<MigrationServiceRow>,
		) =>
			Arr.map(services, (service) =>
				Option.match(
					Arr.findFirst(found, (one) => one.service === service.service),
					{ onNone: () => service, onSome: (one) => ({ ...service, ...change(one) }) },
				),
			)

		/**
		 * Looks for services that went live. Each new one moves the end of the history, so the days Maple
		 * already has are looked up again with it. A warehouse that does not answer costs only this look.
		 */
		const detectLive = Effect.fnUntraced(function* (
			migration: MigrationRow,
			services: ReadonlyArray<MigrationServiceRow>,
			search: ReturnType<typeof liveSearchOf>,
			now: number,
		) {
			const before = { services, liveLookedAt: migration.liveLookedAt }
			if (search === null || search.dueAt > now) return before
			return yield* Effect.gen(function* () {
				const found = yield* readLiveServices(warehouse, migration.orgId, search, now)
				const live = withFound(services, found, ({ liveSince }) => ({ liveSince }))
				const firstLive = firstLiveAt(movingServices(live))
				const known =
					migration.importStartedAt !== null &&
					firstLive !== null &&
					Arr.some(found, ({ isNew }) => isNew)
						? yield* readKnownDays(warehouse, migration, live, {
								...(yield* dbExecute((db) => loadImportedBefore(db, migration))),
								retention: (yield* retention.get(migration.orgId)).days,
								firstLive,
								now,
							})
						: []
				yield* dbExecute((db) =>
					db.transaction(
						Effect.all(
							[
								saveLiveServices(db, migration, found, now),
								saveKnownDays(db, migration, known, now),
								db.run(
									PG.update(Migrations)
										.set({ liveLookedAt: now })
										.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
								),
							],
							{ discard: true },
						),
					),
				)
				return {
					services: withFound(live, known, ({ knownDays }) => ({ knownDays })),
					liveLookedAt: now,
				}
			}).pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning("Looking for a migration's live services failed").pipe(
						Effect.annotateLogs({
							orgId: migration.orgId,
							migrationId: migration.id,
							cause,
						}),
						Effect.as(before),
					),
				),
			)
		})

		/**
		 * The services with the days Maple already has of them, looked up when the import begins and for
		 * a service reported later. A service that does not count as live may send all the same, so it is
		 * looked up again before the days from the switch on. Null when the warehouse does not answer:
		 * without them nothing may be imported, or it would be there twice.
		 */
		const withKnownDays = Effect.fnUntraced(function* (
			migration: MigrationRow,
			services: ReadonlyArray<MigrationServiceRow>,
			importable: ReadonlyArray<ImportDay>,
			context: Omit<Parameters<typeof readKnownDays>[3], "firstLive">,
		) {
			const firstLive = firstLiveAt(historyEndsOf(migration, movingServices(services)))
			if (firstLive === null) return services
			const switchDay = utcDayOf(firstLive)
			const isAfterSwitch = Arr.some(
				importable,
				({ signal, day }) => signal !== "issues" && day >= switchDay,
			)
			const open = Arr.filter(
				services,
				({ knownDays, liveSince }) =>
					migration.importStartedAt === null ||
					knownDays === null ||
					(isAfterSwitch && serviceLiveSince(liveSince) === null),
			)
			if (open.length === 0) return services
			const found = yield* readKnownDays(warehouse, migration, open, { ...context, firstLive }).pipe(
				Effect.tap((known) =>
					dbExecute((db) => db.transaction(saveKnownDays(db, migration, known, context.now))),
				),
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning("Looking up the days Maple already has failed").pipe(
						Effect.annotateLogs({ orgId: migration.orgId, migrationId: migration.id, cause }),
						Effect.as(null),
					),
				),
			)
			return found === null ? null : withFound(services, found, ({ knownDays }) => ({ knownDays }))
		})

		/** Read before every batch: a pause or stop takes effect after the current one. */
		const readMigration = (orgId: OrgId, id: MigrationId) =>
			dbExecute((db) =>
				db.run(
					PG.from(Migrations)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(id)]),
				),
			).pipe(Effect.map(Arr.head))

		interface Turn {
			readonly migration: MigrationRow
			readonly importBatch: ImportBatch
			readonly endsAt: number
			/** Batches the gateway refused since it last took one. */
			readonly refusedInARow: Ref.Ref<number>
		}

		/** The gateway takes data again: forgets earlier failures and the limit. */
		const clearTrouble = (migration: MigrationRow, isMetered: boolean) =>
			Effect.gen(function* () {
				const isOverLimit = migration.needsCard && !isMetered
				if (migration.consecutiveFailures === 0 && migration.needsCard === isOverLimit) return
				yield* updateMigration(migration, {
					consecutiveFailures: 0,
					nextAttemptAt: null,
					needsCard: isOverLimit,
				})
				if (migration.needsCard && !isOverLimit) {
					yield* tell(migration, {
						tone: "ok",
						text: "The import goes on: the plan takes more data",
					})
				}
			})

		/** Imports a file from where it stopped. The row moves on only after the gateway has a batch. */
		const importFile = Effect.fn("MigrationImport.importFile")(function* (
			turn: Turn,
			file: MigrationFileRow,
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.org_id": file.orgId,
				"maple.migration.id": file.migrationId,
				"maple.migration.tool": file.tool,
				"maple.migration.signal": file.signal,
				"maple.migration.day": file.day,
				"maple.migration.part": file.part,
				"maple.migration.file.records": file.records,
				"maple.migration.file.batches_before": file.importedBatches,
			})
			const object =
				file.objectKey === null
					? Option.none<Uint8Array>()
					: yield* bucket.getBytes(file.objectKey).pipe(Effect.mapError(unavailable("bucket")))
			if (Option.isNone(object)) {
				const goneAt = yield* Clock.currentTimeMillis
				const isGone = yield* dbExecute((db) => db.transaction(dropMissingFile(db, file, goneAt)))
				// `finishBegunDays` says itself which days are not whole.
				if (isGone && !isEnded(turn.migration)) {
					yield* file.importedRecords > 0 && file.signal !== "issues"
						? tellPartial(turn.migration, [file])
						: tell(turn.migration, {
								tone: "warn",
								text: `Part ${file.part} of the ${file.signal} of ${file.day} is missing and has to be sent again`,
							})
				}
				return { _tag: "DayChanged" } as const
			}

			const claimed = yield* dbExecute((db) => db.transaction(claimFile(db, file)))
			if (Option.isNone(claimed)) return { _tag: "DayChanged" } as const
			const started = claimed.value
			let row = started

			const importNext = Effect.fnUntraced(function* (lines: ReadonlyArray<string>, index: number) {
				if (index < started.importedBatches) return null
				const startsAt = yield* Clock.currentTimeMillis
				if (startsAt >= turn.endsAt) return { _tag: "TimeIsUp" } as const
				const current = yield* readMigration(file.orgId, file.migrationId)
				const migration = Option.getOrNull(current)
				if (migration === null || (migration.importState === "paused" && !isEnded(migration))) {
					return { _tag: "Paused" } as const
				}
				const { stop, counts, refusal, isTaken, isMetered } = yield* turn.importBatch(file, lines)
				if (counts === null) return stop
				const next = {
					importedBatches: Num.increment(row.importedBatches),
					importedRecords: Num.sum(row.importedRecords, counts.imported),
					cutRecords: Num.sum(row.cutRecords, counts.cut),
					refusedRecords: Num.sum(row.refusedRecords, counts.refused),
					error: withRefusals(row.error, counts.refusals),
				}
				yield* Clock.currentTimeMillis.pipe(
					Effect.flatMap((updatedAt) =>
						dbExecute((db) => saveFileProgress(db, file, { ...next, updatedAt })),
					),
					// Also when the turn is being ended: the gateway has the batch.
					Effect.uninterruptible,
				)
				row = { ...row, ...next }
				if (isTaken) {
					yield* Ref.set(turn.refusedInARow, 0)
					yield* clearTrouble(migration, isMetered)
				}
				if (refusal === null) return null
				const refusedInARow = yield* Ref.updateAndGet(turn.refusedInARow, Num.increment)
				return refusedInARow < MAX_REFUSED_BATCHES
					? null
					: ({ _tag: "Failed", message: refusal, isRefusal: true } as const)
			})

			const stop = yield* untilStopped(batchesOf(object.value, file.signal), ([lines, index]) =>
				importNext(lines, index),
			).pipe(
				// Checked when it was uploaded, so this is a bucket that answered with something else.
				Effect.catchTag("@maple/http/errors/MigrationInvalidError", (error) =>
					Effect.succeed<Stop>({ _tag: "Failed", message: error.message, isRefusal: false }),
				),
			)
			yield* Effect.annotateCurrentSpan({
				"maple.migration.file.batches": row.importedBatches,
				"maple.migration.file.imported_records": row.importedRecords,
				"maple.migration.file.cut_records": row.cutRecords,
				"maple.migration.file.refused_records": row.refusedRecords,
				"maple.migration.file.stopped_by": stop?._tag ?? "end",
			})
			if (stop !== null) return stop
			const importedAt = yield* Clock.currentTimeMillis
			yield* dbExecute((db) => finishFile(db, file, importedAt))
			yield* deleteObject(file)
			return null
		})

		/** Waits and tries again, or gives up: after an outage of hours, or when everything is refused. */
		const handleFailure = Effect.fnUntraced(function* (
			migration: MigrationRow,
			file: MigrationFileRow,
			failure: Extract<GatewayAnswer, { readonly _tag: "Failed" }>,
			toolName: string,
		) {
			const now = yield* Clock.currentTimeMillis
			const failures = Num.increment(migration.consecutiveFailures)
			yield* Effect.logWarning("Importing a migration file failed").pipe(
				Effect.annotateLogs({
					orgId: migration.orgId,
					migrationId: migration.id,
					failures,
					refusal: failure.isRefusal,
					cause: failure.message,
				}),
			)
			if (!failure.isRefusal && failures < MAX_OUTAGES) {
				yield* updateMigration(migration, {
					consecutiveFailures: failures,
					nextAttemptAt: Num.sum(now, backoffMs(failures)),
				})
				return
			}
			const isReplaceable = yield* dbExecute((db) => failFile(db, file, failure.message, now))
			const what = `${toolName} ${file.signal} of ${file.day}`
			// The same file would be refused again.
			const correct = isReplaceable
				? ". Ask your agent to correct that day and to send it again, then try again."
				: ""
			const importError = failure.isRefusal
				? `Maple could not take the ${what}. The answer was: ${failure.message}${correct}`
				: `Maple tried to import the ${what} ${failures} times and got no answer it could use. The last one was: ${failure.message}`
			// From zero again, so a resume gets as many tries.
			const isStopped = yield* moveImport(migration, ["waiting", "running", "done"], {
				importState: "failed",
				importError,
				consecutiveFailures: 0,
				nextAttemptAt: null,
				// Another problem than the one an email may have gone out about.
				silentEmailAt: null,
			})
			if (!isStopped) return
			yield* tell(migration, { tone: "problem", text: "The import stopped", detail: importError })
		})

		/** Notes in the row when to go on. */
		const handleStop = Effect.fnUntraced(function* (
			{ orgId, id }: MigrationRow,
			file: MigrationFileRow,
			stop: NonNullable<Stop>,
			toolName: string,
		) {
			// Read again: the batches before this one may have cleared earlier failures.
			const current = yield* readMigration(orgId, id)
			const migration = Option.getOrNull(current)
			if (migration === null) return
			const now = yield* Clock.currentTimeMillis
			switch (stop._tag) {
				case "Failed":
					return yield* handleFailure(migration, file, stop, toolName)
				case "Busy":
					return yield* updateMigration(migration, { nextAttemptAt: Num.sum(now, stop.waitMs) })
				case "OverLimit": {
					yield* updateMigration(migration, {
						needsCard: true,
						nextAttemptAt: Num.sum(now, LIMIT_RETRY_MS),
					})
					if (migration.needsCard) return
					return yield* tell(migration, {
						tone: "warn",
						text: "The import waits: the plan takes no more data",
					})
				}
				case "TimeIsUp":
				case "Paused":
				case "DayChanged":
			}
		})

		/** Every file of one day. Returns why it stopped early. */
		const importDay = Effect.fnUntraced(function* (turn: Turn, day: ImportDay, toolName: string) {
			const current = yield* readMigration(turn.migration.orgId, turn.migration.id)
			if (Option.isNone(current) || isEnded(current.value)) return { _tag: "Paused" } as const
			const files = yield* dbExecute((db) => loadFilesOfDay(db, turn.migration, day))
			return yield* untilStopped(Stream.fromIterable(files), (file) =>
				Effect.tap(importFile(turn, file), (stop) =>
					stop === null ? Effect.void : handleStop(turn.migration, file, stop, toolName),
				),
			)
		})

		const finishImport = Effect.fnUntraced(function* (migration: MigrationRow, now: number) {
			const totals = yield* dbExecute((db) => sumImportedFiles(db, migration))
			const imported = Arr.filter(totals, (total) => total.imported > 0)
			const cut = Num.sumAll(Arr.map(totals, (total) => total.cut))
			const refused = Num.sumAll(Arr.map(totals, (total) => total.refused))
			const isFinished = yield* moveImport(migration, ["waiting", "running"], {
				importState: "done",
				importStartedAt: migration.importStartedAt ?? now,
				importFinishedAt: now,
				importError: null,
				consecutiveFailures: 0,
				nextAttemptAt: null,
				needsCard: false,
			})
			if (!isFinished) return
			const notes = [
				...(cut > 0
					? [`${amount(cut)} records were left out because Maple has that time already.`]
					: []),
				...(refused > 0 ? [`${amount(refused)} records were refused.`] : []),
			]
			yield* tell(migration, {
				tone: "ok",
				text:
					imported.length === 0
						? "There was no history to import"
						: `Imported the history: ${Arr.join(
								Arr.map(imported, (total) => amountOf(total.imported, total.signal)),
								", ",
							)}`,
				...(notes.length > 0 ? { detail: Arr.join(notes, " ") } : undefined),
			})
		})

		/** Counts what arrived in Maple of an import that is done. Answers when to count again. */
		const countImported = Effect.fnUntraced(function* (
			migration: MigrationRow,
			finishedAt: number,
			kept: RetentionDaysBySignal,
			now: number,
		) {
			const loadOpen = Effect.map(
				dbExecute((db) => loadImportedDays(db, migration)),
				Arr.filter((day) => nextCountAt(day, finishedAt) !== null),
			)
			const open = yield* loadOpen
			if (open.length === 0) return null
			const due = Arr.filter(
				open,
				(day) => !isExpired(day, kept, now) && (nextCountAt(day, finishedAt) ?? now) <= now,
			)
			const endsAt = Num.sum(now, TURN_MS)
			yield* untilStopped(Stream.fromIterable(weeksOf(due)), (days) =>
				Effect.gen(function* () {
					const countedAt = yield* Clock.currentTimeMillis
					if (countedAt >= endsAt) return { _tag: "TimeIsUp" } as const
					// A count that fails is one of the looks too, and leaves the days without a number.
					const counted = yield* readImportedCounts(warehouse, migration, days).pipe(
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.logWarning("Counting a migration's imported rows failed").pipe(
								Effect.annotateLogs({
									orgId: migration.orgId,
									migrationId: migration.id,
									cause,
								}),
								Effect.as(Arr.map(days, (day) => ({ ...day, mapleRecords: null }))),
							),
						),
					)
					yield* dbExecute((db) =>
						db.transaction(saveImportedCounts(db, migration, counted, countedAt)),
					)
					return null
				}),
			)
			const left = yield* loadOpen
			const next = Arr.getSomes(
				Arr.map(
					Arr.filter(left, (day) => !isExpired(day, kept, now)),
					(day) => Option.fromNullOr(nextCountAt(day, finishedAt)),
				),
			)
			if (!Arr.isReadonlyArrayNonEmpty(next)) return null
			const nextAt = Arr.min(next, Num.Order)
			return nextAt > now ? nextAt : nextFull(WAIT_MS, now)
		})

		const takeTurn = Effect.fnUntraced(function* (migration: MigrationRow, now: number) {
			const facts = yield* loadFacts(migration)
			const search = liveSearchOf(migration, facts.services, facts.pullRequests, now)
			const live = yield* detectLive(migration, facts.services, search, now)
			const nextSearch = liveSearchOf(
				{ ...migration, liveLookedAt: live.liveLookedAt },
				live.services,
				facts.pullRequests,
				now,
			)
			const isAgentAround =
				migration.agentLastSeenAt !== null &&
				Num.subtract(now, migration.agentLastSeenAt) < MIGRATION_DAY_MS
			// Due already when this look failed.
			const lookAgainAt =
				nextSearch === null ? null : Num.max(nextSearch.dueAt, nextFull(RETRY_MS, now))
			if (migration.importState === "paused" || migration.importState === "failed") return lookAgainAt
			if (migration.nextAttemptAt !== null && migration.nextAttemptAt > now) {
				return earliest(migration.nextAttemptAt, lookAgainAt)
			}

			const { days: kept } = yield* retention
				.get(migration.orgId)
				.pipe(Effect.mapError(unavailable("retention")))
			const plan = planImport({ ...facts, services: live.services, migration, retention: kept, now })
			yield* Effect.annotateCurrentSpan({
				"maple.migration.days_importable": plan.importable.length,
				"maple.migration.days_unwanted": plan.unwanted.length,
			})
			yield* Effect.forEach(plan.unwanted, (day) => dropDay(migration, day, now), { discard: true })
			if (plan.isComplete && migration.importState !== "done") yield* finishImport(migration, now)
			if (plan.importable.length === 0) {
				if (!plan.isComplete && migration.importState !== "done") {
					return earliest(lookAgainAt, isAgentAround ? nextFull(WAIT_MS, now) : null)
				}
				const countAt = yield* countImported(migration, migration.importFinishedAt ?? now, kept, now)
				return earliest(lookAgainAt, countAt)
			}

			const importedBefore = yield* dbExecute((db) => loadImportedBefore(db, migration))
			const services = yield* withKnownDays(migration, live.services, plan.importable, {
				retention: kept,
				own: importedBefore.own,
				earlier: importedBefore.earlier,
				now,
			})
			if (services === null) return nextFull(RETRY_MS, now)
			if (migration.importStartedAt === null) {
				const isStarted = yield* moveImport(migration, ["waiting", "running"], {
					importState: "running",
					importStartedAt: now,
				})
				if (!isStarted) return lookAgainAt
				yield* tell(migration, { tone: "info", text: "Started importing the history" })
			}
			const importBatch = yield* batches.open({
				migration,
				services,
				earlier: importedBefore.earlier,
			})
			const refusedBefore = yield* dbExecute((db) =>
				countRefusedFiles(db, migration, MAX_REFUSED_BATCHES),
			)
			const turn: Turn = {
				migration,
				importBatch,
				endsAt: Num.sum(now, TURN_MS),
				refusedInARow: yield* Ref.make(refusedBefore),
			}
			const history = Arr.filter(plan.importable, ({ signal }) => signal !== "issues")
			const due = history.length > 0 ? history : plan.importable
			// The newest day of each signal: they go to different tables, so the warehouse sees one day of each.
			const batch = Arr.filter(due, ({ signal, day }) =>
				Option.exists(
					Arr.findFirst(due, (first) => first.signal === signal),
					(first) => first.day === day,
				),
			)
			const stop = yield* untilStopped(Stream.fromIterable(batch), (day) =>
				importDay(
					turn,
					day,
					Option.match(
						Arr.findFirst(facts.tools, (tool) => tool.tool === day.tool),
						{ onNone: () => day.tool, onSome: ({ name }) => name },
					),
				),
			)
			if (stop === null || stop._tag === "TimeIsUp" || stop._tag === "DayChanged") {
				const endedAt = yield* Clock.currentTimeMillis
				yield* updateMigration(migration, {
					nextAttemptAt: Num.sum(endedAt, NEXT_DAY_MS),
					// Days that came after the end: results cached before now don't hold them.
					...(migration.importState === "done" ? { importFinishedAt: endedAt } : undefined),
				})
			}
			const after = yield* readMigration(migration.orgId, migration.id)
			return earliest(Option.getOrNull(after)?.nextAttemptAt ?? null, lookAgainAt)
		})

		/**
		 * The rest of the days a migration had begun when it ended. A later migration leaves out every day
		 * this one brought anything of, so a half day would stay a gap. Answers when to go on, or null:
		 * all of them are in, or the rest was refused or found no way in for a day.
		 */
		const finishBegunDays = Effect.fn("MigrationImport.finishBegunDays")(function* (
			migration: MigrationRow,
			now: number,
		) {
			const facts = yield* loadFacts(migration)
			const importedBefore = yield* dbExecute((db) => loadImportedBefore(db, migration))
			const pending = new Set(Arr.map(facts.pending, keyOf))
			const complete = new Set(Arr.map(facts.completeDays, keyOf))
			const half = Arr.filter(importedBefore.own, (day) => pending.has(keyOf(day)))
			const begun = Arr.filter(half, (day) => complete.has(keyOf(day)))
			yield* Effect.annotateCurrentSpan({
				"maple.org_id": migration.orgId,
				"maple.migration.id": migration.id,
				"maple.migration.days_begun": begun.length,
			})
			if (half.length === 0) return null
			const turn: Turn = {
				migration,
				importBatch: yield* batches.open({
					migration,
					services: facts.services,
					earlier: importedBefore.earlier,
				}),
				endsAt: Num.sum(now, TURN_MS),
				refusedInARow: yield* Ref.make(0),
			}
			const finishDay = Effect.fnUntraced(function* (day: ImportDay) {
				const files = yield* dbExecute((db) => loadFilesOfDay(db, migration, day))
				const stopped = yield* untilStopped(Stream.fromIterable(files), (file) =>
					// What is refused holds up nothing else.
					Effect.map(importFile(turn, file), (stop) =>
						stop?._tag === "Failed" && stop.isRefusal ? null : stop,
					),
				)
				if (stopped?._tag !== "DayChanged") return stopped
				// A file is gone from the bucket, so no other part of the day can be claimed.
				const lostAt = yield* Clock.currentTimeMillis
				yield* dropDay(migration, day, lostAt)
				return null
			})
			const stop = yield* untilStopped(Stream.fromIterable(begun), finishDay)
			const triedAt = yield* Clock.currentTimeMillis
			if (stop?._tag === "TimeIsUp") return Num.sum(triedAt, NEXT_DAY_MS)
			const endedAt = migration.finishedAt ?? migration.stoppedAt ?? now
			if (stop !== null && triedAt < Num.sum(endedAt, FINISH_DAYS_FOR_MS)) {
				return Num.sum(triedAt, stop._tag === "Busy" ? stop.waitMs : LIMIT_RETRY_MS)
			}
			const left = yield* loadFacts(migration)
			const isLeft = new Set(Arr.map(left.pending, keyOf))
			yield* Effect.forEach(
				Arr.filter(half, (day) => isLeft.has(keyOf(day))),
				(day) => dropDay(migration, day, triedAt),
				{ discard: true },
			)
			return null
		})

		const run = Effect.fn("MigrationImportService.run")(function* (orgId: OrgId, id: MigrationId) {
			yield* Effect.annotateCurrentSpan({ "maple.org_id": orgId, "maple.migration.id": id })
			const now = yield* Clock.currentTimeMillis
			const claimed = yield* claim(orgId, id, now)
			if (Option.isNone(claimed)) {
				// Gone, or a turn that died still holds it.
				const held = yield* readMigration(orgId, id)
				return {
					nextAtMs: Option.match(held, { onNone: () => null, onSome: (row) => row.leaseUntil }),
				}
			}
			const migration = claimed.value
			const turn = Effect.gen(function* () {
				// Also when the feature was turned off since: the files of an ended migration go away.
				if (isEnded(migration)) {
					const goOnAt = yield* finishBegunDays(migration, now)
					return goOnAt === null ? yield* Effect.as(cleanUp(migration), null) : goOnAt
				}
				const flags = yield* featureFlags.known(orgId)
				// Unreadable is not off: ask again instead of waiting for the hourly round.
				if (Option.isNone(flags)) return nextFull(RETRY_MS, now)
				if (!flags.value.migrations) return null
				const nextTurnAt = yield* takeTurn(migration, now)
				const endedAt = yield* Clock.currentTimeMillis
				// The import may have been the last thing the migration waited for.
				yield* dbExecute((db) => db.transaction(finishWhenDone(db, migration, "maple", endedAt)))
				const nextEmailAt = yield* emails.sendDue(orgId, id)
				return earliest(nextTurnAt, nextEmailAt)
			})
			return yield* turn.pipe(
				Effect.map((nextAtMs) => ({ nextAtMs })),
				Effect.ensuring(release(migration)),
			)
		})

		return { run } satisfies MigrationImportServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([MigrationBatchImporter.layer, RetentionService.layer]),
	)
}
