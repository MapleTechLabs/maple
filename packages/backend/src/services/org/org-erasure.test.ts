import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Option, Order, Schema, Array as Arr, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Investigations, OrgErasures, PrReviewReplies, PrReviews, type OrgErasureRow } from "@maple/db/tables"
import { OrgId } from "@maple/domain/http"
import { WAREHOUSE_ERASURE_TARGETS, warehouseErasureRank } from "@maple/domain/tinybird/org-erasure-plan"
import { WarehouseDeleteToken } from "@maple/infra/secrets"
import { ReplayBlobEraser } from "@maple/backend/platform/bindings"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { fakeChatSessionsLayer } from "@maple/backend/testing/chat-sessions-fake"
import { useFreshTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { countOrgRows, ORG_A, ORG_B, seedOrgRow } from "@maple/backend/testing/test-two-orgs"
import {
	WarehouseDeleteError,
	type WarehouseDeleteJobState,
	WarehouseDeleteClient,
} from "@maple/backend/services/warehouse/WarehouseDeleteClient"
import {
	ERASURE_LEASE_MS,
	erasureBackoffMs,
	listPendingErasureOrgs,
	MAX_WAREHOUSE_JOBS,
	MAX_WAREHOUSE_STATUS_ATTEMPTS,
	purgeConversationRows,
	queueOrgErasures,
	replayPrefixes,
	runOrgErasures,
} from "./org-erasure"
import { RETENTION_PERIODS } from "@maple/domain/retention"

const freshDb = useFreshTestDb()

const SESSION_TABLES = ["investigations", "pr_reviews", "pr_review_replies"] as const

const seedSessions = (testDb: TestDb, orgId: OrgId) =>
	Effect.forEach(SESSION_TABLES, (table) => seedOrgRow(testDb, table, "org_id", orgId), { discard: true })

/** What the deletion does: queue the replay prefix, then purge the rows naming conversations. */
const queue = (orgId: OrgId) =>
	Effect.flatMap(Database, (database) =>
		database.execute((db) =>
			Effect.andThen(
				queueOrgErasures(db, orgId, 0),
				Effect.forEach(
					[Investigations, PrReviews, PrReviewReplies],
					(table) => purgeConversationRows(db, table, orgId, 0),
					{ discard: true },
				),
			),
		),
	)

const erasures = Effect.flatMap(Database, (database) =>
	database.execute((db) =>
		db.run(
			PG.from(OrgErasures)
				.select()
				.orderBy(($) => [[$.target, "asc"]]),
		),
	),
)

/** Everything but the warehouse targets, which wait on their own client. */
const nonWarehouse = Effect.map(erasures, (rows) => Arr.filter(rows, (row) => row.kind !== "warehouse"))

/** A warehouse whose jobs end as `ending` says (done by default); records every job it starts. */
const warehouse = (ending: (jobId: string) => WarehouseDeleteJobState = () => ({ _tag: "Done" })) => {
	const submitted: Array<string> = []
	const submittedFor: Array<OrgId> = []
	const polled: Array<string> = []
	const layer = Layer.succeed(WarehouseDeleteClient, {
		submit: (datasource, orgId) =>
			Effect.sync(() => {
				submitted.push(datasource)
				submittedFor.push(orgId)
				return `job-${datasource}`
			}),
		status: (jobId) =>
			Effect.sync(() => {
				polled.push(jobId)
				return ending(jobId)
			}),
	})
	return { submitted, submittedFor, polled, layer }
}

const orgNamed = Schema.decodeSync(OrgId)

const warehouseRow = (
	datasource: string,
	jobId: string | null,
	orgId: OrgId = ORG_A,
	nextAttemptAt = 0,
	overrides: Partial<Pick<OrgErasureRow, "attempts" | "pollFailures">> = {},
): OrgErasureRow => ({
	id: `${orgId}:${datasource}`,
	orgId,
	kind: "warehouse",
	target: datasource,
	jobId,
	claimedUntil: null,
	attempts: overrides.attempts ?? 0,
	pollFailures: overrides.pollFailures ?? 0,
	lastError: null,
	nextAttemptAt,
	createdAt: 0,
})

/** A replay bucket whose prefix holds `pages` full listing pages. */
const replayBucket = (pages: number) => {
	const prefixes: Array<string> = []
	let left = pages
	const layer = Layer.succeed(ReplayBlobEraser, {
		deletePage: (prefix) =>
			Effect.sync(() => {
				prefixes.push(prefix)
				if (left === 0) return 0
				left -= 1
				return 1000
			}),
	})
	return { prefixes, layer }
}

/** Sessions that erase, except the ones named in `failing`; records every erase it is asked for. */
const chatSessions = (failing: ReadonlyArray<string> = []) => {
	const erased: Array<{ sessionId: string; orgId: string }> = []
	const layer = fakeChatSessionsLayer((sessionId) => ({
		erase: (input) => {
			if (failing.includes(sessionId)) return Promise.reject(new Error("object overloaded"))
			erased.push(input)
			return Promise.resolve(true)
		},
	}))
	return { erased, layer }
}

describe("queueOrgErasures and purgeConversationRows", () => {
	it.effect("ignores an unrelated table without deleting replies or queuing erasures", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			yield* seedSessions(testDb, ORG_A)
			const database = yield* Database
			const count = yield* database.execute((db) => purgeConversationRows(db, OrgErasures, ORG_A, 0))
			assert.strictEqual(count, 0)
			assert.deepStrictEqual(yield* erasures, [])
			assert.strictEqual(yield* countOrgRows(testDb, "pr_review_replies", "org_id", ORG_A), 1)
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect(
		"queue each of the org's conversations as its row is deleted, and its replay prefix, once",
		() => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				yield* seedSessions(testDb, ORG_A)
				yield* seedSessions(testDb, ORG_B)
				yield* queue(ORG_A)
				// A deletion retried after a failure runs the same steps again.
				yield* queue(ORG_A)

				const rows = yield* erasures
				assert.isTrue(Arr.every(rows, (row) => row.orgId === ORG_A))
				// One per OrgId datasource in the plan, and nothing else under that kind.
				assert.deepStrictEqual(
					Arr.sort(
						Arr.map(
							Arr.filter(rows, (row) => row.kind === "warehouse"),
							(row) => row.target,
						),
						Order.String,
					),
					Arr.sort(
						Arr.map(WAREHOUSE_ERASURE_TARGETS, (target) => target.datasource),
						Order.String,
					),
				)
				const sessions = Arr.filter(rows, (row) => row.kind === "chat_session")
				// One conversation per investigation, review and reply, each under the deleted org.
				assert.deepStrictEqual(
					Arr.map(
						[`${ORG_A}:inv-`, `${ORG_A}:pr-`, `${ORG_A}:prr-`],
						(prefix) => Arr.filter(sessions, (row) => Str.startsWith(prefix)(row.target)).length,
					),
					[1, 1, 1],
				)
				// The legacy prefix and one per retention period.
				assert.deepStrictEqual(
					Arr.sort(
						Arr.map(
							Arr.filter(rows, (row) => row.kind === "replay_blobs"),
							(row) => row.target,
						),
						Order.String,
					),
					Arr.sort(
						[`v1/${ORG_A}/`, ...Arr.map(RETENTION_PERIODS, (days) => `r${days}/v1/${ORG_A}/`)],
						Order.String,
					),
				)
				// The rows naming them are gone with the queuing; another org's stay.
				const left = (orgId: OrgId) =>
					Effect.forEach(SESSION_TABLES, (table) => countOrgRows(testDb, table, "org_id", orgId))
				assert.deepStrictEqual(yield* left(ORG_A), [0, 0, 0])
				assert.deepStrictEqual(yield* left(ORG_B), [1, 1, 1])
			}).pipe(Effect.provide(testDb.layer))
		},
	)
})

describe("runOrgErasures", () => {
	it.effect("erases every due target and clears its row", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const sessions = chatSessions()
				const bucket = replayBucket(2)
				yield* Effect.gen(function* () {
					yield* seedSessions(testDb, ORG_A)
					yield* queue(ORG_A)
					const queued = yield* erasures
					yield* runOrgErasures

					assert.deepStrictEqual(
						Arr.sort(
							Arr.map(sessions.erased, (input) => input.sessionId),
							Order.String,
						),
						Arr.map(
							Arr.filter(queued, (row) => row.kind === "chat_session"),
							(row) => row.target,
						),
					)
					assert.isTrue(Arr.every(sessions.erased, (input) => input.orgId === ORG_A))
					// Every prefix listed until empty: two full pages, then one empty listing per prefix.
					assert.deepStrictEqual(
						Arr.sort(Arr.dedupe(bucket.prefixes), Order.String),
						Arr.sort(replayPrefixes(ORG_A), Order.String),
					)
					assert.strictEqual(bucket.prefixes.length, replayPrefixes(ORG_A).length + 2)
					assert.deepStrictEqual(yield* nonWarehouse, [])
				}).pipe(Effect.provide([testDb.layer, sessions.layer, bucket.layer]))
			}
			{
				// keeps a failed erase with its error, backs it off, and still finishes the rest
				const testDb = freshDb()
				const failing = `${ORG_A}:inv-stuck`
				const sessions = chatSessions([failing])
				const bucket = replayBucket(0)
				yield* Effect.gen(function* () {
					const database = yield* Database
					yield* database.execute((db) =>
						db.run(
							PG.insertInto(OrgErasures).values([
								{
									id: "stuck",
									orgId: ORG_A,
									kind: "chat_session",
									target: failing,
									jobId: null,
									attempts: 2,
									lastError: null,
									nextAttemptAt: 0,
									createdAt: 0,
								},
								{
									id: "fine",
									orgId: ORG_A,
									kind: "chat_session",
									target: `${ORG_A}:inv-fine`,
									jobId: null,
									attempts: 0,
									lastError: null,
									nextAttemptAt: 0,
									createdAt: 0,
								},
							]),
						),
					)
					yield* runOrgErasures

					const [left, ...rest] = yield* erasures
					assert.deepStrictEqual(rest, [])
					assert.strictEqual(left?.id, "stuck")
					assert.strictEqual(left?.attempts, 3)
					assert.strictEqual(left?.nextAttemptAt, erasureBackoffMs(2))
					assert.isNotNull(left?.lastError)

					// Not due yet: the next tick leaves it alone.
					yield* runOrgErasures
					assert.strictEqual((yield* erasures)[0]?.attempts, 3)
				}).pipe(Effect.provide([testDb.layer, sessions.layer, bucket.layer]))
			}
			{
				// carries a replay prefix too big for one tick over to the next
				const testDb = freshDb()
				const bucket = replayBucket(25)
				const sessions = chatSessions()
				yield* Effect.gen(function* () {
					yield* queue(ORG_A)
					yield* runOrgErasures
					const [carried] = yield* nonWarehouse
					assert.strictEqual(carried?.kind, "replay_blobs")
					// More to delete is not a failure.
					assert.strictEqual(carried?.attempts, 0)

					yield* runOrgErasures
					assert.deepStrictEqual(yield* nonWarehouse, [])
					// 25 full pages, then one empty listing per prefix.
					assert.strictEqual(bucket.prefixes.length, 25 + replayPrefixes(ORG_A).length)
				}).pipe(Effect.provide([testDb.layer, sessions.layer, bucket.layer]))
			}
		}),
	)

	it.effect(
		"deletes rollups before what feeds them, a few jobs at a time, until every datasource is clear",
		() =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					const jobs = warehouse()
					yield* Effect.gen(function* () {
						yield* queue(ORG_A)
						const startedPerTick = yield* Effect.forEach(
							Arr.range(1, WAREHOUSE_ERASURE_TARGETS.length * 2 + 4),
							() =>
								Effect.gen(function* () {
									const before = jobs.submitted.length
									yield* runOrgErasures
									return jobs.submitted.length - before
								}),
						)
						assert.isTrue(Arr.every(startedPerTick, (started) => started <= MAX_WAREHOUSE_JOBS))
						assert.deepStrictEqual(
							Arr.sort(jobs.submitted, Order.String),
							Arr.sort(
								Arr.map(WAREHOUSE_ERASURE_TARGETS, (target) => target.datasource),
								Order.String,
							),
						)
						const ranks = Arr.map(jobs.submitted, warehouseErasureRank)
						assert.deepStrictEqual(ranks, Arr.sort(ranks, Order.flip(Order.Number)))
						assert.deepStrictEqual(yield* erasures, [])
					}).pipe(
						Effect.provide([
							testDb.layer,
							chatSessions().layer,
							replayBucket(0).layer,
							jobs.layer,
						]),
					)
				}
				{
					// starts a failed job afresh after the backoff, keeping its reason
					const testDb = freshDb()
					const jobs = warehouse(() => ({ _tag: "Failed", message: "too many parts" }))
					yield* Effect.gen(function* () {
						const database = yield* Database
						yield* database.execute((db) =>
							db.run(PG.insertInto(OrgErasures).values([warehouseRow("traces", "job-traces")])),
						)
						yield* runOrgErasures
						const [failed] = yield* erasures
						assert.strictEqual(failed?.jobId, null)
						assert.strictEqual(failed?.attempts, 1)
						assert.strictEqual(failed?.lastError, "too many parts")
						assert.strictEqual(failed?.nextAttemptAt, erasureBackoffMs(0))
					}).pipe(Effect.provide([testDb.layer, jobs.layer]))
				}
			}),
	)

	it.effect("holds an org's lower targets back with a failed rollup, then resumes in order", () => {
		const testDb = freshDb()
		let failing = true
		const jobs = warehouse(() =>
			failing ? { _tag: "Failed", message: "too many parts" } : { _tag: "Done" },
		)
		return Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(OrgErasures).values([
						warehouseRow("service_overview_minutely", "job-rollup"),
						warehouseRow("traces", null),
					]),
				),
			)
			yield* runOrgErasures
			// The raw table is not started, and is no longer due before the rollup it waits on.
			assert.deepStrictEqual(jobs.submitted, [])
			const held = Arr.map(yield* erasures, (row) => [row.target, row.nextAttemptAt] as const)
			assert.deepStrictEqual(held, [
				["service_overview_minutely", erasureBackoffMs(0)],
				["traces", erasureBackoffMs(0)],
			])

			failing = false
			yield* TestClock.adjust(erasureBackoffMs(0))
			yield* Effect.forEach(Arr.range(1, 4), () => runOrgErasures, { discard: true })
			assert.deepStrictEqual(jobs.submitted, ["service_overview_minutely", "traces"])
			assert.deepStrictEqual(yield* erasures, [])
		}).pipe(Effect.provide([testDb.layer, jobs.layer]))
	})

	it.effect("polls a job in flight even when its org falls outside the window of due orgs", () => {
		const testDb = freshDb()
		const jobs = warehouse()
		// More orgs with a target due earlier than the window holds.
		const crowd = Arr.map(Arr.range(1, 60), (n) =>
			warehouseRow("traces", null, orgNamed(`org_crowd_${Str.padStart(2, "0")(String(n))}`), 0),
		)
		return Effect.gen(function* () {
			yield* TestClock.adjust(1_000)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(OrgErasures).values([
						...crowd,
						warehouseRow("traces", "job-late", ORG_A, 900),
					]),
				),
			)
			yield* runOrgErasures
			assert.deepStrictEqual(jobs.polled, ["job-late"])
			const left = yield* erasures
			assert.isFalse(Arr.some(left, (row) => row.orgId === ORG_A))
		}).pipe(Effect.provide([testDb.layer, jobs.layer]))
	})

	it.effect("starts new jobs for the org that has waited longest first", () => {
		const testDb = freshDb()
		const jobs = warehouse()
		const [first, second, third] = [
			orgNamed("org_waited_b"),
			orgNamed("org_waited_a"),
			orgNamed("org_waited_c"),
		]
		return Effect.gen(function* () {
			yield* TestClock.adjust(1_000)
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(OrgErasures).values([
						warehouseRow("traces", null, third, 300),
						warehouseRow("traces", null, first, 100),
						warehouseRow("traces", null, second, 200),
					]),
				),
			)
			yield* runOrgErasures
			assert.deepStrictEqual(jobs.submittedFor, [first, second])
		}).pipe(Effect.provide([testDb.layer, jobs.layer]))
	})

	it.effect("waits with a reason while the delete token is not provisioned", () => {
		const testDb = freshDb()
		const unprovisioned = Layer.effect(WarehouseDeleteClient, WarehouseDeleteClient.make).pipe(
			Layer.provide([Layer.succeed(WarehouseDeleteToken, Option.none()), FetchHttpClient.layer]),
		)
		return Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(PG.insertInto(OrgErasures).values([warehouseRow("traces", null)])),
			)
			yield* runOrgErasures
			const [waiting] = yield* erasures
			assert.strictEqual(waiting?.attempts, 1)
			assert.strictEqual(waiting?.lastError, "The warehouse delete token is not provisioned")
		}).pipe(Effect.provide([testDb.layer, unprovisioned]))
	})

	it.effect("submits one job when two ticks overlap on the same row", () => {
		const testDb = freshDb()
		const entered = Deferred.makeUnsafe<void>()
		const release = Deferred.makeUnsafe<void>()
		const submitted: Array<string> = []
		const client = Layer.succeed(WarehouseDeleteClient, {
			submit: (datasource) =>
				Effect.gen(function* () {
					submitted.push(datasource)
					const n = submitted.length
					if (n === 1) {
						yield* Deferred.succeed(entered, undefined)
						yield* Deferred.await(release)
					}
					return `job-${n}`
				}),
			status: () => Effect.succeed<WarehouseDeleteJobState>({ _tag: "Pending" }),
		})
		return Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(PG.insertInto(OrgErasures).values([warehouseRow("traces", null)])),
			)
			const first = yield* Effect.forkChild(runOrgErasures)
			yield* Deferred.await(entered)
			// The second tick runs to the end while the first is still submitting.
			yield* runOrgErasures
			yield* Deferred.succeed(release, undefined)
			yield* Fiber.join(first)

			assert.deepStrictEqual(submitted, ["traces"])
			const [row] = yield* erasures
			assert.strictEqual(row?.jobId, "job-1")
			assert.strictEqual(row?.attempts, 0)
		}).pipe(Effect.provide([testDb.layer, client]))
	})

	it.effect("leaves a newer tick's job alone when a stale tick sees the old one fail", () => {
		const testDb = freshDb()
		const stalled = Deferred.makeUnsafe<void>()
		const release = Deferred.makeUnsafe<void>()
		let polls = 0
		const client = Layer.succeed(WarehouseDeleteClient, {
			submit: () => Effect.succeed("job-new"),
			status: (jobId) =>
				Effect.gen(function* () {
					polls += 1
					// The first poll hangs past its lease, then reports the old job failed.
					if (polls === 1) {
						yield* Deferred.succeed(stalled, undefined)
						yield* Deferred.await(release)
					}
					return jobId === "job-old"
						? { _tag: "Failed", message: "too many parts" }
						: { _tag: "Pending" }
				}),
		})
		return Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(PG.insertInto(OrgErasures).values([warehouseRow("traces", "job-old")])),
			)
			const stale = yield* Effect.forkChild(runOrgErasures)
			yield* Deferred.await(stalled)
			// Past the stale tick's lease, later ticks see the failure and start a new job.
			yield* TestClock.adjust(ERASURE_LEASE_MS + 1)
			yield* runOrgErasures
			yield* TestClock.adjust(erasureBackoffMs(0))
			yield* runOrgErasures
			const [restarted] = yield* erasures
			assert.strictEqual(restarted?.jobId, "job-new")

			yield* Deferred.succeed(release, undefined)
			yield* Fiber.join(stale)
			const [row] = yield* erasures
			assert.strictEqual(row?.jobId, "job-new")
			assert.strictEqual(row?.attempts, 1)
		}).pipe(Effect.provide([testDb.layer, client]))
	})

	it.effect(
		"backs off failing in-flight warehouse status polls and clears jobId after the failure threshold so slots are never starved",
		() => {
			const testDb = freshDb()
			const polled: Array<string> = []
			const submitted: Array<OrgId> = []
			const client = Layer.succeed(WarehouseDeleteClient, {
				submit: (_datasource, orgId) =>
					Effect.sync(() => {
						submitted.push(orgId)
						return `job-${orgId}`
					}),
				status: (jobId) =>
					Effect.suspend(() => {
						polled.push(jobId)
						return Effect.fail(
							new WarehouseDeleteError({ message: "warehouse 500", cause: undefined }),
						)
					}),
			})
			return Effect.gen(function* () {
				const database = yield* Database
				const stuckA = warehouseRow("traces", "job-stuck-a", ORG_A, 0)
				const stuckB = warehouseRow("traces", "job-stuck-b", ORG_B, 0)
				const waitingOrg = orgNamed("org_waiting")
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(OrgErasures).values([
							stuckA,
							stuckB,
							warehouseRow("traces", null, waitingOrg, 0),
						]),
					),
				)

				// First failure: both in-flight jobs are polled, fail, back off, and keep their jobIds (holding slots).
				yield* runOrgErasures
				assert.strictEqual(polled.length, 2)
				assert.deepStrictEqual(submitted, [])

				// Next tick before backoff expires: backed-off in-flight jobs are NOT polled again, and slots remain full.
				yield* runOrgErasures
				assert.strictEqual(polled.length, 2)
				assert.deepStrictEqual(submitted, [])

				// Advance through the remaining status-poll failures up to MAX_WAREHOUSE_STATUS_ATTEMPTS.
				for (let attempt = 1; attempt < MAX_WAREHOUSE_STATUS_ATTEMPTS; attempt += 1) {
					yield* TestClock.adjust(erasureBackoffMs(attempt - 1))
					yield* runOrgErasures
				}

				const rowsAfterThreshold = yield* erasures
				const afterA = Arr.findFirst(rowsAfterThreshold, (row) => row.orgId === ORG_A)
				const afterB = Arr.findFirst(rowsAfterThreshold, (row) => row.orgId === ORG_B)
				assert.strictEqual(Option.getOrThrow(afterA).jobId, null)
				assert.strictEqual(Option.getOrThrow(afterA).attempts, MAX_WAREHOUSE_STATUS_ATTEMPTS)
				assert.strictEqual(Option.getOrThrow(afterB).jobId, null)
				assert.strictEqual(Option.getOrThrow(afterB).attempts, MAX_WAREHOUSE_STATUS_ATTEMPTS)

				// Now slots are free, so the waiting org gets submitted on the next tick.
				yield* runOrgErasures
				assert.deepStrictEqual(submitted, [waitingOrg])
			}).pipe(Effect.provide([testDb.layer, client]))
		},
	)

	it.effect(
		"bases warehouse poll-failure backoff on consecutive pollFailures rather than cumulative attempts",
		() => {
			const testDb = freshDb()
			let polls = 0
			const client = Layer.succeed(WarehouseDeleteClient, {
				submit: () => Effect.succeed("job-resubmitted"),
				status: () =>
					Effect.suspend(() => {
						polls += 1
						return Effect.fail(
							new WarehouseDeleteError({ message: "warehouse 500", cause: undefined }),
						)
					}),
			})
			return Effect.gen(function* () {
				const database = yield* Database
				// Prior cumulative attempts would produce a 24h backoff if used for status polling.
				const priorAttempts = 10
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(OrgErasures).values([
							warehouseRow("traces", "job-with-history", ORG_A, 0, {
								attempts: priorAttempts,
								pollFailures: 0,
							}),
						]),
					),
				)

				// First poll failure backs off by pollFailures (0 => 5m), not cumulative attempts (10 => 24h).
				yield* runOrgErasures
				const [afterFirst] = yield* erasures
				assert.strictEqual(polls, 1)
				assert.strictEqual(afterFirst?.pollFailures, 1)
				assert.strictEqual(afterFirst?.attempts, priorAttempts + 1)
				assert.strictEqual(afterFirst?.nextAttemptAt, erasureBackoffMs(0))

				// Advancing by erasureBackoffMs(pollFailures) reaches the drop threshold without waiting days.
				for (let failure = 1; failure < MAX_WAREHOUSE_STATUS_ATTEMPTS; failure += 1) {
					yield* TestClock.adjust(erasureBackoffMs(failure - 1))
					yield* runOrgErasures
				}

				const [afterDrop] = yield* erasures
				assert.strictEqual(polls, MAX_WAREHOUSE_STATUS_ATTEMPTS)
				assert.strictEqual(afterDrop?.jobId, null)
				assert.strictEqual(afterDrop?.pollFailures, 0)
				assert.strictEqual(afterDrop?.attempts, priorAttempts + MAX_WAREHOUSE_STATUS_ATTEMPTS)
			}).pipe(Effect.provide([testDb.layer, client]))
		},
	)

	it.effect(
		"excludes actively leased non-warehouse rows from the drain batch so unleased rows make progress",
		() => {
			const testDb = freshDb()
			const sessions = chatSessions()
			const bucket = replayBucket(0)
			return Effect.gen(function* () {
				const database = yield* Database
				const leased: ReadonlyArray<PG.InsertRowOf<typeof OrgErasures>> = Arr.map(
					Arr.range(1, 55),
					(n) => ({
						id: `leased-${n}`,
						orgId: ORG_A,
						kind: "chat_session",
						target: `${ORG_A}:inv-leased-${n}`,
						jobId: null,
						claimedUntil: ERASURE_LEASE_MS,
						attempts: 0,
						lastError: null,
						nextAttemptAt: 0,
						createdAt: 0,
					}),
				)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(OrgErasures).values([
							...leased,
							{
								id: "ready",
								orgId: ORG_A,
								kind: "chat_session",
								target: `${ORG_A}:inv-ready`,
								jobId: null,
								claimedUntil: null,
								attempts: 0,
								lastError: null,
								nextAttemptAt: 100,
								createdAt: 0,
							},
						]),
					),
				)
				yield* TestClock.adjust(200)
				yield* runOrgErasures
				assert.deepStrictEqual(
					Arr.map(sessions.erased, (entry) => entry.sessionId),
					[`${ORG_A}:inv-ready`],
				)
			}).pipe(Effect.provide([testDb.layer, sessions.layer, bucket.layer]))
		},
	)

	it.effect(
		"listPendingErasureOrgs groups distinct orgs in SQL so one org with >200 rows cannot starve others",
		() => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				const database = yield* Database
				const manyOrgARows: ReadonlyArray<PG.InsertRowOf<typeof OrgErasures>> = Arr.map(
					Arr.range(1, 210),
					(n) => ({
						id: `org-a-session-${n}`,
						orgId: ORG_A,
						kind: "chat_session",
						target: `${ORG_A}:session-${n}`,
						jobId: null,
						claimedUntil: null,
						attempts: 0,
						lastError: null,
						nextAttemptAt: 100,
						createdAt: 0,
					}),
				)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(OrgErasures).values([
							...manyOrgARows,
							{
								id: "org-b-session-1",
								orgId: ORG_B,
								kind: "chat_session",
								target: `${ORG_B}:session-1`,
								jobId: null,
								claimedUntil: null,
								attempts: 0,
								lastError: null,
								nextAttemptAt: 50,
								createdAt: 0,
							},
						]),
					),
				)
				const orgs = yield* listPendingErasureOrgs
				assert.deepStrictEqual(orgs, [ORG_B, ORG_A])
			}).pipe(Effect.provide(testDb.layer))
		},
	)

	it.effect("backs off quickly first and settles at a day", () => {
		assert.deepStrictEqual(
			Arr.map([0, 1, 2, 20, 1000], erasureBackoffMs),
			[300_000, 600_000, 1_200_000, 86_400_000, 86_400_000],
		)
		return Effect.void
	})
})
