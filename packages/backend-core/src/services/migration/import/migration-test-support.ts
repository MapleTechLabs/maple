// Rows of a migration for the tests of this folder.

import { gzipSync } from "node:zlib"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	MigrationDays,
	MigrationFiles,
	MigrationPullRequests,
	Migrations,
	MigrationServices,
	MigrationTools,
} from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { NOT_LIVE_YET, type MigrationLiveSince } from "@maple/domain/migration/model"
import { MigrationId, OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Number as Num, Record as Rec, Schema } from "effect"

export const ORG = Schema.decodeSync(OrgId)("org_migration_import")
export const USER = Schema.decodeSync(UserId)("user_migration_import")
export const MIGRATION = Schema.decodeSync(MigrationId)("11111111-1111-4111-8111-111111111111")

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
export const gzipRecords = (records: ReadonlyArray<unknown>) =>
	new Uint8Array(
		gzipSync(
			Arr.join(
				Arr.map(records, (record) => encodeJson(record)),
				"\n",
			),
		),
	)

export const seedMigration = Effect.fnUntraced(function* (options: {
	readonly now: number
	readonly services?: Readonly<Record<string, MigrationLiveSince>>
	readonly migration?: Partial<PG.InsertRowOf<typeof Migrations>>
	readonly pullRequestAt?: number
	readonly migrationId?: MigrationId
}) {
	const { now, migrationId = MIGRATION } = options
	const own = { orgId: ORG, migrationId }
	const database = yield* Database
	yield* database.execute((db) =>
		Effect.gen(function* () {
			yield* db.run(
				PG.insertInto(Migrations).values({
					id: migrationId,
					orgId: ORG,
					createdBy: USER,
					agentName: null,
					connectedAt: now,
					agentLastSeenAt: null,
					scope: "both",
					readFinishedAt: now,
					importApprovedAt: now,
					blocker: null,
					history: { logs: 7, traces: 7, metrics: 7, events: 30 },
					importState: "waiting",
					importStartedAt: null,
					importFinishedAt: null,
					importError: null,
					checkStartedAt: null,
					checkFinishedAt: null,
					finishedAt: null,
					stoppedAt: null,
					leaseUntil: null,
					nextAttemptAt: null,
					historyEmailAt: null,
					checkEmailAt: null,
					silentEmailAt: null,
					createdAt: now,
					updatedAt: now,
					...options.migration,
				}),
			)
			yield* db.run(
				PG.insertInto(MigrationTools).values({
					...own,
					tool: "sentry",
					name: "Sentry",
					state: "read",
					adapter: "ready",
					signals: Arr.map(["logs", "traces", "metrics", "events"] as const, (signal) => ({
						signal,
						days: 90,
						records: null,
						bytes: null,
						unavailable: null,
					})),
					note: null,
					accessUrl: null,
					createdAt: now,
					updatedAt: now,
				}),
			)
			yield* db.run(
				PG.insertInto(MigrationServices).values(
					Arr.map(
						Rec.toEntries(options.services ?? { api: NOT_LIVE_YET, web: NOT_LIVE_YET }),
						([service, liveSince]) => ({
							...own,
							service,
							runtime: null,
							setupPath: null,
							tools: ["sentry"],
							skipped: false,
							liveSince,
							createdAt: now,
							updatedAt: now,
						}),
					),
				),
			)
			if (options.pullRequestAt !== undefined) {
				yield* db.run(
					PG.insertInto(MigrationPullRequests).values({
						...own,
						url: "https://example.test/pull/1",
						purpose: "send",
						state: "merged",
						// Merged a moment after it was opened.
						stateChangedAt: Num.increment(options.pullRequestAt),
						title: null,
						createdAt: options.pullRequestAt,
						updatedAt: options.pullRequestAt,
					}),
				)
			}
		}),
	)
})

export const filesOf = Effect.fnUntraced(function* () {
	const database = yield* Database
	return yield* database.execute((db) =>
		db.run(
			PG.from(MigrationFiles)
				.select()
				.where(($) => [$.orgId.eq(ORG)])
				.orderBy(["day", "asc"], ["signal", "asc"], ["part", "asc"]),
		),
	)
})

export const migrationRow = Effect.fnUntraced(function* () {
	const database = yield* Database
	const rows = yield* database.execute((db) =>
		db.run(
			PG.from(Migrations)
				.select()
				.where(($) => [$.orgId.eq(ORG)]),
		),
	)
	return Arr.getUnsafe(rows, 0)
})

export const daysOf = Effect.fnUntraced(function* () {
	const database = yield* Database
	return yield* database.execute((db) =>
		db.run(
			PG.from(MigrationDays)
				.select()
				.where(($) => [$.orgId.eq(ORG)])
				.orderBy(["day", "asc"]),
		),
	)
})
