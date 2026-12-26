// Takes the files a coding agent sends for a migration and the days it reports as complete. The
// importer (`MigrationImportService`) does the rest.

import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationDays,
	MigrationFiles,
	Migrations,
	MigrationServices,
	MigrationTools,
	type MigrationDayRow,
	type MigrationFileRow,
} from "@maple/db/tables"
import type { V2MigrationDay, V2MigrationDaysParams, V2MigrationFile } from "@maple/domain/http/v2"
import { utcDayOf } from "@maple/domain/migration/history-range"
import {
	type MigrationFileSignal,
	type MigrationFileState,
	MIGRATION_DAY_MS,
	MIGRATION_ISSUES_MAX,
	MIGRATION_OLDEST_DAY,
	MIGRATION_WAITING_BYTES_MAX,
	MigrationConflictError,
	MigrationImportBusyError,
	MigrationInvalidError,
	MigrationNotFoundError,
	MigrationUnavailableError,
} from "@maple/domain/migration/model"
import { firstLiveAt, movingServices } from "@maple/domain/migration/next-step"
import type { MigrationId, OrgId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { MigrationUploadBucket } from "@maple/backend-platform/bindings"
import { runAfterResponse } from "@maple/backend-platform/after-response"
import { PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import {
	Array as Arr,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Option,
	Order,
	Record as Rec,
} from "effect"
import { checkMigrationFile, WRONG_LINES_MAX } from "./check-file"
import { writeActivity } from "../migration-activity"
import { migrationUploadKey } from "./object-key"

export interface MigrationFileUpload {
	readonly tool: string
	readonly signal: MigrationFileSignal
	readonly day: string
	readonly part: number
	readonly checkOnly: boolean
	readonly bytes: Uint8Array
}

export interface MigrationFilesServiceApi {
	/** Checks a file and stores it for the import, unless a line is wrong. */
	readonly upload: (
		orgId: OrgId,
		id: MigrationId,
		file: MigrationFileUpload,
	) => Effect.Effect<
		V2MigrationFile,
		| MigrationNotFoundError
		| MigrationConflictError
		| MigrationInvalidError
		| MigrationImportBusyError
		| MigrationUnavailableError
	>
	/** Takes the agent's word that these days are sent completely, once every part is here. */
	readonly completeDays: (
		orgId: OrgId,
		id: MigrationId,
		report: V2MigrationDaysParams,
	) => Effect.Effect<
		ReadonlyArray<V2MigrationDay>,
		MigrationNotFoundError | MigrationConflictError | MigrationInvalidError | MigrationUnavailableError
	>
}

const countOf = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

/** An upload may replace a file until the import has begun with it. */
const isReplaceable = (state: MigrationFileState) => state === "stored" || state === "failed"

const checkDay = (day: string, now: number) => {
	const parsed = DateTime.make(`${day}T00:00:00Z`)
	if (Option.isNone(parsed) || DateTime.formatIsoDateUtc(parsed.value) !== day) {
		return Effect.fail(new MigrationInvalidError({ message: `${day} is not a day.` }))
	}
	if (day > utcDayOf(now)) {
		return Effect.fail(new MigrationInvalidError({ message: `${day} has not begun yet, in UTC.` }))
	}
	return day < utcDayOf(Num.subtract(now, Num.multiply(MIGRATION_OLDEST_DAY, MIGRATION_DAY_MS)))
		? Effect.fail(
				new MigrationInvalidError({
					message: `${day} is more than ${MIGRATION_OLDEST_DAY} days ago. Maple imports no history that old.`,
				}),
			)
		: Effect.void
}

/** The open migration's tool. Every call of the agent also shows that it is still at work. */
const openTool = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	id: MigrationId,
	tool: string,
	now: number,
) {
	const migrations = yield* db.run(
		PG.update(Migrations)
			.set({ agentLastSeenAt: now })
			.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
			.returning("finishedAt", "stoppedAt"),
	)
	const migration = migrations[0]
	if (migration === undefined) {
		return yield* new MigrationNotFoundError({ message: "There is no such migration." })
	}
	const conflict = (message: string) => new MigrationConflictError({ message, migrationId: id })
	if (migration.finishedAt !== null) return yield* conflict("The migration is finished.")
	if (migration.stoppedAt !== null) return yield* conflict("The migration is stopped.")
	const tools = yield* db.run(
		PG.from(MigrationTools)
			.select("name", "state")
			.where(($) => [$.orgId.eq(orgId), $.migrationId.eq(id), $.tool.eq(tool)]),
	)
	const found = tools[0]
	if (found === undefined) {
		return yield* conflict(
			`"${tool}" is not a tool of this migration. Report it with report_migration_tools first.`,
		)
	}
	if (found.state === "skipped") {
		return yield* conflict(`${found.name} was left out of this migration, so nothing of it is imported.`)
	}
	return found
})

/**
 * Refuses more while enough waits, so one migration can't fill the bucket. A day that was begun may be
 * finished: only complete days are imported, so half a day would keep its room for good.
 */
const requireRoom = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	id: MigrationId,
	file: MigrationFileUpload,
) {
	const rows = yield* db.run(
		PG.from(MigrationFiles)
			.select(($) => ({ bytes: PG.sum($.bytes) }))
			.where(($) => [$.orgId.eq(orgId), $.migrationId.eq(id), $.state.neq("imported")]),
	)
	const waiting = rows[0]?.bytes ?? 0
	yield* Effect.annotateCurrentSpan({ "maple.migration.waiting_bytes": waiting })
	if (waiting < MIGRATION_WAITING_BYTES_MAX) return
	const begun = yield* db.run(
		PG.from(MigrationFiles)
			.select("part")
			.where(($) => [
				$.orgId.eq(orgId),
				$.migrationId.eq(id),
				$.tool.eq(file.tool),
				$.signal.eq(file.signal),
				$.day.eq(file.day),
			])
			.limit(1),
	)
	if (begun.length > 0) return
	const services = yield* db.run(
		PG.from(MigrationServices)
			.select("service", "skipped", "liveSince")
			.where(($) => [$.orgId.eq(orgId), $.migrationId.eq(id)]),
	)
	return yield* new MigrationImportBusyError({
		message:
			firstLiveAt(movingServices(services)) === null
				? "Enough history waits in Maple. Its import begins once the first service sends live data. The runner waits and goes on by itself."
				: "Maple is still importing what was sent. The runner waits and goes on by itself. Nothing to do.",
	})
})

/** Issues are sent whole each day, so of another tool its largest day counts, and of this one this day. */
const requireRoomForIssues = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	id: MigrationId,
	file: MigrationFileUpload,
	issues: number,
) {
	const stored = yield* db.run(
		PG.from(MigrationFiles)
			.select("tool", "day", "part", "records")
			.where(($) => [$.orgId.eq(orgId), $.migrationId.eq(id), $.signal.eq("issues")]),
	)
	const recordsOf = (rows: typeof stored) => Num.sumAll(Arr.map(rows, ({ records }) => records))
	const own = Arr.filter(
		stored,
		({ tool, day, part }) => tool === file.tool && day === file.day && part !== file.part,
	)
	const largestDays = Arr.map(
		Rec.values(
			Arr.groupBy(
				Arr.filter(stored, ({ tool }) => tool !== file.tool),
				({ tool }) => tool,
			),
		),
		(ofTool) =>
			Arr.max(
				Arr.map(
					Arr.groupWith(
						Arr.sortWith(ofTool, ({ day }) => day, Order.String),
						(left, right) => left.day === right.day,
					),
					recordsOf,
				),
				Num.Order,
			),
	)
	if (Num.sumAll([issues, recordsOf(own), ...largestDays]) > MIGRATION_ISSUES_MAX) {
		return yield* new MigrationInvalidError({
			message: `A migration takes at most ${MIGRATION_ISSUES_MAX.toLocaleString("en-US")} issues, over all tools. Send the ones seen last and leave out the rest.`,
		})
	}
})

const toDay = (day: MigrationDayRow, files: ReadonlyArray<MigrationFileRow>): V2MigrationDay => {
	const own = Arr.filter(files, (file) => file.signal === day.signal && file.day === day.day)
	const sum = (count: (file: MigrationFileRow) => number) => Num.sumAll(Arr.map(own, count))
	return {
		object: "migration_day",
		tool: day.tool,
		signal: day.signal,
		day: day.day,
		uploaded: day.parts !== null,
		source_records: day.sourceRecords,
		uploaded_records: sum((file) => file.records),
		imported_records: sum((file) => file.importedRecords),
		cut_records: sum((file) => file.cutRecords),
		refused_records: sum((file) => file.refusedRecords),
		maple_records: day.mapleRecords,
		error: Option.getOrNull(
			Arr.head(Arr.getSomes(Arr.map(own, (file) => Option.fromNullOr(file.error)))),
		),
	}
}

export class MigrationFilesService extends Context.Service<MigrationFilesService, MigrationFilesServiceApi>()(
	"@maple/backend/migration/MigrationFilesService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const bucket = yield* MigrationUploadBucket
			const pollers = yield* PollersClusterWake
			const unavailable = (operation: string) => (error: { readonly message: string }) =>
				new MigrationUnavailableError({ message: error.message, operation, cause: error })
			const dbExecute = makeDbExecute(database, "MigrationFilesService", unavailable("postgres"))
			// What a failed delete leaves is removed when the migration ends.
			const deleteObjects = (keys: ReadonlyArray<string>) =>
				bucket
					.delete(keys)
					.pipe(
						Effect.catch((error) =>
							Effect.logWarning("Deleting replaced migration files failed").pipe(
								Effect.annotateLogs({ files: keys.length, cause: error.message }),
							),
						),
					)

			const store = Effect.fn("MigrationFiles.store")(function* (
				orgId: OrgId,
				migrationId: MigrationId,
				file: MigrationFileUpload,
				checked: {
					readonly records: number
					readonly bytes: number
				},
			) {
				const { tool, signal, day, part } = file
				const objectKey = migrationUploadKey({
					orgId,
					migrationId,
					tool,
					signal,
					day,
					part,
					uploadId: randomUUID(),
				})
				// The object first: a row always points at a file that is there.
				yield* bucket
					.put(objectKey, file.bytes, "application/gzip")
					.pipe(Effect.mapError(unavailable("bucket")))
				const now = yield* Clock.currentTimeMillis
				const outcome = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Holds the migration's row, so uploads and the import's claims go one after the
							// other. Asked again: it may have ended while the file was checked and stored.
							yield* openTool(db, orgId, migrationId, tool, now)
							yield* requireRoom(db, orgId, migrationId, file)
							if (signal === "issues") {
								yield* requireRoomForIssues(db, orgId, migrationId, file, checked.records)
							}
							const existing = yield* db.run(
								PG.from(MigrationFiles)
									.select("state", "objectKey")
									.where(($) => [
										$.orgId.eq(orgId),
										$.migrationId.eq(migrationId),
										$.tool.eq(tool),
										$.signal.eq(signal),
										$.day.eq(day),
										$.part.eq(part),
									])
									.forUpdate(),
							)
							const current = existing[0]
							if (current !== undefined && !isReplaceable(current.state)) {
								return { state: current.state, unused: objectKey }
							}
							const content = {
								state: "stored" as const,
								objectKey,
								records: checked.records,
								bytes: checked.bytes,
								importedBatches: 0,
								importedRecords: 0,
								cutRecords: 0,
								refusedRecords: 0,
								error: null,
								importedAt: null,
								updatedAt: now,
							}
							yield* db.run(
								PG.insertInto(MigrationFiles)
									.values({
										orgId,
										migrationId,
										tool,
										signal,
										day,
										part,
										...content,
										createdAt: now,
									})
									.onConflictDoUpdate({
										target: ["migrationId", "tool", "signal", "day", "part"],
										set: content,
									}),
							)
							// A day that was complete is not anymore, until the agent reports it again. What was
							// counted for it said nothing about this file.
							yield* db.run(
								PG.update(MigrationDays)
									.set({ parts: null, mapleRecords: null, checkedAt: null, updatedAt: now })
									.where(($) => [
										$.orgId.eq(orgId),
										$.migrationId.eq(migrationId),
										$.tool.eq(tool),
										$.signal.eq(signal),
										$.day.eq(day),
										$.parts.isNotNull(),
									]),
							)
							return { state: content.state, unused: current?.objectKey ?? null }
						}),
					),
				).pipe(Effect.onError(() => deleteObjects([objectKey])))
				if (outcome.unused !== null) yield* deleteObjects([outcome.unused])
				return outcome.state
			})

			const upload = Effect.fn("MigrationFilesService.upload")(function* (
				orgId: OrgId,
				id: MigrationId,
				file: MigrationFileUpload,
			) {
				yield* Effect.annotateCurrentSpan({
					"maple.org_id": orgId,
					"maple.migration.id": id,
					"maple.migration.tool": file.tool,
					"maple.migration.signal": file.signal,
					"maple.migration.day": file.day,
					"maple.migration.part": file.part,
					"maple.migration.check_only": file.checkOnly,
				})
				const now = yield* Clock.currentTimeMillis
				yield* checkDay(file.day, now)
				const tool = yield* dbExecute((db) =>
					Effect.tap(openTool(db, orgId, id, file.tool, now), () =>
						file.checkOnly ? Effect.void : requireRoom(db, orgId, id, file),
					),
				)
				const checked = yield* checkMigrationFile(file.bytes, { signal: file.signal, day: file.day })
				const accepted = checked.errorCount === 0
				if (file.checkOnly) {
					yield* dbExecute((db) =>
						writeActivity(db, { orgId, id }, "agent", now, [
							{
								tone: accepted ? "ok" : "warn",
								text: accepted
									? `Checked a sample of ${tool.name} ${file.signal}: ${countOf(checked.records, "record")}, no problems`
									: `Checked a sample of ${tool.name} ${file.signal}: ${checked.errorCount >= WRONG_LINES_MAX ? "at least " : ""}${countOf(checked.errorCount, "line")} to fix`,
							},
						]),
					)
				}
				const state = accepted && !file.checkOnly ? yield* store(orgId, id, file, checked) : null
				yield* Effect.annotateCurrentSpan({
					"maple.migration.file.accepted": accepted,
					"maple.migration.file.state": state ?? "none",
				})
				return {
					object: "migration_file" as const,
					tool: file.tool,
					signal: file.signal,
					day: file.day,
					part: file.part,
					accepted,
					state,
					records: checked.records,
					bytes: checked.bytes,
					error_count: checked.errorCount,
					errors: checked.errors,
				}
			})

			const completeDays = Effect.fn("MigrationFilesService.completeDays")(function* (
				orgId: OrgId,
				id: MigrationId,
				{ tool, days }: V2MigrationDaysParams,
			) {
				yield* Effect.annotateCurrentSpan({
					"maple.org_id": orgId,
					"maple.migration.id": id,
					"maple.migration.tool": tool,
					"maple.migration.days": days.length,
				})
				const now = yield* Clock.currentTimeMillis
				yield* Effect.forEach(days, ({ day }) => checkDay(day, now), { discard: true })
				if (
					Arr.dedupeWith(days, (a, b) => a.signal === b.signal && a.day === b.day).length !==
					days.length
				) {
					return yield* new MigrationInvalidError({ message: "A day is in the report twice." })
				}
				const outcome = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* openTool(db, orgId, id, tool, now)
							// The agent got on, so it is no longer stuck.
							yield* db.run(
								PG.update(Migrations)
									.set({ blocker: null })
									.where(($) => [$.orgId.eq(orgId), $.id.eq(id), $.blocker.isNotNull()]),
							)
							const ofReport = Arr.dedupe(Arr.map(days, ({ day }) => day))
							const stored = yield* db.run(
								PG.from(MigrationFiles)
									.select()
									.where(($) => [
										$.orgId.eq(orgId),
										$.migrationId.eq(id),
										$.tool.eq(tool),
										$.day.in_(...ofReport),
									])
									.forUpdate(),
							)
							const partsOf = (day: (typeof days)[number]) =>
								Arr.filter(
									stored,
									(file) => file.signal === day.signal && file.day === day.day,
								)
							const missing = Arr.flatMap(days, (day) => {
								const sent = new Set(Arr.map(partsOf(day), (file) => file.part))
								return Option.match(
									Arr.findFirst(
										Arr.makeBy(day.parts, (part) => part),
										(part) => day.parts > 0 && !sent.has(part),
									),
									{
										onNone: () => [],
										onSome: (part) => [`Part ${part} of ${day.signal} on ${day.day}`],
									},
								)
							})[0]
							if (missing !== undefined) {
								return yield* new MigrationConflictError({
									message: `${missing} is missing. Send it, then report the day again.`,
									migrationId: id,
								})
							}
							const extra = Arr.flatMap(days, (day) =>
								Arr.filter(
									partsOf(day),
									(file) => file.part >= day.parts && isReplaceable(file.state),
								),
							)
							yield* Effect.forEach(
								extra,
								(file) =>
									db.run(
										PG.deleteFrom(MigrationFiles).where(($) => [
											$.orgId.eq(orgId),
											$.migrationId.eq(id),
											$.tool.eq(tool),
											$.signal.eq(file.signal),
											$.day.eq(file.day),
											$.part.eq(file.part),
										]),
									),
								{ discard: true },
							)
							const rows = yield* db.run(
								PG.insertInto(MigrationDays)
									.values(
										Arr.map(days, (day) => ({
											orgId,
											migrationId: id,
											tool,
											signal: day.signal,
											day: day.day,
											parts: day.parts,
											sourceRecords: day.source_records,
											mapleRecords: null,
											checkedAt: null,
											updatedAt: now,
										})),
									)
									.onConflictDoUpdate({
										target: ["migrationId", "tool", "signal", "day"],
										set: PG.excluded(["parts", "sourceRecords", "updatedAt"]),
									})
									.returning(),
							)
							return { rows, files: Arr.difference(stored, extra), extra }
						}),
					),
				)
				yield* deleteObjects(
					Arr.getSomes(Arr.map(outcome.extra, (file) => Option.fromNullOr(file.objectKey))),
				)
				yield* runAfterResponse(pollers.trigger({ _tag: "MigrationImport", orgId, migrationId: id }))
				return Arr.map(outcome.rows, (row) => toDay(row, outcome.files))
			})

			return { upload, completeDays } satisfies MigrationFilesServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
