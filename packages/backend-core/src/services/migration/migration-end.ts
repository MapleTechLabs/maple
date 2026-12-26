// How a migration ends: finished or stopped, by a person or because the old tools left the code. Its
// agents have no more to do, so their keys stop working in the same transaction.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationAgents,
	MigrationFiles,
	MigrationItems,
	MigrationPullRequests,
	Migrations,
	type MigrationRow,
} from "@maple/db/tables"
import type { MigrationActor } from "@maple/domain/migration/model"
import { isRemovalMerged } from "@maple/domain/migration/next-step"
import { Array as Arr, Effect, Option } from "effect"
import { revokeActiveKeys } from "@maple/backend-core/org/api-key-rows"
import { writeActivity } from "./migration-activity"
import { loadAlertsReady } from "./migration-view"

const hasLeftToReview = (db: MapleDb, migration: Pick<MigrationRow, "orgId" | "id">) =>
	Effect.map(
		db.run(
			PG.from(MigrationItems)
				.select("id")
				.where(($) => [
					$.orgId.eq(migration.orgId),
					$.migrationId.eq(migration.id),
					PG.or($.state.eq("cannot_move"), $.state.eq("created").and($.checkState.eq("differs"))),
				])
				.limit(1),
		),
		(rows) => rows.length > 0,
	)

export const endMigration = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: Pick<MigrationRow, "orgId" | "id">,
	how: "finish" | "stop",
	actor: MigrationActor,
	now: number,
) {
	const ended = yield* db.run(
		PG.update(Migrations)
			.set(how === "finish" ? { finishedAt: now } : { stoppedAt: now })
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.id.eq(migration.id),
				$.finishedAt.isNull(),
				$.stoppedAt.isNull(),
			])
			.returning("id"),
	)
	if (ended.length === 0) return
	const agents = yield* db.run(
		PG.from(MigrationAgents)
			.select("apiKeyId")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)])
			// A key that is being rolled right now is revoked under its new id.
			.forUpdate(),
	)
	const keys = Arr.getSomes(Arr.map(agents, ({ apiKeyId }) => Option.fromNullOr(apiKeyId)))
	if (Arr.isReadonlyArrayNonEmpty(keys)) yield* revokeActiveKeys(db, keys, now)
	yield* writeActivity(db, migration, actor, now, [
		how === "finish"
			? { tone: "ok", text: "Finished the migration" }
			: { tone: "info", text: "Stopped the migration" },
	])
})

/**
 * Finishes a migration once nothing is left to do: the history is in, the check is done, a person
 * chose which alerts to turn on and looked at what the check left. If live data moved, the old tools
 * are out of the code too. Called wherever the last of these may become true. Holds the migration's row, so no report or upload changes one of
 * them meanwhile.
 */
export const finishWhenDone = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: Pick<MigrationRow, "orgId" | "id">,
	actor: MigrationActor,
	now: number,
) {
	const rows = yield* db.run(
		PG.from(Migrations)
			.select("scope", "importState", "checkFinishedAt", "alertsDecidedAt", "reviewedAt")
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)])
			.forUpdate(),
	)
	const facts = rows[0]
	if (facts === undefined || facts.importState !== "done" || facts.checkFinishedAt === null) return
	const pullRequests = yield* db.run(
		PG.from(MigrationPullRequests)
			.select("purpose", "state", "stateChangedAt")
			.where(($) => [$.orgId.eq(migration.orgId), $.migrationId.eq(migration.id)]),
	)
	const movesLive = facts.scope !== "history"
	if (movesLive && !isRemovalMerged(pullRequests)) return
	// A service that went live late can add days to an import that was done, also ones still being sent.
	const waiting = yield* db.run(
		PG.from(MigrationFiles)
			.select("part")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.state.in_("stored", "importing"),
			])
			.limit(1),
	)
	if (waiting.length > 0) return
	const undecided =
		movesLive && facts.alertsDecidedAt === null
			? yield* loadAlertsReady(db, migration.orgId, [migration.id])
			: []
	if (undecided.length > 0) return
	if (facts.reviewedAt === null && (yield* hasLeftToReview(db, migration))) return
	yield* endMigration(db, migration, "finish", actor, now)
})
