import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ClerkRequestError } from "@maple/auth"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EmailDeliveryError, EmailService } from "@maple/backend-platform/EmailService"
import { testEnvLayer } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	MigrationDays,
	MigrationFiles,
	MigrationItems,
	Migrations,
	MigrationServices,
} from "@maple/db/tables"
import { MIGRATION_SERVICE_SILENT_MS, NOT_LIVE_YET } from "@maple/domain/migration/model"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { Array as Arr, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import { MIGRATION, migrationRow, ORG, seedMigration, USER } from "./import/migration-test-support"
import { MigrationEmailRecipient, MigrationEmailService } from "./MigrationEmailService"

const freshDb = useFreshTestDb()
const LIVE_AT = Date.UTC(2026, 11, 9, 14, 40)
const HOUR_MS = 3_600_000
const LIVE = { traces: LIVE_AT, logs: LIVE_AT, metrics: LIVE_AT }
/** The first full hour after the switch is over. */
const CHECK_AT = Date.UTC(2026, 11, 9, 16)
const SILENT_AT = LIVE_AT + MIGRATION_SERVICE_SILENT_MS + 1

const makeWorld = (
	options: { readonly address?: null; isDown?: "for now" | "for good" | "lookup" | undefined } = {},
) => {
	const sent: Array<{ readonly to: string; readonly subject: string; readonly html: string }> = []
	const layer = Layer.effect(MigrationEmailService, MigrationEmailService.make).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				freshDb().layer,
				testEnvLayer({ MAPLE_APP_BASE_URL: "https://app.maple.test/" }),
				Layer.mock(RetentionService)({
					get: () =>
						Effect.succeed({
							overrides: {},
							days: DEFAULT_RETENTION_DAYS,
							readHorizonDays: DEFAULT_RETENTION_DAYS,
							sources: [],
							bounded: false,
						}),
				}),
				Layer.succeed(MigrationEmailRecipient, {
					verifiedEmail: (userId, orgId) =>
						options.isDown === "lookup"
							? Effect.fail(
									new ClerkRequestError({
										message: "Clerk is down",
										status: 503,
										cause: null,
									}),
								)
							: Effect.succeed(
									options.address === null || userId !== USER || orgId !== ORG
										? null
										: "ada@acme.test",
								),
					orgName: () => Effect.succeed("Acme"),
				}),
				Layer.succeed(EmailService, {
					isConfigured: true,
					send: (to, subject, html) =>
						options.isDown
							? Effect.fail(
									new EmailDeliveryError({
										message: "provider down",
										permanent: options.isDown === "for good",
									}),
								)
							: Effect.sync(() => void sent.push({ to, subject, html })),
				}),
			),
		),
	)
	return { sent, layer }
}

type Seed = Omit<Parameters<typeof seedMigration>[0], "now">

/** A migration whose import is done, one day of logs in it, at `at`. */
const seed = Effect.fnUntraced(function* (at: number, more: Seed = {}) {
	yield* TestClock.setTime(at)
	yield* seedMigration({
		now: LIVE_AT,
		services: { api: LIVE },
		pullRequestAt: LIVE_AT - HOUR_MS,
		...more,
		migration: {
			// Nothing left to send: the file below is all there is.
			history: { logs: 0, traces: 0, metrics: 0, events: 0 },
			importState: "done",
			importFinishedAt: LIVE_AT,
			...more.migration,
		},
	})
	const day = {
		orgId: ORG,
		migrationId: MIGRATION,
		tool: "sentry",
		signal: "logs",
		day: "2026-12-08",
	} as const
	yield* Database.use((database) =>
		database.execute((db) =>
			Effect.andThen(
				db.run(
					PG.insertInto(MigrationFiles).values({
						...day,
						part: 0,
						objectKey: null,
						records: 1000,
						bytes: 2_000_000_000,
						state: "imported",
						importedBatches: 1,
						importedRecords: 500,
						error: null,
						createdAt: LIVE_AT,
						updatedAt: LIVE_AT,
					}),
				),
				db.run(
					PG.insertInto(MigrationDays).values({
						...day,
						parts: 1,
						sourceRecords: null,
						updatedAt: LIVE_AT,
					}),
				),
			),
		),
	)
})
const sendDue = MigrationEmailService.use((service) => service.sendDue(ORG, MIGRATION))
const at = (time: number) => Effect.andThen(TestClock.setTime(time), sendDue)
const subjects = (world: ReturnType<typeof makeWorld>) => Arr.map(world.sent, ({ subject }) => subject)
const setMigration = (set: PG.UpdateSetOf<typeof Migrations>) =>
	Database.use((database) =>
		database.execute((db) =>
			db.run(
				PG.update(Migrations)
					.set(set)
					.where(($) => [$.orgId.eq(ORG)]),
			),
		),
	)

const HISTORY = "Your history is in Maple · Acme"
const CHECK = "One prompt left · Acme"
const SILENT = "web sends nothing · Acme"

describe("MigrationEmailService", () => {
	it.effect("mails the arrived history once, then the check after an hour of live data", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS)
			assert.strictEqual(yield* sendDue, CHECK_AT)
			assert.strictEqual(yield* sendDue, CHECK_AT)
			assert.deepStrictEqual(subjects(world), [HISTORY])
			assert.strictEqual(world.sent[0]?.to, "ada@acme.test")
			const html = world.sent[0]?.html ?? ""
			assert.include(html, "Migration of Acme")
			// Half of the file's records were imported.
			assert.include(html, "1.0 GB, 1 day")
			assert.include(html, "Compare from 9 December, 16:00 UTC")
			assert.include(html, ">Under $1<")

			assert.strictEqual(yield* at(CHECK_AT - 1), CHECK_AT)
			assert.lengthOf(world.sent, 1)
			assert.isNull(yield* at(CHECK_AT))
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), [HISTORY, CHECK])
			assert.include(world.sent[1]?.html ?? "", "Follow https://maple.dev/migrate.md")
			assert.deepInclude(yield* migrationRow(), {
				historyEmailAt: LIVE_AT + HOUR_MS,
				checkEmailAt: CHECK_AT,
				silentEmailAt: null,
			})
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails once that the history arrived when only the history moves", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, {
				services: { api: NOT_LIVE_YET },
				migration: { scope: "history", importState: "running", importFinishedAt: null },
			})
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), [])
			yield* setMigration({ importState: "done" })
			assert.isNull(yield* sendDue)
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), [HISTORY])
			assert.include(world.sent[0]?.html ?? "", "Let your agent compare it")
			assert.isNull(yield* at(CHECK_AT))
			assert.lengthOf(world.sent, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails that the history is in also when Maple had all of it already", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, {
				services: { api: NOT_LIVE_YET },
				migration: { scope: "history" },
			})
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.update(MigrationFiles)
							.set({ importedRecords: 0, cutRecords: 1000 })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				),
			)
			yield* sendDue
			assert.deepStrictEqual(subjects(world), [HISTORY])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("sends each email once when two pollers run at the same time", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(CHECK_AT)
			yield* Effect.all([sendDue, sendDue, sendDue], { concurrency: "unbounded" })
			// The history arrived so late that the check can start: one email says both.
			assert.deepStrictEqual(subjects(world), [HISTORY])
			assert.include(world.sent[0]?.html ?? "", "Follow https://maple.dev/migrate.md")
			assert.include(world.sent[0]?.html ?? "", "1.0 GB, 1 day")
			assert.deepInclude(yield* migrationRow(), { historyEmailAt: CHECK_AT, checkEmailAt: CHECK_AT })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("asks for the check after a day when no history was imported", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS)
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(PG.deleteFrom(MigrationDays).where(($) => [$.orgId.eq(ORG)])),
				),
			)
			const dayLater = LIVE_AT + 24 * HOUR_MS
			assert.strictEqual(yield* sendDue, dayLater)
			assert.isNull(yield* at(dayLater))
			assert.include(subjects(world), CHECK)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("asks again once what had to wait for its data can be compared", () => {
		const world = makeWorld()
		const restAt = LIVE_AT + 24 * HOUR_MS
		return Effect.gen(function* () {
			yield* seed(CHECK_AT, { migration: { checkStartedAt: CHECK_AT, agentLastSeenAt: CHECK_AT } })
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.insertInto(MigrationItems).values({
							id: "item",
							orgId: ORG,
							migrationId: MIGRATION,
							tool: "sentry",
							kind: "dashboard",
							sourceId: "1",
							name: "Hosts",
							state: "created",
							mapleId: "dashboard",
							checkState: "unchecked",
							checkAfter: restAt,
							createdAt: CHECK_AT,
							updatedAt: CHECK_AT,
						}),
					),
				),
			)
			assert.strictEqual(yield* sendDue, restAt)
			assert.deepStrictEqual(subjects(world), [])
			assert.isNull(yield* at(restAt))
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), [CHECK])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails about a silent service two hours after the first live data", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, { services: { api: LIVE, web: NOT_LIVE_YET } })
			assert.strictEqual(yield* sendDue, CHECK_AT)
			assert.strictEqual(yield* at(CHECK_AT), SILENT_AT)
			assert.strictEqual(yield* at(SILENT_AT - 1), SILENT_AT)
			assert.deepStrictEqual(subjects(world), [HISTORY])
			assert.isNull(yield* at(SILENT_AT))
			yield* sendDue
			assert.deepStrictEqual(subjects(world), [HISTORY, SILENT])
			const html = world.sent[1]?.html ?? ""
			assert.include(html, "Pull request #1 is merged and 1 of 2 services are live.")
			assert.include(html, "It still sends to Sentry")
			assert.include(html, 'href="https://app.maple.test/migration"')
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails about a silent service while the import still waits, and the rest after it", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, {
				services: { api: LIVE, web: NOT_LIVE_YET },
				migration: { importState: "running", importFinishedAt: null },
			})
			assert.strictEqual(yield* sendDue, SILENT_AT)
			assert.deepStrictEqual(subjects(world), [])
			assert.isNull(yield* at(SILENT_AT))
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), [SILENT])
			yield* setMigration({ importState: "done" })
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), [SILENT, HISTORY])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("does not call the import finished while another tool is being read", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, { migration: { readFinishedAt: null } })
			yield* sendDue
			assert.deepStrictEqual(subjects(world), [])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails about a silent service while the agent still has days to send", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(SILENT_AT, {
				services: { api: LIVE, web: NOT_LIVE_YET },
				migration: {
					importState: "running",
					importFinishedAt: null,
					history: { logs: 7, traces: 0, metrics: 0, events: 0 },
				},
			})
			yield* sendDue
			assert.deepStrictEqual(subjects(world), [SILENT])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("says nothing about a service that arrived in time", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, { services: { api: LIVE, web: NOT_LIVE_YET } })
			assert.strictEqual(yield* sendDue, CHECK_AT)
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.update(MigrationServices)
							.set({ liveSince: LIVE })
							.where(($) => [$.orgId.eq(ORG), $.service.eq("web")]),
					),
				),
			)
			assert.isNull(yield* at(SILENT_AT))
			assert.deepStrictEqual(subjects(world), [HISTORY, CHECK])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("asks for the check after an hour of the last service that went live", () => {
		const world = makeWorld()
		const later = LIVE_AT + 5 * HOUR_MS
		return Effect.gen(function* () {
			yield* seed(later, {
				services: { api: LIVE, web: { traces: later, logs: null, metrics: null } },
			})
			assert.strictEqual(yield* sendDue, CHECK_AT + 5 * HOUR_MS)
			yield* at(CHECK_AT)
			assert.deepStrictEqual(subjects(world), [HISTORY])
			yield* at(CHECK_AT + 5 * HOUR_MS)
			assert.deepStrictEqual(subjects(world), [HISTORY, CHECK])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails once that the import failed, and what is wrong", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, {
				migration: { importState: "failed", importError: "The gateway refused the logs." },
			})
			assert.isNull(yield* sendDue)
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(subjects(world), ["The import stopped · Acme"])
			assert.include(world.sent[0]?.html ?? "", "The gateway refused the logs.")
			assert.include(world.sent[0]?.html ?? "", "Press Try again on the migration page")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("mails that the import failed also while the agent still reads another tool", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, {
				migration: { importState: "failed", importError: "Refused.", readFinishedAt: null },
			})
			yield* sendDue
			assert.deepStrictEqual(subjects(world), ["The import stopped · Acme"])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("waits for the days a service that went live late adds to an import that was done", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(LIVE_AT + HOUR_MS, {
				migration: { history: { logs: 7, traces: 0, metrics: 0, events: 0 } },
			})
			yield* sendDue
			assert.deepStrictEqual(subjects(world), [])
			yield* setMigration({ history: { logs: 0, traces: 0, metrics: 0, events: 0 } })
			yield* sendDue
			assert.deepStrictEqual(subjects(world), [HISTORY])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("sends nothing about a state that has passed", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seed(CHECK_AT, { migration: { checkStartedAt: CHECK_AT - 1 } })
			assert.isNull(yield* sendDue)
			yield* setMigration({ checkStartedAt: null, stoppedAt: CHECK_AT })
			assert.isNull(yield* sendDue)
			yield* setMigration({ stoppedAt: null, finishedAt: CHECK_AT })
			assert.isNull(yield* sendDue)
			yield* setMigration({ finishedAt: null, importState: "running" })
			assert.isNull(yield* sendDue)
			assert.deepStrictEqual(world.sent, [])
			assert.isNull((yield* migrationRow()).historyEmailAt)
		}).pipe(Effect.provide(world.layer))
	})

	for (const { reason, ...options } of [
		{ reason: "no verified address", address: null },
		{ reason: "the provider refuses the address", isDown: "for good" },
	] as const) {
		it.effect(`does not try an email twice: ${reason}`, () => {
			const world = makeWorld(options)
			return Effect.gen(function* () {
				yield* seed(LIVE_AT + HOUR_MS)
				assert.strictEqual(yield* sendDue, CHECK_AT)
				assert.strictEqual((yield* migrationRow()).historyEmailAt, LIVE_AT + HOUR_MS)
				assert.deepStrictEqual(world.sent, [])
			}).pipe(Effect.provide(world.layer))
		})
	}

	for (const isDown of ["for now", "lookup"] as const) {
		it.effect(`tries an email again a quarter of an hour after a failure (${isDown})`, () => {
			const options: Parameters<typeof makeWorld>[0] = { isDown }
			const world = makeWorld(options)
			return Effect.gen(function* () {
				const now = LIVE_AT + HOUR_MS
				yield* seed(now)
				assert.strictEqual(yield* sendDue, now + HOUR_MS / 4)
				assert.isNull((yield* migrationRow()).historyEmailAt)
				options.isDown = undefined
				assert.strictEqual(yield* at(now + HOUR_MS / 4), CHECK_AT)
				assert.deepStrictEqual(subjects(world), [HISTORY])
			}).pipe(Effect.provide(world.layer))
		})
	}
})
