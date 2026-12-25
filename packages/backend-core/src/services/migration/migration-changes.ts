// What a person changes on the migration page. Runs in one transaction on the locked migration.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationFiles,
	MigrationItems,
	Migrations,
	MigrationServices,
	MigrationTools,
	type MigrationRow,
} from "@maple/db/tables"
import { isoTimestamp, type V2MigrationUpdateParams } from "@maple/domain/http/v2"
import {
	MIGRATION_HISTORY_SIGNALS,
	MigrationConflictError,
	MigrationInvalidError,
	MigrationNotFoundError,
} from "@maple/domain/migration/model"
import type { MigrationId, OrgId } from "@maple/primitives"
import { cleanLine } from "@maple/backend-core/text/clean-line"
import { Array as Arr, Effect, Option } from "effect"
import { namesOf, writeActivity, type MigrationActivityLine } from "./migration-activity"
import { endMigration, finishWhenDone } from "./migration-end"
import { mergePullRequest } from "./migration-reports"
import { loadAlertsReady } from "./migration-view"

const conflict = (migration: MigrationRow, message: string) =>
	Effect.fail(new MigrationConflictError({ message, migrationId: migration.id }))
const invalid = (message: string) => Effect.fail(new MigrationInvalidError({ message }))

type Change<K extends keyof V2MigrationUpdateParams> = Exclude<V2MigrationUpdateParams[K], undefined>

const updateMigration = (db: MapleDb, migration: MigrationRow, set: PG.UpdateSetOf<typeof Migrations>) =>
	db.run(
		PG.update(Migrations)
			.set(set)
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
	)

const selectHistory = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	selection: Change<"history_selection">,
) {
	const history = { ...migration.history, ...selection }
	const changed = Arr.filter(
		MIGRATION_HISTORY_SIGNALS,
		(signal) => history[signal] !== migration.history[signal],
	)
	if (changed.length === 0) return []
	// A plan that takes no more is the one reason to change it later.
	const isLowered = Arr.every(changed, (signal) => history[signal] < migration.history[signal])
	if (migration.importApprovedAt !== null && !(migration.needsCard && isLowered)) {
		return yield* conflict(
			migration,
			migration.needsCard
				? "The import has started, so you can only take fewer days."
				: "The import has started, so the days to import can't change anymore.",
		)
	}
	// Less history may fit. If it doesn't, the import asks for the card again.
	yield* updateMigration(db, migration, { history, needsCard: false, nextAttemptAt: null })
	const chosen = Arr.map(changed, (signal) =>
		history[signal] === 0 ? `no ${signal}` : `${history[signal]} days of ${signal}`,
	)
	return [{ tone: "info", text: `Changed the history to import: ${namesOf(chosen)}` } as const]
})

/** What a person went on from. Both only ever happen once. */
const continueToHistory = Effect.fnUntraced(function* (db: MapleDb, migration: MigrationRow, now: number) {
	if (migration.liveContinuedAt !== null) return []
	if (migration.scope !== "both") {
		return yield* conflict(migration, "This migration has no history to go on to.")
	}
	yield* updateMigration(db, migration, { liveContinuedAt: now })
	return [{ tone: "info", text: "Went on to the history" } as const]
})

const startImport = Effect.fnUntraced(function* (db: MapleDb, migration: MigrationRow, now: number) {
	if (migration.importApprovedAt !== null) return []
	if (migration.scope === null || migration.scope === "live") {
		return yield* conflict(migration, "This migration imports no history.")
	}
	if (migration.readFinishedAt === null) {
		return yield* conflict(
			migration,
			"The agent still reads what your tools hold. Start the import when it is done.",
		)
	}
	yield* updateMigration(db, migration, {
		importApprovedAt: now,
		// Without anything to import it counted as done. A tool that was read since has something.
		importState: "waiting",
		importStartedAt: null,
		importFinishedAt: null,
		nextAttemptAt: null,
	})
	return [{ tone: "info", text: "Started the import" } as const]
})

const hasFilesWaiting = (db: MapleDb, migration: MigrationRow) =>
	Effect.map(
		db.run(
			PG.from(MigrationFiles)
				.select("part")
				.where(($) => [
					$.orgId.eq(migration.orgId),
					$.migrationId.eq(migration.id),
					$.state.in_("stored", "importing"),
				])
				.limit(1),
		),
		(files) => files.length > 0,
	)

/** The agent pauses when its person asks. Both of them can go on. */
export const setImport = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	change: "pause" | "resume",
) {
	const state = migration.importState
	if (change === "pause") {
		if (state === "paused") return []
		// A service that went live late brings new files to an import that was done.
		const isImporting =
			state === "waiting" ||
			state === "running" ||
			(state === "done" && (yield* hasFilesWaiting(db, migration)))
		if (!isImporting) {
			return yield* conflict(migration, `The import can't be paused: it is ${state}.`)
		}
		yield* updateMigration(db, migration, { importState: "paused" })
		return [{ tone: "info", text: "Paused the import" } as const]
	}
	if (state === "waiting" || state === "running") return []
	if (state === "done") return yield* conflict(migration, "The import is already done.")
	yield* updateMigration(db, migration, {
		importState: migration.importStartedAt === null ? "waiting" : "running",
		importError: null,
		consecutiveFailures: 0,
		nextAttemptAt: null,
		// The failure is over, so the next problem gets its email.
		...(state === "failed" ? { silentEmailAt: null } : undefined),
	})
	return [{ tone: "info", text: "Resumed the import" } as const]
})

const skipTool = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	tool: string,
	now: number,
) {
	const rows = yield* db.run(
		PG.from(MigrationTools)
			.select("name", "state")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id), $.tool.eq(tool)]),
	)
	const found = rows[0]
	if (found === undefined) return yield* invalid(`There is no tool "${tool}" in this migration.`)
	if (found.state === "skipped") return []
	yield* db.run(
		PG.update(MigrationTools)
			.set({ state: "skipped", note: null, accessUrl: null, updatedAt: now })
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id), $.tool.eq(tool)]),
	)
	return [{ tone: "info", text: `Went on without ${found.name}` } as const]
})

const skipService = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	service: string,
	now: number,
) {
	const rows = yield* db.run(
		PG.from(MigrationServices)
			.select("skipped")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.service.eq(service),
			]),
	)
	const found = rows[0]
	if (found === undefined)
		return yield* invalid(`There is no service "${cleanLine(service) ?? ""}" in this migration.`)
	if (found.skipped) return []
	yield* db.run(
		PG.update(MigrationServices)
			.set({ skipped: true, updatedAt: now })
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.service.eq(service),
			]),
	)
	return [{ tone: "info", text: `Went on without ${cleanLine(service) ?? "a service"}` } as const]
})

const acceptItems = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	seen: Change<"accept_items">,
	turnsOn: boolean,
	now: number,
) {
	const ids = Arr.dedupe(Arr.map(seen, ({ id }) => id))
	if (!Arr.isReadonlyArrayNonEmpty(ids)) return []
	const rows = yield* db.run(
		PG.from(MigrationItems)
			.select("id", "kind", "name", "checkState", "check")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id), $.id.in_(...ids)]),
	)
	if (rows.length < ids.length) return yield* invalid("There is no such item in this migration.")
	const open = Arr.filter(rows, ({ checkState }) => checkState !== "accepted")
	if (!Arr.isReadonlyArrayNonEmpty(open)) return []
	const same = Arr.findFirst(open, ({ checkState }) => checkState !== "differs")
	if (Option.isSome(same)) {
		return yield* conflict(migration, `"${same.value.name}" doesn't differ from its original.`)
	}
	const seenAt = new Map(Arr.map(seen, ({ id, checked_at }) => [id, checked_at]))
	const changed = Arr.findFirst(
		open,
		({ id, check }) => check !== null && isoTimestamp(check.checkedAt) !== seenAt.get(id),
	)
	if (Option.isSome(changed)) {
		return yield* conflict(
			migration,
			`"${changed.value.name}" was compared again in the meantime. Look at its new numbers first.`,
		)
	}
	const hasAlert = Arr.some(open, ({ kind }) => kind === "alert")
	const isDecision =
		!turnsOn &&
		migration.checkFinishedAt !== null &&
		migration.alertsDecidedAt === null &&
		hasAlert &&
		(yield* loadAlertsReady(db, migration.orgId, [migration.id])).length === 0
	yield* db.run(
		PG.update(MigrationItems)
			.set({ checkState: "accepted", updatedAt: now })
			.where(($) => [$.orgId.eq(migration.orgId), $.id.in_(...Arr.map(open, ({ id }) => id))]),
	)
	// Whoever looked at these alerts after the check also decided whether they send, unless others still wait.
	if (isDecision) yield* updateMigration(db, migration, { alertsDecidedAt: now })
	// Open until they are on, so an alert that can't be turned on is asked about again.
	if (turnsOn && hasAlert) yield* updateMigration(db, migration, { alertsDecidedAt: null })
	const names = namesOf(Arr.map(open, ({ name }) => name))
	return [
		{
			tone: "ok",
			text: `Accepted ${open.length === 1 ? "a difference" : `${open.length} differences`}`,
			detail: names,
		} as const,
	]
})

const finishReview = Effect.fnUntraced(function* (db: MapleDb, migration: MigrationRow, now: number) {
	if (migration.reviewedAt !== null) return []
	if (migration.checkFinishedAt === null) {
		return yield* conflict(migration, "The check is not done yet.")
	}
	yield* updateMigration(db, migration, { reviewedAt: now })
	return [{ tone: "ok", text: "Looked through what the check left" } as const]
})

/** Applies every change in `change`, or none of them. */
export const applyMigrationChange = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	id: MigrationId,
	change: V2MigrationUpdateParams,
	now: number,
) {
	const rows = yield* db.run(
		PG.from(Migrations)
			.select()
			.where(($) => [$.orgId.eq(orgId), $.id.eq(id)])
			.forUpdate(),
	)
	const migration = rows[0]
	if (migration === undefined) {
		return yield* new MigrationNotFoundError({ message: "There is no such migration." })
	}
	if (migration.finishedAt !== null || migration.stoppedAt !== null) {
		return yield* conflict(
			migration,
			`The migration is ${migration.finishedAt === null ? "stopped" : "finished"}.`,
		)
	}
	if (change.end === "finish" && migration.checkFinishedAt === null) {
		return yield* conflict(
			migration,
			"The migration can finish once the check is done. Until then you can stop it.",
		)
	}
	const unchanged = Effect.succeed<ReadonlyArray<MigrationActivityLine>>([])
	const lines = yield* Effect.all([
		change.history_selection === undefined
			? unchanged
			: selectHistory(db, migration, change.history_selection),
		change.continue_to_history === undefined ? unchanged : continueToHistory(db, migration, now),
		change.import === undefined
			? unchanged
			: change.import === "start"
				? startImport(db, migration, now)
				: setImport(db, migration, change.import),
		change.skip_tool === undefined ? unchanged : skipTool(db, migration, change.skip_tool, now),
		change.skip_service === undefined ? unchanged : skipService(db, migration, change.skip_service, now),
		change.accept_items === undefined
			? unchanged
			: acceptItems(db, migration, change.accept_items, change.turns_on_accepted === true, now),
		change.finish_review === undefined ? unchanged : finishReview(db, migration, now),
	])
	yield* writeActivity(db, migration, "person", now, Arr.flatten(lines))
	// The end comes first: the merge of the last removal finishes a migration that is still open.
	if (change.end !== undefined) yield* endMigration(db, migration, change.end, "person", now)
	if (change.pull_request_merged !== undefined) {
		yield* mergePullRequest(db, migration, change.pull_request_merged, now)
	}
	// It may have been the last thing the migration waited for.
	yield* finishWhenDone(db, migration, "person", now)
	yield* updateMigration(db, migration, { updatedAt: now })
})
