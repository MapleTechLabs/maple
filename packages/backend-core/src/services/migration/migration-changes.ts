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
import { Array as Arr, Effect } from "effect"
import { namesOf, writeActivity, type MigrationActivityLine } from "./migration-activity"
import { endMigration } from "./migration-end"
import { mergePullRequest } from "./migration-reports"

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
	if (migration.importStartedAt !== null && !(migration.needsCard && isLowered)) {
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

const setImport = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	change: Change<"import">,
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

const acceptItem = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	itemId: string,
	seenCheckedAt: string | undefined,
	now: number,
) {
	const rows = yield* db.run(
		PG.from(MigrationItems)
			.select("name", "checkState", "check")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id), $.id.eq(itemId)]),
	)
	const item = rows[0]
	if (item === undefined) return yield* invalid("There is no such item in this migration.")
	if (item.checkState === "accepted") return []
	if (item.checkState !== "differs") {
		return yield* conflict(migration, `"${item.name}" doesn't differ from its original.`)
	}
	if (
		seenCheckedAt !== undefined &&
		item.check !== null &&
		isoTimestamp(item.check.checkedAt) !== seenCheckedAt
	) {
		return yield* conflict(
			migration,
			`"${item.name}" was compared again in the meantime. Look at its new numbers first.`,
		)
	}
	yield* db.run(
		PG.update(MigrationItems)
			.set({ checkState: "accepted", updatedAt: now })
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(itemId)]),
	)
	return [{ tone: "ok", text: `Accepted the difference in "${item.name}"` } as const]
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
		change.import === undefined ? unchanged : setImport(db, migration, change.import),
		change.skip_tool === undefined ? unchanged : skipTool(db, migration, change.skip_tool, now),
		change.skip_service === undefined ? unchanged : skipService(db, migration, change.skip_service, now),
		change.accept_item === undefined
			? unchanged
			: acceptItem(db, migration, change.accept_item, change.accept_checked_at, now),
	])
	yield* writeActivity(db, migration, "person", now, Arr.flatten(lines))
	// The end comes first: the merge of the last removal finishes a migration that is still open.
	if (change.end !== undefined) yield* endMigration(db, migration, change.end, "person", now)
	if (change.pull_request_merged !== undefined) {
		yield* mergePullRequest(db, migration, change.pull_request_merged, now)
	}
	yield* updateMigration(db, migration, { updatedAt: now })
})
