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

/**
 * Removes the files of a day nobody wants. A file with rows in Maple stays, as large as what was
 * read of it, and the day is no longer complete: wanted again, it has to be sent again.
 */
export const dropFilesOfDay = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	day: ImportDay,
	files: ReadonlyArray<MigrationFileRow>,
	now: number,
) {
	yield* Effect.forEach(
		files,
		(file) => {
			const records = Num.sumAll([file.importedRecords, file.cutRecords, file.refusedRecords])
			return db.run(
				file.importedRecords > 0
					? PG.update(MigrationFiles)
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
							.where(fileIs(file))
					: PG.deleteFrom(MigrationFiles).where(fileIs(file)),
			)
		},
		{ discard: true },
	)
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
})

/** Without its content the day has to be sent again, unless a new file is here by now: then false. */
export const dropMissingFile = Effect.fnUntraced(function* (db: MapleDb, file: MigrationFileRow) {
	const deleted = yield* db.run(
		PG.deleteFrom(MigrationFiles)
			.where(($) => [
				...fileIs(file)($),
				file.objectKey === null ? $.objectKey.isNull() : $.objectKey.eq(file.objectKey),
			])
			.returning("part"),
	)
	if (deleted.length === 0) return false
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
	// An upload holds this row too.
	yield* db.run(
		PG.from(Migrations)
			.select("id")
			.where(($) => [$.orgId.eq(file.orgId), $.id.eq(file.migrationId)])
			.forUpdate(),
	)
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

export const saveFileProgress = (
	db: MapleDb,
	file: MigrationFileRow,
	progress: Pick<
		MigrationFileRow,
		"importedBatches" | "importedRecords" | "cutRecords" | "refusedRecords" | "error" | "updatedAt"
	>,
) => db.run(PG.update(MigrationFiles).set(progress).where(fileIs(file)))

export const finishFile = (db: MapleDb, file: MigrationFileRow, now: number) =>
	db.run(
		PG.update(MigrationFiles)
			.set({ state: "imported", importedAt: now, objectKey: null, updatedAt: now })
			.where(fileIs(file)),
	)

/** Notes why the import gave up at this file. Answers whether the agent may send a corrected one. */
export const failFile = Effect.fnUntraced(function* (
	db: MapleDb,
	file: MigrationFileRow,
	error: string,
	now: number,
) {
	yield* db.run(PG.update(MigrationFiles).set({ error, updatedAt: now }).where(fileIs(file)))
	// While nothing of the file is in Maple, it begins anew and the agent may send a corrected one.
	const reset = yield* db.run(
		PG.update(MigrationFiles)
			.set({ state: "failed", importedBatches: 0, cutRecords: 0, refusedRecords: 0 })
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
