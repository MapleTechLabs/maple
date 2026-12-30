import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Order } from "effect"
import { TestClock } from "effect/testing"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorFingerprintCandidates,
	ErrorIssueFingerprints,
	ErrorNotificationPolicies,
} from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import type {
	NotificationDispatcher,
	NotificationRequest,
} from "@maple/backend-notifications/NotificationDispatcher"
import { cleanupTestDbs } from "@maple/backend-testing/test-pglite"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { ErrorsService } from "./ErrorsService"
import {
	asDestinationId,
	asIssueId,
	asOrgId,
	backdateResolution,
	createdDbs,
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
} from "./errors-service-test-support"

const DEST_QA = asDestinationId("11111111-1111-4111-8111-111111111111")
const DEST_ALERTS = asDestinationId("22222222-2222-4222-8222-222222222222")
const DEST_FALLBACK = asDestinationId("33333333-3333-4333-8333-333333333333")

afterEach(async () => {
	tickEnvironments.rows = []
	tickEnvironments.onQuery = undefined
	await cleanupTestDbs(createdDbs)
})

const makeRecordingDispatcher = (disabled: ReadonlySet<string> = new Set()) => {
	const sent: Array<{
		readonly destinationIds: ReadonlyArray<string>
		readonly request: NotificationRequest
	}> = []
	const dispatcher: (typeof NotificationDispatcher)["Service"] = {
		dispatch: (_orgId, destinationIds, request) =>
			Effect.sync(() => {
				sent.push({ destinationIds, request })
				const isOff = (destinationId: string) => disabled.has(destinationId)
				return {
					delivered: Arr.filter(destinationIds, (id) => !isOff(id)).length,
					failed: 0,
					destinations: Arr.map(destinationIds, (destinationId) => ({
						destinationId,
						destinationName: destinationId,
						status: isOff(destinationId) ? ("disabled" as const) : ("delivered" as const),
						error: isOff(destinationId) ? "destination_disabled" : null,
					})),
				}
			}),
	}
	return { sent, dispatcher }
}

const seedResolvedIssue = (
	fingerprintHash = SCAN_FINGERPRINT,
	resolvedVersions: ReadonlyArray<string> = ["v1"],
) =>
	Effect.gen(function* () {
		const issueId = asIssueId(randomUUID())
		yield* seedIssue(issueId, {
			fingerprintHash,
			workflowState: "done",
			serviceName: "checkout-api",
			exceptionType: "TypeError",
		})
		yield* backdateResolution(issueId, TICK_MS - 2 * 60 * 60 * 1000)
		yield* setResolvedVersions(issueId, resolvedVersions)
		return issueId
	})

describe("Error tick and Maple's own previews", () => {
	const fpPreview = "20000000000000000001"
	const fpBoth = "20000000000000000002"
	const fpUnknown = "20000000000000000003"
	const fpFixed = "20000000000000000004"
	const all = [fpPreview, fpBoth, fpUnknown, fpFixed]
	const rows = Arr.map(all, (fingerprintHash) => scanRow({ fingerprintHash, serviceVersions: ["v2"] }))
	const seen = (fingerprintHash: string, deploymentEnv: string) => ({
		fingerprintHash,
		deploymentEnv,
		serviceVersions: ["v2"],
		count: 3,
	})

	const statesAfterTick = Effect.gen(function* () {
		tickEnvironments.rows = [
			seen(fpPreview, "pr-3646"),
			seen(fpPreview, "pr-3712"),
			seen(fpBoth, "pr-3646"),
			seen(fpBoth, "production"),
			seen(fpFixed, "pr-3646"),
		]
		const errors = yield* ErrorsService
		yield* TestClock.setTime(TICK_MS)
		yield* seedResolvedIssue(fpFixed)
		yield* errors.runTick
		return yield* Effect.forEach(all, (hash) =>
			Effect.map(loadIssuesByFingerprint(hash), (issues) => issues[0]?.workflowState ?? "none"),
		)
	})

	it.effect("opens no issue for an error only previews saw, and keeps existing issues up to date", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* statesAfterTick, ["none", "triage", "triage", "regressed"])
			// Its build is recorded, so the same preview is not read as a failed fix later.
			const [existing] = yield* loadIssuesByFingerprint(fpFixed)
			assert.include(existing?.seenVersionsJson ?? [], "v2")
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					ORG,
				),
			),
		),
	)

	it.effect("keeps the occurrences an error had before a window only previews saw", () =>
		Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorFingerprintCandidates).values({
						orgId: ORG,
						fingerprintHash: fpPreview,
						serviceName: "checkout-api",
						exceptionType: "TypeError",
						exceptionMessage: "boom",
						errorLabel: "TypeError: boom",
						topFrame: "",
						serviceVersionsJson: ["v1"],
						occurrenceCount: 2,
						firstSeenAt: 0,
						lastSeenAt: 0,
						updatedAt: 0,
					}),
				),
			)
			assert.strictEqual((yield* statesAfterTick)[0], "none")
			const [candidate] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select()
						.where(($) => [$.orgId.eq(ORG), $.fingerprintHash.eq(fpPreview)]),
				),
			)
			assert.strictEqual(candidate?.occurrenceCount, 5)
			assert.sameMembers([...(candidate?.serviceVersionsJson ?? [])], ["v1", "v2"])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					ORG,
				),
			),
		),
	)

	it.effect("keeps opening them for an org that is not the internal one", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* statesAfterTick, ["triage", "triage", "triage", "regressed"])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					asOrgId("org_internal"),
				),
			),
		),
	)

	it.effect("keeps opening them when no internal org is set", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* statesAfterTick, ["triage", "triage", "triage", "regressed"])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows))),
	)
})

describe("Error tick environment routing", () => {
	it.effect("routes QA, UAT, PROD regressions to matching destinations with [ENV] titles", () => {
		const { sent, dispatcher } = makeRecordingDispatcher()
		const fpQa = "10000000000000000001"
		const fpUat = "10000000000000000002"
		const fpProd = "10000000000000000003"
		const fpUnmatched = "10000000000000000004"
		const fpMissing = "10000000000000000005"

		const rows = [
			scanRow({
				fingerprintHash: fpQa,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 2,
			}),
			scanRow({
				fingerprintHash: fpUat,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 1,
			}),
			scanRow({
				fingerprintHash: fpProd,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 4,
			}),
			scanRow({
				fingerprintHash: fpUnmatched,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 1,
			}),
			scanRow({
				fingerprintHash: fpMissing,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 1,
			}),
		]

		tickEnvironments.rows = [
			{ fingerprintHash: fpQa, deploymentEnv: "qa", serviceVersions: ["v2"], count: 2 },
			{ fingerprintHash: fpUat, deploymentEnv: "uat", serviceVersions: ["v2"], count: 1 },
			{ fingerprintHash: fpProd, deploymentEnv: "prod", serviceVersions: ["v2"], count: 4 },
			{ fingerprintHash: fpUnmatched, deploymentEnv: "staging", serviceVersions: ["v2"], count: 1 },
			{ fingerprintHash: fpMissing, deploymentEnv: "", serviceVersions: ["v2"], count: 1 },
		]

		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)

			for (const fp of [fpQa, fpUat, fpProd, fpUnmatched, fpMissing]) {
				yield* seedResolvedIssue(fp)
			}

			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						notifyOnFirstSeen: false,
						notifyOnRegression: true,
						destinationIdsJson: [DEST_FALLBACK],
						environmentRoutesJson: [
							{ environments: ["qa"], destinationIds: [DEST_QA] },
							{ environments: ["uat", "prod"], destinationIds: [DEST_ALERTS] },
						],
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			yield* errors.runTick

			const byTitle = new Map(Arr.map(sent, (entry) => [entry.request.ruleName, entry] as const))
			assert.lengthOf(sent, 5)
			expect(byTitle.get("[QA] TypeError in checkout-api")?.destinationIds).toEqual([DEST_QA])
			expect(byTitle.get("[UAT] TypeError in checkout-api")?.destinationIds).toEqual([DEST_ALERTS])
			expect(byTitle.get("[PROD] TypeError in checkout-api")?.destinationIds).toEqual([DEST_ALERTS])
			expect(byTitle.get("[STAGING] TypeError in checkout-api")?.destinationIds).toEqual([
				DEST_FALLBACK,
			])
			expect(byTitle.get("TypeError in checkout-api")?.destinationIds).toEqual([DEST_FALLBACK])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
	})

	it.effect(
		"splits multi-environment triggering ticks with collision-free delivery keys and filters pre-fix builds on regression",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			const rows = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v1", "v2"],
					count: 9,
				}),
			]
			// qa only saw old pre-fix v1; uat and prod both saw new post-fix v2.
			tickEnvironments.rows = [
				{ fingerprintHash: SCAN_FINGERPRINT, deploymentEnv: "qa", serviceVersions: ["v1"], count: 5 },
				{
					fingerprintHash: SCAN_FINGERPRINT,
					deploymentEnv: "uat",
					serviceVersions: ["v2"],
					count: 1,
				},
				{
					fingerprintHash: SCAN_FINGERPRINT,
					deploymentEnv: "prod",
					serviceVersions: ["v2"],
					count: 3,
				},
			]

			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedResolvedIssue(SCAN_FINGERPRINT, ["v1"])

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							notifyOnFirstSeen: false,
							notifyOnRegression: true,
							destinationIdsJson: [DEST_FALLBACK],
							environmentRoutesJson: [
								{ environments: ["qa"], destinationIds: [DEST_QA] },
								{ environments: ["uat", "prod"], destinationIds: [DEST_ALERTS] },
							],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				yield* errors.runTick

				// qa was pre-fix v1 only, so only uat and prod notify #alerts with distinct delivery keys.
				assert.lengthOf(sent, 2)
				const titles = Arr.sort(
					Arr.map(sent, (entry) => entry.request.ruleName),
					Order.String,
				)
				expect(titles).toEqual([
					"[PROD] TypeError in checkout-api",
					"[UAT] TypeError in checkout-api",
				])
				for (const entry of sent) {
					expect(entry.destinationIds).toEqual([DEST_ALERTS])
				}
				const deliveryKeys = new Set(Arr.map(sent, (entry) => entry.request.deliveryKey))
				expect(deliveryKeys.size).toBe(2)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect("keeps exact destination behavior when no environmentRoutes are configured", () => {
		const { sent, dispatcher } = makeRecordingDispatcher()
		const rows = [
			scanRow({
				fingerprintHash: SCAN_FINGERPRINT,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 2,
			}),
		]
		tickEnvironments.rows = [
			{ fingerprintHash: SCAN_FINGERPRINT, deploymentEnv: "prod", serviceVersions: ["v2"], count: 2 },
		]

		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedResolvedIssue(SCAN_FINGERPRINT)

			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						notifyOnFirstSeen: false,
						notifyOnRegression: true,
						destinationIdsJson: [DEST_QA, DEST_ALERTS],
						environmentRoutesJson: [],
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			yield* errors.runTick

			assert.lengthOf(sent, 2)
			expect(
				Arr.sort(
					Arr.map(sent, (e) => e.destinationIds[0] ?? ""),
					Order.String,
				),
			).toEqual(Arr.sort([DEST_QA, DEST_ALERTS], Order.String))
			for (const entry of sent) {
				expect(entry.request.ruleName).toBe("[PROD] TypeError in checkout-api")
			}
		}).pipe(Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, dispatcher)))
	})

	it.effect(
		"routes auto-resolve notifications to the triggering environment and skips env queries while incident is open",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let envQueries = 0
			tickEnvironments.onQuery = () => {
				envQueries += 1
			}
			let currentRows: Array<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 2,
				}),
			]
			tickEnvironments.rows = [
				{ fingerprintHash: SCAN_FINGERPRINT, deploymentEnv: "qa", serviceVersions: ["v2"], count: 2 },
			]

			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedResolvedIssue(SCAN_FINGERPRINT)

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							notifyOnFirstSeen: false,
							notifyOnRegression: true,
							notifyOnResolve: true,
							destinationIdsJson: [DEST_FALLBACK],
							environmentRoutesJson: [{ environments: ["qa"], destinationIds: [DEST_QA] }],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// Tick 1: opens incident in qa and notifies DEST_QA.
				yield* errors.runTick
				assert.strictEqual(envQueries, 1)
				assert.lengthOf(sent, 1)
				expect(sent[0]?.destinationIds).toEqual([DEST_QA])
				expect(sent[0]?.request.eventType).toBe("trigger")
				expect(sent[0]?.request.ruleName).toBe("[QA] TypeError in checkout-api")

				// Tick 2: same fingerprint keeps firing while incident is already open -> zero env queries!
				yield* TestClock.setTime(TICK_MS + 60_000)
				currentRows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						exceptionType: "TypeError",
						serviceName: "checkout-api",
						serviceVersions: ["v2"],
						count: 1,
						firstSeen: formatWarehouseDateTime(TICK_MS),
						lastSeen: formatWarehouseDateTime(TICK_MS + 10_000),
					}),
				]
				yield* errors.runTick
				assert.strictEqual(envQueries, 1)

				// Silence past auto-resolve window -> resolve notification goes to DEST_QA with [QA] title!
				currentRows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const resolveNotif = Option.getOrUndefined(
					Arr.findFirst(sent, (e) => e.request.eventType === "resolve"),
				)
				assert.isDefined(resolveNotif)
				expect(resolveNotif?.destinationIds).toEqual([DEST_QA])
				expect(resolveNotif?.request.ruleName).toBe("[QA] TypeError in checkout-api")
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)

	it.effect(
		"sends the auto-resolve to the destination that was paged, not where the policy routes now",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let currentRows: Array<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 2,
				}),
			]
			tickEnvironments.rows = [
				{ fingerprintHash: SCAN_FINGERPRINT, deploymentEnv: "qa", serviceVersions: ["v2"], count: 2 },
			]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedResolvedIssue(SCAN_FINGERPRINT)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							notifyOnFirstSeen: false,
							notifyOnRegression: true,
							notifyOnResolve: true,
							destinationIdsJson: [DEST_FALLBACK],
							environmentRoutesJson: [{ environments: ["qa"], destinationIds: [DEST_QA] }],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)
				yield* errors.runTick
				expect(Arr.map(sent, (entry) => entry.destinationIds)).toEqual([[DEST_QA]])

				yield* database.execute((db) =>
					db.run(
						PG.update(ErrorNotificationPolicies)
							.set({
								environmentRoutesJson: [
									{ environments: ["qa"], destinationIds: [DEST_ALERTS] },
								],
							})
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
				currentRows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const resolves = Arr.filter(sent, (entry) => entry.request.eventType === "resolve")
				expect(Arr.map(resolves, (entry) => entry.destinationIds)).toEqual([[DEST_QA]])
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)

	it.effect("sends no all-clear to a destination that was off when the page was due", () => {
		const disabled = new Set<string>([DEST_FALLBACK])
		const { sent, dispatcher } = makeRecordingDispatcher(disabled)
		let currentRows: Array<Record<string, unknown>> = [
			scanRow({
				fingerprintHash: SCAN_FINGERPRINT,
				exceptionType: "TypeError",
				serviceName: "checkout-api",
				serviceVersions: ["v2"],
				count: 2,
			}),
		]
		tickEnvironments.rows = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedResolvedIssue(SCAN_FINGERPRINT)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						notifyOnFirstSeen: false,
						notifyOnRegression: true,
						notifyOnResolve: true,
						destinationIdsJson: [DEST_FALLBACK, DEST_ALERTS],
						environmentRoutesJson: [],
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)
			yield* errors.runTick
			disabled.clear()
			currentRows = []
			yield* TestClock.setTime(TICK_MS + 35 * 60_000)
			yield* runTicksUntilCaughtUp()

			const resolves = Arr.filter(sent, (entry) => entry.request.eventType === "resolve")
			expect(Arr.map(resolves, (entry) => entry.destinationIds)).toEqual([[DEST_ALERTS]])
		}).pipe(
			Effect.provide(makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher)),
		)
	})

	it.effect(
		"records triggering environments even when notifications are disabled at open time so later resolve alerts route by env",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let currentRows: Array<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 2,
				}),
			]
			tickEnvironments.rows = [
				{ fingerprintHash: SCAN_FINGERPRINT, deploymentEnv: "qa", serviceVersions: ["v2"], count: 2 },
			]

			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				yield* seedResolvedIssue(SCAN_FINGERPRINT)

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: false,
							minOccurrenceCount: 1,
							notifyOnFirstSeen: false,
							notifyOnRegression: false,
							notifyOnResolve: true,
							destinationIdsJson: [DEST_FALLBACK],
							environmentRoutesJson: [{ environments: ["qa"], destinationIds: [DEST_QA] }],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// Opens incident while notifications are disabled; still records deploymentEnvsJson.
				yield* errors.runTick
				assert.lengthOf(sent, 0)

				// Enable policy before the incident auto-resolves.
				yield* database.execute((db) =>
					db.run(
						PG.update(ErrorNotificationPolicies)
							.set({ enabled: true, updatedAt: TICK_MS + 1000 })
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)

				currentRows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				assert.lengthOf(sent, 1)
				expect(sent[0]?.request.eventType).toBe("resolve")
				expect(sent[0]?.destinationIds).toEqual([DEST_QA])
				expect(sent[0]?.request.ruleName).toBe("[QA] TypeError in checkout-api")
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)

	it.effect(
		"suppresses QA/preview environments and excluded services across open and auto-resolve notifications",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			const fpQa = "20000000000000000001"
			const fpPreview = "20000000000000000002"
			const fpProd = "20000000000000000003"
			const fpNoisyService = "20000000000000000004"

			let currentRows: Array<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: fpQa,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 3,
				}),
				scanRow({
					fingerprintHash: fpPreview,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 2,
				}),
				scanRow({
					fingerprintHash: fpProd,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 4,
				}),
				scanRow({
					fingerprintHash: fpNoisyService,
					exceptionType: "TimeoutError",
					serviceName: "noisy-cron",
					serviceVersions: ["v2"],
					count: 6,
				}),
			]

			tickEnvironments.rows = [
				{ fingerprintHash: fpQa, deploymentEnv: "qa", serviceVersions: ["v2"], count: 3 },
				{
					fingerprintHash: fpPreview,
					deploymentEnv: "preview-pr-88",
					serviceVersions: ["v2"],
					count: 2,
				},
				{ fingerprintHash: fpProd, deploymentEnv: "production", serviceVersions: ["v2"], count: 4 },
				{
					fingerprintHash: fpNoisyService,
					deploymentEnv: "production",
					serviceVersions: ["v2"],
					count: 6,
				},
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
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: true,
							destinationIdsJson: [DEST_ALERTS],
							environmentRoutesJson: [],
							environmentsJson: ["production"],
							excludeEnvironmentsJson: ["qa", "preview-*"],
							serviceNamesJson: [],
							excludeServiceNamesJson: ["noisy-*"],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// Open tick: only checkout-api in production notifies DEST_ALERTS; qa, preview-pr-88, and noisy-cron are silenced.
				yield* errors.runTick
				assert.lengthOf(sent, 1)
				expect(sent[0]?.request.eventType).toBe("trigger")
				expect(sent[0]?.request.ruleName).toBe("[PRODUCTION] TypeError in checkout-api")
				expect(sent[0]?.destinationIds).toEqual([DEST_ALERTS])

				// Auto-resolve tick: only checkout-api in production sends a resolve notification.
				currentRows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const resolves = Arr.filter(sent, (entry) => entry.request.eventType === "resolve")
				assert.lengthOf(resolves, 1)
				expect(resolves[0]?.request.ruleName).toBe("[PRODUCTION] TypeError in checkout-api")
				expect(resolves[0]?.destinationIds).toEqual([DEST_ALERTS])
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)

	it.effect(
		"applies service scoping to the reporting service after a cross-service merge for both open and auto-resolve",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			const fpCheckout = "30000000000000000001"
			const fpNoisyAlias = "30000000000000000002"
			const fpExcludedOwner = "30000000000000000003"
			const fpPaymentsAlias = "30000000000000000004"

			let currentRows: Array<Record<string, unknown>> = [
				// Only the absorbed excluded service (`noisy-worker`) reports on the `checkout-api` issue
				scanRow({
					fingerprintHash: fpNoisyAlias,
					exceptionType: "TypeError",
					serviceName: "noisy-worker",
					serviceVersions: ["v2"],
					count: 3,
				}),
				// Only the absorbed allowed service (`payments`) reports on the excluded `noisy-cron` issue
				scanRow({
					fingerprintHash: fpPaymentsAlias,
					exceptionType: "RangeError",
					serviceName: "payments",
					serviceVersions: ["v2"],
					count: 2,
				}),
			]

			tickEnvironments.rows = [
				{
					fingerprintHash: fpNoisyAlias,
					deploymentEnv: "production",
					serviceVersions: ["v2"],
					count: 3,
				},
				{
					fingerprintHash: fpPaymentsAlias,
					deploymentEnv: "production",
					serviceVersions: ["v2"],
					count: 2,
				},
			]

			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)

				const checkoutIssueId = asIssueId(randomUUID())
				yield* seedIssue(checkoutIssueId, {
					fingerprintHash: fpCheckout,
					workflowState: "done",
					serviceName: "checkout-api",
					exceptionType: "TypeError",
				})
				yield* backdateResolution(checkoutIssueId, TICK_MS - 2 * 60 * 60 * 1000)
				yield* setResolvedVersions(checkoutIssueId, ["v1"])

				const excludedOwnerIssueId = asIssueId(randomUUID())
				yield* seedIssue(excludedOwnerIssueId, {
					fingerprintHash: fpExcludedOwner,
					workflowState: "done",
					serviceName: "noisy-cron",
					exceptionType: "RangeError",
				})
				yield* backdateResolution(excludedOwnerIssueId, TICK_MS - 2 * 60 * 60 * 1000)
				yield* setResolvedVersions(excludedOwnerIssueId, ["v1"])

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueFingerprints).values([
							{
								orgId: ORG,
								fingerprintHash: fpNoisyAlias,
								issueId: checkoutIssueId,
								source: "merge",
								originIssueId: null,
								createdAt: TICK_MS - 60_000,
							},
							{
								orgId: ORG,
								fingerprintHash: fpPaymentsAlias,
								issueId: excludedOwnerIssueId,
								source: "merge",
								originIssueId: null,
								createdAt: TICK_MS - 60_000,
							},
						]),
					),
				)

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationPolicies).values({
							orgId: ORG,
							enabled: true,
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: true,
							destinationIdsJson: [DEST_ALERTS],
							environmentRoutesJson: [],
							environmentsJson: ["production"],
							excludeEnvironmentsJson: [],
							serviceNamesJson: [],
							excludeServiceNamesJson: ["noisy-*"],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// Open tick: noisy-worker alias is suppressed even though its surviving issue is checkout-api;
				// payments alias notifies even though its surviving issue is noisy-cron.
				yield* errors.runTick
				const excludedOwnerIncidents = yield* loadIncidentsForIssue(excludedOwnerIssueId)
				expect(Arr.map(excludedOwnerIncidents, (row) => row.reason)).toEqual(["regression"])
				assert.lengthOf(sent, 1)
				expect(sent[0]?.request.eventType).toBe("trigger")
				expect(sent[0]?.request.ruleName).toBe("[PRODUCTION] RangeError in noisy-cron")
				expect(sent[0]?.destinationIds).toEqual([DEST_ALERTS])

				// Auto-resolve tick: only the payments-triggered incident resolves; noisy-worker stays silent.
				currentRows = []
				yield* TestClock.setTime(TICK_MS + 35 * 60_000)
				yield* runTicksUntilCaughtUp()

				const resolves = Arr.filter(sent, (entry) => entry.request.eventType === "resolve")
				assert.lengthOf(resolves, 1)
				expect(resolves[0]?.request.ruleName).toBe("[PRODUCTION] RangeError in noisy-cron")
				expect(resolves[0]?.destinationIds).toEqual([DEST_ALERTS])
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)

	it.effect(
		"notifies production when an incident opens in QA (out of scope) and reaches production while still open",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let envQueries = 0
			tickEnvironments.onQuery = () => {
				envQueries += 1
			}
			let currentRows: Array<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 2,
				}),
			]
			tickEnvironments.rows = [
				{
					fingerprintHash: SCAN_FINGERPRINT,
					deploymentEnv: "qa",
					serviceVersions: ["v2"],
					count: 2,
				},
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
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: true,
							destinationIdsJson: [DEST_ALERTS],
							environmentRoutesJson: [],
							environmentsJson: ["production"],
							excludeEnvironmentsJson: [],
							serviceNamesJson: [],
							excludeServiceNamesJson: [],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// Tick 1: QA opens the incident, suppressed by scope (stays eligible for later prod occurrence)
				yield* errors.runTick
				assert.strictEqual(envQueries, 1)
				assert.lengthOf(sent, 0)

				// Tick 2: Same error reaches production while the incident is still open -> alerts production!
				yield* TestClock.setTime(TICK_MS + 60_000)
				currentRows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						exceptionType: "TypeError",
						serviceName: "checkout-api",
						serviceVersions: ["v2"],
						count: 3,
						firstSeen: formatWarehouseDateTime(TICK_MS),
						lastSeen: formatWarehouseDateTime(TICK_MS + 10_000),
					}),
				]
				tickEnvironments.rows = [
					{
						fingerprintHash: SCAN_FINGERPRINT,
						deploymentEnv: "production",
						serviceVersions: ["v2"],
						count: 3,
					},
				]
				yield* errors.runTick
				assert.strictEqual(envQueries, 2)
				assert.lengthOf(sent, 1)
				expect(sent[0]?.request.eventType).toBe("trigger")
				expect(sent[0]?.request.ruleName).toBe("[PRODUCTION] TypeError in checkout-api")
				expect(sent[0]?.destinationIds).toEqual([DEST_ALERTS])

				// Tick 3: Further occurrences after production was notified skip env queries and do not duplicate alerts
				yield* TestClock.setTime(TICK_MS + 120_000)
				currentRows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						exceptionType: "TypeError",
						serviceName: "checkout-api",
						serviceVersions: ["v2"],
						count: 1,
						firstSeen: formatWarehouseDateTime(TICK_MS + 60_000),
						lastSeen: formatWarehouseDateTime(TICK_MS + 70_000),
					}),
				]
				yield* errors.runTick
				assert.strictEqual(envQueries, 2)
				assert.lengthOf(sent, 1)

				// Auto-resolve after silence -> resolves production cleanly
				currentRows = []
				yield* TestClock.setTime(TICK_MS + 40 * 60_000)
				yield* runTicksUntilCaughtUp()

				const resolves = Arr.filter(sent, (entry) => entry.request.eventType === "resolve")
				assert.lengthOf(resolves, 1)
				expect(resolves[0]?.request.ruleName).toBe("[PRODUCTION] TypeError in checkout-api")
				expect(resolves[0]?.destinationIds).toEqual([DEST_ALERTS])
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)

	it.effect(
		"keeps a QA-opened incident eligible for production even when QA opened below minOccurrenceCount",
		() => {
			const { sent, dispatcher } = makeRecordingDispatcher()
			let currentRows: Array<Record<string, unknown>> = [
				scanRow({
					fingerprintHash: SCAN_FINGERPRINT,
					exceptionType: "TypeError",
					serviceName: "checkout-api",
					serviceVersions: ["v2"],
					count: 1,
				}),
			]
			tickEnvironments.rows = [
				{
					fingerprintHash: SCAN_FINGERPRINT,
					deploymentEnv: "qa",
					serviceVersions: ["v2"],
					count: 1,
				},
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
							minOccurrenceCount: 3,
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							destinationIdsJson: [DEST_ALERTS],
							environmentRoutesJson: [],
							environmentsJson: ["production"],
							excludeEnvironmentsJson: [],
							serviceNamesJson: [],
							excludeServiceNamesJson: [],
							updatedAt: TICK_MS,
							updatedBy: "test",
						}),
					),
				)

				// Tick 1: QA opens incident with 1 occurrence (< minOccurrenceCount 3) -> stays eligible for prod
				yield* errors.runTick
				assert.lengthOf(sent, 0)

				// Tick 2: Production hits 3 occurrences while incident is still open -> alerts production!
				yield* TestClock.setTime(TICK_MS + 60_000)
				currentRows = [
					scanRow({
						fingerprintHash: SCAN_FINGERPRINT,
						exceptionType: "TypeError",
						serviceName: "checkout-api",
						serviceVersions: ["v2"],
						count: 3,
						firstSeen: formatWarehouseDateTime(TICK_MS),
						lastSeen: formatWarehouseDateTime(TICK_MS + 10_000),
					}),
				]
				tickEnvironments.rows = [
					{
						fingerprintHash: SCAN_FINGERPRINT,
						deploymentEnv: "production",
						serviceVersions: ["v2"],
						count: 3,
					},
				]
				yield* errors.runTick
				assert.lengthOf(sent, 1)
				expect(sent[0]?.request.eventType).toBe("trigger")
				expect(sent[0]?.request.ruleName).toBe("[PRODUCTION] TypeError in checkout-api")
				expect(sent[0]?.destinationIds).toEqual([DEST_ALERTS])
			}).pipe(
				Effect.provide(
					makeErrorsLayer(() => currentRows, undefined, undefined, undefined, dispatcher),
				),
			)
		},
	)
})
