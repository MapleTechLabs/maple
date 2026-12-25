import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Option } from "effect"
import { TestClock } from "effect/testing"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIncidents, ErrorNotificationPolicies } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import type {
	NotificationDispatcher,
	NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import { cleanupTestDbs } from "@maple/backend-testing/test-pglite"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorsService } from "./ErrorsService"
import { incidentReasonFor } from "./error-tick-persistence"
import {
	asDestinationId,
	asIncidentId,
	asIssueId,
	backdateResolution,
	createdDbs,
	DAY_MS,
	loadIncidentsForIssue,
	loadIssuesByFingerprint,
	makeErrorsLayer,
	ORG,
	runTicksUntilCaughtUp,
	SCAN_FINGERPRINT,
	scanRow,
	seedIngestKey,
	seedIssue,
	setResolvedVersions,
	TICK_MS,
	tickEnvironments,
	USER,
} from "./errors-service-test-support"

afterEach(async () => {
	tickEnvironments.rows = []
	tickEnvironments.onQuery = undefined
	await cleanupTestDbs(createdDbs)
})

const DEST = asDestinationId("7d31c9e1-0000-4000-8000-000000000001")

const makeRecordingDispatcher = () => {
	const sent: Array<NotificationRequest> = []
	const dispatcher: (typeof NotificationDispatcher)["Service"] = {
		dispatch: (_orgId, destinationIds, request) =>
			Effect.sync(() => {
				sent.push(request)
				return {
					delivered: destinationIds.length,
					failed: 0,
					destinations: Arr.map(destinationIds, (destinationId) => ({
						destinationId,
						destinationName: destinationId,
						status: "delivered" as const,
						error: null,
					})),
				}
			}),
	}
	return { sent, dispatcher }
}

describe("incidentReasonFor", () => {
	it("distinguishes first_seen, regression, and reopened", () => {
		assert.strictEqual(incidentReasonFor({ isNewIssue: true, wasRegression: false }), "first_seen")
		assert.strictEqual(incidentReasonFor({ isNewIssue: false, wasRegression: true }), "regression")
		assert.strictEqual(incidentReasonFor({ isNewIssue: false, wasRegression: false }), "reopened")
	})
})

describe("error tick incident lifecycle reasons", () => {
	it.effect(
		"opens a reopened incident without first_seen notifications when an old unresolved issue flares up again",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			const weeksAgoMs = TICK_MS - 21 * DAY_MS
			let rows: ReadonlyArray<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					count: 4,
					firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
					lastSeen: formatWarehouseDateTime(TICK_MS - 61_000),
				}),
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)

				// Customer feedback afb_osvHKQdxWkguDWqz6AETqk: an issue first seen weeks earlier
				// remains unresolved (`triage`) with no open incident (previous flare-up resolved).
				const existingId = asIssueId(randomUUID())
				yield* seedIssue(existingId, {
					fingerprintHash: SCAN_FINGERPRINT,
					workflowState: "triage",
					occurrenceCount: 120,
					firstSeenAt: weeksAgoMs,
					lastSeenAt: weeksAgoMs + 60_000,
					createdAt: weeksAgoMs,
					updatedAt: weeksAgoMs,
				})
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							destinationIdsJson: [DEST],
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				const result = yield* errors.runTick
				assert.strictEqual(result.issuesTouched, 1)
				assert.strictEqual(result.incidentsOpened, 1)

				const incidents = yield* loadIncidentsForIssue(existingId)
				assert.lengthOf(incidents, 1)
				assert.strictEqual(incidents[0]?.status, "open")
				assert.strictEqual(incidents[0]?.reason, "reopened")
				// Must NOT fire a brand-new `first_seen` (or `regression`) alert on an old unresolved issue.
				assert.lengthOf(sent, 0)

				// Subsequent flare-up after another 30m+ silence stays `reopened` and silent as well.
				rows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const secondFlareMs = TICK_MS + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						count: 2,
						firstSeen: formatWarehouseDateTime(secondFlareMs - 120_000),
						lastSeen: formatWarehouseDateTime(secondFlareMs - 61_000),
					}),
				]
				yield* TestClock.setTime(secondFlareMs)
				yield* runTicksUntilCaughtUp()

				const allIncidents = yield* loadIncidentsForIssue(existingId)
				assert.lengthOf(allIncidents, 2)
				const open = Option.getOrUndefined(Arr.findFirst(allIncidents, (i) => i.status === "open"))
				assert.strictEqual(open?.reason, "reopened")
				assert.lengthOf(sent, 0)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect("uses reopened across existing non-done workflow states, snooze wake-ups, and re-keys", () => {
		const { sent, dispatcher } = makeRecordingDispatcher()
		const weeksAgoMs = TICK_MS - 14 * DAY_MS
		const states = ["todo", "in_progress", "in_review", "regressed", "cancelled"] as const
		const fpFor = (index: number) => `8000000000000000000${index}`
		const fpWoken = "80000000000000000010"
		const fpOldRekey = "80000000000000000011"
		const fpNewRekey = "80000000000000000012"

		const rows: ReadonlyArray<Record<string, unknown>> = [
			...Arr.map(states, (_, index) => scanRow({ fingerprintHash: fpFor(index), count: 2 })),
			scanRow({ fingerprintHash: fpWoken, count: 2 }),
			scanRow({ fingerprintHash: fpNewRekey, count: 2 }),
		]
		const lineage = [{ fingerprintHash: fpNewRekey, previousFingerprintHash: fpOldRekey }]

		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)

			const seededIds: Array<ReturnType<typeof asIssueId>> = []
			for (const [index, workflowState] of states.entries()) {
				const id = asIssueId(randomUUID())
				seededIds.push(id)
				yield* seedIssue(id, {
					fingerprintHash: fpFor(index),
					workflowState,
					firstSeenAt: weeksAgoMs,
					lastSeenAt: weeksAgoMs,
					createdAt: weeksAgoMs,
					updatedAt: weeksAgoMs,
				})
			}

			const wokenId = asIssueId(randomUUID())
			yield* seedIssue(wokenId, {
				fingerprintHash: fpWoken,
				workflowState: "wontfix",
				snoozeUntil: TICK_MS - 1_000,
				firstSeenAt: weeksAgoMs,
				lastSeenAt: weeksAgoMs,
				createdAt: weeksAgoMs,
				updatedAt: weeksAgoMs,
			})

			const rekeyId = asIssueId(randomUUID())
			yield* seedIssue(rekeyId, {
				fingerprintHash: fpOldRekey,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				firstSeenAt: weeksAgoMs,
				lastSeenAt: weeksAgoMs,
				createdAt: weeksAgoMs,
				updatedAt: weeksAgoMs,
			})

			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						destinationIdsJson: [DEST],
						notifyOnFirstSeen: true,
						notifyOnRegression: true,
						notifyOnResolve: false,
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesReopened, 1)
			assert.strictEqual(result.incidentsOpened, states.length + 2)

			for (const id of [...seededIds, wokenId, rekeyId]) {
				const incidents = yield* loadIncidentsForIssue(id)
				assert.lengthOf(incidents, 1)
				assert.strictEqual(incidents[0]?.reason, "reopened")
			}
			assert.lengthOf(sent, 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					dispatcher,
					() => lineage,
				),
			),
		)
	})

	it.effect(
		"preserves genuine first_seen, reopened, and regression semantics across an issue lifecycle",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let rows: ReadonlyArray<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					serviceVersions: ["1.0.0"],
					count: 3,
					firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
					lastSeen: formatWarehouseDateTime(TICK_MS - 61_000),
				}),
			]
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
							destinationIdsJson: [DEST],
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// 1. Genuine first_seen: brand-new issue opens a first_seen incident and notifies once.
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)
				const afterFirst = yield* loadIncidentsForIssue(issue.id)
				assert.deepStrictEqual(
					Arr.map(afterFirst, (i) => [i.status, i.reason]),
					[["open", "first_seen"]],
				)
				assert.lengthOf(sent, 1)

				// 2. Silence auto-resolves the incident while the issue stays unresolved (`triage`).
				rows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				// 3. Flare-up on the still-unresolved issue opens a `reopened` incident and does NOT re-notify.
				const flareMs = TICK_MS + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["1.0.0"],
						count: 3,
						firstSeen: formatWarehouseDateTime(flareMs - 120_000),
						lastSeen: formatWarehouseDateTime(flareMs - 61_000),
					}),
				]
				yield* TestClock.setTime(flareMs)
				yield* runTicksUntilCaughtUp()

				const afterFlare = yield* loadIncidentsForIssue(issue.id)
				const flareOpen = Option.getOrUndefined(Arr.findFirst(afterFlare, (i) => i.status === "open"))
				assert.lengthOf(afterFlare, 2)
				assert.strictEqual(flareOpen?.reason, "reopened")
				assert.lengthOf(sent, 1)

				// 4. Mark issue `done` (resolving open incident) and backdate past regression grace.
				const actorService = yield* ErrorActorsService
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")
				yield* setResolvedVersions(issue.id, ["1.0.0"])
				yield* backdateResolution(issue.id, flareMs - 3 * 60 * 60 * 1000)

				// 5. New build fires -> genuine `regression` incident + regression notification.
				const regressMs = flareMs + 120_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["2.0.0"],
						count: 2,
						firstSeen: formatWarehouseDateTime(regressMs - 120_000),
						lastSeen: formatWarehouseDateTime(regressMs - 61_000),
					}),
				]
				yield* TestClock.setTime(regressMs)
				yield* runTicksUntilCaughtUp()

				const afterRegress = yield* loadIncidentsForIssue(issue.id)
				const regressOpen = Option.getOrUndefined(
					Arr.findFirst(afterRegress, (i) => i.status === "open"),
				)
				assert.lengthOf(afterRegress, 3)
				assert.strictEqual(regressOpen?.reason, "regression")
				assert.lengthOf(sent, 2)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect(
		"delivers a deferred first_seen notification once on the first loud reopened flare-up after min_occurrence_count suppression",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let rows: ReadonlyArray<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					count: 1,
					firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
					lastSeen: formatWarehouseDateTime(TICK_MS - 61_000),
				}),
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedIngestKey(ORG)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							destinationIdsJson: [DEST],
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							minOccurrenceCount: 5,
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// 1. Brand-new issue opens below min_occurrence_count (1 < 5): no notification yet.
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)
				assert.lengthOf(sent, 0)

				// 2. Silence auto-resolves the unalerted first_seen incident.
				rows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				// 3. First loud flare-up (>= 5) opens a `reopened` incident and alerts ONCE.
				const loudMs = TICK_MS + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						count: 6,
						firstSeen: formatWarehouseDateTime(loudMs - 120_000),
						lastSeen: formatWarehouseDateTime(loudMs - 61_000),
					}),
				]
				yield* TestClock.setTime(loudMs)
				yield* runTicksUntilCaughtUp()

				const afterLoud = yield* loadIncidentsForIssue(issue.id)
				const loudOpen = Option.getOrUndefined(Arr.findFirst(afterLoud, (i) => i.status === "open"))
				assert.strictEqual(loudOpen?.reason, "reopened")
				assert.lengthOf(sent, 1)

				// 4. Subsequent quiet period + loud flare-up stays `reopened` and does NOT re-alert.
				rows = []
				yield* TestClock.setTime(loudMs + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const laterMs = loudMs + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						count: 10,
						firstSeen: formatWarehouseDateTime(laterMs - 120_000),
						lastSeen: formatWarehouseDateTime(laterMs - 61_000),
					}),
				]
				yield* TestClock.setTime(laterMs)
				yield* runTicksUntilCaughtUp()

				assert.lengthOf(sent, 1)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect("sends no resolve for an incident held below min_occurrence_count", () => {
		const { sent, dispatcher } = makeRecordingDispatcher()
		let rows: ReadonlyArray<Record<string, unknown>> = [
			scanRow({
				fingerprintHash: SCAN_FINGERPRINT,
				count: 1,
				firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
				lastSeen: formatWarehouseDateTime(TICK_MS - 61_000),
			}),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						destinationIdsJson: [DEST],
						notifyOnFirstSeen: true,
						notifyOnRegression: true,
						notifyOnResolve: true,
						minOccurrenceCount: 5,
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)
			yield* errors.runTick
			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)

			rows = []
			yield* TestClock.setTime(TICK_MS + 35 * 60_000)
			yield* runTicksUntilCaughtUp()

			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 1)
			assert.strictEqual(incidents[0]?.status, "resolved")
			assert.lengthOf(sent, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
	})

	it.effect(
		"delivers a deferred first_seen notification once when an out-of-scope QA issue auto-resolves and later hits production",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let rows: ReadonlyArray<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					count: 2,
					firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
					lastSeen: formatWarehouseDateTime(TICK_MS - 61_000),
				}),
			]
			tickEnvironments.rows = [
				{ fingerprintHash: SCAN_FINGERPRINT, deploymentEnv: "qa", serviceVersions: [], count: 2 },
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedIngestKey(ORG)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							destinationIdsJson: [DEST],
							environmentsJson: ["production"],
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// 1. Opens in QA (out of scope) -> silent.
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)
				assert.lengthOf(sent, 0)

				// 2. Silence auto-resolves the QA incident.
				rows = []
				tickEnvironments.rows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				// 3. Reaches production for the first time -> opens `reopened` and notifies ONCE.
				const prodMs = TICK_MS + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						count: 2,
						firstSeen: formatWarehouseDateTime(prodMs - 120_000),
						lastSeen: formatWarehouseDateTime(prodMs - 61_000),
					}),
				]
				tickEnvironments.rows = [
					{
						fingerprintHash: SCAN_FINGERPRINT,
						deploymentEnv: "production",
						serviceVersions: [],
						count: 2,
					},
				]
				yield* TestClock.setTime(prodMs)
				yield* runTicksUntilCaughtUp()

				const afterProd = yield* loadIncidentsForIssue(issue.id)
				const prodOpen = Option.getOrUndefined(Arr.findFirst(afterProd, (i) => i.status === "open"))
				assert.strictEqual(prodOpen?.reason, "reopened")
				assert.lengthOf(sent, 1)

				// 4. Another silence + production flare-up stays silent.
				rows = []
				tickEnvironments.rows = []
				yield* TestClock.setTime(prodMs + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const secondProdMs = prodMs + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						count: 3,
						firstSeen: formatWarehouseDateTime(secondProdMs - 120_000),
						lastSeen: formatWarehouseDateTime(secondProdMs - 61_000),
					}),
				]
				tickEnvironments.rows = [
					{
						fingerprintHash: SCAN_FINGERPRINT,
						deploymentEnv: "production",
						serviceVersions: [],
						count: 3,
					},
				]
				yield* TestClock.setTime(secondProdMs)
				yield* runTicksUntilCaughtUp()

				assert.lengthOf(sent, 1)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect(
		"delivers a deferred regression notification once under notifyOnRegression when a quiet regression auto-resolves and later flares up",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let rows: ReadonlyArray<Record<string, unknown>> = []
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedIngestKey(ORG)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							destinationIdsJson: [DEST],
							notifyOnFirstSeen: false,
							notifyOnRegression: true,
							notifyOnResolve: false,
							minOccurrenceCount: 5,
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// 1. Seed a previously alerted issue that was marked done in v1.
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, {
					fingerprintHash: SCAN_FINGERPRINT,
					workflowState: "done",
					serviceName: "checkout-api",
					exceptionType: "TypeError",
				})
				yield* backdateResolution(issueId, TICK_MS - 2 * 60 * 60 * 1000)
				yield* setResolvedVersions(issueId, ["v1"])
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIncidents).values({
							id: asIncidentId(randomUUID()),
							orgId: ORG,
							issueId,
							status: "resolved",
							reason: "first_seen",
							firstTriggeredAt: TICK_MS - 4 * 60 * 60 * 1000,
							lastTriggeredAt: TICK_MS - 4 * 60 * 60 * 1000,
							resolvedAt: TICK_MS - 3 * 60 * 60 * 1000,
							occurrenceCount: 10,
							notificationDispatched: true,
							createdAt: TICK_MS - 4 * 60 * 60 * 1000,
							updatedAt: TICK_MS - 3 * 60 * 60 * 1000,
						}),
					),
				)

				// 2. Regression opens in v2 below min_occurrence_count (1 < 5) -> deferred.
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["v2"],
						count: 1,
						firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
						lastSeen: formatWarehouseDateTime(TICK_MS - 61_000),
					}),
				]
				yield* errors.runTick
				assert.lengthOf(sent, 0)

				// 3. Silence auto-resolves the deferred regression incident.
				rows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				// 4. A loud flare-up on the pre-fix v1 build must NOT fire or consume the deferred
				//    regression alert (both at open time and while open on refresh).
				const preFixReopenMs = TICK_MS + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["v1"],
						count: 6,
						firstSeen: formatWarehouseDateTime(preFixReopenMs - 120_000),
						lastSeen: formatWarehouseDateTime(preFixReopenMs - 61_000),
					}),
				]
				yield* TestClock.setTime(preFixReopenMs)
				yield* runTicksUntilCaughtUp()
				assert.lengthOf(sent, 0)

				const preFixRefreshMs = preFixReopenMs + 5 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["v1"],
						count: 8,
						firstSeen: formatWarehouseDateTime(preFixRefreshMs - 120_000),
						lastSeen: formatWarehouseDateTime(preFixRefreshMs - 61_000),
					}),
				]
				yield* TestClock.setTime(preFixRefreshMs)
				yield* runTicksUntilCaughtUp()
				assert.lengthOf(sent, 0)

				// 5. Once the new v2 build arrives above threshold (6 >= 5) on refresh,
				//    it alerts ONCE under notifyOnRegression.
				const loudRefreshMs = preFixRefreshMs + 5 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["v2"],
						count: 6,
						firstSeen: formatWarehouseDateTime(loudRefreshMs - 120_000),
						lastSeen: formatWarehouseDateTime(loudRefreshMs - 61_000),
					}),
				]
				yield* TestClock.setTime(loudRefreshMs)
				yield* runTicksUntilCaughtUp()

				const afterLoud = yield* loadIncidentsForIssue(issueId)
				const openIncident = Option.getOrUndefined(
					Arr.findFirst(afterLoud, (i) => i.status === "open"),
				)
				assert.strictEqual(openIncident?.reason, "reopened")
				assert.lengthOf(sent, 1)

				// 6. Next silence + loud flare-up does NOT re-alert.
				rows = []
				yield* TestClock.setTime(loudRefreshMs + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const laterMs = loudRefreshMs + 40 * 60_000
				rows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						serviceVersions: ["v2"],
						count: 10,
						firstSeen: formatWarehouseDateTime(laterMs - 120_000),
						lastSeen: formatWarehouseDateTime(laterMs - 61_000),
					}),
				]
				yield* TestClock.setTime(laterMs)
				yield* runTicksUntilCaughtUp()
				assert.lengthOf(sent, 1)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
		},
	)
})
