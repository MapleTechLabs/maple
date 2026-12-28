import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Latch, Number as Num, Ref, Array as Arr, String as Str, Option } from "effect"
import { TestClock } from "effect/testing"

import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorFingerprintCandidates,
	ErrorIssueFingerprints,
	ErrorIssuePullRequests,
	ErrorIssueVerifications,
	ErrorNotificationDeliveries,
	ErrorIssues,
	ErrorIssueStates,
	ErrorNotificationPolicies,
	ErrorTickStates,
} from "@maple/db/tables"
import { ErrorIssuePullRequestId, ErrorIssueVerificationId } from "@maple/domain/http"
import { Schema } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorsService } from "./ErrorsService"
import { isErrorTickClaimLost, persistErrorTickWindow } from "./error-tick-persistence"
import { NotificationDispatcher } from "@maple/backend-notifications/NotificationDispatcher"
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
import { cleanupTestDbs } from "@maple/backend-testing/test-pglite"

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

	const MINUTE = 60_000
	const DAY = 24 * 60 * MINUTE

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
						if ((yield* Ref.updateAndGet(arrivals, Num.increment)) === 5) {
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

			// Errors return on the unresolved issue: two overlapping `runTick` calls
			// serialize on the cursor claim so exactly one inserts the `reopened`
			// incident, and it does NOT fire a duplicate `first_seen` notification.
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
				1,
			)

			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)
			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 2)
			const reopenedIncident = Option.getOrUndefined(
				Arr.findFirst(incidents, (incident) => incident.status === "open"),
			)
			assert.strictEqual(reopenedIncident?.reason, "reopened")
			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(issue.id)]),
				),
			)
			assert.strictEqual(states[0]?.openIncidentId, reopenedIncident?.id)

			// Mark done and backdate past regression grace: two overlapping `runTick`
			// calls serialize on the cursor claim so exactly one inserts the `regression`
			// incident and dispatches its open notification once.
			const actorService = yield* ErrorActorsService
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")
			yield* backdateResolution(issue.id, reopenMs - 3 * 60 * 60 * 1000)

			const regressMs = reopenMs + 2 * 60_000
			rows = [
				scanRow({
					firstSeen: formatWarehouseDateTime(regressMs - 120_000),
					lastSeen: formatWarehouseDateTime(regressMs - 60_000 - 1_000),
				}),
			]
			yield* TestClock.setTime(regressMs)
			const regressResults = yield* Effect.all([errors.runTick, errors.runTick], {
				concurrency: 2,
			})
			assert.strictEqual(
				Arr.reduce(regressResults, 0, (s, r) => s + r.incidentsOpened),
				1,
			)
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":open")(key)),
				2,
			)
			const allIncidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(allIncidents, 3)
			const regressionIncident = Option.getOrUndefined(
				Arr.findFirst(allIncidents, (incident) => incident.status === "open"),
			)
			assert.strictEqual(regressionIncident?.reason, "regression")
		}).pipe(
			Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, countingDispatcher)),
		)
	})

	const PAGED = "7d31c9e1-0000-4000-8000-000000000001"
	const MOVED_TO = "7d31c9e1-0000-4000-8000-000000000002"
	for (const { name, notifyOnResolve, minOccurrenceCount, resolves, firstSeen, moved, failing } of [
		{
			name: "resolves the announced incident",
			notifyOnResolve: true,
			minOccurrenceCount: 1,
			resolves: 1,
		},
		{
			name: "stays quiet with auto-resolve off",
			notifyOnResolve: false,
			minOccurrenceCount: 1,
			resolves: 0,
		},
		{
			name: "stays quiet when nobody was told",
			notifyOnResolve: true,
			minOccurrenceCount: 1000,
			resolves: 0,
		},
		{
			name: "stays quiet when new issues are not announced",
			notifyOnResolve: true,
			minOccurrenceCount: 1,
			resolves: 0,
			firstSeen: false,
		},
		{
			name: "resolves where the page went after the policy moved",
			notifyOnResolve: true,
			minOccurrenceCount: 1,
			resolves: 1,
			moved: true,
		},
		{
			name: "cancels a page still being retried",
			notifyOnResolve: true,
			minOccurrenceCount: 1,
			resolves: 1,
			failing: true,
		},
	])
		it.effect(`marking an issue done ${name}`, () => {
			let rows: ReadonlyArray<Record<string, unknown>> = [scanRow()]
			const dispatched: Array<{
				readonly eventType: string
				readonly dedupeKey: string
				readonly destinationIds: ReadonlyArray<string>
			}> = []
			const dispatcher: (typeof NotificationDispatcher)["Service"] = {
				dispatch: (_orgId, destinationIds, { eventType, dedupeKey }) =>
					Effect.sync(() => {
						dispatched.push({ eventType, dedupeKey, destinationIds })
						return failing === true && eventType === "trigger"
							? { delivered: 0, failed: 1, destinations: [] }
							: { delivered: 1, failed: 0, destinations: [] }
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
							destinationIdsJson: [PAGED],
							notifyOnFirstSeen: firstSeen ?? true,
							notifyOnResolve,
							minOccurrenceCount,
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)

				if (moved === true)
					yield* database.execute((db) =>
						db.run(
							PG.update(ErrorNotificationPolicies)
								.set({ destinationIdsJson: [MOVED_TO] })
								.where(($) => [$.orgId.eq(ORG)]),
						),
					)
				const actor = yield* (yield* ErrorActorsService).ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")
				rows = []
				yield* TestClock.setTime(TICK_MS + 60_000)
				yield* errors.runTick
				yield* TestClock.setTime(TICK_MS + 40 * 60_000)
				yield* runTicksUntilCaughtUp()

				const resolved = Arr.filter(dispatched, ({ eventType }) => eventType === "resolve")
				assert.lengthOf(resolved, resolves)
				// The key the page was opened under, or the pager keeps it open.
				const opened = Arr.filter(dispatched, ({ eventType }) => eventType === "trigger")
				if (resolves > 0) {
					assert.lengthOf(opened, 1)
					assert.strictEqual(resolved[0]?.dedupeKey, opened[0]?.dedupeKey)
					assert.deepStrictEqual(resolved[0]?.destinationIds, [PAGED])
				}
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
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
							environmentsJson: [],
							excludeEnvironmentsJson: [],
							serviceNamesJson: [],
							excludeServiceNamesJson: [],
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
						holdPreviewErrors: false,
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

	it.effect(
		"refutes a verifying issue immediately when a post-merge occurrence arrives on an aliased fingerprint",
		() => {
			const aliasHash = "9999999999999999999"
			const mergedAt = TICK_MS - 30 * 60_000
			const rows = [
				scanRow({
					fingerprintHash: aliasHash,
					serviceVersions: ["2.0.0"],
					firstSeen: formatWarehouseDateTime(TICK_MS - 60_000),
					lastSeen: formatWarehouseDateTime(TICK_MS - 30_000),
				}),
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, {
					fingerprintHash: SCAN_FINGERPRINT,
					workflowState: "verifying",
					seenVersionsJson: ["1.0.0"],
				})
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueFingerprints).values({
							orgId: ORG,
							fingerprintHash: aliasHash,
							issueId,
							source: "merge",
							originIssueId: null,
							createdAt: mergedAt - 60_000,
						}),
					),
				)
				const prId = Schema.decodeSync(ErrorIssuePullRequestId)(randomUUID())
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssuePullRequests).values({
							id: prId,
							orgId: ORG,
							issueId,
							provider: "github",
							repoFullName: "MapleTechLabs/maple",
							number: 777,
							url: "https://github.com/MapleTechLabs/maple/pull/777",
							state: "merged",
							mergedAt,
							mergeCommitSha: "abc123",
							linkSource: "agent",
							createdAt: mergedAt - 60_000,
							updatedAt: mergedAt,
						}),
					),
				)
				const verificationId = Schema.decodeSync(ErrorIssueVerificationId)(randomUUID())
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueVerifications).values({
							id: verificationId,
							orgId: ORG,
							issueId,
							pullRequestId: prId,
							status: "waiting",
							mergedAt,
							verifyAfter: TICK_MS + 60 * 60_000,
							baselineVersionsJson: ["1.0.0"],
							baselineOccurrenceCount: 10,
							baselineRatePerHour: 2,
							attempt: 0,
							createdAt: mergedAt,
							updatedAt: mergedAt,
						}),
					),
				)

				yield* errors.runTick

				const [verification] = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select("status", "verdict")
							.where(($) => [$.orgId.eq(ORG), $.id.eq(verificationId)]),
					),
				)
				assert.strictEqual(verification?.status, "not_fixed")
				assert.strictEqual(verification?.verdict, "not_fixed")
				assert.strictEqual((yield* loadIssueById(issueId)).workflowState, "in_progress")
			}).pipe(
				Effect.provide(
					makeErrorsLayer(
						() => rows,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						() => ({
							number: 777,
							title: "Fix",
							url: "https://github.com/MapleTechLabs/maple/pull/777",
							authorLogin: "octocat",
							state: "merged",
							headRef: "fix",
							baseRef: "main",
							isDraft: false,
							updatedAtMs: mergedAt,
							mergedAtMs: mergedAt,
							mergeCommitSha: "abc123",
						}),
					),
				),
			)
		},
	)

	it.effect(
		"refutes a verifying issue when a pre-merge alias observation coexists with a post-merge primary observation",
		() => {
			const aliasHash = "9999999999999999998"
			const mergedAt = TICK_MS - 30_000
			// Alias was observed BEFORE the merge (old build); primary was observed AFTER the merge (new build).
			// Merging both into min(firstSeenMs) would hide the post-merge refutation.
			const rows = [
				scanRow({
					fingerprintHash: aliasHash,
					serviceVersions: ["1.0.0"],
					firstSeen: formatWarehouseDateTime(mergedAt - 20_000),
					lastSeen: formatWarehouseDateTime(mergedAt - 10_000),
				}),
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					serviceVersions: ["2.0.0"],
					firstSeen: formatWarehouseDateTime(mergedAt + 10_000),
					lastSeen: formatWarehouseDateTime(mergedAt + 20_000),
				}),
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, {
					fingerprintHash: SCAN_FINGERPRINT,
					workflowState: "verifying",
					seenVersionsJson: ["1.0.0"],
				})
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueFingerprints).values({
							orgId: ORG,
							fingerprintHash: aliasHash,
							issueId,
							source: "merge",
							originIssueId: null,
							createdAt: mergedAt - 60_000,
						}),
					),
				)
				const prId = Schema.decodeSync(ErrorIssuePullRequestId)(randomUUID())
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssuePullRequests).values({
							id: prId,
							orgId: ORG,
							issueId,
							provider: "github",
							repoFullName: "MapleTechLabs/maple",
							number: 778,
							url: "https://github.com/MapleTechLabs/maple/pull/778",
							state: "merged",
							mergedAt,
							mergeCommitSha: "def456",
							linkSource: "agent",
							createdAt: mergedAt - 60_000,
							updatedAt: mergedAt,
						}),
					),
				)
				const verificationId = Schema.decodeSync(ErrorIssueVerificationId)(randomUUID())
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueVerifications).values({
							id: verificationId,
							orgId: ORG,
							issueId,
							pullRequestId: prId,
							status: "waiting",
							mergedAt,
							verifyAfter: TICK_MS + 60 * 60_000,
							baselineVersionsJson: ["1.0.0"],
							baselineOccurrenceCount: 10,
							baselineRatePerHour: 2,
							attempt: 0,
							createdAt: mergedAt,
							updatedAt: mergedAt,
						}),
					),
				)

				yield* errors.runTick

				const [verification] = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueVerifications)
							.select("status", "verdict")
							.where(($) => [$.orgId.eq(ORG), $.id.eq(verificationId)]),
					),
				)
				assert.strictEqual(verification?.status, "not_fixed")
				assert.strictEqual(verification?.verdict, "not_fixed")
				assert.strictEqual((yield* loadIssueById(issueId)).workflowState, "in_progress")
			}).pipe(
				Effect.provide(
					makeErrorsLayer(
						() => rows,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						() => ({
							number: 778,
							title: "Fix",
							url: "https://github.com/MapleTechLabs/maple/pull/778",
							authorLogin: "octocat",
							state: "merged",
							headRef: "fix",
							baseRef: "main",
							isDraft: false,
							updatedAtMs: mergedAt,
							mergedAtMs: mergedAt,
							mergeCommitSha: "def456",
						}),
					),
				),
			)
		},
	)

	it.effect(
		"retention purge deletes eligible archived issues atomically with child tables and keeps restored ones",
		() => {
			const restoredHash = "8888888888888888888"
			// An occurrence for `restoredHash` arrives in the same tick that retention runs:
			// the tick reopens it (clearing `archivedAt` and bumping `lastSeenAt`) before purge.
			const rows = [
				scanRow({
					fingerprintHash: restoredHash,
					serviceVersions: ["2.0.0"],
					firstSeen: formatWarehouseDateTime(RETENTION_TICK_MS - 30_000),
					lastSeen: formatWarehouseDateTime(RETENTION_TICK_MS - 10_000),
				}),
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(RETENTION_TICK_MS)
				const longAgo = RETENTION_TICK_MS - 120 * DAY_MS
				const purgedId = asIssueId(randomUUID())
				const restoredId = asIssueId(randomUUID())

				yield* seedIssue(purgedId, {
					fingerprintHash: "7777777777777777777",
					workflowState: "done",
					resolvedAt: longAgo,
					archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
					lastSeenAt: longAgo,
				})
				yield* seedIssue(restoredId, {
					fingerprintHash: restoredHash,
					workflowState: "done",
					resolvedAt: longAgo,
					resolvedVersionsJson: ["1.0.0"],
					archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
					lastSeenAt: longAgo,
				})
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueStates).values([
							{ orgId: ORG, issueId: purgedId, openIncidentId: null, updatedAt: longAgo },
							{ orgId: ORG, issueId: restoredId, openIncidentId: null, updatedAt: longAgo },
						]),
					),
				)

				const result = yield* errors.runTick
				assert.isTrue(result.retentionRan)
				assert.strictEqual(result.issuesDeleted, 1)

				const remainingIssues = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("id", "archivedAt", "workflowState")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
				assert.lengthOf(remainingIssues, 1)
				assert.strictEqual(remainingIssues[0]?.id, restoredId)
				assert.isNull(remainingIssues[0]?.archivedAt)
				assert.strictEqual(remainingIssues[0]?.workflowState, "regressed")

				const remainingStates = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueStates)
							.select("issueId")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(remainingStates, (s) => s.issueId),
					[restoredId],
				)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
	)
})
