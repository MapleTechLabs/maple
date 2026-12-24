// The days Maple already has when an import begins: a second migration, or a service that sent to
// Maple before. Importing them again would store and bill them twice, so they are left out.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationFiles,
	Migrations,
	MigrationServices,
	MigrationTools,
	type MigrationRow,
	type MigrationServiceRow,
} from "@maple/db/tables"
import { keptHistoryDays, MIGRATION_DAY_MS, type MigrationKnownDays } from "@maple/domain/migration/model"
import { utcDayOf } from "@maple/domain/migration/history-range"
import type { RetentionDaysBySignal } from "@maple/domain/retention"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, DateTime, Effect, Number as Num, Record as Rec, Result } from "effect"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { type EarlierService, liveBeforeOf, liveFrom } from "./cut"
import { keyOf } from "./import-plan"
import { isProductionEnvironment } from "./live-detection"

type Warehouse = Pick<WarehouseQueryServiceApi, "compiledQuery">
type KnownSignal = keyof MigrationKnownDays

const HOUR_MS = 3_600_000
/** Metrics have no rollup with an environment, so their raw points are read a week at a time. */
const WEEK_MS = Num.multiply(7, MIGRATION_DAY_MS)

const startOfDay = (day: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(`${day}T00:00:00Z`))

/** The days this organization's migrations have imported something of, and what the earlier ones know of its services. */
export const loadImportedBefore = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: Pick<MigrationRow, "orgId" | "id">,
) {
	const rows = yield* db.run(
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
	)
	const known = yield* db.run(
		PG.from(MigrationServices)
			.select("migrationId", "service", "liveSince", "knownDays")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.neq(migration.id)]),
	)
	const tools = yield* db.run(
		PG.from(MigrationTools)
			.select("migrationId", "signals")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.neq(migration.id),
				$.state.neq("skipped"),
			]),
	)
	const services = Arr.map(known, (service): EarlierService => ({
		...service,
		movedEvents: Arr.some(
			tools,
			(tool) =>
				tool.migrationId === service.migrationId &&
				Arr.some(
					tool.signals,
					({ signal, unavailable }) => signal === "events" && unavailable === null,
				),
		),
	}))
	const [own, earlier] = Arr.partition(rows, (row) =>
		row.migrationId === migration.id ? Result.succeed(row) : Result.fail(row),
	)
	return { own, earlier: { days: new Set(Arr.map(earlier, keyOf)), files: earlier, services } }
})

export type EarlierImports = Effect.Success<ReturnType<typeof loadImportedBefore>>["earlier"]

/**
 * Rows of these services per environment and day, of one signal, without imported ones. The rollups of
 * logs and spans hold both, so of days that may have imported ones the raw rows are read. Those are
 * exact: a rollup tells only the hour of a first row.
 */
const readDays = Effect.fn("MigrationImport.readDaysInMaple")(function* (
	warehouse: Warehouse,
	{ orgId, id }: Pick<MigrationRow, "orgId" | "id">,
	signal: KnownSignal,
	services: ReadonlyArray<string>,
	window: { readonly from: number; readonly to: number },
	sourceOf: (service: string, day: string) => "rollup" | "raw" | "known",
) {
	yield* Effect.annotateCurrentSpan({
		"maple.org_id": orgId,
		"maple.migration.id": id,
		"maple.migration.signal": signal,
		"maple.migration.services": services.length,
	})
	const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
	const readRows = (names: ReadonlyArray<string>, from: number, to: number) =>
		warehouse
			.compiledQuery(
				tenant,
				CH.compileUnion(CH.migrationOwnDaysQuery(signal, names), {
					orgId,
					startTime: formatWarehouseDateTime(from),
					endTime: formatWarehouseDateTime(to),
				}),
				{ profile: "aggregation", context: "migrationOwnDays" },
			)
			.pipe(Effect.map((rows) => Arr.map(rows, (row) => ({ ...row, isExact: true }))))
	if (signal !== "metrics") {
		const rows = yield* warehouse.compiledQuery(
			tenant,
			CH.compileUnion(CH.migrationKnownDaysQuery(signal, services), {
				orgId,
				startTime: formatWarehouseDateTime(window.from),
				endTime: formatWarehouseDateTime(window.to),
			}),
			{ profile: "aggregation", context: "migrationKnownDays" },
		)
		const from = (source: ReturnType<typeof sourceOf>) =>
			Arr.filter(rows, ({ service, day }) => sourceOf(service, day) === source)
		const mixed = Arr.groupBy(from("raw"), ({ day }) => day)
		return yield* Effect.forEach(
			Rec.toEntries(mixed),
			([day, ofDay]) =>
				readRows(
					Arr.dedupe(Arr.map(ofDay, ({ service }) => service)),
					startOfDay(day),
					Num.min(Num.sum(startOfDay(day), MIGRATION_DAY_MS), window.to),
				),
			{ concurrency: 4 },
		).pipe(
			Effect.map((days) => [
				...Arr.map(from("rollup"), (row) => ({ ...row, isExact: false })),
				...Arr.flatten(days),
			]),
		)
	}
	const days = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(CH.migrationMetricDaysQuery(services), {
			orgId,
			startTime: formatWarehouseDateTime(window.from),
			endTime: formatWarehouseDateTime(window.to),
		}),
		{ profile: "discovery", context: "migrationMetricDays" },
	)
	const isOpen = (service: string, day: string) => sourceOf(service, day) !== "known"
	const weeks = Arr.dedupe(
		Arr.map(
			Arr.filter(days, ({ day }) => Arr.some(services, (service) => isOpen(service, day))),
			({ day }) => Num.subtract(startOfDay(day), Num.remainder(startOfDay(day), WEEK_MS)),
		),
	)
	const rows = yield* Effect.forEach(
		weeks,
		(week) => readRows(services, Num.max(week, window.from), Num.min(Num.sum(week, WEEK_MS), window.to)),
		{ concurrency: 4 },
	)
	return Arr.filter(Arr.flatten(rows), ({ service, day }) => isOpen(service, day))
})

/**
 * Looks up the days Maple has of each of these services, over the selected history. Only production
 * rows from before the service went live make a day known. Rows that name no environment count when
 * they are older than the migration, or the service sent such rows before it: others may be a test of
 * the agent.
 *
 * Imported rows are one tool's: they leave out nothing of the other tools, and `cutOf` leaves out the
 * days an earlier migration imported of that tool. What is known of days this migration imported stays
 * as it is when a service is looked up again.
 */
export const readKnownDays = Effect.fn("MigrationImport.readKnownDays")(function* (
	warehouse: Warehouse,
	migration: Pick<MigrationRow, "orgId" | "id" | "history" | "createdAt">,
	services: ReadonlyArray<MigrationServiceRow>,
	context: {
		readonly firstLive: number
		readonly retention: RetentionDaysBySignal
		/** Days this migration has imported itself. */
		readonly own: EarlierImports["files"]
		readonly earlier: EarlierImports
		readonly now: number
	},
) {
	const { firstLive, retention, own, earlier, now } = context
	const names = Arr.map(services, ({ service }) => service)
	yield* Effect.annotateCurrentSpan({
		"maple.org_id": migration.orgId,
		"maple.migration.id": migration.id,
		"maple.migration.services": names.length,
	})
	const ownDaysOf = (signal: KnownSignal) =>
		new Set(
			Arr.map(
				Arr.filter(own, (day) => day.signal === signal),
				({ day }) => day,
			),
		)
	const lookedUp = new Set(
		Arr.map(
			Arr.filter(services, ({ knownDays }) => knownDays !== null),
			({ service }) => service,
		),
	)
	const rowsOf = (signal: KnownSignal) => {
		const days = Num.min(migration.history[signal], keptHistoryDays(signal, retention))
		const from = startOfDay(utcDayOf(Num.subtract(firstLive, Num.multiply(days, MIGRATION_DAY_MS))))
		const imported = Arr.filter([...own, ...earlier.files], (day) => day.signal === signal)
		const importedDays = new Set(Arr.map(imported, ({ day }) => day))
		const ownDays = ownDaysOf(signal)
		const importedBy = new Set(Arr.map(imported, ({ migrationId, day }) => `${migrationId} ${day}`))
		// The migration that imported a day has looked at it before: `knownBefore` has the answer.
		const isKnown = (name: string, day: string) =>
			(lookedUp.has(name) && ownDays.has(day)) ||
			Arr.some(earlier.services, ({ migrationId, service, liveSince, knownDays }) => {
				const live = liveSince[signal]
				return (
					service === name &&
					knownDays !== null &&
					live !== null &&
					day < utcDayOf(live) &&
					importedBy.has(`${migrationId} ${day}`)
				)
			})
		return days <= 0
			? Effect.succeed([])
			: readDays(warehouse, migration, signal, names, { from, to: now }, (service, day) =>
					!importedDays.has(day) ? "rollup" : isKnown(service, day) ? "known" : "raw",
				)
	}
	const rows = yield* Effect.all({
		traces: rowsOf("traces"),
		logs: rowsOf("logs"),
		metrics: rowsOf("metrics"),
	})
	const daysOf = (service: MigrationServiceRow, signal: KnownSignal) => {
		const live = liveFrom(service.liveSince, signal) ?? now
		const liveBefore = liveBeforeOf(earlier.services, service.service, signal)
		const liveBeforeDay = liveBefore === null ? null : utcDayOf(liveBefore)
		const ownDays = ownDaysOf(signal)
		const knownBefore = [
			...Arr.filter(service.knownDays?.[signal] ?? [], (day) => ownDays.has(day)),
			...Arr.flatMap(earlier.services, (other) =>
				other.service === service.service ? (other.knownDays?.[signal] ?? []) : [],
			),
		]
		const ofService = Arr.filter(rows[signal], (row) => row.service === service.service)
		const beganOn = utcDayOf(migration.createdAt)
		// Of days with an answer already there are no rows here, only that the service sent something.
		const sentUnnamed =
			Arr.some(knownBefore, (day) => day < beganOn) ||
			Arr.some(ofService, ({ environment, day }) => environment === "" && day < beganOn)
		const isKnown = (row: (typeof rows)[KnownSignal][number]) => {
			const before = row.environment === "" && !sentUnnamed ? Num.min(live, migration.createdAt) : live
			const firstSeen = parseWarehouseDateTime(row.firstSeen)
			// Of a rollup's rows only the hour is known, so all of it has to be before the switch, if any.
			const isAnyRowBefore = row.isExact || before === now
			return (
				// Of the day it went live in an earlier migration, `cutOf` leaves out only what is after.
				row.day !== liveBeforeDay &&
				isProductionEnvironment(row.environment) &&
				(isAnyRowBefore ? firstSeen < before : Num.sum(firstSeen, HOUR_MS) <= before)
			)
		}
		return Arr.dedupe([...knownBefore, ...Arr.map(Arr.filter(ofService, isKnown), ({ day }) => day)])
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
