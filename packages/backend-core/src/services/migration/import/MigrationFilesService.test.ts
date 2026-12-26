import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { inMemoryObjectStore, MigrationUploadBucket } from "@maple/backend-platform/bindings"
import { type PollersClusterTrigger, PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	MigrationActivity,
	MigrationDays,
	MigrationFiles,
	Migrations,
	MigrationServices,
} from "@maple/db/tables"
import type { MigrationFileState } from "@maple/domain/migration/model"
import { Array as Arr, Effect, Layer, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { type MigrationFileUpload, MigrationFilesService } from "./MigrationFilesService"
import {
	daysOf,
	filesOf,
	gzipRecords,
	MIGRATION,
	migrationRow,
	ORG,
	seedMigration,
} from "./migration-test-support"

const freshDb = useFreshTestDb()
const NOW = Date.UTC(2026, 11, 10, 12)
const DAY = "2026-12-01"

const makeWorld = () => {
	const objects = new Map<string, Uint8Array>()
	const triggers: Array<PollersClusterTrigger> = []
	/** Runs once a file is in the bucket, before its row is written. */
	const duringPut: Array<Effect.Effect<unknown>> = []
	const store = inMemoryObjectStore(objects)
	const layer = MigrationFilesService.layer.pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				freshDb().layer,
				Layer.succeed(MigrationUploadBucket, {
					...store,
					put: (...file) => Effect.tap(store.put(...file), () => duringPut.shift() ?? Effect.void),
				}),
				Layer.succeed(PollersClusterWake, {
					trigger: (trigger) => Effect.sync(() => void triggers.push(trigger)),
				}),
			),
		),
	)
	return { objects, triggers, duringPut, layer }
}

const log = (body: string, service = "api") => ({
	type: "log",
	time: `${DAY}T10:00:00Z`,
	service,
	body,
})
const fileOf = (records: ReadonlyArray<unknown>, more: Partial<MigrationFileUpload> = {}) => ({
	tool: "sentry",
	signal: "logs" as const,
	day: DAY,
	part: 0,
	checkOnly: false,
	bytes: gzipRecords(records),
	...more,
})
const upload = (file: MigrationFileUpload) =>
	MigrationFilesService.use((files) => files.upload(ORG, MIGRATION, file))
const setState = (state: MigrationFileState) =>
	Database.use((database) =>
		database.execute((db) =>
			db.run(
				PG.update(MigrationFiles)
					.set({ state })
					.where(($) => [$.orgId.eq(ORG)]),
			),
		),
	)
const stop = Database.use((database) =>
	database.execute((db) =>
		db.run(
			PG.update(Migrations)
				.set({ stoppedAt: NOW })
				.where(($) => [$.orgId.eq(ORG)]),
		),
	),
)
const activity = Database.use((database) =>
	database.execute((db) =>
		db.run(
			PG.from(MigrationActivity)
				.select("text", "tone")
				.where(($) => [$.orgId.eq(ORG)]),
		),
	),
)

describe("MigrationFilesService", () => {
	it.effect("stores a correct file, then replaces the row and the object", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			const first = yield* upload(fileOf([log("a"), log("b", "web")]))
			assert.deepInclude(first, { accepted: true, state: "stored", records: 2, error_count: 0 })
			const firstKeys = [...world.objects.keys()]
			assert.strictEqual(firstKeys.length, 1)
			assert.isTrue(Str.startsWith(`v1/${ORG}/${MIGRATION}/sentry/logs/${DAY}/0-`)(firstKeys[0] ?? ""))

			yield* upload(fileOf([log("c")]))
			const files = yield* filesOf()
			assert.strictEqual(files.length, 1)
			assert.deepInclude(files[0], { state: "stored", records: 1 })
			assert.deepStrictEqual([...world.objects.keys()], [files[0]?.objectKey])
			assert.notDeepEqual([...world.objects.keys()], firstKeys)
			assert.strictEqual((yield* migrationRow()).agentLastSeenAt, NOW)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("stores nothing of a file with a wrong line", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			const refused = yield* upload(fileOf([log("a"), log("b", "")]))
			assert.deepInclude(refused, { accepted: false, state: null, error_count: 1 })
			assert.deepInclude(refused.errors[0], { line: 2, field: "service" })
			assert.strictEqual(world.objects.size, 0)
			assert.deepStrictEqual(yield* filesOf(), [])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("only checks a sample and says so in the activity", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			const checked = yield* upload(fileOf([log("a")], { checkOnly: true }))
			assert.deepInclude(checked, { accepted: true, state: null })
			assert.strictEqual(world.objects.size, 0)
			assert.deepStrictEqual(yield* filesOf(), [])
			assert.deepStrictEqual(yield* activity, [
				{ text: "Checked a sample of Sentry logs: 1 record, no problems", tone: "ok" },
			])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("leaves a file alone once its import began, and takes a failed one again", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* upload(fileOf([log("a")]))
			for (const state of ["importing", "imported"] as const) {
				yield* setState(state)
				const again = yield* upload(fileOf([log("b"), log("c")]))
				assert.deepInclude(again, { accepted: true, state })
				assert.strictEqual(world.objects.size, 1)
				assert.strictEqual((yield* filesOf())[0]?.records, 1)
			}
			yield* setState("failed")
			assert.strictEqual((yield* upload(fileOf([log("b"), log("c")]))).state, "stored")
			assert.strictEqual((yield* filesOf())[0]?.records, 2)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps nothing of a file whose migration ended while it was stored", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			const context = yield* Effect.context<Database>()
			world.duringPut.push(Effect.orDie(Effect.provideContext(stop, context)))
			const refused = yield* Effect.flip(upload(fileOf([log("a")])))
			assert.strictEqual(refused.message, "The migration is stopped.")
			assert.deepStrictEqual(yield* filesOf(), [])
			assert.strictEqual(world.objects.size, 0)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("refuses an unknown tool, an ended migration, another org's migration and a wrong day", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			const failure = (file: MigrationFileUpload) => Effect.flip(upload(file))
			const file = fileOf([log("a")])
			assert.include((yield* failure({ ...file, tool: "datadog" })).message, "report_migration_tools")
			assert.include((yield* failure({ ...file, day: "2026-12-11" })).message, "not begun")
			assert.include((yield* failure({ ...file, day: "2026-02-30" })).message, "is not a day")
			const other = yield* Effect.flip(
				MigrationFilesService.use((files) =>
					files.upload(ORG, "22222222-2222-4222-8222-222222222222" as typeof MIGRATION, file),
				),
			)
			assert.strictEqual(other._tag, "@maple/http/errors/MigrationNotFoundError")
			yield* stop
			assert.strictEqual((yield* failure(file)).message, "The migration is stopped.")
			assert.strictEqual(world.objects.size, 0)
		}).pipe(Effect.provide(world.layer))
	})

	const report = (parts: number, sourceRecords: number | null = null) =>
		MigrationFilesService.use((files) =>
			files.completeDays(ORG, MIGRATION, {
				tool: "sentry",
				days: [{ signal: "logs", day: DAY, parts, source_records: sourceRecords }],
			}),
		)

	it.effect("closes a day once every part is here and wakes the importer", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* upload(fileOf([log("a")]))
			const missing = yield* Effect.flip(report(2))
			assert.strictEqual(missing._tag, "@maple/http/errors/MigrationConflictError")
			assert.strictEqual(
				missing.message,
				`Part 1 of logs on ${DAY} is missing. Send it, then report the day again.`,
			)
			assert.deepStrictEqual(yield* daysOf(), [])
			assert.deepStrictEqual(world.triggers, [])

			yield* upload(fileOf([log("b"), log("c")], { part: 1 }))
			const days = yield* report(2, 3)
			assert.deepInclude(days[0], {
				object: "migration_day",
				uploaded: true,
				source_records: 3,
				uploaded_records: 3,
				imported_records: 0,
			})
			assert.deepStrictEqual(world.triggers, [
				{ _tag: "MigrationImport", orgId: ORG, migrationId: MIGRATION },
			])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("opens a complete day again when one of its parts is replaced", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* upload(fileOf([log("a")]))
			yield* report(1)
			yield* upload(fileOf([log("b"), log("c")]))
			assert.isNull((yield* daysOf())[0]?.parts)
			const [day] = yield* report(1)
			assert.deepInclude(day, { uploaded: true, uploaded_records: 2 })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("forgets what was counted for a day when another part of it arrives", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* upload(fileOf([log("a")]))
			yield* report(1)
			yield* setState("imported")
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.update(MigrationDays)
							.set({ mapleRecords: 1, checkedAt: NOW })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				),
			)
			yield* upload(fileOf([log("b")], { part: 1 }))
			const [day] = yield* report(2, 2)
			// The first part's number would read as a match for the whole day.
			assert.deepInclude(day, { uploaded: true, uploaded_records: 2, maple_records: null })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("a completed day shows that the agent is no longer stuck", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const blocker = {
				step: "history",
				title: "Sentry is slow",
				detail: null,
				reportedAt: NOW,
			} as const
			yield* seedMigration({ now: NOW, migration: { blocker } })
			yield* upload(fileOf([log("a")]))
			assert.isNotNull((yield* migrationRow()).blocker)
			yield* report(1)
			assert.isNull((yield* migrationRow()).blocker)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("takes no days older than the longest history", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			const oldest = "2025-12-09"
			const record = { ...log("a"), time: `${oldest}T10:00:00Z` }
			assert.isTrue((yield* upload(fileOf([record], { day: oldest }))).accepted)
			const older = yield* Effect.flip(upload(fileOf([record], { day: "2025-12-08" })))
			assert.include(older.message, "more than 366 days ago")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("asks to wait while enough is waiting for its import, but still checks samples", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* Effect.forEach(Arr.range(1, 25), (part) => upload(fileOf([log("a")], { part })))
			const setBytes = (bytes: number) =>
				Database.use((database) =>
					database.execute((db) =>
						db.run(
							PG.update(MigrationFiles)
								.set({ bytes })
								.where(($) => [$.orgId.eq(ORG)]),
						),
					),
				)
			yield* setBytes(1_999_999_999)
			yield* upload(fileOf([log("a")], { part: 26 }))
			yield* setBytes(2_000_000_000)
			const nextDay = "2026-12-02"
			const otherDay = fileOf([{ ...log("a"), time: `${nextDay}T10:00:00Z` }], { day: nextDay })
			const busy = yield* Effect.flip(upload(otherDay))
			assert.strictEqual(busy._tag, "@maple/http/errors/MigrationImportBusyError")
			assert.include(busy.message, "waits in Maple to be imported")
			const setApproved = (importApprovedAt: number | null) =>
				Database.use((database) =>
					database.execute((db) =>
						db.run(
							PG.update(Migrations)
								.set({ importApprovedAt })
								.where(($) => [$.orgId.eq(ORG)]),
						),
					),
				)
			yield* setApproved(null)
			assert.include((yield* Effect.flip(upload(otherDay))).message, "once the person starts it")
			yield* setApproved(NOW)
			assert.isTrue((yield* upload(fileOf([log("a")], { checkOnly: true }))).accepted)
			// The day that was begun may be finished.
			assert.isTrue((yield* upload(fileOf([log("a")], { part: 27 }))).accepted)
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.update(MigrationServices)
							.set({ liveSince: { traces: NOW, logs: null, metrics: null } })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				),
			)
			assert.include((yield* Effect.flip(upload(otherDay))).message, "waits in Maple to be imported")
			yield* setState("imported")
			assert.isTrue((yield* upload(otherDay)).accepted)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("takes at most 20,000 issues, the same ones of another day not counted twice", () => {
		const world = makeWorld()
		const issue = {
			type: "issue",
			source_id: "1",
			title: "Boom",
			service: "api",
			status: "open",
			first_seen: `${DAY}T10:00:00Z`,
			last_seen: `${DAY}T10:00:00Z`,
			count: 1,
			exception: { type: "Error" },
		}
		const issues = (day: string, part = 0) => upload(fileOf([issue], { signal: "issues", day, part }))
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* issues("2026-12-09")
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.update(MigrationFiles)
							.set({ records: 20_000 })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				),
			)
			const over = yield* Effect.flip(issues("2026-12-09", 1))
			assert.include(over.message, "at most 20,000 issues")
			assert.include(over.message, "Send the ones seen last")
			assert.isTrue((yield* issues("2026-12-10")).accepted)
			assert.isTrue((yield* issues("2026-12-09")).accepted)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("drops parts beyond the reported number and takes a day without data", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* seedMigration({ now: NOW })
			yield* Effect.forEach([0, 1, 2], (part) => upload(fileOf([log("a")], { part })))
			const [day] = yield* report(1)
			assert.strictEqual(day?.uploaded_records, 1)
			assert.deepStrictEqual(
				Arr.map(yield* filesOf(), (file) => file.part),
				[0],
			)
			assert.strictEqual(world.objects.size, 1)
			const [empty] = yield* report(0, 0)
			assert.deepInclude(empty, { uploaded: true, source_records: 0, uploaded_records: 0 })
			assert.strictEqual(world.objects.size, 0)
			assert.deepInclude((yield* daysOf())[0], { parts: 0, sourceRecords: 0 })
		}).pipe(Effect.provide(world.layer))
	})
})
