import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { MigrationAgents, Migrations, type MigrationRow } from "@maple/db/tables"
import type { ApiKeyId, MigrationId, OrgId } from "@maple/primitives"
import { Effect, Number as Num, Option } from "effect"
import { cleanLine } from "@maple/backend-core/text/clean-line"
import { writeActivity } from "./migration-activity"

/**
 * An agent spoke up: notes when, and connects the migration the first time. None when the migration
 * is closed. The update also locks the row, so the reports of several agents run one at a time.
 */
export const seeAgent = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	now: number,
	about: { readonly migrationId?: MigrationId; readonly agent?: string | null | undefined },
) {
	const agentName = cleanLine(about.agent) ?? undefined
	const { migrationId } = about
	const rows = yield* db.run(
		PG.update(Migrations)
			.set({ agentLastSeenAt: now, updatedAt: now, agentName })
			.where(($) => [
				$.orgId.eq(orgId),
				$.finishedAt.isNull(),
				$.stoppedAt.isNull(),
				PG.when(migrationId, (id) => $.id.eq(id)),
			])
			.returning(),
	)
	const row = rows[0]
	if (row === undefined) return Option.none<MigrationRow>()
	if (row.connectedAt !== null) return Option.some(row)
	yield* db.run(
		PG.update(Migrations)
			.set({ connectedAt: now })
			.where(($) => [$.orgId.eq(orgId), $.id.eq(row.id)]),
	)
	yield* writeActivity(db, row, "agent", now, [
		{ tone: "ok", text: `${row.agentName ?? "Your coding agent"} connected` },
	])
	return Option.some<MigrationRow>({ ...row, connectedAt: now })
})

/** A waiting runner reads the migration again and again. Once a minute is enough to note. */
const READING_NOTED_EVERY_MS = 60_000

/** Notes that the migration was read with a key of its agents. False when there was nothing to note. */
export const seeAgentReading = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: MigrationRow,
	apiKeyId: ApiKeyId,
	now: number,
) {
	const isRecent =
		migration.agentLastSeenAt !== null &&
		Num.subtract(now, migration.agentLastSeenAt) < READING_NOTED_EVERY_MS
	if (isRecent || migration.finishedAt !== null || migration.stoppedAt !== null) return false
	const agents = yield* db.run(
		PG.from(MigrationAgents)
			.select("id")
			.where(($) => [
				$.orgId.eq(migration.orgId),
				$.migrationId.eq(migration.id),
				$.apiKeyId.eq(apiKeyId),
			]),
	)
	if (agents.length === 0) return false
	yield* db.run(
		PG.update(Migrations)
			.set({ agentLastSeenAt: now })
			.where(($) => [$.orgId.eq(migration.orgId), $.id.eq(migration.id)]),
	)
	return true
})

/**
 * Gives a copied prompt's code its key, in the transaction that mints it. False when the code is
 * spent, lapsed or its migration is closed: the caller then rolls the claim back. The migration's row
 * is locked before the agent's, as when a migration ends.
 */
export const bindMigrationKey = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	codeHash: string,
	apiKeyId: ApiKeyId,
	now: number,
) {
	const agents = yield* db.run(
		PG.from(MigrationAgents)
			.select("migrationId")
			.where(($) => [$.orgId.eq(orgId), $.codeHash.eq(codeHash)]),
	)
	const agent = agents[0]
	if (agent === undefined) return false
	const seen = yield* seeAgent(db, orgId, now, { migrationId: agent.migrationId })
	if (Option.isNone(seen)) return false
	const bound = yield* db.run(
		PG.update(MigrationAgents)
			.set({ apiKeyId })
			.where(($) => [
				$.orgId.eq(orgId),
				$.codeHash.eq(codeHash),
				$.apiKeyId.isNull(),
				$.codeExpiresAt.gt(now),
			])
			.returning("migrationId"),
	)
	return bound.length > 0
})

/** Before a key is rolled: a migration that ends locks its agents first and then revokes their keys. */
export const lockAgentOfKey = (db: MapleDb, orgId: OrgId, apiKeyId: ApiKeyId) =>
	db.run(
		PG.from(MigrationAgents)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.apiKeyId.eq(apiKeyId)])
			.forUpdate(),
	)

/** The successor of an agent's key ends with the migration too. */
export const replaceMigrationKey = (db: MapleDb, orgId: OrgId, from: ApiKeyId, to: ApiKeyId) =>
	db.run(
		PG.update(MigrationAgents)
			.set({ apiKeyId: to })
			.where(($) => [$.orgId.eq(orgId), $.apiKeyId.eq(from)]),
	)
