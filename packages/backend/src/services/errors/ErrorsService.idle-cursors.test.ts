import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Number as Num, Cause, Clock, Effect, Exit, Array as Arr, String as Str, DateTime } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, WarehouseAuthError, WarehouseQueryError } from "@maple/domain/http"
import { AlertDestinationId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorFingerprintCandidates,
	ErrorIssues,
	ErrorNotificationPolicies,
	ErrorTickStates,
	OrgClickHouseSettings,
} from "@maple/db/tables"
import { makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb } from "@maple/backend/testing/test-pglite"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { quarantineOrgWarehouse } from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import { ErrorsService } from "./ErrorsService"
import { NotificationDispatcher } from "@maple/backend/services/alerts/NotificationDispatcher"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { compiledQueryOf, resolveCompiledQuery } from "@maple/query-engine/execution"
import {
	fakeCompiledQuery,
	makeWarehouseServiceStub,
	type FakeCompiledQueryHandler,
} from "../../testing/warehouse-test-support"
import {
	createdDbs,
	makeTickLayerOver,
	asOrgId,
	asIssueId,
	ORG,
	seedIssue,
	loadIncidentsForIssue,
	seedIngestKeys,
	DAY_MS,
	TICK_MS,
	SCAN_FINGERPRINT,
	scanRow,
} from "./errors-service-test-support"

afterEach(() => cleanupTestDbs(createdDbs))

// The stubs above answer discovery from the rows the scan returns and give the
// recovery lookup one fixed answer. Here the warehouse holds error events and
// answers discovery, the scan and the lookup from them by each query's own
// bounds. Discovery can also be pinned to disagree with them, and any warehouse
// call or Postgres statement can be made to fail.

interface StoredError {
	readonly orgId: string
	/** Event time: the scan and the lookup see its minute, discovery the instant. */
	readonly atMs: number
	readonly fingerprint?: string
	readonly count?: number
}

interface WarehouseCall {
	readonly context: string
	readonly orgId: string
	readonly profile: string | undefined
	/** The query's `>=` and `<` time bounds; a side it does not bound is infinite. */
	readonly startMs: number
	readonly endMs: number
	readonly sql: string
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const minuteOf = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS
/** The tick's cutoff and an idle cursor's parking point, for a tick run at `nowMs`. */
const cutoffAt = (nowMs: number) => minuteOf(nowMs) - MINUTE_MS
const parkedAt = (nowMs: number) => cutoffAt(nowMs) - 5 * MINUTE_MS
const horizonAt = (nowMs: number) => cutoffAt(nowMs) - 6 * HOUR_MS

const timeBound = (sql: string, operator: ">=" | "<", unbounded: number) => {
	const match = new RegExp(`${operator} (toStartOfMinute\\(toDateTime\\()?'([\\d-]+ [\\d:]+)'`).exec(sql)
	const literal = match?.[2]
	if (literal === undefined) return unbounded
	const ms = parseWarehouseDateTime(literal)
	return match?.[1] === undefined ? ms : Math.floor(ms / 60_000) * 60_000
}

const LOOKUP = "errorTickFirstErrorMinute"
const SCAN = "errorIssuesScan"
const DISCOVERY = "errorActiveOrgsDiscovery"

const makeIdleTickHarness = (
	opts: {
		/** What the warehouse holds. A test adds to it between ticks. */
		readonly errors?: Array<StoredError>
		/** Discovery's answer, when it must differ from what the stored errors imply. */
		readonly activeOrgs?: () => ReadonlyArray<string>
		/** Runs before a warehouse call is answered; its failure is the call's failure. */
		readonly onWarehouseCall?: (
			call: WarehouseCall,
		) => Effect.Effect<void, WarehouseQueryError | WarehouseAuthError>
		/** Postgres statements to reject, by their text. */
		readonly rejectSql?: (sql: string) => boolean
		readonly dispatcher?: (typeof NotificationDispatcher)["Service"]
		readonly startParams?: ReadonlyArray<string>
	} = {},
) => {
	const db = createTestDb(createdDbs, opts.startParams)
	const runStatement = db.pglite.query.bind(db.pglite)
	db.pglite.query = function (...args: Parameters<typeof runStatement>) {
		return opts.rejectSql?.(args[0])
			? Promise.reject(new Error("statement rejected"))
			: runStatement(...args)
	} as typeof db.pglite.query

	const errors = opts.errors ?? []
	const calls: Array<WarehouseCall> = []
	const cache = makeMemoryBackend()
	const cachedUnder = new Map<string, Set<string>>()
	const edgeBackend: ReturnType<typeof makeMemoryBackend> = {
		...cache,
		put: (bucket, key, value, ttlSeconds, nowMs) => {
			cachedUnder.set(key, (cachedUnder.get(key) ?? new Set()).add(bucket))
			return cache.put(bucket, key, value, ttlSeconds, nowMs)
		},
	}

	const rowsFor = (call: WarehouseCall) => {
		if (call.context === DISCOVERY) {
			const active =
				opts.activeOrgs?.() ??
				Arr.map(
					Arr.filter(errors, (error) => error.atMs >= call.startMs),
					(error) => error.orgId,
				)
			return Arr.map([...new Set(active)], (orgId) => ({ orgId }))
		}
		const stored = Arr.filter(
			errors,
			(error) =>
				error.orgId === call.orgId &&
				minuteOf(error.atMs) >= call.startMs &&
				minuteOf(error.atMs) < call.endMs,
		)
		if (call.context === LOOKUP) {
			return stored.length === 0
				? []
				: [
						{
							minute: formatWarehouseDateTime(
								Num.ReducerMin.combineAll(Arr.map(stored, (error) => minuteOf(error.atMs))),
							),
						},
					]
		}
		if (call.context !== SCAN) return []
		const byFingerprint = new Map<string, Array<StoredError>>()
		for (const error of stored) {
			const fingerprint = error.fingerprint ?? SCAN_FINGERPRINT
			byFingerprint.set(fingerprint, [...(byFingerprint.get(fingerprint) ?? []), error])
		}
		return Arr.map([...byFingerprint], ([fingerprintHash, group]) =>
			scanRow({
				fingerprintHash,
				count: Arr.reduce(group, 0, (total, error) => total + (error.count ?? 1)),
				firstSeen: formatWarehouseDateTime(
					Num.ReducerMin.combineAll(Arr.map(group, (error) => error.atMs)),
				),
				lastSeen: formatWarehouseDateTime(
					Num.ReducerMax.combineAll(Arr.map(group, (error) => error.atMs)),
				),
			}),
		)
	}

	const answer: FakeCompiledQueryHandler<WarehouseQueryError | WarehouseAuthError> = (
		tenant,
		compiled,
		options,
	) =>
		Effect.suspend(() => {
			const query = compiledQueryOf(compiled)
			const call: WarehouseCall = {
				context: options?.context ?? "",
				orgId: tenant.orgId,
				profile: options?.profile,
				startMs: timeBound(query.sql, ">=", Number.NEGATIVE_INFINITY),
				endMs: timeBound(query.sql, "<", Number.POSITIVE_INFINITY),
				sql: query.sql,
			}
			calls.push(call)
			return (opts.onWarehouseCall?.(call) ?? Effect.void).pipe(
				// Answered after the hook, which may have changed what the warehouse holds.
				Effect.andThen(Effect.suspend(() => Effect.orDie(query.decodeRows(rowsFor(call))))),
			)
		})

	const warehouse: WarehouseQueryServiceApi = makeWarehouseServiceStub({
		query: () => Effect.die(new Error("unexpected warehouse query")),
		rawSqlQuery: () => Effect.succeed([]),
		crossOrgQuery: (tenant, compiled, options) =>
			Effect.flatMap(resolveCompiledQuery(compiled), (query) => answer(tenant, query, options)),
		compiledQuery: fakeCompiledQuery(answer),
		compiledQueryFirst: () => Effect.die(new Error("unexpected warehouse query")),
		ingest: () => Effect.void,
		asExecutor: () => {
			throw new Error("asExecutor is not supported by this test stub")
		},
	})

	return {
		// No early promotion here: these tests are about the cursor, and an issue
		// would make the org active and scanned every tick.
		layer: makeTickLayerOver(db, warehouse, {
			edgeBackend,
			...(opts.dispatcher === undefined ? undefined : { dispatcher: opts.dispatcher }),
			earlyPromotionsPerDay: 0,
		}),
		db,
		errors,
		edgeBackend,
		/** Park the org the way an alerting tick does when its warehouse rejects queries. */
		quarantine: (orgId: OrgId) =>
			Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				quarantineOrgWarehouse(makeEdgeCacheService(edgeBackend), orgId, nowMs),
			),
		/** Drop whatever the service cached under a key, e.g. an org's quarantine. */
		forgetCached: (key: string) =>
			Effect.forEach([...(cachedUnder.get(key) ?? [])], (bucket) => cache.delete(bucket, key), {
				discard: true,
			}),
		callsTo: (context: string, orgId?: string) =>
			Arr.filter(
				calls,
				(call) => call.context === context && (orgId === undefined || call.orgId === orgId),
			),
	}
}

type TickStateSeed = Partial<PG.InsertRowOf<typeof ErrorTickStates>> & {
	readonly orgId: OrgId
	readonly cursorMs: number
}

/** Orgs known through an ingest key only, each with a cursor row. */
const seedIdleOrgs = (seeds: ReadonlyArray<TickStateSeed>) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* seedIngestKeys(Arr.map(seeds, (seed) => seed.orgId))
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorTickStates).values(
					Arr.map(seeds, ({ cursorMs, ...row }) => ({
						processedThrough: cursorMs,
						bootstrapCompleted: true,
						updatedAt: cursorMs,
						...row,
					})),
				),
			),
		)
	})

const tickStates = Effect.gen(function* () {
	const database = yield* Database
	const rows = yield* database.execute((db) => db.run(PG.from(ErrorTickStates).select()))
	return new Map(Arr.map(rows, (row) => [row.orgId, row]))
})

const cursorOf = (orgId: OrgId) => Effect.map(tickStates, (states) => states.get(orgId)?.processedThrough)

const tickAt = (nowMs: number) =>
	Effect.gen(function* () {
		const errors = yield* ErrorsService
		yield* TestClock.setTime(nowMs)
		return yield* errors.runTick
	})

const issuesOf = (orgId: OrgId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
	})

const candidatesOf = (orgId: OrgId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorFingerprintCandidates)
					.select()
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
	})

describe("ErrorsService.runTick idle cursors", () => {
	const T = TICK_MS
	const IDLE = asOrgId("org_idle")
	const OTHER = asOrgId("org_idle_other")
	/** Distinct fingerprints, in the decimal UInt64 form the warehouse returns. */
	const fingerprint = (n: number) => `100000000000000000${n}`

	const isTrailingCursorRead = (sql: string) =>
		Str.startsWith("SELECT")(sql) &&
		Str.includes('"processed_through" AS "processedThrough"')(sql) &&
		Str.includes('"processed_through" <=')(sql)
	const isIdleCursorMove = (sql: string) =>
		Str.startsWith('UPDATE "error_tick_states" SET "processed_through"')(sql) &&
		Str.includes("SKIP LOCKED")(sql)

	it.effect("parks a cursor only once it trails the parking point by a full window, with no lookup", () => {
		const h = makeIdleTickHarness()
		const AT_CUTOFF = asOrgId("org_at_cutoff")
		const AT_PARK = asOrgId("org_at_park")
		const SHORT = asOrgId("org_short_of_a_window")
		const FULL_WINDOW = asOrgId("org_a_full_window_behind")
		const WINDOW_START = asOrgId("org_at_discovery_window_start")
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: AT_CUTOFF, cursorMs: cutoffAt(T) },
				{ orgId: AT_PARK, cursorMs: parkedAt(T) },
				{ orgId: SHORT, cursorMs: parkedAt(T) - 4 * MINUTE_MS },
				{ orgId: FULL_WINDOW, cursorMs: parkedAt(T) - 5 * MINUTE_MS },
				{ orgId: WINDOW_START, cursorMs: T - 15 * MINUTE_MS },
			])

			const result = yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(AT_CUTOFF), cutoffAt(T))
			assert.strictEqual(yield* cursorOf(AT_PARK), parkedAt(T))
			assert.strictEqual(yield* cursorOf(SHORT), parkedAt(T) - 4 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(FULL_WINDOW), parkedAt(T))
			assert.strictEqual(yield* cursorOf(WINDOW_START), parkedAt(T))
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			assert.lengthOf(h.callsTo(SCAN), 0)
			assert.strictEqual(result.orgsProcessed, 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("looks up a cursor older than the discovery window, from the cursor to the cutoff", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 16 * MINUTE_MS }])

			yield* tickAt(T)

			const lookups = h.callsTo(LOOKUP)
			assert.lengthOf(lookups, 1)
			assert.strictEqual(lookups[0]?.orgId, IDLE)
			assert.strictEqual(lookups[0]?.startMs, T - 16 * MINUTE_MS)
			assert.strictEqual(lookups[0]?.endMs, cutoffAt(T))
			assert.strictEqual(lookups[0]?.profile, "discovery")
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T))
			assert.lengthOf(h.callsTo(SCAN), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"off the minute, an error in the discovery window's first minute is scanned, not parked over",
		() => {
			// Discovery floors its start to the minute: at T+30s it opens at T-15:00, not
			// T-14:30, so an error at T-14:50 is found even though it is more than 15
			// minutes before the clock, and its minute is scanned from the cursor.
			const now = T + 30_000
			const h = makeIdleTickHarness({
				errors: [{ orgId: IDLE, atMs: T - 15 * MINUTE_MS + 10_000 }],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(now)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 15 * MINUTE_MS }])

				yield* tickAt(now)

				assert.strictEqual(h.callsTo(DISCOVERY)[0]?.startMs, T - 15 * MINUTE_MS)
				assert.deepStrictEqual(
					Arr.map(h.callsTo(SCAN, IDLE), (call) => [call.startMs, call.endMs]),
					[[T - 15 * MINUTE_MS, T - 10 * MINUTE_MS]],
				)
				assert.lengthOf(yield* candidatesOf(IDLE), 1)
				assert.strictEqual(yield* cursorOf(IDLE), T - 10 * MINUTE_MS)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("recovers errors back to the six-hour horizon and none before it", () => {
		const horizon = horizonAt(T)
		const AT_HORIZON = asOrgId("org_cursor_at_horizon")
		const OLDER_QUIET = asOrgId("org_older_error_before_horizon")
		const OLDER_ERRORING = asOrgId("org_older_error_inside_horizon")
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: AT_HORIZON, atMs: horizon + 20_000 },
				{ orgId: OLDER_QUIET, atMs: horizon - MINUTE_MS },
				{ orgId: OLDER_ERRORING, atMs: horizon - MINUTE_MS },
				{ orgId: OLDER_ERRORING, atMs: horizon + 10 * MINUTE_MS },
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: AT_HORIZON, cursorMs: horizon },
				{ orgId: OLDER_QUIET, cursorMs: horizon - DAY_MS },
				{ orgId: OLDER_ERRORING, cursorMs: horizon - DAY_MS },
			])

			yield* tickAt(T)

			assert.strictEqual(h.callsTo(LOOKUP, AT_HORIZON)[0]?.startMs, horizon)
			assert.strictEqual(yield* cursorOf(AT_HORIZON), horizon + 5 * MINUTE_MS)
			assert.lengthOf(yield* candidatesOf(AT_HORIZON), 1)

			// Older than the horizon: read from the horizon on, so the error a minute
			// before it is the accepted loss and the cursor is parked unscanned.
			assert.strictEqual(h.callsTo(LOOKUP, OLDER_QUIET)[0]?.startMs, horizon)
			assert.lengthOf(h.callsTo(SCAN, OLDER_QUIET), 0)
			assert.strictEqual(yield* cursorOf(OLDER_QUIET), parkedAt(T))

			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN, OLDER_ERRORING), (call) => call.startMs),
				[horizon + 10 * MINUTE_MS],
			)
			assert.lengthOf(yield* candidatesOf(OLDER_ERRORING), 1)
			assert.strictEqual(yield* cursorOf(OLDER_ERRORING), horizon + 15 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an error in the cursor's own minute is scanned from the cursor", () => {
		const cursorMs = T - 3 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: cursorMs + 20_000 }] })
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs }])

			const result = yield* tickAt(T)

			assert.strictEqual(result.orgsProcessed, 1)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN, IDLE), (call) => [call.startMs, call.endMs]),
				[[cursorMs, cursorMs + 5 * MINUTE_MS]],
			)
			assert.lengthOf(yield* candidatesOf(IDLE), 1)
			assert.strictEqual(yield* cursorOf(IDLE), cursorMs + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"an error minute found inside the discovery window is scanned up to the cutoff, not past it",
		() => {
			// Discovery is pinned to "nobody": the lookup sees a minute discovery missed.
			const h = makeIdleTickHarness({
				errors: [{ orgId: IDLE, atMs: T - 3 * MINUTE_MS }],
				activeOrgs: () => [],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])

				yield* tickAt(T)

				assert.deepStrictEqual(
					Arr.map(h.callsTo(SCAN, IDLE), (call) => [call.startMs, call.endMs]),
					[[T - 3 * MINUTE_MS, cutoffAt(T)]],
				)
				assert.lengthOf(yield* candidatesOf(IDLE), 1)
				assert.strictEqual(yield* cursorOf(IDLE), cutoffAt(T))
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("an idle org hops from error to error, each one scanned, then parks", () => {
		const first = T - 3 * HOUR_MS
		const second = T - 2 * HOUR_MS
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: IDLE, atMs: first },
				{ orgId: IDLE, atMs: second },
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			yield* tickAt(T)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)
			assert.strictEqual((yield* candidatesOf(IDLE))[0]?.occurrenceCount, 1)

			yield* tickAt(T + MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), second + 5 * MINUTE_MS)
			assert.strictEqual((yield* candidatesOf(IDLE))[0]?.occurrenceCount, 2)

			yield* tickAt(T + 2 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T + 2 * MINUTE_MS))

			yield* tickAt(T + 3 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T + 2 * MINUTE_MS))

			assert.deepStrictEqual(
				Arr.map(h.callsTo(LOOKUP), (call) => call.startMs),
				[T - 4 * HOUR_MS, first + 5 * MINUTE_MS, second + 5 * MINUTE_MS],
			)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN), (call) => call.startMs),
				[first, second],
			)
			assert.lengthOf(yield* issuesOf(IDLE), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a recovered window that promotes an issue leaves the org replaying the rest of its gap",
		() => {
			const first = T - 3 * HOUR_MS
			const h = makeIdleTickHarness({
				errors: [
					{ orgId: IDLE, atMs: first, count: 3, fingerprint: fingerprint(1) },
					{ orgId: IDLE, atMs: first + 12 * MINUTE_MS, count: 3, fingerprint: fingerprint(2) },
				],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

				const recovered = yield* tickAt(T)
				assert.strictEqual(recovered.issuesTouched, 1)
				assert.strictEqual(recovered.incidentsOpened, 1)
				assert.deepStrictEqual(
					Arr.map(yield* issuesOf(IDLE), (issue) => [issue.fingerprintHash, issue.occurrenceCount]),
					[[fingerprint(1), 3]],
				)

				// The org holds issue state now: scanned every tick, five minutes at a time.
				yield* tickAt(T + MINUTE_MS)
				assert.strictEqual(yield* cursorOf(IDLE), first + 10 * MINUTE_MS)
				yield* tickAt(T + 2 * MINUTE_MS)
				assert.strictEqual(yield* cursorOf(IDLE), first + 15 * MINUTE_MS)

				assert.lengthOf(h.callsTo(LOOKUP), 1)
				assert.sameMembers(
					Arr.map(yield* issuesOf(IDLE), (issue) => issue.fingerprintHash),
					[fingerprint(1), fingerprint(2)],
				)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("an org that turns active mid-recovery replays from its cursor, then resumes hopping", () => {
		const first = T - 3 * HOUR_MS
		const last = T - HOUR_MS
		let active = false
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: IDLE, atMs: first, fingerprint: fingerprint(1) },
				{ orgId: IDLE, atMs: first + 7 * MINUTE_MS, fingerprint: fingerprint(2) },
				{ orgId: IDLE, atMs: last, fingerprint: fingerprint(3) },
			],
			activeOrgs: () => (active ? [IDLE] : []),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			yield* tickAt(T)
			active = true
			yield* tickAt(T + MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), first + 10 * MINUTE_MS)
			active = false
			yield* tickAt(T + 2 * MINUTE_MS)
			yield* tickAt(T + 3 * MINUTE_MS)

			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN), (call) => call.startMs),
				[first, first + 5 * MINUTE_MS, last],
			)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(LOOKUP), (call) => call.startMs),
				[T - 4 * HOUR_MS, first + 10 * MINUTE_MS, last + 5 * MINUTE_MS],
			)
			assert.sameMembers(
				Arr.map(yield* candidatesOf(IDLE), (candidate) => candidate.fingerprintHash),
				[fingerprint(1), fingerprint(2), fingerprint(3)],
			)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T + 3 * MINUTE_MS))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a recovered window whose scan fails is scanned again on the next tick", () => {
		const first = T - 3 * HOUR_MS
		let scanFails = true
		const h = makeIdleTickHarness({
			errors: [{ orgId: IDLE, atMs: first, count: 3 }],
			onWarehouseCall: (call) =>
				call.context === SCAN && scanFails
					? Effect.fail(new WarehouseQueryError({ message: "scan failed", pipeName: SCAN }))
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			const failed = yield* tickAt(T)
			assert.strictEqual(failed.issuesTouched, 0)
			const state = (yield* tickStates).get(IDLE)
			assert.strictEqual(state?.processedThrough, first)
			assert.isNull(state?.claimToken)

			scanFails = false
			yield* tickAt(T + MINUTE_MS)
			assert.deepStrictEqual(
				Arr.map(yield* issuesOf(IDLE), (issue) => issue.occurrenceCount),
				[3],
			)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a recovering org that is quarantined waits at its cursor and resumes when released", () => {
		const first = T - 3 * HOUR_MS
		const second = T - 2 * HOUR_MS
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: IDLE, atMs: first, fingerprint: fingerprint(1) },
				{ orgId: IDLE, atMs: second, fingerprint: fingerprint(2) },
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			yield* tickAt(T)
			yield* h.quarantine(IDLE)
			yield* tickAt(T + MINUTE_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 1)
			assert.lengthOf(h.callsTo(SCAN), 1)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)

			yield* h.forgetCached(IDLE)
			yield* tickAt(T + 2 * MINUTE_MS)
			assert.sameMembers(
				Arr.map(yield* candidatesOf(IDLE), (candidate) => candidate.fingerprintHash),
				[fingerprint(1), fingerprint(2)],
			)
			assert.strictEqual(yield* cursorOf(IDLE), second + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a parked org costs no warehouse read tick after tick, and an outage's error is recovered",
		() => {
			const h = makeIdleTickHarness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: parkedAt(T) }])

				for (let minute = 0; minute < 12; minute++) {
					const now = T + minute * MINUTE_MS
					yield* tickAt(now)
					const cursorMs = (yield* cursorOf(IDLE)) ?? 0
					assert.isAtMost(cursorMs, parkedAt(now))
					assert.isAtLeast(cursorMs, parkedAt(now) - 4 * MINUTE_MS)
				}
				assert.lengthOf(h.callsTo(LOOKUP), 0)
				assert.lengthOf(h.callsTo(SCAN), 0)

				// No tick for 90 minutes; the org errors an hour in and is quiet again.
				const parkedBefore = yield* cursorOf(IDLE)
				const errorAtMs = T + 71 * MINUTE_MS + 5_000
				h.errors.push({ orgId: IDLE, atMs: errorAtMs, count: 3 })
				yield* tickAt(T + 101 * MINUTE_MS)

				assert.deepStrictEqual(
					Arr.map(h.callsTo(LOOKUP), (call) => call.startMs),
					[parkedBefore],
				)
				assert.lengthOf(yield* issuesOf(IDLE), 1)
				assert.strictEqual(yield* cursorOf(IDLE), minuteOf(errorAtMs) + 5 * MINUTE_MS)
			}).pipe(Effect.provide(h.layer))
		},
	)

	// A gap that leaves the cursor exactly at the start of the discovery window is
	// covered by discovery (the org turns active); a minute longer and it is the
	// lookup that finds the same error.
	for (const gap of [
		{ minutes: 9, lookups: 0 },
		{ minutes: 10, lookups: 1 },
	]) {
		it.effect(
			`an error right after the parked cursor is scanned when the tick resumes ${gap.minutes} minutes later`,
			() => {
				const h = makeIdleTickHarness()
				return Effect.gen(function* () {
					yield* TestClock.setTime(T)
					yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: parkedAt(T) }])
					yield* tickAt(T)

					h.errors.push({ orgId: IDLE, atMs: parkedAt(T) + 20_000 })
					yield* tickAt(T + gap.minutes * MINUTE_MS)

					assert.lengthOf(yield* candidatesOf(IDLE), 1)
					assert.lengthOf(h.callsTo(LOOKUP), gap.lookups)
					assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T) + 5 * MINUTE_MS)
				}).pipe(Effect.provide(h.layer))
			},
		)
	}

	it.effect("an event that arrives late but inside the trail is scanned when the org returns", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS }])
			yield* tickAt(T)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T))

			// Two minutes on, an event stamped in the parked minute lands.
			h.errors.push({ orgId: IDLE, atMs: parkedAt(T) + 30_000 })
			yield* tickAt(T + 2 * MINUTE_MS)

			assert.lengthOf(yield* candidatesOf(IDLE), 1)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a quiet stateful org keeps its cursor and replays a late error exactly once", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: cutoffAt(T) - MINUTE_MS }])

			const quiet = yield* tickAt(T)
			assert.strictEqual(quiet.orgsProcessed, 1)
			assert.lengthOf(h.callsTo(SCAN), 0)
			assert.strictEqual(yield* cursorOf(ORG), cutoffAt(T) - MINUTE_MS)
			assert.isNull((yield* tickStates).get(ORG)?.claimToken)

			// A row for the deferred minute arrives after discovery.
			h.errors.push({ orgId: ORG, atMs: cutoffAt(T) - 1, count: 3 })
			yield* tickAt(T + MINUTE_MS)
			yield* tickAt(T + MINUTE_MS)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN), (call) => [call.startMs, call.endMs]),
				[[cutoffAt(T) - MINUTE_MS, T]],
			)
			const issues = yield* issuesOf(ORG)
			const matches = Arr.filter(issues, (issue) => issue.fingerprintHash === SCAN_FINGERPRINT)
			assert.deepStrictEqual(
				Arr.map(matches, (issue) => issue.occurrenceCount),
				[3],
			)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("cached absence cannot suppress a stateful scan when discovery fails", () => {
		let down = false
		const h = makeIdleTickHarness({
			onWarehouseCall: (call) =>
				down && call.context === DISCOVERY
					? Effect.fail(
							new WarehouseQueryError({ message: "discovery failed", pipeName: DISCOVERY }),
						)
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* tickAt(T)
			assert.lengthOf(h.callsTo(SCAN), 1) // bootstrap
			down = true
			h.errors.push({ orgId: ORG, atMs: cutoffAt(T) })
			yield* tickAt(T + MINUTE_MS)
			assert.lengthOf(h.callsTo(SCAN), 2)
			assert.lengthOf(yield* candidatesOf(ORG), 1)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("scans through a finite snooze before a later wake can replay a suppressed occurrence", () => {
		let active = false
		const start = cutoffAt(T) - MINUTE_MS
		const h = makeIdleTickHarness({
			activeOrgs: () => (active ? [ORG] : []),
			errors: [{ orgId: ORG, atMs: start, count: 3 }],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				workflowState: "wontfix",
				snoozeUntil: T + 30_000,
				occurrenceCount: 5,
			})
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: start }])
			yield* tickAt(T)
			assert.lengthOf(h.callsTo(SCAN), 1)
			assert.strictEqual(yield* cursorOf(ORG), cutoffAt(T))
			active = true
			const next = yield* tickAt(T + MINUTE_MS)
			assert.strictEqual(next.issuesReopened, 1)
			assert.strictEqual((yield* issuesOf(ORG))[0]?.occurrenceCount, 5)
			assert.lengthOf(yield* loadIncidentsForIssue(issueId), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an hour of negative discovery still scans every bucket exactly once", () => {
		const h = makeIdleTickHarness({ activeOrgs: () => [], errors: [{ orgId: ORG, atMs: cutoffAt(T) }] })
		return Effect.gen(function* () {
			const start = T - 2 * MINUTE_MS
			yield* TestClock.setTime(start)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: cutoffAt(start) }])
			for (let minute = 1; minute <= 60; minute++) {
				yield* tickAt(start + minute * MINUTE_MS)
			}
			assert.lengthOf(h.callsTo(DISCOVERY), 60)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN), (call) => [call.startMs, call.endMs]),
				Array.from({ length: 12 }, (_, i) => [
					cutoffAt(start) + i * 5 * MINUTE_MS,
					cutoffAt(start) + (i + 1) * 5 * MINUTE_MS,
				]),
			)
			assert.lengthOf(yield* candidatesOf(ORG), 1)
			assert.strictEqual(yield* cursorOf(ORG), cutoffAt(start + HOUR_MS))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a tick delayed by a minute refreshes the scan before committing", () => {
		const h = makeIdleTickHarness({
			onWarehouseCall: (call) =>
				call.context === DISCOVERY ? TestClock.setTime(T + MINUTE_MS) : Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: cutoffAt(T) - MINUTE_MS }])
			yield* tickAt(T)
			assert.lengthOf(h.callsTo(SCAN), 1)
			assert.strictEqual(yield* cursorOf(ORG), cutoffAt(T))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("backlog windows are scanned in full even inside discovery", () => {
		const start = T - 16 * MINUTE_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: ORG, atMs: start }] })
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: start }])
			yield* tickAt(T)
			yield* tickAt(T)
			assert.lengthOf(h.callsTo(SCAN), 2)
			assert.lengthOf(yield* candidatesOf(ORG), 1)
			assert.strictEqual(yield* cursorOf(ORG), start + 10 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an org holding issue state is replayed from a stale cursor, never parked or looked up", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: T - 3 * HOUR_MS }])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(ORG), T - 3 * HOUR_MS + 5 * MINUTE_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a BYO-ClickHouse org is replayed from a stale cursor, never parked or looked up", () => {
		const h = makeIdleTickHarness({ activeOrgs: () => [] })
		return Effect.gen(function* () {
			const database = yield* Database
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(OrgClickHouseSettings).values({
						orgId: IDLE,
						chUrl: "https://clickhouse.example.test",
						chUser: "default",
						chDatabase: "default",
						syncStatus: "connected",
						createdAt: T,
						updatedAt: T,
						createdBy: "test",
						updatedBy: "test",
					}),
				),
			)

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), T - 3 * HOUR_MS + 5 * MINUTE_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			// Even a fully covered window must still query the org's own warehouse.
			yield* seedIssue(asIssueId(randomUUID()), { orgId: IDLE })
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorTickStates)
						.set({
							processedThrough: T - 2 * MINUTE_MS,
						})
						.where(($) => [$.orgId.eq(IDLE)]),
				),
			)
			yield* tickAt(T)
			assert.lengthOf(h.callsTo(SCAN, IDLE), 2)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("nothing is moved or looked up when the BYO-ClickHouse org list cannot be read", () => {
		const h = makeIdleTickHarness({
			errors: [{ orgId: OTHER, atMs: T - 2 * HOUR_MS }],
			rejectSql: (sql) => Str.includes('FROM "org_clickhouse_settings"')(sql),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS },
				{ orgId: OTHER, cursorMs: T - 3 * HOUR_MS },
			])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), T - 12 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(OTHER), T - 3 * HOUR_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			assert.lengthOf(h.callsTo(SCAN), 0)
			yield* seedIssue(asIssueId(randomUUID()), { orgId: IDLE })
			yield* tickAt(T)
			assert.lengthOf(h.callsTo(SCAN, IDLE), 1)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a failed discovery moves nothing and looks nothing up, however stale the cursor", () => {
		const h = makeIdleTickHarness({
			errors: [{ orgId: IDLE, atMs: T - 2 * HOUR_MS }],
			onWarehouseCall: (call) =>
				call.context === DISCOVERY
					? Effect.fail(
							new WarehouseQueryError({ message: "discovery failed", pipeName: DISCOVERY }),
						)
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), T - 3 * HOUR_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			assert.lengthOf(h.callsTo(SCAN), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an idle org that was never scanned gets no cursor row and no lookup", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIngestKeys([IDLE])

			yield* tickAt(T)

			assert.strictEqual((yield* tickStates).size, 0)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a cursor whose bootstrap never completed is recovered and bootstraps on its scan", () => {
		const first = T - 3 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS, bootstrapCompleted: false },
				{ orgId: OTHER, cursorMs: T - 12 * MINUTE_MS, bootstrapCompleted: false },
			])

			yield* tickAt(T)

			const states = yield* tickStates
			assert.strictEqual(states.get(IDLE)?.processedThrough, first + 5 * MINUTE_MS)
			assert.isTrue(states.get(IDLE)?.bootstrapCompleted)
			assert.include(h.callsTo(SCAN, IDLE)[0]?.sql, "FROM error_events_by_time")
			assert.lengthOf(yield* issuesOf(IDLE), 1)
			// Parked without a scan, so its bootstrap is still to come.
			assert.strictEqual(states.get(OTHER)?.processedThrough, parkedAt(T))
			assert.isFalse(states.get(OTHER)?.bootstrapCompleted)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a stale cursor under a live claim is left alone; once the claim lapses it is recovered",
		() => {
			const first = T - 3 * HOUR_MS
			const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([
					{
						orgId: IDLE,
						cursorMs: T - 4 * HOUR_MS,
						claimToken: "held",
						claimExpiresAt: T + MINUTE_MS,
					},
				])

				yield* tickAt(T)
				const held = (yield* tickStates).get(IDLE)
				assert.strictEqual(held?.processedThrough, T - 4 * HOUR_MS)
				assert.strictEqual(held?.claimToken, "held")
				assert.lengthOf(h.callsTo(LOOKUP), 0)
				assert.lengthOf(h.callsTo(SCAN), 0)

				yield* tickAt(T + 2 * MINUTE_MS)
				const released = (yield* tickStates).get(IDLE)
				assert.strictEqual(released?.processedThrough, first + 5 * MINUTE_MS)
				assert.isNull(released?.claimToken)
				assert.lengthOf(yield* issuesOf(IDLE), 1)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect(
		"an org another tick claims between the lookup and the move keeps its cursor and that claim",
		() => {
			const h = makeIdleTickHarness({
				errors: [{ orgId: IDLE, atMs: T - 3 * HOUR_MS, count: 3 }],
				onWarehouseCall: (call) =>
					call.context === LOOKUP
						? Effect.promise(() =>
								h.db.pglite.query(
									"update error_tick_states set claim_token = 'other-tick', claim_expires_at = $1 where org_id = $2",
									[DateTime.formatIso(DateTime.makeUnsafe(T + 5 * MINUTE_MS)), IDLE],
								),
							).pipe(Effect.asVoid)
						: Effect.void,
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

				yield* tickAt(T)

				const state = (yield* tickStates).get(IDLE)
				assert.strictEqual(state?.processedThrough, T - 4 * HOUR_MS)
				assert.strictEqual(state?.claimToken, "other-tick")
				assert.lengthOf(h.callsTo(SCAN), 0)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("a cursor another tick advanced between the lookup and the move is not pulled back", () => {
		const h = makeIdleTickHarness({
			errors: [{ orgId: IDLE, atMs: T - 3 * HOUR_MS, count: 3 }],
			onWarehouseCall: (call) =>
				call.context === LOOKUP
					? Effect.promise(() =>
							h.db.pglite.query("update error_tick_states set processed_through = $1", [
								DateTime.formatIso(DateTime.makeUnsafe(cutoffAt(T))),
							]),
						).pipe(Effect.asVoid)
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				// One lookup finds an error, the other finds none and would park.
				{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS },
				{ orgId: OTHER, cursorMs: T - 4 * HOUR_MS },
			])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), cutoffAt(T))
			assert.strictEqual(yield* cursorOf(OTHER), cutoffAt(T))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("two overlapping ticks recover an org's error once", () => {
		const first = T - 3 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			const results = yield* Effect.all([errors.runTick, errors.runTick], { concurrency: 2 })

			assert.strictEqual(
				Arr.reduce(results, 0, (total, result) => total + result.issuesTouched),
				1,
			)
			assert.deepStrictEqual(
				Arr.map(yield* issuesOf(IDLE), (issue) => issue.occurrenceCount),
				[3],
			)
			assert.isAtLeast((yield* cursorOf(IDLE)) ?? 0, first + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a cursor row locked by an open transaction is skipped without waiting, and moves once it is free",
		() => {
			// PGlite is a single backend, so the lock is held by a prepared transaction:
			// the stand-in for a slow apply that still has the row. A statement that
			// waited on it would never return here, and this test would hang.
			const first = T - 3 * HOUR_MS
			const LOCKED = asOrgId("org_locked_parkable")
			const LOCKED_STALE = asOrgId("org_locked_stale")
			const h = makeIdleTickHarness({
				errors: [{ orgId: LOCKED_STALE, atMs: first, count: 3 }],
				startParams: ["-c", "max_prepared_transactions=1"],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([
					{
						orgId: LOCKED,
						cursorMs: T - 12 * MINUTE_MS,
						claimToken: "lapsed",
						claimExpiresAt: T - MINUTE_MS,
					},
					{ orgId: LOCKED_STALE, cursorMs: T - 4 * HOUR_MS },
					{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS },
				])
				yield* Effect.promise(() =>
					h.db.pglite.exec(
						`begin; select 1 from error_tick_states where org_id in ('${LOCKED}', '${LOCKED_STALE}') for update; prepare transaction 'open_apply'`,
					),
				)

				yield* tickAt(T)

				const locked = yield* tickStates
				assert.strictEqual(locked.get(IDLE)?.processedThrough, parkedAt(T))
				assert.strictEqual(locked.get(LOCKED)?.processedThrough, T - 12 * MINUTE_MS)
				assert.strictEqual(locked.get(LOCKED)?.claimToken, "lapsed")
				assert.strictEqual(locked.get(LOCKED_STALE)?.processedThrough, T - 4 * HOUR_MS)
				assert.lengthOf(h.callsTo(SCAN), 0)

				yield* Effect.promise(() => h.db.pglite.exec("rollback prepared 'open_apply'"))
				yield* tickAt(T + MINUTE_MS)

				const freed = yield* tickStates
				assert.strictEqual(freed.get(LOCKED)?.processedThrough, parkedAt(T + MINUTE_MS))
				assert.isNull(freed.get(LOCKED)?.claimToken)
				assert.strictEqual(freed.get(LOCKED_STALE)?.processedThrough, first + 5 * MINUTE_MS)
				assert.lengthOf(yield* issuesOf(LOCKED_STALE), 1)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect(
		"looks up at most 40 stale cursors a tick, four at a time, most recent first, the rest on the next",
		() => {
			let inFlight = 0
			let peak = 0
			const h = makeIdleTickHarness({
				onWarehouseCall: (call) =>
					call.context === LOOKUP
						? Effect.sync(() => {
								inFlight += 1
								peak = Num.ReducerMax.combine(peak, inFlight)
							}).pipe(
								Effect.andThen(Effect.yieldNow),
								Effect.andThen(
									Effect.sync(() => {
										inFlight -= 1
									}),
								),
							)
						: Effect.void,
			})
			const orgs = Array.from({ length: 45 }, (_, index) => ({
				orgId: asOrgId(`org_stale_${Str.padStart(2, "0")(String(index))}`),
				cursorMs: T - (20 + index) * MINUTE_MS,
			}))
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				// Seeded oldest first, so the pick cannot follow insertion order.
				yield* seedIdleOrgs(Arr.reverse(orgs))

				yield* tickAt(T)

				assert.sameMembers(
					Arr.map(h.callsTo(LOOKUP), (call) => call.orgId),
					Arr.map(orgs.slice(0, 40), (org) => org.orgId),
				)
				assert.strictEqual(peak, 4)
				const afterFirst = yield* tickStates
				for (const org of orgs.slice(0, 40)) {
					assert.strictEqual(afterFirst.get(org.orgId)?.processedThrough, parkedAt(T))
				}
				for (const org of orgs.slice(40)) {
					assert.strictEqual(afterFirst.get(org.orgId)?.processedThrough, org.cursorMs)
				}

				yield* tickAt(T + MINUTE_MS)

				assert.sameMembers(
					Arr.map(h.callsTo(LOOKUP), (call) => call.orgId),
					Arr.map(orgs, (org) => org.orgId),
				)
				const afterSecond = yield* tickStates
				for (const org of orgs.slice(40)) {
					assert.strictEqual(afterSecond.get(org.orgId)?.processedThrough, parkedAt(T + MINUTE_MS))
				}
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("quarantined orgs do not use up the tick's lookups", () => {
		const first = T - 2 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
		// More quarantined orgs than the tick has lookups, all with a more recent cursor.
		const quarantined = Array.from({ length: 41 }, (_, index) => ({
			orgId: asOrgId(`org_quarantined_${index}`),
			cursorMs: T - (20 + index) * MINUTE_MS,
		}))
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([...quarantined, { orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])
			yield* Effect.forEach(quarantined, (org) => h.quarantine(org.orgId), { discard: true })

			yield* tickAt(T)

			assert.deepStrictEqual(
				Arr.map(h.callsTo(LOOKUP), (call) => call.orgId),
				[IDLE],
			)
			assert.lengthOf(yield* issuesOf(IDLE), 1)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("parks more idle cursors than fit one statement", () => {
		const h = makeIdleTickHarness()
		const orgs = Array.from({ length: 520 }, (_, index) => asOrgId(`org_parkable_${index}`))
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs(Arr.map(orgs, (orgId) => ({ orgId, cursorMs: T - 12 * MINUTE_MS })))

			yield* tickAt(T)

			const states = yield* tickStates
			assert.lengthOf(
				Arr.filter(orgs, (orgId) => states.get(orgId)?.processedThrough === parkedAt(T)),
				520,
			)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	for (const failure of [
		{
			name: "a typed failure",
			effect: Effect.fail(new WarehouseQueryError({ message: "lookup failed", pipeName: LOOKUP })),
		},
		{ name: "a defect", effect: Effect.die(new Error("lookup died")) },
	]) {
		it.effect(
			`a lookup ending in ${failure.name} costs neither the tick nor another org's recovery`,
			() => {
				let failing = true
				const h = makeIdleTickHarness({
					errors: [
						{ orgId: IDLE, atMs: T - 90 * MINUTE_MS, count: 3 },
						{ orgId: OTHER, atMs: T - 3 * HOUR_MS, count: 3 },
					],
					onWarehouseCall: (call) =>
						call.context === LOOKUP && call.orgId === IDLE && failing
							? failure.effect
							: Effect.void,
				})
				return Effect.gen(function* () {
					yield* TestClock.setTime(T)
					yield* seedIdleOrgs([
						{ orgId: IDLE, cursorMs: T - 2 * HOUR_MS },
						{ orgId: OTHER, cursorMs: T - 4 * HOUR_MS },
					])

					yield* tickAt(T)
					assert.strictEqual(yield* cursorOf(IDLE), T - 2 * HOUR_MS)
					assert.lengthOf(h.callsTo(SCAN, IDLE), 0)
					assert.lengthOf(yield* issuesOf(OTHER), 1)

					failing = false
					yield* tickAt(T + MINUTE_MS)
					assert.lengthOf(yield* issuesOf(IDLE), 1)
				}).pipe(Effect.provide(h.layer))
			},
		)
	}

	it.effect("an interrupted lookup interrupts the tick instead of being logged as a failure", () => {
		const h = makeIdleTickHarness({
			onWarehouseCall: (call) => (call.context === LOOKUP ? Effect.interrupt : Effect.void),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])

			const exit = yield* Effect.exit(tickAt(T))

			assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
			assert.strictEqual(yield* cursorOf(IDLE), T - 3 * HOUR_MS)
		}).pipe(Effect.provide(h.layer))
	})

	for (const scenario of [
		{ name: "reading the trailing cursors", rejects: isTrailingCursorRead, nth: 1, parked: false },
		{ name: "parking a cursor", rejects: isIdleCursorMove, nth: 1, parked: false },
		{ name: "moving a cursor to its first error", rejects: isIdleCursorMove, nth: 2, parked: true },
	]) {
		it.effect(
			`a Postgres failure ${scenario.name} still scans active orgs, drains the outbox and loses nothing`,
			() => {
				const ACTIVE = asOrgId("org_active")
				const destinationId = "7d31c9e1-0000-4000-8000-000000000001" as AlertDestinationId
				const dispatched: Array<string> = []
				let matched = 0
				let failing = true
				const h = makeIdleTickHarness({
					errors: [
						{ orgId: ACTIVE, atMs: T - 2 * MINUTE_MS, count: 3, fingerprint: fingerprint(1) },
						{ orgId: OTHER, atMs: T - 3 * HOUR_MS, count: 3, fingerprint: fingerprint(2) },
					],
					rejectSql: (sql) => failing && scenario.rejects(sql) && ++matched === scenario.nth,
					dispatcher: {
						dispatch: (_orgId, _destinationIds, context) =>
							Effect.sync(() => {
								dispatched.push(context.deliveryKey)
								return { delivered: 1, failed: 0, destinations: [] }
							}),
					},
				})
				return Effect.gen(function* () {
					const database = yield* Database
					yield* TestClock.setTime(T)
					yield* seedIngestKeys([ACTIVE])
					yield* seedIdleOrgs([
						{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS },
						{ orgId: OTHER, cursorMs: T - 4 * HOUR_MS },
					])
					yield* database.execute((db) =>
						db.run(
							PG.insertInto(ErrorNotificationPolicies).values({
								orgId: ACTIVE,
								enabled: true,
								destinationIdsJson: [destinationId],
								updatedAt: T,
								updatedBy: "test",
							}),
						),
					)

					const result = yield* tickAt(T)

					assert.strictEqual(matched, scenario.nth)
					assert.strictEqual(result.issuesTouched, 1)
					assert.lengthOf(yield* issuesOf(ACTIVE), 1)
					assert.lengthOf(dispatched, 1)
					assert.strictEqual(
						yield* cursorOf(IDLE),
						scenario.parked ? parkedAt(T) : T - 12 * MINUTE_MS,
					)
					assert.strictEqual(yield* cursorOf(OTHER), T - 4 * HOUR_MS)
					assert.lengthOf(h.callsTo(SCAN, OTHER), 0)

					failing = false
					yield* tickAt(T + MINUTE_MS)
					assert.lengthOf(yield* issuesOf(OTHER), 1)
					assert.isAtLeast((yield* cursorOf(IDLE)) ?? 0, parkedAt(T))
				}).pipe(Effect.provide(h.layer))
			},
		)
	}
})
