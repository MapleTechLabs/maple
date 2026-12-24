import { gunzipSync } from "node:zlib"
import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { inMemoryObjectStore, MigrationUploadBucket } from "@maple/backend-platform/bindings"
import { PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { testEnvLayer } from "@maple/backend-testing/env-test-support"
import { testEdgeCache, useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	MigrationActivity,
	MigrationDays,
	MigrationFiles,
	MigrationPullRequests,
	Migrations,
	MigrationServices,
	MigrationTools,
} from "@maple/db/tables"
import { MigrationId } from "@maple/primitives"
import {
	MIGRATION_DAY_MS,
	type MigrationFileSignal,
	type MigrationLiveSince,
	NOT_LIVE_YET,
} from "@maple/domain/migration/model"
import type { MigrationIssueRecord } from "@maple/domain/migration/spec"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, Cause, Effect, Exit, Layer, Number as Num, Schema, String as Str } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import {
	compiledQueryAnswering,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { MigrationEmailService } from "../MigrationEmailService"
import { MigrationIssueWriter } from "@maple/backend-core/errors/MigrationIssueWriter"
import { MigrationFilesService } from "./MigrationFilesService"
import { listDueMigrations, MigrationImportService } from "./MigrationImportService"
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
const MINUTE_MS = 60_000
const LIVE_AT = Date.UTC(2026, 11, 9, 23)
/** The day before the switch. */
const DAY = "2026-12-08"
const live = (at: number): MigrationLiveSince => ({ traces: at, logs: at, metrics: at })

interface Sent {
	readonly path: string
	readonly records: number
	readonly authorization: string | undefined
}
type Reply = "taken" | "crash" | { readonly status: number; readonly body?: string }

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))
const LogsPayload = Schema.Struct({
	resourceLogs: Schema.Array(
		Schema.Struct({
			scopeLogs: Schema.Array(Schema.Struct({ logRecords: Schema.Array(Schema.Unknown) })),
		}),
	),
})
const recordsIn = (path: string, body: string) =>
	path === "/v1/logs"
		? Arr.flatMap(Schema.decodeUnknownSync(LogsPayload)(decodeJson(body)).resourceLogs, (resource) =>
				Arr.flatMap(resource.scopeLogs, (scope) => scope.logRecords),
			).length
		: Arr.filter(Str.split("\n")(body), (line) => line !== "").length

const makeWorld = (flags = OrganizationFeatureFlagsService.allEnabled) => {
	const objects = new Map<string, Uint8Array>()
	const sent: Array<Sent> = []
	const replies: Array<Reply> = []
	const issues: Array<MigrationIssueRecord> = []
	/** Runs while the gateway answers. */
	const during: Array<Effect.Effect<unknown>> = []
	/** What the warehouse answers, by the query's context. */
	const warehouse = new Map<string, ReadonlyArray<Record<string, unknown>>>()
	const gateway = HttpClient.make((request, url) =>
		Effect.suspend(() => {
			const reply = replies.shift() ?? "taken"
			if (reply === "crash") return Effect.die("the worker was evicted")
			const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array()
			const isGzipped = request.headers["content-encoding"] === "gzip"
			const body = Buffer.from(isGzipped ? gunzipSync(bytes) : bytes).toString("utf8")
			if (reply === "taken") {
				sent.push({
					path: url.pathname,
					records: recordsIn(url.pathname, body),
					authorization: request.headers.authorization,
				})
			}
			return Effect.as(
				during.shift() ?? Effect.void,
				HttpClientResponse.fromWeb(
					request,
					reply === "taken"
						? new Response("{}", { status: 200 })
						: new Response(reply.body ?? "", { status: reply.status }),
				),
			)
		}),
	)
	const db = freshDb()
	/** When the emails ask for the next turn. */
	const emailsDueAt: Array<number> = []
	const layer = Layer.mergeAll(MigrationImportService.layer, MigrationFilesService.layer).pipe(
		Layer.provideMerge(OrgIngestKeysService.layer),
		Layer.provideMerge(
			Layer.mergeAll(
				db.layer,
				testEdgeCache(db),
				flags,
				Layer.succeed(HttpClient.HttpClient, gateway),
				Layer.succeed(MigrationUploadBucket, inMemoryObjectStore(objects)),
				Layer.succeed(MigrationEmailService, {
					sendDue: () => Effect.sync(() => emailsDueAt[0] ?? null),
				}),
				Layer.succeed(PollersClusterWake, { trigger: () => Effect.void }),
				Layer.succeed(MigrationIssueWriter, {
					importIssues: (_orgId, _migration, records) =>
						Effect.sync(() => void issues.push(...records)),
				}),
				Layer.succeed(
					WarehouseQueryService,
					makeWarehouseServiceStub({
						compiledQuery: compiledQueryAnswering(
							(_query, options) => warehouse.get(options?.context ?? "") ?? [],
						),
					}),
				),
			),
		),
		Layer.provideMerge(testEnvLayer({ MAPLE_INGEST_PUBLIC_URL: "https://ingest.test/" })),
	)
	return { objects, sent, replies, during, issues, emailsDueAt, warehouse, layer }
}

const log = (day: string, index: number, service = "api") => ({
	type: "log",
	time: `${day}T10:00:00Z`,
	service,
	body: `line ${index}`,
})
const logs = (day: string, count: number) => gzipRecords(Arr.makeBy(count, (index) => log(day, index)))

/** Sends one day as one file and reports it complete. */
const sendDay = (day: string, bytes: Uint8Array, signal: MigrationFileSignal = "logs") =>
	MigrationFilesService.use((files) =>
		files.upload(ORG, MIGRATION, { tool: "sentry", signal, day, part: 0, checkOnly: false, bytes }).pipe(
			Effect.tap((file) => Effect.sync(() => assert.deepStrictEqual(file.errors, []))),
			Effect.andThen(
				files.completeDays(ORG, MIGRATION, {
					tool: "sentry",
					days: [{ signal, day, parts: 1, source_records: null }],
				}),
			),
		),
	)
const listDue = Database.use((database) => database.execute(listDueMigrations))
const turn = MigrationImportService.use((service) => service.run(ORG, MIGRATION))
/** The turn the last one asked for. */
const nextTurn = Effect.andThen(TestClock.adjust(15_000), turn)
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
const activity = Database.use((database) =>
	database.execute((db) =>
		db.run(
			PG.from(MigrationActivity)
				.select("text")
				.where(($) => [$.orgId.eq(ORG)]),
		),
	),
)
const texts = Effect.map(activity, (lines) => Arr.map(lines, (line) => line.text))

const seedLive = (more: Partial<Parameters<typeof seedMigration>[0]> = {}) =>
	Effect.andThen(
		TestClock.setTime(NOW),
		seedMigration({ now: NOW, services: { api: live(LIVE_AT) }, ...more }),
	)

/** Imports two logs of every day of the range, until the import is done. */
const WEEK = Arr.makeBy(8, (index) => `2026-12-0${index + 2}`)
const importWeek = Effect.gen(function* () {
	yield* seedLive({ migration: { history: { logs: 7, traces: 0, metrics: 0, events: 0 } } })
	yield* Effect.forEach(WEEK, (day) => sendDay(day, logs(day, 2)))
	yield* Effect.repeat(nextTurn, { times: 8 })
})

describe("MigrationImportService", () => {
	it.effect("imports a day in batches, then deletes the file", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 4500))
			assert.strictEqual(world.objects.size, 1)
			const { nextAtMs } = yield* turn
			assert.deepStrictEqual(
				Arr.map(world.sent, ({ path, records }) => [path, records]),
				[
					["/v1/logs", 2000],
					["/v1/logs", 2000],
					["/v1/logs", 500],
				],
			)
			assert.isTrue(Str.startsWith("Bearer maple_sk_")(world.sent[0]?.authorization ?? ""))
			assert.deepInclude((yield* filesOf())[0], {
				state: "imported",
				importedBatches: 3,
				importedRecords: 4500,
				cutRecords: 0,
				refusedRecords: 0,
				objectKey: null,
			})
			assert.strictEqual(world.objects.size, 0)
			assert.deepInclude(yield* migrationRow(), {
				importState: "running",
				importStartedAt: NOW,
				leaseUntil: null,
			})
			assert.strictEqual(nextAtMs, NOW + 15_000)
			yield* nextTurn
			assert.strictEqual(world.sent.length, 3)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("goes on after the last batch the gateway took when a turn dies", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 4500))
			world.replies.push("taken", "crash")
			const exit = yield* Effect.exit(turn)
			assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
			assert.deepInclude((yield* filesOf())[0], { state: "importing", importedBatches: 1 })
			yield* turn
			assert.deepStrictEqual(
				Arr.map(world.sent, ({ records }) => records),
				[2000, 2000, 500],
			)
			assert.deepInclude((yield* filesOf())[0], { state: "imported", importedRecords: 4500 })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("leaves a migration alone while another turn holds it", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({ migration: { leaseUntil: NOW + 60_000 } })
			yield* sendDay(DAY, logs(DAY, 1))
			assert.deepStrictEqual(yield* turn, { nextAtMs: NOW + 60_000 })
			assert.strictEqual(world.sent.length, 0)
			yield* TestClock.setTime(NOW + 60_001)
			yield* turn
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("imports nothing while paused, and goes on when resumed", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({ migration: { importState: "paused", importStartedAt: NOW } })
			yield* sendDay(DAY, logs(DAY, 1))
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
			assert.strictEqual(world.sent.length, 0)
			yield* setMigration({ importState: "running" })
			yield* turn
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("stops after the current batch when it is paused", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 4500))
			const context = yield* Effect.context<Database>()
			world.during.push(
				Effect.orDie(Effect.provideContext(setMigration({ importState: "paused" }), context)),
			)
			yield* turn
			assert.deepInclude((yield* filesOf())[0], { state: "importing", importedBatches: 1 })
			assert.strictEqual((yield* migrationRow()).importState, "paused")
			yield* setMigration({ importState: "running" })
			yield* turn
			assert.deepStrictEqual(
				Arr.map(world.sent, ({ records }) => records),
				[2000, 2000, 500],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("waits for the first live service", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({ services: { api: NOT_LIVE_YET } })
			yield* sendDay(DAY, logs(DAY, 1))
			yield* turn
			assert.strictEqual(world.sent.length, 0)
			assert.strictEqual((yield* migrationRow()).importState, "waiting")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("finds the live service, then imports the day of the switch up to it", () => {
		const world = makeWorld()
		const switchDay = "2026-12-09"
		return Effect.gen(function* () {
			yield* seedLive({
				services: { api: NOT_LIVE_YET, web: NOT_LIVE_YET },
				pullRequestAt: NOW - 2 * MIGRATION_DAY_MS,
			})
			yield* TestClock.setTime(LIVE_AT + 90 * 60_000)
			yield* sendDay(
				switchDay,
				gzipRecords([
					{ ...log(switchDay, 1), time: `${switchDay}T22:59:59.999Z` },
					{ ...log(switchDay, 2), time: `${switchDay}T23:00:00Z` },
					{ ...log(switchDay, 3, "web"), time: `${switchDay}T23:30:00Z` },
				]),
			)
			const arrived = (service: string) => ({ service, traces: 0, logs: 5, metrics: 0 })
			const first = (service: string, at: number, environment = "production") => ({
				signal: "logs",
				service,
				environment,
				firstSeen: formatWarehouseDateTime(at),
			})
			world.warehouse.set("migrationArrived", [arrived("api")])
			world.warehouse.set("migrationFirstLive", [
				first("api", LIVE_AT - 60_000, "preview"),
				first("api", LIVE_AT),
			])
			yield* turn
			assert.deepStrictEqual(yield* texts, ["api is sending to Maple"])
			// `web` may still end its history on this day.
			assert.strictEqual(world.sent.length, 0)

			world.warehouse.set("migrationArrived", [arrived("api"), arrived("web")])
			world.warehouse.set("migrationFirstLive", [
				first("api", LIVE_AT),
				first("web", LIVE_AT + 60 * 60_000),
			])
			yield* TestClock.adjust("1 minute")
			yield* turn
			assert.deepStrictEqual(
				Arr.map(world.sent, ({ records }) => records),
				[2],
			)
			assert.deepInclude((yield* filesOf())[0], {
				state: "imported",
				importedRecords: 2,
				cutRecords: 1,
			})
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("goes on importing when the warehouse does not answer", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({
				services: { api: live(LIVE_AT), web: NOT_LIVE_YET },
				pullRequestAt: NOW - MIGRATION_DAY_MS,
			})
			yield* sendDay(DAY, logs(DAY, 1))
			// Not a row of the query, so decoding it fails.
			world.warehouse.set("migrationArrived", [{ service: 1 }])
			yield* turn
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("waits as long as a busy gateway, without counting a failure", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			world.replies.push({ status: 429 })
			yield* turn
			assert.deepInclude(yield* migrationRow(), {
				consecutiveFailures: 0,
				nextAttemptAt: NOW + 30_000,
				importState: "running",
			})
			yield* turn
			assert.strictEqual(world.sent.length, 0)
			yield* TestClock.setTime(NOW + 30_000)
			yield* turn
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("backs off from a gateway that is down, and forgets it once one batch is taken", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			world.replies.push({ status: 503 }, { status: 503 })
			yield* turn
			assert.deepInclude(yield* migrationRow(), {
				consecutiveFailures: 1,
				nextAttemptAt: NOW + 120_000,
			})
			yield* TestClock.setTime(NOW + 120_000)
			yield* turn
			assert.deepInclude(yield* migrationRow(), {
				consecutiveFailures: 2,
				nextAttemptAt: NOW + 360_000,
			})
			yield* TestClock.setTime(NOW + 360_000)
			yield* turn
			assert.deepInclude(yield* migrationRow(), {
				consecutiveFailures: 0,
				importState: "running",
			})
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("skips a batch the gateway refuses and says why", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 4500))
			world.replies.push({ status: 400, body: "bad request" })
			yield* turn
			assert.deepInclude((yield* filesOf())[0], {
				state: "imported",
				importedRecords: 2500,
				refusedRecords: 2000,
				error: "Maple did not take a part of it. The answer was: 400: bad request",
			})
			assert.deepInclude(yield* migrationRow(), { importState: "running", consecutiveFailures: 0 })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("stops with the reason when everything is refused, and a resume tries again", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 12_000))
			world.replies.push(...Arr.makeBy(5, () => ({ status: 400, body: "bad request" })))
			yield* turn
			const failed = yield* migrationRow()
			assert.strictEqual(failed.importState, "failed")
			assert.strictEqual(
				failed.importError,
				"Maple could not take the Sentry logs of 2026-12-08. The answer was: 400: bad request. Ask your agent to correct that day and to send it again, then try again.",
			)
			assert.deepInclude((yield* filesOf())[0], {
				state: "failed",
				error: "400: bad request",
				importedBatches: 0,
				refusedRecords: 0,
			})
			assert.strictEqual(world.sent.length, 0)
			assert.include(yield* texts, "The import stopped")
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })

			// What the page's resume sets.
			yield* setMigration({ importState: "running", importError: null })
			yield* turn
			assert.deepInclude((yield* filesOf())[0], {
				state: "imported",
				error: null,
				importedRecords: 12_000,
			})
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("does not count a refused batch as an outage", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({ migration: { consecutiveFailures: 4 } })
			yield* sendDay(DAY, logs(DAY, 1))
			world.replies.push({ status: 400 })
			yield* turn
			assert.deepInclude(yield* migrationRow(), { importState: "running", consecutiveFailures: 4 })
			assert.deepInclude((yield* filesOf())[0], { state: "imported", refusedRecords: 1 })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("stops when one small day after the other is refused", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* Effect.forEach(WEEK, (day) => sendDay(day, logs(day, 1)))
			world.replies.push(...Arr.makeBy(5, () => ({ status: 400 })))
			yield* Effect.repeat(nextTurn, { times: 6 })
			assert.strictEqual((yield* migrationRow()).importState, "failed")
			assert.strictEqual(world.sent.length, 0)
			assert.deepStrictEqual(
				Arr.map(yield* filesOf(), ({ state }) => state),
				["stored", "stored", "stored", "failed", "imported", "imported", "imported", "imported"],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("takes a corrected file in place of a refused one", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 12_000))
			world.replies.push(...Arr.makeBy(5, () => ({ status: 400 })))
			yield* turn
			assert.strictEqual((yield* migrationRow()).importState, "failed")
			yield* sendDay(DAY, logs(DAY, 7))
			yield* setMigration({ importState: "running" })
			yield* turn
			assert.deepStrictEqual(
				Arr.map(world.sent, ({ records }) => records),
				[7],
			)
			assert.strictEqual(world.objects.size, 0)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("asks for a card while the plan takes no more", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			world.replies.push({ status: 402 }, { status: 402 })
			yield* turn
			assert.deepInclude(yield* migrationRow(), {
				needsCard: true,
				importState: "running",
				consecutiveFailures: 0,
				nextAttemptAt: NOW + 600_000,
			})
			yield* TestClock.setTime(NOW + 600_000)
			yield* turn
			yield* TestClock.setTime(NOW + 1_200_000)
			yield* turn
			assert.isFalse((yield* migrationRow()).needsCard)
			assert.strictEqual(world.sent.length, 1)
			assert.sameMembers(
				[...(yield* texts)],
				[
					"Started importing the history",
					"The import waits: the plan takes no more data",
					"The import goes on: the plan takes more data",
				],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("asks for a file again when it is gone from the bucket", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			world.objects.clear()
			yield* turn
			assert.deepStrictEqual(yield* filesOf(), [])
			assert.isNull((yield* daysOf())[0]?.parts)
			yield* sendDay(DAY, logs(DAY, 1))
			yield* nextTurn
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("counts events the gateway would drop and says why on the file", () => {
		const world = makeWorld()
		const day = "2026-12-01"
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(
				day,
				gzipRecords([
					{ type: "event", time: `${day}T11:00:00Z`, name: "$reserved", user_id: "u" },
					{ type: "event", time: `${day}T13:00:00Z`, name: "signup", user_id: "u" },
					{ type: "event", time: `${day}T13:00:00Z`, name: "$pageview", url: "https://a.test/" },
				]),
				"events",
			)
			yield* turn
			const file = (yield* filesOf())[0]
			assert.deepInclude(file, { state: "imported", importedRecords: 2, refusedRecords: 1 })
			assert.include(file?.error ?? "", "A name starting with $ is reserved")
			assert.sameMembers(
				Arr.map(world.sent, ({ path }) => path),
				["/v1/events", "/v1/sessionEvents"],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("ends with the numbers once every day is imported, issues last", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({
				migration: { history: { logs: 7, traces: 0, metrics: 0, events: 0 } },
			})
			for (const day of Arr.makeBy(8, (index) => `2026-12-0${index + 2}`)) {
				yield* sendDay(day, logs(day, 3))
			}
			yield* sendDay(
				"2026-12-10",
				gzipRecords([
					{
						type: "issue",
						source_id: "1",
						title: "Boom",
						service: "api",
						status: "open",
						first_seen: "2026-12-01T00:00:00Z",
						last_seen: "2026-12-02T00:00:00Z",
						count: 3,
						exception: { type: "Error" },
					},
				]),
				"issues",
			)
			yield* Effect.repeat(nextTurn, { times: 7 })
			assert.deepStrictEqual([world.sent.length, world.issues.length], [8, 0])
			yield* nextTurn
			assert.strictEqual(world.issues.length, 1)
			assert.strictEqual((yield* migrationRow()).importState, "running")
			const finishedAt = NOW + 150_000
			assert.deepStrictEqual(yield* nextTurn, { nextAtMs: finishedAt + 5 * MINUTE_MS })
			assert.deepInclude(yield* migrationRow(), { importState: "done", importFinishedAt: finishedAt })
			assert.include(yield* texts, "Imported the history: 1 issue, 24 logs")
			yield* nextTurn
			assert.strictEqual((yield* texts).length, 2)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("counts what arrived a few minutes later, and short days again up to three times", () => {
		const world = makeWorld()
		const isShort = (day: string) => day === DAY
		const answer = (short: number) =>
			world.warehouse.set(
				"migrationImportedCount",
				Arr.map(WEEK, (day) => ({ tool: "sentry", day, records: isShort(day) ? short : 2 })),
			)
		return Effect.gen(function* () {
			yield* importWeek
			const { importState, importFinishedAt } = yield* migrationRow()
			assert.strictEqual(importState, "done")
			const after = (minutes: number) => (importFinishedAt ?? 0) + minutes * MINUTE_MS
			const assertCounts = Effect.fnUntraced(function* (short: number | null, shortAt: number | null) {
				assert.deepStrictEqual(
					Arr.map(yield* daysOf(), ({ day, mapleRecords, checkedAt }) => [
						day,
						mapleRecords,
						checkedAt,
					]),
					Arr.map(WEEK, (day) =>
						isShort(day) || shortAt === null ? [day, short, shortAt] : [day, 2, after(5)],
					),
				)
			})
			yield* assertCounts(null, null)

			answer(0)
			yield* TestClock.setTime(after(5))
			assert.deepStrictEqual(yield* turn, { nextAtMs: after(20) })
			yield* assertCounts(0, after(5))
			answer(1)
			yield* TestClock.setTime(after(20))
			assert.deepStrictEqual(yield* turn, { nextAtMs: after(80) })
			yield* TestClock.setTime(after(80))
			assert.deepStrictEqual(yield* turn, { nextAtMs: after(320) })
			yield* TestClock.setTime(after(320))
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
			// That was the last look: the number stays.
			answer(2)
			yield* TestClock.setTime(after(2000))
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
			yield* assertCounts(1, after(320))
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("leaves days the retention has deleted without a number", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* importWeek
			yield* TestClock.setTime(NOW + 400 * MIGRATION_DAY_MS)
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
			const days = yield* daysOf()
			assert.isTrue(Arr.every(days, (day) => day.mapleRecords === null && day.checkedAt === null))
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("a count that fails is one of the looks", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* importWeek
			world.warehouse.set("migrationImportedCount", [{ day: 1 }])
			const finishedAt = (yield* migrationRow()).importFinishedAt ?? 0
			const lookedAt = finishedAt + 5 * MINUTE_MS
			yield* TestClock.setTime(lookedAt)
			assert.deepStrictEqual(yield* turn, { nextAtMs: finishedAt + 20 * MINUTE_MS })
			assert.deepInclude((yield* daysOf())[0], { checkedAt: lookedAt, mapleRecords: null })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("wakes up for the next email when nothing is left to import", () => {
		const world = makeWorld()
		world.emailsDueAt.push(NOW + MIGRATION_DAY_MS)
		return Effect.gen(function* () {
			yield* seedLive({ migration: { importState: "done" } })
			assert.deepStrictEqual(yield* turn, { nextAtMs: NOW + MIGRATION_DAY_MS })
			yield* setMigration({ stoppedAt: NOW })
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("deletes what is left once the migration is stopped", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			yield* setMigration({ stoppedAt: NOW })
			const listed = yield* listDue
			assert.deepStrictEqual(listed, [{ orgId: ORG, id: MIGRATION }])
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
			assert.strictEqual(world.objects.size, 0)
			assert.strictEqual(world.sent.length, 0)
			assert.isNull((yield* filesOf())[0]?.objectKey)
			assert.deepStrictEqual(yield* listDue, [])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("deletes them also when the feature was turned off since", () => {
		const world = makeWorld(OrganizationFeatureFlagsService.unreadable)
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			yield* turn
			assert.strictEqual(world.objects.size, 1)
			yield* setMigration({ stoppedAt: NOW })
			assert.deepStrictEqual(yield* turn, { nextAtMs: null })
			assert.strictEqual(world.objects.size, 0)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("drops a day outside the final range", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay("2026-11-01", logs("2026-11-01", 1))
			yield* turn
			assert.deepStrictEqual(yield* filesOf(), [])
			assert.strictEqual(world.objects.size, 0)
			assert.strictEqual(world.sent.length, 0)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("sends page views and other events in batches of their own", () => {
		const world = makeWorld()
		const day = "2026-12-01"
		const event = (name: string) => ({
			type: "event",
			time: `${day}T11:00:00Z`,
			name,
			user_id: "u",
			...(name === "$pageview" ? { url: "https://a.test/" } : undefined),
		})
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(day, gzipRecords([event("signup"), event("$pageview"), event("login")]), "events")
			world.replies.push("taken", { status: 503 })
			yield* turn
			assert.deepInclude((yield* filesOf())[0], { importedBatches: 1, importedRecords: 1 })
			yield* TestClock.adjust("10 minutes")
			yield* turn
			// The page view is not sent again.
			assert.deepStrictEqual(
				Arr.map(world.sent, ({ path, records }) => [path, records]),
				[
					["/v1/sessionEvents", 1],
					["/v1/events", 2],
				],
			)
			assert.deepInclude((yield* filesOf())[0], { state: "imported", importedRecords: 3 })
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("leaves out the days Maple has of a service already", () => {
		const world = makeWorld()
		const row = (day: string, service: string, environment: string, hour: string) => ({
			service,
			environment,
			day,
			firstSeen: `${day} ${hour}:00:00`,
		})
		return Effect.gen(function* () {
			yield* seedLive({ services: { api: live(LIVE_AT), web: live(LIVE_AT) } })
			world.warehouse.set("migrationKnownDays", [
				row(DAY, "api", "production", "09"),
				// A test on a laptop, and one of the agent.
				row(DAY, "web", "development", "09"),
				row("2026-12-10", "web", "", "12"),
			])
			yield* sendDay(DAY, gzipRecords([log(DAY, 1), log(DAY, 2, "web"), log(DAY, 3, "worker")]))
			yield* turn
			assert.deepInclude((yield* filesOf())[0], { importedRecords: 2, cutRecords: 1 })
			const services = yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.from(MigrationServices)
							.select("service", "knownDays")
							.where(($) => [$.orgId.eq(ORG)])
							.orderBy(["service", "asc"]),
					),
				),
			)
			assert.deepStrictEqual(services, [
				{ service: "api", knownDays: { traces: [DAY], logs: [DAY], metrics: [] } },
				{ service: "web", knownDays: { traces: [], logs: [], metrics: [] } },
			])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("knows a day by a metric point from before the switch, also within its hour", () => {
		const world = makeWorld()
		const day = "2026-12-09"
		const switchAt = Date.UTC(2026, 11, 9, 10, 15)
		const point = (at: number, service: string) => ({
			service,
			environment: "production",
			day,
			firstSeen: formatWarehouseDateTime(at),
		})
		return Effect.gen(function* () {
			yield* seedLive({ services: { api: live(switchAt), web: live(switchAt) } })
			world.warehouse.set("migrationMetricDays", [{ day }])
			world.warehouse.set("migrationKnownDays", [
				point(switchAt - 45 * MINUTE_MS, "api"),
				// Its first live point.
				point(switchAt, "web"),
			])
			yield* sendDay(DAY, logs(DAY, 1))
			yield* turn
			const services = yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.from(MigrationServices)
							.select("service", "knownDays")
							.where(($) => [$.orgId.eq(ORG)])
							.orderBy(["service", "asc"]),
					),
				),
			)
			// The same times of logs and spans are the hour they are in.
			assert.deepStrictEqual(services, [
				{ service: "api", knownDays: { traces: [], logs: [], metrics: [day] } },
				{ service: "web", knownDays: { traces: [], logs: [], metrics: [] } },
			])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("does not start while it can't tell what Maple has", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 1))
			world.warehouse.set("migrationKnownDays", [{ service: 1 }])
			assert.deepStrictEqual(yield* turn, { nextAtMs: NOW + MINUTE_MS })
			assert.strictEqual(world.sent.length, 0)
			assert.isNull((yield* migrationRow()).importStartedAt)
			world.warehouse.delete("migrationKnownDays")
			yield* TestClock.adjust("1 minute")
			yield* turn
			assert.strictEqual(world.sent.length, 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("leaves out days of events an earlier migration imported", () => {
		const world = makeWorld()
		const earlier = Schema.decodeSync(MigrationId)("22222222-2222-4222-8222-222222222222")
		const event = { type: "event", time: `${DAY}T11:00:00Z`, name: "signup", user_id: "u" }
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, gzipRecords([event]), "events")
			yield* turn
			yield* setMigration({ id: earlier, finishedAt: NOW })
			yield* Database.use((database) =>
				database.execute((db) =>
					Effect.gen(function* () {
						const owner = { migrationId: earlier }
						yield* db.run(
							PG.update(MigrationFiles)
								.set(owner)
								.where(($) => [$.orgId.eq(ORG)]),
						)
						yield* db.run(PG.deleteFrom(MigrationDays).where(($) => [$.orgId.eq(ORG)]))
						yield* db.run(PG.deleteFrom(MigrationTools).where(($) => [$.orgId.eq(ORG)]))
						yield* db.run(PG.deleteFrom(MigrationServices).where(($) => [$.orgId.eq(ORG)]))
					}),
				),
			)
			yield* seedLive()
			yield* sendDay(DAY, gzipRecords([event, event]), "events")
			yield* turn
			assert.strictEqual(world.sent.length, 1)
			const files = yield* filesOf()
			assert.sameDeepMembers(
				Arr.map(files, ({ migrationId, importedRecords, cutRecords }) => [
					migrationId,
					importedRecords,
					cutRecords,
				]),
				[
					[earlier, 1, 0],
					[MIGRATION, 0, 2],
				],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("goes on importing after the end when a service brings new days", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* importWeek
			assert.strictEqual((yield* migrationRow()).importState, "done")
			const sent = world.sent.length
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.insertInto(MigrationServices).values({
							orgId: ORG,
							migrationId: MIGRATION,
							service: "late",
							runtime: null,
							setupPath: null,
							tools: ["sentry"],
							liveSince: live(Date.UTC(2026, 11, 10, 9)),
							createdAt: NOW,
							updatedAt: NOW,
						}),
					),
				),
			)
			const day = "2026-12-10"
			yield* sendDay(day, gzipRecords([{ ...log(day, 1, "late"), time: `${day}T08:00:00Z` }]))
			const before = (yield* migrationRow()).importFinishedAt ?? 0
			yield* nextTurn
			assert.strictEqual(world.sent.length, sent + 1)
			// Later than before: results cached until now lack that day.
			assert.deepInclude(yield* migrationRow(), {
				importState: "done",
				importFinishedAt: before + 15_000,
			})
			yield* nextTurn
			assert.strictEqual((yield* migrationRow()).importFinishedAt, before + 15_000)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("a pause while the gateway refuses everything is not overwritten", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 12_000))
			const context = yield* Effect.context<Database>()
			world.replies.push(...Arr.makeBy(5, () => ({ status: 400 })))
			world.during.push(
				Effect.void,
				Effect.void,
				Effect.void,
				Effect.void,
				Effect.orDie(Effect.provideContext(setMigration({ importState: "paused" }), context)),
			)
			yield* turn
			const row = yield* migrationRow()
			assert.deepInclude(row, { importState: "paused", importError: null })
			assert.notInclude(yield* texts, "The import stopped")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps the numbers of a dropped day's imported files and asks for the day again", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive()
			yield* sendDay(DAY, logs(DAY, 4500))
			const [whole] = yield* filesOf()
			world.replies.push("taken", { status: 503 })
			yield* turn
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.update(MigrationTools)
							.set({ state: "skipped" })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				),
			)
			yield* TestClock.adjust("10 minutes")
			yield* turn
			const [cutOff] = yield* filesOf()
			assert.deepInclude(cutOff, { state: "imported", records: 2000, importedRecords: 2000 })
			assert.strictEqual(cutOff?.bytes, Num.round(((whole?.bytes ?? 0) * 2000) / 4500, 0))
			assert.isNull((yield* daysOf())[0]?.parts)
			assert.strictEqual(world.objects.size, 0)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("imports no further part of a day that is being sent again", () => {
		const world = makeWorld()
		const send = (part: number, count: number) =>
			MigrationFilesService.use((files) =>
				files.upload(ORG, MIGRATION, {
					tool: "sentry",
					signal: "logs",
					day: DAY,
					part,
					checkOnly: false,
					bytes: logs(DAY, count),
				}),
			)
		const complete = MigrationFilesService.use((files) =>
			files.completeDays(ORG, MIGRATION, {
				tool: "sentry",
				days: [{ signal: "logs", day: DAY, parts: 3, source_records: null }],
			}),
		)
		const sent = Effect.sync(() => Arr.map(world.sent, ({ records }) => records))
		return Effect.gen(function* () {
			yield* seedLive()
			yield* Effect.forEach([0, 1, 2], (part) => send(part, 1))
			yield* complete
			yield* send(0, 5)
			yield* turn
			assert.deepStrictEqual(yield* sent, [])

			yield* complete
			const context = yield* Effect.context<MigrationFilesService>()
			// The last part is replaced while the first one is imported: the second one waits too.
			world.during.push(Effect.orDie(Effect.provideContext(send(2, 7), context)))
			yield* nextTurn
			assert.deepStrictEqual(yield* sent, [5])
			yield* complete
			yield* nextTurn
			assert.deepStrictEqual(yield* sent, [5, 1, 7])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("finishes the migration when the import was the last thing it waited for", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedLive({
				migration: {
					history: { logs: 0, traces: 0, metrics: 0, events: 0 },
					importState: "running",
					checkStartedAt: NOW,
					checkFinishedAt: NOW,
				},
			})
			yield* Database.use((database) =>
				database.execute((db) =>
					db.run(
						PG.insertInto(MigrationPullRequests).values({
							orgId: ORG,
							migrationId: MIGRATION,
							url: "https://example.test/pull/2",
							purpose: "remove",
							state: "merged",
							stateChangedAt: NOW,
							title: null,
							createdAt: NOW,
							updatedAt: NOW,
						}),
					),
				),
			)
			yield* turn
			assert.deepInclude(yield* migrationRow(), { importState: "done", finishedAt: NOW })
			assert.include(yield* texts, "Finished the migration")
		}).pipe(Effect.provide(world.layer))
	})
})
