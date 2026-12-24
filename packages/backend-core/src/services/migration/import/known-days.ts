// The days Maple already has when an import begins: a second migration, or a service that sent to
// Maple before. Importing them again would store and bill them twice, so they are left out.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationFiles,
	Migrations,
	MigrationServices,
	type MigrationRow,
	type MigrationServiceRow,
} from "@maple/db/tables"
import { keptHistoryDays, MIGRATION_DAY_MS, type MigrationKnownDays } from "@maple/domain/migration/model"
import { utcDayOf } from "@maple/domain/migration/history-range"
import { serviceLiveSince } from "@maple/domain/migration/next-step"
import type { RetentionDaysBySignal } from "@maple/domain/retention"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, DateTime, Effect, Number as Num, Result } from "effect"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { type ImportDay, keyOf } from "./import-plan"
import { isProductionEnvironment } from "./live-detection"

type Warehouse = Pick<WarehouseQueryServiceApi, "compiledQuery">
type KnownSignal = keyof MigrationKnownDays

const HOUR_MS = 3_600_000
/** Metrics have no rollup with an environment, so their raw points are read a week at a time. */
const WEEK_MS = Num.multiply(7, MIGRATION_DAY_MS)

const startOfDay = (day: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(`${day}T00:00:00Z`))

/** The days this organization's migrations have imported something of. */
export const loadImportedBefore = (db: MapleDb, migration: Pick<MigrationRow, "orgId" | "id">) =>
	Effect.map(
		db.run(
			PG.from(Migrations)
				.innerJoin(MigrationFiles, "file", (row, file) => file.migrationId.eq(row.id))
				.select(($) => ({
					migrationId: $.id,
					tool: $.file.tool,
					signal: $.file.signal,
					day: $.file.day,
				}))
				.where(($) => [$.orgId.eq(migration.orgId), $.file.importedRecords.gt(0)])
				.groupBy("migrationId", "tool", "signal", "day"),
		),
		(rows) => {
			const [own, earlier] = Arr.partition(rows, (row) =>
				row.migrationId === migration.id ? Result.succeed(row) : Result.fail(row),
			)
			return { earlier: new Set(Arr.map(earlier, keyOf)), own }
		},
	)

/** Rows of these services per environment and day, of one signal. */
const readDays = Effect.fn("MigrationImport.readDaysInMaple")(function* (
	warehouse: Warehouse,
	{ orgId, id }: Pick<MigrationRow, "orgId" | "id">,
	signal: KnownSignal,
	services: ReadonlyArray<string>,
	window: { readonly from: number; readonly to: number },
) {
	yield* Effect.annotateCurrentSpan({
		"maple.org_id": orgId,
		"maple.migration.id": id,
		"maple.migration.signal": signal,
		"maple.migration.services": services.length,
	})
	const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
	const read = (from: number, to: number) =>
		warehouse.compiledQuery(
			tenant,
			CH.compileUnion(CH.migrationKnownDaysQuery(signal, services), {
				orgId,
				startTime: formatWarehouseDateTime(from),
				endTime: formatWarehouseDateTime(to),
			}),
			{ profile: "aggregation", context: "migrationKnownDays" },
		)
	if (signal !== "metrics") return yield* read(window.from, window.to)
	const days = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(CH.migrationMetricDaysQuery(services), {
			orgId,
			startTime: formatWarehouseDateTime(window.from),
			endTime: formatWarehouseDateTime(window.to),
		}),
		{ profile: "discovery", context: "migrationMetricDays" },
	)
	const weeks = Arr.dedupe(
		Arr.map(days, ({ day }) => Num.subtract(startOfDay(day), Num.remainder(startOfDay(day), WEEK_MS))),
	)
	const rows = yield* Effect.forEach(
		weeks,
		(week) => read(Num.max(week, window.from), Num.min(Num.sum(week, WEEK_MS), window.to)),
		{ concurrency: 4 },
	)
	return Arr.flatten(rows)
})

/**
 * Looks up the days Maple has of each of these services, over the selected history. Only production
 * rows from before the service went live make a day known. Rows that name no environment count when
 * they are older than the migration: later ones may be a test of the agent.
 */
export const readKnownDays = Effect.fn("MigrationImport.readKnownDays")(function* (
	warehouse: Warehouse,
	migration: Pick<MigrationRow, "orgId" | "id" | "history" | "createdAt">,
	services: ReadonlyArray<MigrationServiceRow>,
	context: {
		readonly firstLive: number
		readonly retention: RetentionDaysBySignal
		/** Days this migration has imported itself: a service reported late is in them already. */
		readonly own: ReadonlyArray<ImportDay>
		readonly now: number
	},
) {
	const { firstLive, retention, own, now } = context
	const names = Arr.map(services, ({ service }) => service)
	yield* Effect.annotateCurrentSpan({
		"maple.org_id": migration.orgId,
		"maple.migration.id": migration.id,
		"maple.migration.services": names.length,
	})
	const rowsOf = (signal: KnownSignal) => {
		const days = Num.min(migration.history[signal], keptHistoryDays(signal, retention))
		const from = startOfDay(utcDayOf(Num.subtract(firstLive, Num.multiply(days, MIGRATION_DAY_MS))))
		return days <= 0
			? Effect.succeed([])
			: readDays(warehouse, migration, signal, names, { from, to: now })
	}
	const rows = yield* Effect.all({
		traces: rowsOf("traces"),
		logs: rowsOf("logs"),
		metrics: rowsOf("metrics"),
	})
	const daysOf = (service: MigrationServiceRow, signal: KnownSignal) => {
		const live = service.liveSince[signal] ?? serviceLiveSince(service.liveSince) ?? now
		const isKnown = (row: (typeof rows)[KnownSignal][number]) => {
			const before = row.environment === "" ? Num.min(live, migration.createdAt) : live
			const firstSeen = parseWarehouseDateTime(row.firstSeen)
			return (
				row.service === service.service &&
				!Arr.some(own, (day) => day.signal === signal && day.day === row.day) &&
				isProductionEnvironment(row.environment) &&
				// Of logs and spans only the hour is known, so all of it has to be before.
				(signal === "metrics" ? firstSeen < before : Num.sum(firstSeen, HOUR_MS) <= before)
			)
		}
		return Arr.dedupe(Arr.map(Arr.filter(rows[signal], isKnown), ({ day }) => day))
	}
	const found = Arr.map(services, (service) => ({
		service: service.service,
		knownDays: {
			traces: daysOf(service, "traces"),
			logs: daysOf(service, "logs"),
			metrics: daysOf(service, "metrics"),
		},
	}))
	yield* Effect.annotateCurrentSpan({
		"maple.migration.days_known": Num.sumAll(
			Arr.map(found, ({ knownDays }) =>
				Num.sumAll([knownDays.traces.length, knownDays.logs.length, knownDays.metrics.length]),
			),
		),
	})
	return found
})

export const saveKnownDays = (
	db: MapleDb,
	migration: Pick<MigrationRow, "orgId" | "id">,
	services: Effect.Success<ReturnType<typeof readKnownDays>>,
	now: number,
) =>
	Effect.forEach(
		services,
		({ service, knownDays }) =>
			db.run(
				PG.update(MigrationServices)
					.set({ knownDays, updatedAt: now })
					.where(($) => [
						$.orgId.eq(migration.orgId),
						$.migrationId.eq(migration.id),
						$.service.eq(service),
					]),
			),
		{ discard: true },
	)
