// The rows of an import's files and days: how far each file is, and which days are complete.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationDays,
	MigrationFiles,
	type MigrationFileRow,
	type MigrationRow,
	Migrations,
} from "@maple/db/tables"
import { Array as Arr, Effect, Number as Num, Option } from "effect"
import type { ImportDay } from "./import-plan"

const fileIs = (file: MigrationFileRow) => ($: PG.ColumnAccessor<typeof MigrationFiles.columns>) => [
	$.orgId.eq(file.orgId),
	$.migrationId.eq(file.migrationId),
	$.tool.eq(file.tool),
	$.signal.eq(file.signal),
	$.day.eq(file.day),
	$.part.eq(file.part),
]

/** Uploads and claims of a migration's files go one after the other: each holds its row. */
const lockMigration = (db: MapleDb, orgId: MigrationRow["orgId"], id: MigrationRow["id"]) =>
	db.run(
		PG.from(Migrations)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
			.forUpdate(),
	)

/** Files of one day that are not imported yet. */
export const loadFilesOfDay = (db: MapleDb, migration: MigrationRow, day: ImportDay) =>
	db.run(
		PG.from(MigrationFiles)
			.select()
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.tool.eq(day.tool),
				$.signal.eq(day.signal),
				$.day.eq(day.day),
				$.state.neq("imported"),
			])
			.orderBy(["part", "asc"]),
	)

/**
 * Files refused whole one after the other, the last ones first, up to `max`. A turn takes one day per
 * signal, so the refusals of small days only add up over several turns.
 */
export const countRefusedFiles = (db: MapleDb, migration: MigrationRow, max: number) =>
	Effect.map(
		db.run(
			PG.from(MigrationFiles)
				.select("importedRecords", "importedAt")
				.where(($) => [
					$.orgId.eq(migration.orgId),
					$.migrationId.eq(migration.id),
					$.state.eq("imported"),
					PG.or($.importedRecords.gt(0), $.refusedRecords.gt(0)),
				])
				.orderBy(["importedAt", "desc"])
				.limit(max),
		),
		(files) => Arr.takeWhile(files, (file) => file.importedRecords === 0).length,
	)

/** What became of the records of every file, per signal. */
export const sumImportedFiles = (db: MapleDb, migration: MigrationRow) =>
	Effect.map(
		db.run(
			PG.from(MigrationFiles)
				.select(($) => ({
					signal: $.signal,
					imported: PG.sum($.importedRecords),
					cut: PG.sum($.cutRecords),
					refused: PG.sum($.refusedRecords),
				}))
				.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)])
				.groupBy("signal")
				.orderBy(["signal", "asc"]),
		),
		Arr.map(({ signal, imported, cut, refused }) => ({
			signal,
			imported: imported ?? 0,
			cut: cut ?? 0,
			refused: refused ?? 0,
		})),
	)

/** A file nothing more is read of: with rows in Maple it stays, as large as what was read. */
const closeFile = (
	db: MapleDb,
	file: MigrationFileRow,
	now: number,
	where: ReturnType<typeof fileIs> = fileIs(file),
) => {
	const records = Num.sumAll([file.importedRecords, file.cutRecords, file.refusedRecords])
	return file.importedRecords > 0
		? db.run(
				PG.update(MigrationFiles)
					.set({
						state: "imported",
						records,
						bytes: Num.round(
							Num.multiply(file.bytes, Num.divideUnsafe(records, file.records)),
							0,
						),
						importedAt: now,
						objectKey: null,
						updatedAt: now,
					})
					.where(where)
					.returning("part"),
			)
		: db.run(PG.deleteFrom(MigrationFiles).where(where).returning("part"))
}

/**
 * Removes the files of a day nobody wants. A file with rows in Maple stays, as large as what was
 * read of it, and the day is no longer complete: wanted again, it has to be sent again. Answers
 * which files that were, and whether a part of the day is in Maple.
 */
export const dropFilesOfDay = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	day: ImportDay,
	now: number,
) {
	yield* lockMigration(db, migration.orgId, migration.id)
	const files = yield* loadFilesOfDay(db, migration, day)
	yield* Effect.forEach(files, (file) => closeFile(db, file, now), { discard: true })
	yield* db.run(
		PG.update(MigrationDays)
			.set({ parts: null, updatedAt: now })
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.tool.eq(day.tool),
				$.signal.eq(day.signal),
				$.day.eq(day.day),
			]),
	)
	const imported = yield* db.run(
		PG.from(MigrationFiles)
			.select("part")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.tool.eq(day.tool),
				$.signal.eq(day.signal),
				$.day.eq(day.day),
				$.importedRecords.gt(0),
			])
			.limit(1),
	)
	return { files, isPartial: imported.length > 0 }
})

/** Without its content the day has to be sent again, unless a new file is here by now: then false. */
export const dropMissingFile = Effect.fnUntraced(function* (
	db: MapleDb,
	file: MigrationFileRow,
	now: number,
) {
	yield* lockMigration(db, file.orgId, file.migrationId)
	const isThisUpload = ($: PG.ColumnAccessor<typeof MigrationFiles.columns>) => [
		...fileIs(file)($),
		file.objectKey === null ? $.objectKey.isNull() : $.objectKey.eq(file.objectKey),
	]
	const closed = yield* (
		// Issues sent again only replace the ones that are here.
		file.signal === "issues"
			? db.run(PG.deleteFrom(MigrationFiles).where(isThisUpload).returning("part"))
			: closeFile(db, file, now, isThisUpload)
	)
	if (closed.length === 0) return false
	yield* db.run(
		PG.update(MigrationDays)
			.set({ parts: null })
			.where(($) => [
				$.orgId.eq(file.orgId),
				$.migrationId.eq(file.migrationId),
				$.tool.eq(file.tool),
				$.signal.eq(file.signal),
				$.day.eq(file.day),
			]),
	)
	return true
})

/**
 * Claimed against an upload at the same moment that replaces the file or another part of its day: a
 * day that is being sent again is no longer complete, and none of it may begin.
 */
export const claimFile = Effect.fnUntraced(function* (db: MapleDb, file: MigrationFileRow) {
	yield* lockMigration(db, file.orgId, file.migrationId)
	const complete = yield* db.run(
		PG.from(MigrationDays)
			.select("parts")
			.where(($) => [
				$.orgId.eq(file.orgId),
				$.migrationId.eq(file.migrationId),
				$.tool.eq(file.tool),
				$.signal.eq(file.signal),
				$.day.eq(file.day),
				$.parts.isNotNull(),
			]),
	)
	if (complete.length === 0) return Option.none()
	const claimed = yield* db.run(
		PG.update(MigrationFiles)
			.set({ state: "importing", error: file.state === "failed" ? null : file.error })
			.where(($) => [
				...fileIs(file)($),
				$.objectKey.eq(file.objectKey ?? ""),
				$.importedBatches.eq(file.importedBatches),
			])
			.returning(),
	)
	return Arr.head(claimed)
})

/** Never backwards: a turn that lost its lease may write after the one that went on. */
export const saveFileProgress = (
	db: MapleDb,
	file: MigrationFileRow,
	progress: Pick<
		MigrationFileRow,
		"importedBatches" | "importedRecords" | "cutRecords" | "refusedRecords" | "error" | "updatedAt"
	>,
) =>
	db.run(
		PG.update(MigrationFiles)
			.set(progress)
			.where(($) => [...fileIs(file)($), $.importedBatches.lt(progress.importedBatches)]),
	)

export const finishFile = (db: MapleDb, file: MigrationFileRow, now: number) =>
	db.run(
		PG.update(MigrationFiles)
			.set({ state: "imported", importedAt: now, objectKey: null, updatedAt: now })
			.where(fileIs(file)),
	)

/**
 * While nothing of the file is in Maple, it begins anew and the agent may send a corrected one: answers
 * whether that is so. The rest of a file that is partly in only waits, and its migration says why.
 */
export const failFile = Effect.fnUntraced(function* (
	db: MapleDb,
	file: MigrationFileRow,
	error: string,
	now: number,
) {
	const reset = yield* db.run(
		PG.update(MigrationFiles)
			.set({
				state: "failed",
				error,
				importedBatches: 0,
				cutRecords: 0,
				refusedRecords: 0,
				updatedAt: now,
			})
			.where(($) => [...fileIs(file)($), $.importedRecords.eq(0)])
			.returning("part"),
	)
	return reset.length > 0
})

/** The bucket holds no file of this migration anymore. */
export const forgetObjects = (db: MapleDb, migration: MigrationRow) =>
	db.run(
		PG.update(MigrationFiles)
			.set({ objectKey: null })
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.objectKey.isNotNull(),
			]),
	)
