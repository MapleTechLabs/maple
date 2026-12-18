import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Latch, Ref, Array as Arr, String as Str, Option } from "effect"
import { TestClock } from "effect/testing"
import { AlertDestinationId, ErrorIssueId } from "@maple/primitives"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorFingerprintCandidates,
	ErrorIssueFingerprints,
	ErrorIncidents,
	ErrorNotificationDeliveries,
	ErrorIssues,
	ErrorIssueEvents,
	ErrorIssuePullRequests,
	ErrorIssueStates,
	ErrorIssueVerifications,
	ErrorNotificationPolicies,
	ErrorTickStates,
	IssueEscalations,
} from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { ErrorActorsService } from "./ErrorActorsService"
import { CANDIDATE_RETENTION_MS, ErrorsService, NOTIFICATION_DELIVERY_PRUNE_BATCH } from "./ErrorsService"
import { isErrorTickClaimLost, persistErrorTickWindow } from "./error-tick-persistence"
import { NotificationDispatcher } from "@maple/backend/services/alerts/NotificationDispatcher"
import { formatWarehouseDateTime } from "@maple/query-engine"
import {
	makeErrorsLayer,
	makeGatingLayer,
	asOrgId,
	asActorId,
	asIssueId,
	asIncidentId,
	asEventId,
	asDestinationId,
	asPullRequestId,
	asVerificationId,
	asEscalationId,
	asJsonRecord,
	ORG,
	USER,
	seedIssue,
	seedIngestKeys,
	seedIngestKey,
	DAY_MS,
	RETENTION_TICK_MS,
	TICK_MS,
	SCAN_FINGERPRINT,
	scanRow,
	loadIssueById,
	loadIssuesByFingerprint,
	backdateResolution,
	setResolvedVersions,
	loadIncidentsForIssue,
	loadEventsForIssue,
	runTicksUntilCaughtUp,
	createdDbs,
} from "./errors-service-test-support"
import { cleanupTestDbs } from "@maple/backend/testing/test-pglite"

afterEach(() => cleanupTestDbs(createdDbs))

describe("ErrorsService.runTick", () => {
	it.effect("with no known orgs the tick scans nothing and writes nothing", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const result = yield* errors.runTick
			assert.deepStrictEqual(result, {
				orgsProcessed: 0,
				issuesTouched: 0,
				incidentsOpened: 0,
				incidentsResolved: 0,
				issuesReopened: 0,
				issuesArchived: 0,
				issuesDeleted: 0,
				leasesExpired: 0,
				retentionRan: false,
				investigationsAbandoned: 0,
			})
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an ingest-only org with no recent errors and no issue state is not scanned", () => {
		let scanCalls = 0
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// Known via an ingest key, but no errors and no issue state — and
			// discovery (empty scan rows) reports it inactive.
			yield* seedIngestKey(ORG)

			const result = yield* errors.runTick
			// Not visited at all: an org with no issue/incident state has nothing to
			// expire, wake or auto-resolve, so the per-org Postgres round-trips are
			// pure waste. `orgsProcessed` counts orgs actually scanned, not known.
			assert.strictEqual(result.orgsProcessed, 0)
			assert.strictEqual(scanCalls, 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => [],
					() => {
						scanCalls += 1
					},
				),
			),
		)
	})

	it.effect("discovery failure fails CLOSED — stateful orgs scanned, idle orgs skipped", () => {
		const scanned = new Set<string>()
		const IDLE = asOrgId("org_idle_ingest_only")
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// ORG becomes known + stateful via an issue; IDLE is known via an ingest
			// key only (no issue, no incident state).
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIngestKey(IDLE)

			yield* errors.runTick

			// The stateful org is still scanned so resolution/aging keeps running…
			assert.isTrue(scanned.has(ORG))
			// …but the idle org is NOT scanned: no fan-out to every known org (the old
			// fail-OPEN behaviour would have scanned it via activeOrgs="all").
			assert.isFalse(scanned.has(IDLE))
		}).pipe(Effect.provide(makeGatingLayer({ failDiscovery: true, scanned })))
	})

	const DAY = 24 * 60 * 60_000
	const MINUTE = 60_000

	const seedCursor = (
		processedThroughMs: number,
		claim?: { readonly token: string; readonly expiresAtMs: number },
	) =>
		Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorTickStates).values({
						orgId: ORG,
						processedThrough: processedThroughMs,
						bootstrapCompleted: true,
						claimToken: claim?.token ?? null,
						claimExpiresAt: claim === undefined ? null : claim.expiresAtMs,
						updatedAt: processedThroughMs,
					}),
				),
			)
		})

	const cursor = Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorTickStates)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
		)
		return rows[0]
	})

	for (const provider of ["clickhouse", "tinybird"] as const)
		it.effect(`Tinybird discovery cannot defer a separately configured ${provider} read backend`, () => {
			const scanned = new Set<string>()
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* seedCursor(TICK_MS - 2 * MINUTE)
				yield* errors.runTick
				assert.isTrue(scanned.has(ORG))
			}).pipe(Effect.provide(makeGatingLayer({ readProvider: provider, scanned })))
		})

	// The cutoff trails the clock by a minute; an idle cursor is parked five short of it.
	const PARKED_MS = TICK_MS - 6 * MINUTE

	it.effect("a skipped org's cursor is parked behind the cutoff without a scan", () => {
		const scanned = new Set<string>()
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 12 * MINUTE)

			yield* errors.runTick

			assert.isFalse(scanned.has(ORG))
			assert.strictEqual((yield* cursor)?.processedThrough, PARKED_MS)
		}).pipe(Effect.provide(makeGatingLayer({ scanned })))
	})

	it.effect("a parked cursor is not rewritten until it trails by a full window", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 10 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 10 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({}))),
	)

	it.effect("an unobserved idle cursor with no errors behind it is parked unscanned", () => {
		const scanned = new Set<string>()
		const firstErrorSql: Array<string> = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 30 * DAY)

			yield* errors.runTick

			assert.isFalse(scanned.has(ORG))
			assert.strictEqual((yield* cursor)?.processedThrough, PARKED_MS)
			// A cursor older than the horizon is only checked from the horizon on.
			assert.lengthOf(firstErrorSql, 1)
			assert.include(
				firstErrorSql[0],
				`Minute >= '${formatWarehouseDateTime(TICK_MS - MINUTE - 6 * 60 * MINUTE)}'`,
			)
		}).pipe(Effect.provide(makeGatingLayer({ scanned, firstErrorSql })))
	})

	it.effect("an unobserved idle cursor resumes at the org's first error and is scanned", () => {
		const scanned = new Set<string>()
		const firstErrorMs = TICK_MS - 2 * 60 * MINUTE
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 3 * 60 * MINUTE)

			yield* errors.runTick

			// The hour before the first error is skipped; one window from it is applied.
			assert.isTrue(scanned.has(ORG))
			assert.strictEqual((yield* cursor)?.processedThrough, firstErrorMs + 5 * MINUTE)
		}).pipe(
			Effect.provide(
				makeGatingLayer({
					scanned,
					firstErrorMinute: () => formatWarehouseDateTime(firstErrorMs),
				}),
			),
		)
	})

	it.effect("a failed recovery lookup leaves the cursor for the next tick", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 3 * 60 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 3 * 60 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({ failFirstErrorLookup: true }))),
	)

	it.effect("an org with recent errors replays from a stale cursor instead of jumping", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 60 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 55 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({ scanRows: () => [scanRow()] }))),
	)

	it.effect("a live claim keeps an idle cursor where it is; a lapsed one is cleared and moved", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 12 * MINUTE, { token: "held", expiresAtMs: TICK_MS + MINUTE })

			yield* errors.runTick
			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 12 * MINUTE)

			// Two minutes on the lease has lapsed without the tick that took it committing.
			yield* TestClock.setTime(TICK_MS + 2 * MINUTE)
			yield* errors.runTick
			const row = yield* cursor
			assert.strictEqual(row?.processedThrough, PARKED_MS + 2 * MINUTE)
			assert.isNull(row?.claimToken)
		}).pipe(Effect.provide(makeGatingLayer({}))),
	)

	it.effect("a failed discovery leaves a skipped org's cursor alone", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 12 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 12 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({ failDiscovery: true }))),
	)

	it.effect("discovery uses the 5s profile; the minutely tick scan uses aggregation", () => {
		const profiles = new Map<string, string | undefined>()
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			yield* errors.runTick

			assert.strictEqual(profiles.get("errorActiveOrgsDiscovery"), "discovery")
			assert.strictEqual(profiles.get("errorIssuesScan"), "aggregation")
		}).pipe(Effect.provide(makeGatingLayer({ scanRows: () => [scanRow()], profiles })))
	})

	it.effect(
		"a fresh scan row creates a triage issue, opens a first_seen incident, and records the created event",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				// Org discovery: the tick only scans orgs already present in the DB,
				// so seed an unrelated issue to make the org known.
				yield* seedIssue(asIssueId(randomUUID()))

				const result = yield* errors.runTick
				assert.deepStrictEqual(result, {
					orgsProcessed: 1,
					issuesTouched: 1,
					incidentsOpened: 1,
					incidentsResolved: 0,
					issuesReopened: 0,
					issuesArchived: 0,
					issuesDeleted: 0,
					leasesExpired: 0,
					retentionRan: false,
					investigationsAbandoned: 0,
				})

				const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
				assert.lengthOf(issues, 1)
				const issue = issues[0]
				assert.isDefined(issue)
				assert.strictEqual(issue.orgId, ORG)
				assert.strictEqual(issue.kind, "error")
				assert.strictEqual(issue.workflowState, "triage")
				// Tick-created issues start untriaged — no severity until AI/human sets one.
				assert.isNull(issue.severity)
				assert.isNull(issue.severitySource)
				assert.strictEqual(issue.serviceName, "checkout-api")
				assert.strictEqual(issue.exceptionType, "TimeoutError")
				assert.strictEqual(issue.errorLabel, "TimeoutError: upstream timed out")
				assert.strictEqual(issue.topFrame, "checkout/handler.ts:42")
				assert.strictEqual(issue.occurrenceCount, 3)
				assert.strictEqual(issue.firstSeenAt, TICK_MS - 120_000)
				assert.strictEqual(issue.lastSeenAt, TICK_MS - 60_000 - 1_000)
				assert.strictEqual(issue.createdAt, TICK_MS - 60_000)

				const events = yield* loadEventsForIssue(issue.id)
				assert.deepStrictEqual(
					Arr.map(events, (e) => e.type),
					["created"],
				)
				assert.strictEqual(events[0]?.toState, "triage")

				const incidents = yield* loadIncidentsForIssue(issue.id)
				assert.lengthOf(incidents, 1)
				assert.strictEqual(incidents[0]?.status, "open")
				assert.strictEqual(incidents[0]?.reason, "first_seen")
				assert.strictEqual(incidents[0]?.occurrenceCount, 3)

				const states = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueStates)
							.select()
							.where(($) => [$.issueId.eq(issue.id)]),
					),
				)
				assert.lengthOf(states, 1)
				assert.strictEqual(states[0]?.openIncidentId, incidents[0]?.id)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
	)

	it.effect("a scan row carrying NUL bytes is stored stripped instead of failing the tick", () => {
		// ClickHouse String is bytes; a CLI crash once shipped raw chDB metadata in
		// its message and Postgres refused the row with 22021. The tick then
		// re-reported its own DatabaseError — params and NULs included — and failed
		// on that, once a minute, until the row was sanitized at this boundary.
		const rows = [
			scanRow({
				exceptionMessage: "failed at position 1 (\u0000\u0000): \u0000garbage",
				topFrame: "cli/store.ts:1\u0000",
			}),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesTouched, 1)

			const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
			assert.lengthOf(issues, 1)
			const [issue] = issues
			assert.isDefined(issue)
			assert.strictEqual(issue.exceptionMessage, "failed at position 1 (): garbage")
			assert.strictEqual(issue.topFrame, "cli/store.ts:1")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("re-running the same completed window is a no-op", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			const first = yield* errors.runTick
			assert.strictEqual(first.incidentsOpened, 1)

			// Same aligned minute boundary: the persisted cursor has already committed
			// this half-open window, so the second invocation cannot count it again.
			const second = yield* errors.runTick
			assert.strictEqual(second.issuesTouched, 0)
			assert.strictEqual(second.incidentsOpened, 0)

			const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
			assert.lengthOf(issues, 1)
			const [issue] = issues
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 3)

			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 1)
			assert.strictEqual(incidents[0]?.status, "open")
			assert.strictEqual(incidents[0]?.occurrenceCount, 3)

			const database = yield* Database
			const cursors = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(cursors[0]?.processedThrough, TICK_MS - 60_000)
			assert.isTrue(cursors[0]?.bootstrapCompleted)

			const events = yield* loadEventsForIssue(issue.id)
			assert.lengthOf(
				Arr.filter(events, (e) => e.type === "created"),
				1,
			)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("failed incident notifications stay queued and succeed on a later tick", () => {
		let rows: ReadonlyArray<Record<string, unknown>> = [scanRow()]
		let attempts = 0
		const destinationId = "7d31c9e1-0000-4000-8000-000000000001" as AlertDestinationId
		const retryingDispatcher: (typeof NotificationDispatcher)["Service"] = {
			dispatch: (_orgId, _destinationIds, _context) =>
				Effect.sync(() => {
					attempts += 1
					return attempts === 1
						? {
								delivered: 0,
								failed: 1,
								destinations: [
									{
										destinationId,
										destinationName: "test",
										status: "failed" as const,
										error: "temporary failure",
									},
								],
							}
						: {
								delivered: 1,
								failed: 0,
								destinations: [
									{
										destinationId,
										destinationName: "test",
										status: "delivered" as const,
										error: null,
									},
								],
							}
				}),
		}

		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						destinationIdsJson: [destinationId],
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			yield* errors.runTick
			let deliveries = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select()),
			)
			assert.lengthOf(deliveries, 1)
			assert.strictEqual(deliveries[0]?.status, "queued")
			assert.strictEqual(deliveries[0]?.attemptCount, 1)

			rows = []
			yield* TestClock.setTime(TICK_MS + 60_000)
			yield* errors.runTick
			deliveries = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select()),
			)
			assert.strictEqual(deliveries[0]?.status, "success")
			assert.strictEqual(deliveries[0]?.attemptCount, 2)
			assert.strictEqual(attempts, 2)
		}).pipe(
			Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, retryingDispatcher)),
		)
	})

	it.effect(
		"leases each outbox row from its own claim, so a slow drain never holds an expired lease",
		() => {
			// Set once the test has the database; the dispatcher reads each row's lease
			// while that row is being delivered.
			let inspect: (deliveryKey: string) => Effect.Effect<void> = () => Effect.void
			const dispatcher: (typeof NotificationDispatcher)["Service"] = {
				dispatch: (_orgId, _destinationIds, context) =>
					inspect(context.deliveryKey).pipe(
						Effect.as({ delivered: 1, failed: 0, destinations: [] }),
					),
			}
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				// One more row than the drain's concurrency, so the last is claimed late.
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationDeliveries).values(
							Array.from({ length: 6 }, (_, index) => ({
								id: randomUUID(),
								orgId: ORG,
								destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
								deliveryKey: `lease-${index}`,
								payloadJson: {
									kind: "open",
									issueId: randomUUID(),
									incidentId: randomUUID(),
									serviceName: "checkout",
									exceptionType: "TypeError",
									severity: "warning",
									threshold: 1,
									count: 1,
								},
								status: "queued" as const,
								attemptCount: 0,
								scheduledAt: TICK_MS - 1_000,
								claimedAt: null,
								claimExpiresAt: null,
								claimedBy: null,
								attemptedAt: null,
								errorMessage: null,
								createdAt: TICK_MS - 1_000,
								updatedAt: TICK_MS - 1_000,
							})),
						),
					),
				)

				// The first five deliveries hold their slots until all five are in
				// flight, then take longer than the lease TTL; the sixth row is claimed
				// only after that.
				const allInFlight = yield* Latch.make(false)
				const arrivals = yield* Ref.make(0)
				const leaseHeadroomMs: Array<number> = []
				inspect = (deliveryKey) =>
					Effect.gen(function* () {
						const [row] = yield* database.execute((db) =>
							db.run(
								PG.from(ErrorNotificationDeliveries)
									.select("claimExpiresAt")
									.where(($) => [$.deliveryKey.eq(deliveryKey)]),
							),
						)
						const now = yield* Clock.currentTimeMillis
						leaseHeadroomMs.push((row?.claimExpiresAt ?? 0) - now)
						if ((yield* Ref.updateAndGet(arrivals, (n) => n + 1)) === 5) {
							yield* TestClock.adjust("31 seconds")
							yield* allInFlight.open
						}
						yield* allInFlight.await
					}).pipe(Effect.orDie)

				yield* errors.runTick

				assert.lengthOf(leaseHeadroomMs, 6)
				assert.isTrue(
					Arr.every(leaseHeadroomMs, (headroom) => headroom > 0),
					`a row was delivered under an expired lease: ${Arr.join(
						Arr.map(leaseHeadroomMs, (headroom) => `${headroom}`),
						", ",
					)}`,
				)
			}).pipe(Effect.provide(makeErrorsLayer(() => [], undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect("a delivery that outlived its lease does not finish the claim that replaced it", () => {
		let reclaim: Effect.Effect<void> = Effect.void
		const dispatcher: (typeof NotificationDispatcher)["Service"] = {
			dispatch: () => reclaim.pipe(Effect.as({ delivered: 0, failed: 1, destinations: [] })),
		}
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const deliveryId = randomUUID()
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values({
						id: deliveryId,
						orgId: ORG,
						destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
						deliveryKey: "fenced",
						payloadJson: {
							kind: "open",
							issueId: randomUUID(),
							incidentId: randomUUID(),
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 1,
						},
						status: "queued" as const,
						attemptCount: 0,
						scheduledAt: TICK_MS - 1_000,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: TICK_MS - 1_000,
						updatedAt: TICK_MS - 1_000,
					}),
				),
			)
			// While the first send is in flight its lease lapses and another drain in
			// the same instance (same `claimedBy`) claims the row again.
			reclaim = database
				.execute((db) =>
					db.run(
						PG.update(ErrorNotificationDeliveries)
							.set(($) => ({ attemptCount: $.attemptCount.add(1) }))
							.where(($) => [$.id.eq(deliveryId)]),
					),
				)
				.pipe(Effect.asVoid, Effect.orDie)

			yield* errors.runTick

			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorNotificationDeliveries)
						.select()
						.where(($) => [$.id.eq(deliveryId)]),
				),
			)
			// Still the second claim's: the first send's failure did not requeue it.
			assert.strictEqual(row?.status, "processing")
			assert.strictEqual(row?.attemptCount, 2)
			assert.isNotNull(row?.claimedBy)
		}).pipe(Effect.provide(makeErrorsLayer(() => [], undefined, undefined, undefined, dispatcher)))
	})

	it.effect("overlapping ticks dispatch each incident notification exactly once", () => {
		let rows: ReadonlyArray<Record<string, unknown>> = [scanRow()]
		const dispatched: string[] = []
		const countingDispatcher: (typeof NotificationDispatcher)["Service"] = {
			dispatch: (_orgId, _destinationIds, context) =>
				Effect.sync(() => {
					dispatched.push(context.deliveryKey)
					return { delivered: 1, failed: 0, destinations: [] }
				}),
		}
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			// Enabled policy with a destination so incident open/resolve actually
			// dispatches (the dispatcher itself is stubbed — no destination row needed).
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						destinationIdsJson: ["7d31c9e1-0000-4000-8000-000000000001"],
						notifyOnResolve: true,
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			yield* errors.runTick
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":open")(key)),
				1,
			)

			// Stale window elapsed, no fresh errors. Two OVERLAPPING ticks race the
			// open→resolved flip: the cursor row lock plus the state CAS let exactly
			// one of them do it. The cursor has to walk the quiet period first.
			rows = []
			yield* TestClock.setTime(TICK_MS + 31 * 60_000)
			const caughtUp = yield* runTicksUntilCaughtUp()
			const resolveResults = yield* Effect.all([errors.runTick, errors.runTick], {
				concurrency: 2,
			})
			assert.strictEqual(
				caughtUp.incidentsResolved + Arr.reduce(resolveResults, 0, (s, r) => s + r.incidentsResolved),
				1,
			)
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":resolve")(key)),
				1,
			)

			// Errors return: two OVERLAPPING ticks race the reopen. The state-row
			// CAS lets exactly one insert the incident and dispatch its open.
			const reopenMs = TICK_MS + 32 * 60_000
			rows = [
				scanRow({
					firstSeen: formatWarehouseDateTime(reopenMs - 120_000),
					lastSeen: formatWarehouseDateTime(reopenMs - 60_000 - 1_000),
				}),
			]
			yield* TestClock.setTime(reopenMs)
			const reopenResults = yield* Effect.all([errors.runTick, errors.runTick], {
				concurrency: 2,
			})
			assert.strictEqual(
				Arr.reduce(reopenResults, 0, (s, r) => s + r.incidentsOpened),
				1,
			)
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":open")(key)),
				2,
			)

			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)
			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 2)
			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(issue.id)]),
				),
			)
			assert.strictEqual(
				states[0]?.openIncidentId,
				Option.getOrUndefined(Arr.findFirst(incidents, (incident) => incident.status === "open"))?.id,
			)
		}).pipe(
			Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, countingDispatcher)),
		)
	})

	it.effect(
		"a re-fired fingerprint on a done issue reopens it to triage with a regression incident",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)

				// Walk the long way round on purpose: the direct triage -> done path is
				// covered separately, and this keeps the multi-step route exercised.
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "in_progress")
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "in_review")
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")

				const resolved = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(resolved)
				assert.strictEqual(resolved.workflowState, "done")
				assert.isNotNull(resolved.resolvedAt)
				yield* backdateResolution(issue.id, TICK_MS - 3 * 60 * 60 * 1000)

				yield* TestClock.setTime(TICK_MS + 120_000)
				const second = yield* errors.runTick
				assert.strictEqual(second.issuesTouched, 1)
				assert.strictEqual(second.incidentsOpened, 1)

				// Reopening lands in `regressed`, not `triage`: an issue that was fixed
				// and came back is not the same as one nobody has looked at, and
				// flattening the two is what let the same bug be fixed twice.
				const reopened = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(reopened)
				assert.strictEqual(reopened.workflowState, "regressed")
				assert.isNull(reopened.resolvedAt)
				assert.strictEqual(reopened.regressionCount, 1)
				assert.isNotNull(reopened.lastRegressedAt)
				// The fix itself stays on record so the next reader knows it happened.
				assert.isNotNull(reopened.lastResolvedAt)

				const events = yield* loadEventsForIssue(issue.id)
				assert.lengthOf(
					Arr.filter(events, (e) => e.type === "regression"),
					1,
				)

				const incidents = yield* loadIncidentsForIssue(issue.id)
				const open = Arr.filter(incidents, (i) => i.status === "open")
				assert.lengthOf(open, 1)
				assert.strictEqual(open[0]?.reason, "regression")
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
		15_000,
	)

	it.effect(
		"triage resolves straight to done, stamping the resolver and closing the open incident",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)
				assert.strictEqual(issue.workflowState, "triage")

				// The path auto-resolve uses. It was previously illegal, which is why
				// nothing could ever retire a quiet alert- or integration-kind issue:
				// those are created in triage and never advance through review.
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")

				const resolved = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(resolved)
				assert.strictEqual(resolved.workflowState, "done")
				assert.isNotNull(resolved.resolvedAt)
				assert.strictEqual(resolved.resolvedByActorId, actor.id)

				// Reaching done must force-resolve the flare-up underneath it,
				// regardless of which state it came from.
				const incidents = yield* loadIncidentsForIssue(issue.id)
				assert.lengthOf(
					Arr.filter(incidents, (i) => i.status === "open"),
					0,
				)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
		15_000,
	)

	it.effect("a wontfix issue with an indefinite snooze is skipped entirely by the scan", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick
			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)

			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "wontfix", snoozeUntil: null })
						.where(($) => [$.id.eq(issue.id)]),
				),
			)

			yield* TestClock.setTime(TICK_MS + 120_000)
			const second = yield* errors.runTick
			assert.strictEqual(second.issuesTouched, 0)
			assert.strictEqual(second.incidentsOpened, 0)
			assert.strictEqual(second.issuesReopened, 0)

			const after = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(after)
			assert.strictEqual(after.workflowState, "wontfix")
			// Skipped means skipped: not even the occurrence count moves.
			assert.strictEqual(after.occurrenceCount, 3)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an elapsed snooze wakes a wontfix issue back to triage", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				workflowState: "wontfix",
				snoozeUntil: TICK_MS - 1_000,
			})

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesReopened, 1)

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(rows[0]?.workflowState, "triage")
			assert.isNull(rows[0]?.snoozeUntil)

			const events = yield* loadEventsForIssue(issueId)
			const wakeups = Arr.filter(
				events,
				(e) => e.type === "state_change" && asJsonRecord(e.payloadJson).viaSnoozeWakeup === true,
			)
			assert.lengthOf(wakeups, 1)
			assert.strictEqual(wakeups[0]?.fromState, "wontfix")
			assert.strictEqual(wakeups[0]?.toState, "triage")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an empty scan window leaves the issue table untouched", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const before = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)

			const result = yield* errors.runTick
			assert.deepStrictEqual(result, {
				orgsProcessed: 1,
				issuesTouched: 0,
				incidentsOpened: 0,
				incidentsResolved: 0,
				issuesReopened: 0,
				issuesArchived: 0,
				issuesDeleted: 0,
				leasesExpired: 0,
				retentionRan: false,
				investigationsAbandoned: 0,
			})

			const after = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.deepStrictEqual(after, before)

			const incidents = yield* loadIncidentsForIssue(issueId)
			assert.lengthOf(incidents, 0)
			const events = yield* loadEventsForIssue(issueId)
			assert.lengthOf(events, 0)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an open incident auto-resolves after 30 quiet minutes without touching the issue", () => {
		const rows = [
			scanRow({
				firstSeen: formatWarehouseDateTime(TICK_MS - 170_000),
				lastSeen: formatWarehouseDateTime(TICK_MS - 121_000),
			}),
		]
		let scans = 0
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick
			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)

			// The fingerprint goes quiet.
			rows.length = 0
			const resolveTickMs = TICK_MS + 29 * MINUTE
			yield* TestClock.setTime(resolveTickMs - MINUTE)
			const before = yield* runTicksUntilCaughtUp(6)
			assert.strictEqual(before.incidentsResolved, 0)
			assert.strictEqual(scans, 6)
			yield* TestClock.setTime(resolveTickMs)
			const caughtUp = yield* errors.runTick
			assert.strictEqual(caughtUp.issuesTouched, 0)
			assert.strictEqual(caughtUp.incidentsResolved, 1)
			assert.strictEqual(scans, 7)
			assert.strictEqual((yield* cursor)?.processedThrough, resolveTickMs - MINUTE)

			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 1)
			assert.strictEqual(incidents[0]?.status, "resolved")
			// Staleness is measured in event time against the window being applied,
			// so the flip lands in the first window that closes more than 30 minutes
			// after the last occurrence — within one window width of that boundary.
			const [incident] = incidents
			assert.isDefined(incident)
			const lastTriggeredMs = incident.lastTriggeredAt
			const resolvedAtMs = incident.resolvedAt
			assert.isNotNull(resolvedAtMs)
			assert.isAbove(resolvedAtMs, lastTriggeredMs + 30 * 60_000)
			assert.isAtMost(resolvedAtMs, lastTriggeredMs + 35 * 60_000)

			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(issue.id)]),
				),
			)
			assert.isNull(states[0]?.openIncidentId)

			// Auto-resolve closes the incident only; the issue's workflow state is
			// not advanced.
			const after = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(after)
			assert.strictEqual(after.workflowState, "triage")
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					() => {
						scans += 1
					},
				),
			),
		)
	})

	it.effect("a window over the fingerprint cap is halved and rescanned before it is applied", () => {
		// One fingerprint per row: a cardinality explosion, which is exactly the
		// shape a time-based window cap cannot bound.
		const oversized = Array.from({ length: 20_001 }, (_, i) => scanRow({ fingerprintHash: `9${i}` }))
		let issueScans = 0
		// Oversized only on the first scan of the second tick; the rescan of the
		// halved window comes back empty, so nothing is applied and the assertion
		// is about the cursor, not about 20k inserted rows.
		// Discovery sees the same burst before the second scan starts.
		let burstReady = false
		const rowsFor = () => (burstReady && issueScans <= 2 ? oversized : [])
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick
			assert.strictEqual(issueScans, 1)

			// Cursor sits at TICK_MS - 60s; a 6-minute jump offers a 5-minute window.
			burstReady = true
			yield* TestClock.setTime(TICK_MS + 6 * 60_000)
			const result = yield* errors.runTick

			// Two scans in one tick: the oversized one and the halved rescan.
			assert.strictEqual(issueScans, 3)
			assert.strictEqual(result.issuesTouched, 0)

			// 5 minutes halved is 3, so the cursor advances 3 of the 5 available
			// minutes and the next cron picks up the remainder.
			const cursor = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(cursor[0]?.processedThrough, TICK_MS + 120_000)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(rowsFor, () => {
					issueScans += 1
				}),
			),
		)
	})

	it.effect("a window with more fingerprints than one statement can bind still commits", () => {
		// Postgres caps a statement at 32,767 bind parameters. 3,100 new
		// fingerprints is 37,200 on the candidate upsert alone, and a window that
		// cannot commit never advances the cursor.
		const burst = Array.from({ length: 3_100 }, (_, i) => scanRow({ fingerprintHash: `7${i}` }))
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesTouched, 3_100)
			assert.strictEqual(result.incidentsOpened, 3_100)

			const cursor = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(cursor[0]?.processedThrough, TICK_MS - 60_000)
			// Every chunk landed, not just the ones a counter reports: one `created`
			// event per issue, and no promoted candidate left behind.
			const created = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.type.eq("created")]),
				),
			)
			assert.lengthOf(created, 3_100)
			assert.lengthOf(
				yield* database.execute((db) => db.run(PG.from(ErrorFingerprintCandidates).select())),
				0,
			)

			// The same burst a minute later lands on the incidents it just opened.
			yield* TestClock.setTime(TICK_MS + 60_000)
			const ongoing = yield* errors.runTick
			assert.strictEqual(ongoing.issuesTouched, 3_100)
			assert.strictEqual(ongoing.incidentsOpened, 0)

			// Thirty quiet minutes later every one of those incidents goes stale in
			// the same window.
			burst.length = 0
			yield* TestClock.setTime(TICK_MS + 33 * 60_000)
			const quiet = yield* runTicksUntilCaughtUp()
			assert.strictEqual(quiet.incidentsResolved, 3_100)
		}).pipe(Effect.provide(makeErrorsLayer(() => burst)))
	})

	it.effect("a window applied without the cursor claim commits nothing", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick

			const before = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			const issuesBefore = yield* loadIssuesByFingerprint("77777777777777777777")

			// Stand in for a worker that stalled past the crash-recovery TTL and had
			// its claim taken over: the window must roll back whole, not half-apply.
			const outcome = yield* database
				.execute((db) =>
					persistErrorTickWindow(db, {
						orgId: ORG,
						actorId: asActorId("00000000-0000-4000-8000-0000000000aa"),
						rows: [
							{
								fingerprintHash: "77777777777777777777",
								serviceName: "checkout-api",
								exceptionType: "TimeoutError",
								exceptionMessage: "upstream timed out",
								errorLabel: "TimeoutError: upstream timed out",
								topFrame: "",
								count: 5,
								firstSeenMs: TICK_MS - 120_000,
								lastSeenMs: TICK_MS - 61_000,
								serviceVersions: [],
							},
						],
						policy: {
							orgId: ORG,
							enabled: false,
							destinationIdsJson: [],
							environmentRoutesJson: [],
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							notifyOnTransitionInReview: false,
							notifyOnTransitionDone: false,
							notifyOnClaim: false,
							minOccurrenceCount: 1,
							severity: "warning",
							updatedAt: TICK_MS,
							updatedBy: "test",
						},
						destinationIds: [],
						windowEndMs: TICK_MS + 60_000,
						autoResolveMinutes: 30,
						claimToken: "a-token-this-worker-no-longer-holds",
						earlyPromotionsPerDay: 10,
						groupingDigest: "",
						makeIssueId: () => asIssueId(randomUUID()),
						makeIncidentId: () => asIncidentId(randomUUID()),
						makeEventId: () => asEventId(randomUUID()),
					}),
				)
				.pipe(Effect.flip)

			assert.isTrue(isErrorTickClaimLost(outcome))

			// Neither the issue nor the cursor moved.
			const issuesAfter = yield* loadIssuesByFingerprint("77777777777777777777")
			assert.deepStrictEqual(issuesAfter, issuesBefore)
			const after = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(after[0]?.processedThrough, before[0]?.processedThrough)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a quiet org's first occurrence of an error is an issue with an open incident", () => {
		const rows = [scanRow({ count: 1 })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKeys([ORG])

			yield* errors.runTick

			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)
			assert.strictEqual(issue?.occurrenceCount, 1)
			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.deepStrictEqual(
				Arr.map(incidents, (incident) => incident.reason),
				["first_seen"],
			)
			const candidates = yield* database.execute((db) =>
				db.run(PG.from(ErrorFingerprintCandidates).select()),
			)
			assert.lengthOf(candidates, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a storm spends the day's early promotions and the rest wait for the threshold", () => {
		// The storm the threshold exists for: one unapplied migration minted 2,531
		// issues in three days. Here 15 one-off fingerprints and one that already
		// cleared the threshold land in one window.
		const minute = (n: number) => formatWarehouseDateTime(TICK_MS - 120_000 + n * 1_000)
		const oneOff = (n: number) =>
			scanRow({ fingerprintHash: `90000000000000000${10 + n}`, count: 1, firstSeen: minute(n) })
		let rows = [scanRow({ count: 3 }), ...Arr.makeBy(15, oneOff)]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			const issueFingerprints = () =>
				database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("fingerprintHash")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
			const waiting = () =>
				database.execute((db) =>
					db.run(
						PG.from(ErrorFingerprintCandidates)
							.select("fingerprintHash")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKeys([ORG])

			yield* errors.runTick

			// The one that earned it, plus the nine oldest one-offs the budget covers.
			assert.sameMembers(
				Arr.map(yield* issueFingerprints(), (row) => row.fingerprintHash),
				[SCAN_FINGERPRINT, ...Arr.makeBy(9, (n) => `90000000000000000${10 + n}`)],
			)
			assert.sameMembers(
				Arr.map(yield* waiting(), (row) => row.fingerprintHash),
				Arr.makeBy(6, (n) => `90000000000000000${19 + n}`),
			)

			// The budget is spent for the day: the next new one-off waits too.
			rows = [scanRow({ fingerprintHash: "8000000000000000001", count: 1 })]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick
			assert.lengthOf(yield* issueFingerprints(), 10)
			assert.include(
				Arr.map(yield* waiting(), (row) => row.fingerprintHash),
				"8000000000000000001",
			)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("alert issues do not spend the early-promotion budget", () => {
		const rows = [scanRow({ count: 1 })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* Effect.forEach(
				Arr.range(1, 10),
				() => seedIssue(asIssueId(randomUUID()), { kind: "alert" }),
				{ discard: true },
			)

			yield* errors.runTick

			assert.strictEqual((yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]?.occurrenceCount, 1)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect(
		"past the early-promotion budget a rare fingerprint is held and promoted with its earned totals",
		() => {
			const rows = [scanRow({ count: 1, serviceVersions: ["1.0.0"] })]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				const candidates = () =>
					database.execute((db) =>
						db.run(
							PG.from(ErrorFingerprintCandidates)
								.select()
								.where(($) => [$.fingerprintHash.eq(SCAN_FINGERPRINT)]),
						),
					)

				yield* TestClock.setTime(TICK_MS)
				// The day's early promotions are already spent on other issues.
				yield* Effect.forEach(Arr.range(1, 10), () => seedIssue(asIssueId(randomUUID())), {
					discard: true,
				})
				yield* errors.runTick
				assert.lengthOf(yield* loadIssuesByFingerprint(SCAN_FINGERPRINT), 0)
				assert.lengthOf(yield* candidates(), 1)

				// Second tick, second build. The ON CONFLICT path has to accumulate the
				// count AND union the build set rather than overwrite either.
				rows[0] = scanRow({ count: 1, serviceVersions: ["1.1.0"] })
				yield* TestClock.setTime(TICK_MS + 120_000)
				yield* errors.runTick
				assert.lengthOf(yield* loadIssuesByFingerprint(SCAN_FINGERPRINT), 0)
				const pending = (yield* candidates())[0]
				assert.isDefined(pending)
				assert.strictEqual(pending.occurrenceCount, 2)
				assert.sameMembers([...pending.serviceVersionsJson], ["1.0.0", "1.1.0"])

				// Third occurrence clears the threshold.
				rows[0] = scanRow({ count: 1, serviceVersions: ["1.1.0"] })
				yield* TestClock.setTime(TICK_MS + 240_000)
				yield* errors.runTick

				const promoted = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(promoted)
				// The issue opens with the occurrences it earned across all three ticks,
				// not just the one in the promoting window.
				assert.strictEqual(promoted.occurrenceCount, 3)
				assert.sameMembers([...promoted.seenVersionsJson], ["1.0.0", "1.1.0"])
				// The candidate row is handed over, not left behind to double-count.
				assert.lengthOf(yield* candidates(), 0)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
	)

	it.effect("lands a merged-in fingerprint on the issue that owns it", () => {
		const OWNER_FINGERPRINT = "2222222222222222222"
		const rows = [
			scanRow({ count: 3, serviceName: "billing-worker", exceptionType: "OtherError" }),
			scanRow({ fingerprintHash: OWNER_FINGERPRINT, count: 2 }),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			const mergedAway = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: OWNER_FINGERPRINT })
			// The issue that was merged out keeps its own hash as its primary, archived.
			yield* seedIssue(mergedAway, { fingerprintHash: SCAN_FINGERPRINT, archivedAt: TICK_MS })
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values({
						orgId: ORG,
						fingerprintHash: SCAN_FINGERPRINT,
						issueId: owner,
						source: "merge",
						createdAt: TICK_MS,
					}),
				),
			)

			yield* errors.runTick

			const updated = yield* loadIssueById(owner)
			assert.isDefined(updated)
			// Both hashes in one window are one upsert row, and the owner keeps its title.
			assert.strictEqual(updated.occurrenceCount, 5)
			assert.strictEqual(updated.serviceName, "checkout-api")
			assert.strictEqual(updated.exceptionType, "TimeoutError")
			assert.strictEqual((yield* loadIssueById(mergedAway)).occurrenceCount, 0)
			const candidates = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select()
						.where(($) => [$.fingerprintHash.eq(SCAN_FINGERPRINT)]),
				),
			)
			assert.lengthOf(candidates, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a fingerprint version bump re-keys an issue instead of opening a new one", () => {
		const BUMPED = "3333333333333333333"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
		const lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 10,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 14)
			assert.strictEqual(issue.workflowState, "in_progress")
			// Restamped, so the version sweep leaves it alone.
			assert.strictEqual(issue.fingerprintVersion, FINGERPRINT_VERSION)
			assert.lengthOf(yield* loadIssuesByFingerprint(BUMPED), 0)
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId", "source")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(aliases, [{ fingerprintHash: BUMPED, issueId, source: "rekey" }])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a bump that folds two old issues into one hash keeps the one being worked", () => {
		const BUMPED = "3333333333333333333"
		const OTHER_V3 = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		const lineage = [
			{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT },
			{ fingerprintHash: BUMPED, previousFingerprintHash: OTHER_V3 },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const worked = asIssueId(randomUUID())
			const busier = asIssueId(randomUUID())
			yield* seedIssue(worked, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 5,
			})
			yield* seedIssue(busier, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 9,
			})

			yield* errors.runTick

			const kept = yield* loadIssueById(worked)
			assert.isDefined(kept)
			assert.strictEqual(kept.occurrenceCount, 16)
			assert.isNull(kept.archivedAt)
			const folded = yield* loadIssueById(busier)
			assert.isDefined(folded)
			assert.strictEqual(folded.mergedIntoIssueId, worked)
			// Folded in this tick's window, not left for the version sweep.
			assert.isAbove(folded.archivedAt ?? 0, TICK_MS - 10 * 60_000)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a hash re-keyed onto an issue the same pass folds away follows it to the survivor", () => {
		const BUMPED_A = "3333333333333333333"
		const BUMPED_B = "5555555555555555555"
		const OTHER_V3 = "4444444444444444444"
		// A's only old issue is X; B's are Y (being worked) and X, so B folds X into Y.
		const rows = [
			scanRow({ fingerprintHash: BUMPED_A, count: 2 }),
			scanRow({ fingerprintHash: BUMPED_B, count: 3 }),
		]
		const lineage = [
			{ fingerprintHash: BUMPED_A, previousFingerprintHash: SCAN_FINGERPRINT },
			{ fingerprintHash: BUMPED_B, previousFingerprintHash: OTHER_V3 },
			{ fingerprintHash: BUMPED_B, previousFingerprintHash: SCAN_FINGERPRINT },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const x = asIssueId(randomUUID())
			const y = asIssueId(randomUUID())
			yield* seedIssue(x, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 5,
			})
			yield* seedIssue(y, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 7,
			})

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(x)).mergedIntoIssueId, y)
			// Both hashes' occurrences and X's history land on Y, none on the archived X.
			assert.strictEqual((yield* loadIssueById(y)).occurrenceCount, 17)
			assert.strictEqual((yield* loadIssueById(x)).occurrenceCount, 5)
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId")
						.where(($) => [$.orgId.eq(ORG), $.source.eq("rekey")])
						.orderBy(["fingerprintHash", "asc"]),
				),
			)
			assert.deepStrictEqual(aliases, [
				{ fingerprintHash: BUMPED_A, issueId: y },
				{ fingerprintHash: BUMPED_B, issueId: y },
			])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a bump whose old issues surface in different ticks still folds them into one", () => {
		const BUMPED = "3333333333333333333"
		const OTHER_V3 = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		// The first tick only sees one of the two old hashes behind the new one.
		let lineage: ReadonlyArray<Record<string, unknown>> = [
			{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const first = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(first, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 9,
			})
			yield* seedIssue(worked, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 5,
			})

			yield* errors.runTick
			assert.strictEqual((yield* loadIssueById(first)).occurrenceCount, 11)
			assert.deepStrictEqual(
				Arr.map(yield* loadIncidentsForIssue(first), (incident) => incident.status),
				["open"],
			)

			lineage = [...lineage, { fingerprintHash: BUMPED, previousFingerprintHash: OTHER_V3 }]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick

			const kept = yield* loadIssueById(worked)
			assert.isDefined(kept)
			// Its own 5, the folded issue's 11 and this tick's 2.
			assert.strictEqual(kept.occurrenceCount, 18)
			assert.strictEqual(kept.workflowState, "in_progress")
			assert.isNull(kept.archivedAt)
			assert.isNull(kept.mergedIntoIssueId)
			const folded = yield* loadIssueById(first)
			assert.isDefined(folded)
			assert.strictEqual(folded.mergedIntoIssueId, worked)
			assert.strictEqual(folded.occurrenceCount, 11)
			assert.isNotNull(folded.archivedAt)
			// The new hash, which the first tick gave to the folded issue, follows it.
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId", "source")
						.where(($) => [$.orgId.eq(ORG)])
						.orderBy(["fingerprintHash", "asc"]),
				),
			)
			assert.deepStrictEqual(aliases, [
				{ fingerprintHash: SCAN_FINGERPRINT, issueId: worked, source: "merge" },
				{ fingerprintHash: BUMPED, issueId: worked, source: "rekey" },
			])
			assert.lengthOf(yield* loadIssuesByFingerprint(BUMPED), 0)
			// Closed by the fold itself, so it cannot resolve on its own later and notify.
			const closed = yield* loadIncidentsForIssue(first)
			assert.deepStrictEqual(
				Arr.map(closed, (incident) => [incident.status, incident.resolvedAt]),
				[["resolved", folded.archivedAt]],
			)
			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select("issueId", "openIncidentId")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			const survivorIncidents = yield* loadIncidentsForIssue(worked)
			assert.deepStrictEqual(
				Arr.map(survivorIncidents, (incident) => incident.status),
				["open"],
			)
			assert.sameDeepMembers(
				[...states],
				[
					{ issueId: first, openIncidentId: null },
					{ issueId: worked, openIncidentId: survivorIncidents[0]?.id ?? null },
				],
			)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect(
		"a hash that opened its own issue in a tick without lineage is folded once lineage is back",
		() => {
			const BUMPED = "3333333333333333333"
			const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
			// A failed lineage read reaches the tick as no lineage at all.
			let lineage: ReadonlyArray<Record<string, unknown>> = []
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				const worked = asIssueId(randomUUID())
				yield* seedIssue(worked, {
					fingerprintHash: SCAN_FINGERPRINT,
					fingerprintVersion: FINGERPRINT_VERSION - 1,
					workflowState: "in_progress",
					occurrenceCount: 10,
				})

				yield* errors.runTick
				const opened = yield* loadIssuesByFingerprint(BUMPED)
				assert.deepStrictEqual(
					Arr.map(opened, (issue) => [issue.workflowState, issue.occurrenceCount]),
					[["triage", 4]],
				)
				const strayId = opened[0]?.id ?? worked
				assert.strictEqual((yield* loadIssueById(worked)).occurrenceCount, 10)

				lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
				yield* TestClock.setTime(TICK_MS + 120_000)
				yield* errors.runTick

				const kept = yield* loadIssueById(worked)
				assert.isDefined(kept)
				// Its own 10, the stray issue's 4 and this tick's 4.
				assert.strictEqual(kept.occurrenceCount, 18)
				assert.strictEqual(kept.workflowState, "in_progress")
				assert.isNull(kept.archivedAt)
				const stray = yield* loadIssueById(strayId)
				assert.isDefined(stray)
				assert.strictEqual(stray.mergedIntoIssueId, worked)
				assert.strictEqual(stray.occurrenceCount, 4)
				assert.isNotNull(stray.archivedAt)
				// The stray issue's primary hash is now the worked issue's alias.
				const aliases = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueFingerprints)
							.select("fingerprintHash", "issueId", "source", "originIssueId")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
				assert.deepStrictEqual(aliases, [
					{ fingerprintHash: BUMPED, issueId: worked, source: "merge", originIssueId: strayId },
				])
				assert.deepStrictEqual(
					Arr.map(yield* loadIncidentsForIssue(strayId), (incident) => incident.status),
					["resolved"],
				)
			}).pipe(
				Effect.provide(
					makeErrorsLayer(
						() => rows,
						undefined,
						undefined,
						undefined,
						undefined,
						() => lineage,
					),
				),
			)
		},
	)

	it.effect("an ignored issue stays ignored when the new hash opened an issue of its own first", () => {
		const BUMPED = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
		let lineage: ReadonlyArray<Record<string, unknown>> = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const ignored = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "wontfix",
				occurrenceCount: 10,
			})

			yield* errors.runTick
			const strayId = (yield* loadIssuesByFingerprint(BUMPED))[0]?.id ?? ignored
			assert.notStrictEqual(strayId, ignored)

			lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick

			// A triage issue outranks an ignored one in a bump's fold, but not when it is the stray.
			const kept = yield* loadIssueById(ignored)
			assert.isDefined(kept)
			assert.strictEqual(kept.workflowState, "wontfix")
			assert.isNull(kept.mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(strayId)).mergedIntoIssueId, ignored)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a tick after a cross-tick fold has settled only counts the new occurrences", () => {
		const BUMPED = "3333333333333333333"
		const OTHER_V3 = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		let lineage: ReadonlyArray<Record<string, unknown>> = [
			{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const first = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(first, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 9,
			})
			yield* seedIssue(worked, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 5,
			})
			const snapshot = Effect.gen(function* () {
				const aliases = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueFingerprints)
							.select()
							.where(($) => [$.orgId.eq(ORG)])
							.orderBy(["fingerprintHash", "asc"]),
					),
				)
				const merges = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueEvents)
							.select("id")
							.where(($) => [$.orgId.eq(ORG), $.type.eq("merge")])
							.orderBy(["id", "asc"]),
					),
				)
				return { aliases, merges, folded: yield* loadIssueById(first) }
			})

			yield* errors.runTick
			lineage = [...lineage, { fingerprintHash: BUMPED, previousFingerprintHash: OTHER_V3 }]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick
			const settled = yield* snapshot
			assert.lengthOf(settled.aliases, 2)
			assert.lengthOf(settled.merges, 2)
			assert.strictEqual((yield* loadIssueById(worked)).occurrenceCount, 18)

			// The same lineage again: nothing left to fold, alias or record.
			yield* TestClock.setTime(TICK_MS + 240_000)
			yield* errors.runTick

			assert.deepStrictEqual(yield* snapshot, settled)
			const kept = yield* loadIssueById(worked)
			assert.isDefined(kept)
			assert.strictEqual(kept.occurrenceCount, 20)
			assert.isNull(kept.archivedAt)
			assert.lengthOf(yield* loadIssuesByFingerprint(BUMPED), 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a re-key onto an issue retention retired brings it back", () => {
		const BUMPED = "3333333333333333333"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
		const lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "todo",
				archivedAt: TICK_MS - 8 * DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.isNull(issue.archivedAt)
			assert.strictEqual(issue.workflowState, "todo")
			assert.strictEqual(issue.occurrenceCount, 4)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a bumped hash follows its old hash into the issue it was merged into", () => {
		const BUMPED = "3333333333333333333"
		const OWNER_FINGERPRINT = "2222222222222222222"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		const lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			const mergedAway = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: OWNER_FINGERPRINT })
			yield* seedIssue(mergedAway, {
				fingerprintHash: SCAN_FINGERPRINT,
				archivedAt: TICK_MS,
				mergedIntoIssueId: owner,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values({
						orgId: ORG,
						fingerprintHash: SCAN_FINGERPRINT,
						issueId: owner,
						source: "merge",
						originIssueId: mergedAway,
						createdAt: TICK_MS,
					}),
				),
			)

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(owner)).occurrenceCount, 2)
			assert.strictEqual((yield* loadIssueById(mergedAway)).occurrenceCount, 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("an issue's own occurrence keeps its fresh title when a merged-in hash comes after it", () => {
		const OWNER_FINGERPRINT = "2222222222222222222"
		// The owner's own row first, the merged-in hash after it: scan order is not guaranteed.
		const rows = [
			scanRow({
				fingerprintHash: OWNER_FINGERPRINT,
				count: 2,
				exceptionMessage: "upstream timed out after 30s",
			}),
			scanRow({ count: 3, serviceName: "billing-worker", exceptionType: "OtherError" }),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: OWNER_FINGERPRINT, exceptionMessage: "stale message" })
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values({
						orgId: ORG,
						fingerprintHash: SCAN_FINGERPRINT,
						issueId: owner,
						source: "merge",
						createdAt: TICK_MS,
					}),
				),
			)

			yield* errors.runTick

			const updated = yield* loadIssueById(owner)
			assert.isDefined(updated)
			assert.strictEqual(updated.occurrenceCount, 5)
			assert.strictEqual(updated.exceptionMessage, "upstream timed out after 30s")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect(
		"an occurrence from a pre-fix build leaves a done issue alone and opens no incident",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)

				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")
				// Record the build the issue was fixed on, then backdate the fix so the
				// rollout grace window is not what keeps the issue closed.
				yield* setResolvedVersions(issue.id, ["1.2.3"])
				yield* backdateResolution(issue.id, TICK_MS - 3 * 60 * 60 * 1000)
				const incidentsBefore = yield* loadIncidentsForIssue(issue.id)
				const openBefore = Arr.filter(incidentsBefore, (i) => i.status === "open").length

				rows[0] = scanRow({ serviceVersions: ["1.2.3"] })
				yield* TestClock.setTime(TICK_MS + 120_000)
				const second = yield* errors.runTick

				// An old client still running the pre-fix build is not new work: the
				// issue stays fixed, and — the part that matters — no fresh incident,
				// notification, or investigation is raised off the back of it.
				const after = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(after)
				assert.strictEqual(after.workflowState, "done")
				assert.strictEqual(after.regressionCount, 0)
				assert.strictEqual(second.incidentsOpened, 0)
				assert.strictEqual(second.issuesTouched, 0)

				const incidentsAfter = yield* loadIncidentsForIssue(issue.id)
				assert.lengthOf(incidentsAfter, incidentsBefore.length)
				assert.strictEqual(Arr.filter(incidentsAfter, (i) => i.status === "open").length, openBefore)

				// The occurrence still happened, so the counters stay truthful.
				assert.isAbove(after.occurrenceCount, issue.occurrenceCount)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
		15_000,
	)

	it.effect("one batched window applies new, ongoing, regressed and snoozed fingerprints", () => {
		const ONGOING = "11111111111111111111"
		const REGRESSED = "2222222222222222222"
		const SNOOZED = "3333333333333333333"
		const FRESH = "4444444444444444444"
		let rows: ReadonlyArray<Record<string, unknown>> = [scanRow({ fingerprintHash: ONGOING, count: 3 })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// Makes the org discoverable; unrelated to the fingerprints under test.
			yield* seedIssue(asIssueId(randomUUID()), {
				fingerprintHash: "fp-anchor",
			})

			// ONGOING gets a real issue + open incident from a first tick.
			yield* errors.runTick
			const ongoing = (yield* loadIssuesByFingerprint(ONGOING))[0]
			assert.isDefined(ongoing)
			const openIncident = (yield* loadIncidentsForIssue(ongoing.id))[0]
			assert.isDefined(openIncident)
			assert.strictEqual(openIncident.status, "open")

			const regressedId = asIssueId(randomUUID())
			yield* seedIssue(regressedId, {
				fingerprintHash: REGRESSED,
				workflowState: "done",
				// Resolved well before this window, so the rollout grace has elapsed.
				resolvedAt: TICK_MS - 3 * 60 * 60 * 1000,
				occurrenceCount: 10,
				firstSeenAt: TICK_MS - 600_000,
				lastSeenAt: TICK_MS - 600_000,
			})
			const snoozedId = asIssueId(randomUUID())
			yield* seedIssue(snoozedId, {
				fingerprintHash: SNOOZED,
				workflowState: "wontfix",
				snoozeUntil: null,
				occurrenceCount: 7,
			})
			const snoozedBefore = (yield* loadIssuesByFingerprint(SNOOZED))[0]

			const secondMs = TICK_MS + 60_000
			const firstSeen = formatWarehouseDateTime(secondMs - 120_000)
			const lastSeen = formatWarehouseDateTime(secondMs - 61_000)
			rows = [
				scanRow({ fingerprintHash: ONGOING, count: 4, firstSeen, lastSeen }),
				scanRow({
					fingerprintHash: REGRESSED,
					count: 2,
					firstSeen,
					lastSeen,
				}),
				scanRow({ fingerprintHash: SNOOZED, count: 9, firstSeen, lastSeen }),
				scanRow({ fingerprintHash: FRESH, count: 6, firstSeen, lastSeen }),
			]
			yield* TestClock.setTime(secondMs)
			const result = yield* errors.runTick

			// The snoozed fingerprint is skipped, the other three are applied.
			assert.strictEqual(result.issuesTouched, 3)

			// Ongoing: counters accumulate, bounds widen, no second incident.
			const ongoingAfter = (yield* loadIssuesByFingerprint(ONGOING))[0]
			assert.isDefined(ongoingAfter)
			assert.strictEqual(ongoingAfter.occurrenceCount, 3 + 4)
			assert.strictEqual(ongoingAfter.firstSeenAt, ongoing.firstSeenAt)
			assert.isAbove(ongoingAfter.lastSeenAt, ongoing.lastSeenAt)
			const ongoingIncidents = yield* loadIncidentsForIssue(ongoing.id)
			assert.lengthOf(ongoingIncidents, 1)
			assert.strictEqual(ongoingIncidents[0]?.occurrenceCount, 3 + 4)
			assert.strictEqual(ongoingIncidents[0]?.status, "open")

			// Regressed: reopened, resolution cleared, both audit events written.
			const regressedAfter = (yield* loadIssuesByFingerprint(REGRESSED))[0]
			assert.isDefined(regressedAfter)
			assert.strictEqual(regressedAfter.workflowState, "regressed")
			assert.isNull(regressedAfter.resolvedAt)
			assert.strictEqual(regressedAfter.occurrenceCount, 12)
			const regressedEvents = yield* loadEventsForIssue(regressedId)
			assert.lengthOf(
				Arr.filter(regressedEvents, (e) => e.type === "regression"),
				1,
			)
			assert.lengthOf(
				Arr.filter(regressedEvents, (e) => e.type === "state_change" && e.fromState === "done"),
				1,
			)
			const regressedIncidents = yield* loadIncidentsForIssue(regressedId)
			assert.lengthOf(regressedIncidents, 1)
			assert.strictEqual(regressedIncidents[0]?.reason, "regression")

			// Snoozed: byte-identical to before the window ran.
			const snoozedAfter = (yield* loadIssuesByFingerprint(SNOOZED))[0]
			assert.deepStrictEqual(snoozedAfter, snoozedBefore)
			assert.lengthOf(yield* loadIncidentsForIssue(snoozedId), 0)

			// Fresh: created with a first_seen incident.
			const freshAfter = (yield* loadIssuesByFingerprint(FRESH))[0]
			assert.isDefined(freshAfter)
			assert.strictEqual(freshAfter.occurrenceCount, 6)
			assert.strictEqual(freshAfter.workflowState, "triage")
			const freshEvents = yield* loadEventsForIssue(freshAfter.id)
			assert.lengthOf(
				Arr.filter(freshEvents, (e) => e.type === "created"),
				1,
			)
			const freshIncidents = yield* loadIncidentsForIssue(freshAfter.id)
			assert.lengthOf(freshIncidents, 1)
			assert.strictEqual(freshIncidents[0]?.reason, "first_seen")

			assert.strictEqual(result.incidentsOpened, 2)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("expired leases are released and in_progress issues fall back to todo", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			// Default lease is 30 minutes; claiming moves triage -> in_progress.
			yield* errors.claimIssue(ORG, actor.id, issueId)

			yield* TestClock.setTime(TICK_MS + 35 * 60_000)
			const result = yield* errors.runTick
			assert.strictEqual(result.leasesExpired, 1)

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.isNull(rows[0]?.leaseHolderActorId)
			assert.isNull(rows[0]?.leaseExpiresAt)
			assert.isNull(rows[0]?.claimedAt)
			assert.strictEqual(rows[0]?.workflowState, "todo")

			const events = yield* loadEventsForIssue(issueId)
			assert.lengthOf(
				Arr.filter(events, (e) => e.type === "lease_expired"),
				1,
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("the retention phase fires once an hour, not on the following minute", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService

			yield* TestClock.setTime(RETENTION_TICK_MS)
			assert.isTrue((yield* errors.runTick).retentionRan)

			// The alerting cron fires every minute while the scan window is two
			// minutes wide. Bucketing the phase on the window put this tick in the
			// same bucket as the one above, so retention ran twice an hour for every
			// org — the archived-issue purge was 35% of all database time.
			yield* TestClock.setTime(RETENTION_TICK_MS + 60_000)
			assert.isFalse((yield* errors.runTick).retentionRan)

			yield* TestClock.setTime(RETENTION_TICK_MS + 120_000)
			assert.isFalse((yield* errors.runTick).retentionRan)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("purging an issue hands the issues merged into it their fingerprints back", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			const longAgo = RETENTION_TICK_MS - 120 * DAY_MS
			const kept = asIssueId(randomUUID())
			const merged = asIssueId(randomUUID())
			// The kept issue is past archived retention; the one merged into it is not yet.
			yield* seedIssue(kept, {
				fingerprintHash: "1111111111111111111",
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: longAgo,
			})
			yield* seedIssue(merged, {
				fingerprintHash: "2222222222222222222",
				archivedAt: RETENTION_TICK_MS - DAY_MS,
				mergedIntoIssueId: kept,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values([
						{
							orgId: ORG,
							fingerprintHash: "2222222222222222222",
							issueId: kept,
							source: "merge",
							originIssueId: merged,
							createdAt: longAgo,
						},
						// A hash the merged issue had owned before it was merged.
						{
							orgId: ORG,
							fingerprintHash: "3333333333333333333",
							issueId: kept,
							source: "rekey",
							originIssueId: merged,
							createdAt: longAgo,
						},
					]),
				),
			)

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(merged)).mergedIntoIssueId, null)
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId", "originIssueId")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(aliases, [
				{ fingerprintHash: "3333333333333333333", issueId: merged, originIssueId: null },
			])
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("the retention phase archives stale done issues and purges long-archived ones", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)

			// Done + resolved 15 days ago (> 14-day resolved retention): archived.
			const archiveCandidate = asIssueId(randomUUID())
			yield* seedIssue(archiveCandidate, {
				workflowState: "done",
				resolvedAt: RETENTION_TICK_MS - 15 * DAY_MS,
			})

			// Archived 91 days ago (> 90-day archived retention): purged together
			// with its incidents, evaluator state, and audit events.
			const purgeCandidate = asIssueId(randomUUID())
			yield* seedIssue(purgeCandidate, {
				workflowState: "done",
				resolvedAt: RETENTION_TICK_MS - 120 * DAY_MS,
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: RETENTION_TICK_MS - 120 * DAY_MS,
			})
			const seededAt = RETENTION_TICK_MS - 120 * DAY_MS
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueEvents).values({
						id: asEventId(randomUUID()),
						orgId: ORG,
						issueId: purgeCandidate,
						actorId: null,
						type: "created",
						payloadJson: {},
						createdAt: seededAt,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIncidents).values({
						id: asIncidentId(randomUUID()),
						orgId: ORG,
						issueId: purgeCandidate,
						status: "resolved",
						reason: "first_seen",
						firstTriggeredAt: seededAt,
						lastTriggeredAt: seededAt,
						resolvedAt: seededAt,
						occurrenceCount: 1,
						createdAt: seededAt,
						updatedAt: seededAt,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueStates).values({
						orgId: ORG,
						issueId: purgeCandidate,
						lastObservedOccurrenceAt: seededAt,
						lastEvaluatedAt: seededAt,
						openIncidentId: null,
						updatedAt: seededAt,
					}),
				),
			)

			const result = yield* errors.runTick
			assert.isTrue(result.retentionRan)
			assert.strictEqual(result.issuesArchived, 1)
			assert.strictEqual(result.issuesDeleted, 1)

			const archivedRows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(archiveCandidate)]),
				),
			)
			assert.lengthOf(archivedRows, 1)
			assert.strictEqual(archivedRows[0]?.archivedAt, RETENTION_TICK_MS)

			const purgedIssues = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(purgeCandidate)]),
				),
			)
			assert.lengthOf(purgedIssues, 0)
			assert.lengthOf(yield* loadIncidentsForIssue(purgeCandidate), 0)
			assert.lengthOf(yield* loadEventsForIssue(purgeCandidate), 0)
			const purgedStates = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(purgeCandidate)]),
				),
			)
			assert.lengthOf(purgedStates, 0)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	// No FK cascades: whatever retention does not delete by issue id stays forever.
	it.effect("purging an issue takes its pull requests, verifications and escalations with it", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			const seededAt = RETENTION_TICK_MS - 120 * DAY_MS

			const purged = asIssueId(randomUUID())
			yield* seedIssue(purged, {
				workflowState: "done",
				resolvedAt: seededAt,
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: seededAt,
			})
			// Still live, so its own link must survive the purge of the other issue.
			const kept = asIssueId(randomUUID())
			yield* seedIssue(kept, { workflowState: "in_review" })

			const linkOf = (issueId: ErrorIssueId, number: number) => ({
				id: asPullRequestId(randomUUID()),
				orgId: ORG,
				issueId,
				provider: "github" as const,
				repoFullName: "MapleTechLabs/maple",
				number,
				url: `https://github.com/MapleTechLabs/maple/pull/${number}`,
				linkSource: "agent" as const,
				createdAt: seededAt,
				updatedAt: seededAt,
			})
			const purgedLink = linkOf(purged, 612)
			yield* database.execute((db) =>
				db.run(PG.insertInto(ErrorIssuePullRequests).values([purgedLink, linkOf(kept, 613)])),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueVerifications).values({
						id: asVerificationId(randomUUID()),
						orgId: ORG,
						issueId: purged,
						pullRequestId: purgedLink.id,
						status: "verified",
						mergedAt: seededAt,
						verifyAfter: seededAt + DAY_MS,
						createdAt: seededAt,
						updatedAt: seededAt,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(IssueEscalations).values({
						id: asEscalationId(randomUUID()),
						orgId: ORG,
						issueId: purged,
						severity: "high",
						source: "ai",
						reason: "severity_set",
						status: "sent",
						dedupeKey: `esc:${ORG}:${purged}:high`,
						createdAt: seededAt,
					}),
				),
			)

			assert.strictEqual((yield* errors.runTick).issuesDeleted, 1)

			const links = yield* database.execute((db) =>
				db.run(PG.from(ErrorIssuePullRequests).select("issueId")),
			)
			assert.deepStrictEqual(
				Arr.map(links, (row) => row.issueId),
				[kept],
			)
			assert.lengthOf(
				yield* database.execute((db) => db.run(PG.from(ErrorIssueVerifications).select("id"))),
				0,
			)
			assert.lengthOf(
				yield* database.execute((db) => db.run(PG.from(IssueEscalations).select("id"))),
				0,
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("the retention phase prunes notification deliveries that settled over 30 days ago", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			// Retention runs per org with issue state, so the org needs an issue.
			yield* seedIssue(asIssueId(randomUUID()), { workflowState: "in_review" })

			const delivery = (key: string, status: "success" | "failed" | "queued", settledAt: number) => ({
				id: randomUUID(),
				orgId: ORG,
				destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
				deliveryKey: key,
				payloadJson: {},
				status,
				attemptCount: 1,
				// Never due, so the outbox drain in the same tick leaves the row alone.
				scheduledAt: RETENTION_TICK_MS + DAY_MS,
				claimedAt: null,
				claimExpiresAt: null,
				claimedBy: null,
				attemptedAt: settledAt,
				errorMessage: null,
				createdAt: settledAt,
				updatedAt: settledAt,
			})
			const old = RETENTION_TICK_MS - 31 * DAY_MS
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values([
						delivery("old-success", "success", old),
						delivery("old-failed", "failed", old),
						// Not terminal: still owed a delivery, however old.
						delivery("old-queued", "queued", old),
						delivery("recent-success", "success", RETENTION_TICK_MS - 29 * DAY_MS),
					]),
				),
			)

			assert.isTrue((yield* errors.runTick).retentionRan)

			const remaining = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select("deliveryKey")),
			)
			expect(new Set(Arr.map(remaining, (row) => row.deliveryKey))).toEqual(
				new Set(["old-queued", "recent-success"]),
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("one retention run prunes a bounded batch of deliveries and leaves the rest for the next", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()), { workflowState: "in_review" })

			const old = RETENTION_TICK_MS - 31 * DAY_MS
			const backlog = NOTIFICATION_DELIVERY_PRUNE_BATCH + 5
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values(
						Arr.makeBy(backlog, (index) => ({
							id: randomUUID(),
							orgId: ORG,
							destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
							deliveryKey: `backlog-${index}`,
							payloadJson: {},
							status: "success" as const,
							attemptCount: 1,
							scheduledAt: RETENTION_TICK_MS + DAY_MS,
							claimedAt: null,
							claimExpiresAt: null,
							claimedBy: null,
							attemptedAt: old,
							errorMessage: null,
							createdAt: old,
							updatedAt: old,
						})),
					),
				),
			)

			assert.isTrue((yield* errors.runTick).retentionRan)

			const remaining = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select("id")),
			)
			expect(remaining).toHaveLength(5)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an archived fixed issue that old clients still hit is kept, not re-minted as new", () => {
		let rows: Array<Record<string, unknown>> = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			// Fixed long ago and archived past the purge age, but a pre-fix build in the
			// wild still reports it: deleting it forgets the fix and the next old-client
			// occurrence would open a brand-new triage issue for a bug already fixed.
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				workflowState: "done",
				resolvedAt: RETENTION_TICK_MS - 120 * DAY_MS,
				resolvedVersionsJson: ["1.4.0"],
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: RETENTION_TICK_MS - DAY_MS,
				occurrenceCount: 40,
			})

			const retention = yield* errors.runTick
			assert.isTrue(retention.retentionRan)
			assert.strictEqual(retention.issuesDeleted, 0)

			rows = [scanRow({ serviceVersions: ["1.4.0"] })]
			yield* TestClock.setTime(TICK_MS)
			yield* errors.runTick

			const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
			assert.lengthOf(issues, 1)
			assert.strictEqual(issues[0]?.id, issueId)
			assert.strictEqual(issues[0]?.workflowState, "done")
			assert.strictEqual(issues[0]?.occurrenceCount, 43)
			const candidates = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select()
						.where(($) => [$.fingerprintHash.eq(SCAN_FINGERPRINT)]),
				),
			)
			assert.lengthOf(candidates, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("the retention phase forgets a candidate quiet for a week and keeps a recent one", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			const candidate = (fingerprintHash: string, lastSeenAt: number) => ({
				orgId: ORG,
				fingerprintHash,
				serviceName: "checkout-api",
				exceptionType: "TimeoutError",
				exceptionMessage: "upstream timed out",
				errorLabel: "TimeoutError",
				topFrame: "",
				serviceVersionsJson: [],
				occurrenceCount: 2,
				firstSeenAt: lastSeenAt,
				lastSeenAt,
				updatedAt: lastSeenAt,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorFingerprintCandidates).values([
						candidate(
							"11111111111111111111",
							RETENTION_TICK_MS - CANDIDATE_RETENTION_MS - 60_000,
						),
						candidate("2222222222222222222", RETENTION_TICK_MS - CANDIDATE_RETENTION_MS + 60_000),
					]),
				),
			)

			assert.isTrue((yield* errors.runTick).retentionRan)

			const left = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select("fingerprintHash")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(left, (row) => row.fingerprintHash),
				["2222222222222222222"],
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("a duplicated scan row keeps every build it carried for the regression check", () => {
		// Duplicates are merged before the batched write; the merge must union the
		// build sets, or a new build in one copy is hidden behind an old one.
		const rows = [
			scanRow({ count: 1, serviceVersions: ["2.0.0"] }),
			scanRow({ count: 1, serviceVersions: ["1.4.0"] }),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				workflowState: "done",
				resolvedAt: TICK_MS - 20 * DAY_MS,
				resolvedVersionsJson: ["1.4.0"],
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.workflowState, "regressed")
			assert.sameMembers([...issue.seenVersionsJson], ["2.0.0", "1.4.0"])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("the retention phase retires a quiet issue left on an older fingerprint version", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(RETENTION_TICK_MS)
			const quiet = asIssueId(randomUUID())
			const live = asIssueId(randomUUID())
			const current = asIssueId(randomUUID())
			yield* seedIssue(quiet, {
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				lastSeenAt: RETENTION_TICK_MS - 8 * DAY_MS,
			})
			// Seen within the grace window: the tick re-keys it onto its new hash.
			yield* seedIssue(live, {
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				lastSeenAt: RETENTION_TICK_MS - DAY_MS,
			})
			yield* seedIssue(current, { fingerprintVersion: FINGERPRINT_VERSION })

			const result = yield* errors.runTick

			assert.strictEqual(result.issuesArchived, 1)
			assert.strictEqual((yield* loadIssueById(quiet)).archivedAt, RETENTION_TICK_MS)
			assert.isNull((yield* loadIssueById(live)).archivedAt)
			assert.isNull((yield* loadIssueById(current)).archivedAt)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an archived open issue that occurs again comes back with its state intact", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// Archived by a fingerprint bump while its old hash was still live: a
			// self-hosted warehouse that has not applied the new view, or a deploy gap.
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				priority: 1,
				archivedAt: TICK_MS - DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.isNull(issue.archivedAt)
			assert.strictEqual(issue.workflowState, "in_progress")
			assert.strictEqual(issue.priority, 1)
			// Restamped, so the version sweep does not archive it again.
			assert.strictEqual(issue.fingerprintVersion, FINGERPRINT_VERSION)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an occurrence never brings a merged-away issue back", () => {
		// The hash is still the merged issue's primary with no alias yet: a tick that read
		// the aliases before a merge committed. It must not reappear in the list.
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			const mergedAway = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: "2222222222222222222" })
			yield* seedIssue(mergedAway, {
				fingerprintHash: SCAN_FINGERPRINT,
				archivedAt: TICK_MS - 1_000,
				mergedIntoIssueId: owner,
			})

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(mergedAway)).archivedAt, TICK_MS - 1_000)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a regression on an archived resolved issue reopens it where it can be seen", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION,
				workflowState: "done",
				resolvedAt: TICK_MS - 20 * DAY_MS,
				archivedAt: TICK_MS - 6 * DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.workflowState, "regressed")
			assert.isNull(issue.archivedAt)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an archived resolved issue stays archived for an occurrence from a pre-fix build", () => {
		const rows = [scanRow({ serviceVersions: ["1.4.0"] })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION,
				workflowState: "done",
				resolvedAt: TICK_MS - 20 * DAY_MS,
				resolvedVersionsJson: ["1.4.0"],
				archivedAt: TICK_MS - 6 * DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.workflowState, "done")
			assert.strictEqual(issue.archivedAt, TICK_MS - 6 * DAY_MS)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})
})
