// Counts an import's rows in Maple per tool, signal and UTC day: the proof that the history arrived.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { MigrationDays, MigrationFiles, type MigrationRow } from "@maple/db/tables"
import { MIGRATION_DAY_MS, type MigrationHistorySignal } from "@maple/domain/migration/model"
import type { RetentionDaysBySignal } from "@maple/domain/retention"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, DateTime, Effect, Number as Num, Option, Record as Rec } from "effect"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"

/**
 * When a day is counted after its last record was sent. The gateway answers before the rows are
 * stored, so a day with too few is counted again, and after the last look its number stays. A day
 * without a number is looked at once a day from then on.
 */
const COUNT_AFTER_MS = Arr.map([5, 20, 80, 320], (minutes) => Num.multiply(minutes, 60_000))
/** Days in one query: it reads every row the organization has in them. */
const DAYS_PER_QUERY = 7

/** A day whose every file is imported. */
export interface ImportedDay {
	readonly tool: string
	readonly signal: MigrationHistorySignal
	readonly day: string
	readonly importedRecords: number
	/** When the last of it was sent. Null for a day without data. */
	readonly importedAt: number | null
	readonly mapleRecords: number | null
	readonly checkedAt: number | null
}

const startOfDay = (day: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(`${day}T00:00:00Z`))

/** When to count a day next, or null once its number is final. */
export const nextCountAt = (day: ImportedDay, finishedAt: number): number | null => {
	const { checkedAt, mapleRecords } = day
	if (checkedAt !== null && mapleRecords !== null && mapleRecords >= day.importedRecords) return null
	const sentAt = Num.max(finishedAt, day.importedAt ?? finishedAt)
	return Option.getOrElse(
		Arr.findFirst(
			Arr.map(COUNT_AFTER_MS, (after) => Num.sum(sentAt, after)),
			(at) => checkedAt === null || at > checkedAt,
		),
		() => (checkedAt === null || mapleRecords !== null ? null : Num.sum(checkedAt, MIGRATION_DAY_MS)),
	)
}

/** Rows this old are deleted, so their number would say nothing about the import. */
export const isExpired = (day: ImportedDay, kept: RetentionDaysBySignal, now: number): boolean =>
	Num.sum(startOfDay(day.day), Num.multiply(kept[day.signal], MIGRATION_DAY_MS)) <= now

export const loadImportedDays = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: Pick<MigrationRow, "orgId" | "id">,
) {
	const days = yield* db.run(
		PG.from(MigrationDays)
			.select("tool", "signal", "day", "parts", "mapleRecords", "checkedAt")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id), $.parts.isNotNull()]),
	)
	const files = yield* db.run(
		PG.from(MigrationFiles)
			.select(($) => ({
				tool: $.tool,
				signal: $.signal,
				day: $.day,
				parts: PG.count(),
				importedRecords: PG.sum($.importedRecords),
				importedAt: PG.max($.importedAt),
			}))
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.state.eq("imported"),
			])
			.groupBy("tool", "signal", "day"),
	)
	const keyOf = (day: { readonly tool: string; readonly signal: string; readonly day: string }) =>
		`${day.tool} ${day.signal} ${day.day}`
	const filesOf = new Map(Arr.map(files, (row) => [keyOf(row), row]))
	return Arr.getSomes(
		Arr.map(days, ({ parts, signal, ...day }): Option.Option<ImportedDay> => {
			const sent = filesOf.get(keyOf({ ...day, signal }))
			// Issues are not in the warehouse. A day with fewer files was not wanted in the end.
			return signal === "issues" || (sent?.parts ?? 0) !== parts
				? Option.none()
				: Option.some({
						...day,
						signal,
						importedRecords: sent?.importedRecords ?? 0,
						importedAt: sent?.importedAt ?? null,
					})
		}),
	)
})

const WEEK_MS = Num.multiply(DAYS_PER_QUERY, MIGRATION_DAY_MS)

/** The days of each signal and week, for one query each. */
export const weeksOf = (days: ReadonlyArray<ImportedDay>) =>
	Rec.values(
		Arr.groupBy(
			days,
			({ signal, day }) => `${signal} ${Math.floor(Num.divideUnsafe(startOfDay(day), WEEK_MS))}`,
		),
	)

/** Asks the warehouse for these days, which are of one signal. */
export const readImportedCounts = Effect.fn("MigrationImport.readImportedCounts")(function* (
	warehouse: Pick<WarehouseQueryServiceApi, "compiledQuery">,
	migration: Pick<MigrationRow, "orgId" | "id">,
	days: Arr.NonEmptyReadonlyArray<ImportedDay>,
) {
	const { signal } = days[0]
	const starts = Arr.map(days, ({ day }) => startOfDay(day))
	yield* Effect.annotateCurrentSpan({
		"maple.org_id": migration.orgId,
		"maple.migration.id": migration.id,
		"maple.migration.signal": signal,
		"maple.migration.days": days.length,
	})
	const rows = yield* warehouse.compiledQuery(
		systemTenant(migration.orgId, ALERTING_SYSTEM_USER_ID),
		CH.compileUnion(CH.migrationImportedCountQuery(signal), {
			orgId: migration.orgId,
			migrationId: migration.id,
			startTime: formatWarehouseDateTime(Arr.min(starts, Num.Order)),
			endTime: formatWarehouseDateTime(Num.sum(Arr.max(starts, Num.Order), MIGRATION_DAY_MS)),
		}),
		{ profile: "aggregation", context: "migrationImportedCount" },
	)
	const counted = Arr.map(days, (day) => ({
		...day,
		mapleRecords: Num.sumAll(
			Arr.map(
				Arr.filter(rows, (row) => row.tool === day.tool && row.day === day.day),
				(row) => row.records,
			),
		),
	}))
	yield* Effect.annotateCurrentSpan({
		"maple.migration.imported_records": Num.sumAll(Arr.map(counted, (day) => day.importedRecords)),
		"maple.migration.maple_records": Num.sumAll(Arr.map(counted, (day) => day.mapleRecords)),
	})
	return counted
})

export const saveImportedCounts = (
	db: MapleDb,
	migration: Pick<MigrationRow, "orgId" | "id">,
	days: ReadonlyArray<ImportedDay>,
	now: number,
) =>
	Effect.forEach(
		days,
		({ tool, signal, day, mapleRecords }) =>
			db.run(
				PG.update(MigrationDays)
					.set({ mapleRecords, checkedAt: now, updatedAt: now })
					.where(($) => [
						$.orgId.eq(migration.orgId),
						$.migrationId.eq(migration.id),
						$.tool.eq(tool),
						$.signal.eq(signal),
						$.day.eq(day),
					]),
			),
		{ discard: true },
	)
