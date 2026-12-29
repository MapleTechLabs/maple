import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertEscalationRuns, AlertIncidents, AlertMemberNotifications, AlertRules } from "@maple/db/tables"
import {
	AlertEscalationRunId,
	AlertIncidentId,
	AlertIncidentPageStatus,
	AlertRuleId,
	type AlertSignalType,
	EscalationChainId,
	OrgId,
	UserId,
} from "@maple/domain/http"
import { Array as Arr, Cause, Deferred, Effect, Exit, Fiber, Layer, Number as Num, Ref, Schema } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EmailService, type EmailServiceApi } from "@maple/backend-platform/EmailService"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { makeDeliveryLinks, OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { MobilePushService } from "@maple/backend-notifications/push/MobilePushService"
import { MAPLE_PRODUCT_ID } from "@maple/domain/product"
import { AlertMemberNotifier } from "./AlertMemberNotifier"
import { AlertRuntime, type AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import { ChatAlertPoster } from "@maple/backend-notifications/ChatAlertPoster"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_member_notifier_interrupt")
const USER = Schema.decodeSync(UserId)("user_member_oncall")
const RULE_ID = Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000501")
const INCIDENT_ID = Schema.decodeSync(AlertIncidentId)("00000000-0000-4000-8000-000000000502")
const RUN_ID = Schema.decodeSync(AlertEscalationRunId)("00000000-0000-4000-8000-000000000503")
const WARNING_RUN_ID = Schema.decodeSync(AlertEscalationRunId)("00000000-0000-4000-8000-000000000504")
const NOTIF_ID = "00000000-0000-4000-8000-000000000504"
const QUEUED = Schema.decodeSync(AlertIncidentPageStatus)("queued")
const NOW = Date.parse("2026-08-11T12:00:00.000Z")

const runtime: AlertRuntimeApi = {
	now: Effect.succeed(NOW),
	makeUuid: () => "00000000-0000-4000-8000-000000000599",
	deliveryTimeoutMs: () => 15_000,
	schedulerTickBudgetMs: () => 25_000,
	schedulerEvalTimeoutMs: () => 15_000,
	schedulerSpreadMs: () => 0,
}

/** The notifier over a fresh database, with email as the only live channel. */
const notifierLayer = (testDb: ReturnType<typeof freshDb>, send: EmailServiceApi["send"]) => {
	const emailLayer = Layer.succeed(EmailService, {
		isConfigured: true,
		send,
	})
	const membersLayer = Layer.succeed(OrgMembersService, {
		listMembers: () =>
			Effect.succeed([{ userId: USER, email: "oncall@acme.test", name: "On-call", imageUrl: null }]),
		resolveMembers: () => Effect.succeed([]),
		listOrganizationsOf: () => Effect.succeed([]),
		listMemberActivity: () => Effect.succeed([]),
	})
	const chatLayer = Layer.succeed(ChatAlertPoster, {
		findChannel: () => Effect.die("unused"),
		postAlert: () => Effect.die("unused"),
		postDirectMessage: () => Effect.die("unused"),
		listChannels: () => Effect.die("unused"),
	} as never)
	const pushLayer = Layer.succeed(MobilePushService, {
		notifyIncident: () => Effect.void,
		notifyMemberPage: () => Effect.void,
		flushDigests: () => Effect.void,
	} as never)
	const orgLinks = () =>
		Effect.succeed({
			productId: MAPLE_PRODUCT_ID,
			name: "Maple",
			baseUrl: "https://app.maple.dev",
			fromName: undefined,
			emailMarkUrl: undefined,
		})
	const productLayer = Layer.succeed(OrgProductService, {
		links: orgLinks,
		deliveryLinks: makeDeliveryLinks(orgLinks, "https://app.maple.dev"),
	})

	return Layer.merge(
		testDb.layer,
		Layer.effect(AlertMemberNotifier, AlertMemberNotifier.make).pipe(
			Layer.provide(
				Layer.mergeAll(
					testDb.layer,
					Layer.succeed(AlertRuntime, runtime),
					emailLayer,
					membersLayer,
					chatLayer,
					pushLayer,
					productLayer,
				),
			),
		),
	)
}

/** A paged member of an open incident; `rule` overrides what the rule row stores. */
const seedPage = Effect.fnUntraced(function* (
	signalType: AlertSignalType,
	rule: Partial<PG.InsertRowOf<typeof AlertRules>> = {},
) {
	const database = yield* Database
	yield* database.execute((db) =>
		Effect.gen(function* () {
			yield* db.run(
				PG.insertInto(AlertRules).values({
					id: RULE_ID,
					orgId: ORG,
					name: "Checkout error rate",
					severity: "critical",
					enabled: true,
					signalType,
					reducer: "avg",
					noDataBehavior: "keep_state",
					thresholdsJson: [],
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					minimumSampleCount: 10,
					consecutiveBreachesRequired: 1,
					consecutiveHealthyRequired: 1,
					renotifyIntervalMinutes: 30,
					querySpecJson: {},
					destinationIdsJson: [],
					createdAt: NOW - 2_000,
					updatedAt: NOW - 2_000,
					createdBy: USER,
					updatedBy: USER,
					...rule,
				}),
			)
			yield* db.run(
				PG.insertInto(AlertIncidents).values({
					id: INCIDENT_ID,
					orgId: ORG,
					ruleId: RULE_ID,
					incidentKey: INCIDENT_ID,
					ruleName: "Checkout error rate",
					groupKey: "__total__",
					signalType,
					severity: "critical",
					peakSeverity: "critical",
					status: "open",
					comparator: "gt",
					threshold: 5,
					thresholdUpper: null,
					firstTriggeredAt: NOW - 1_000,
					lastTriggeredAt: NOW - 1_000,
					resolvedAt: null,
					lastObservedValue: 12,
					lastSampleCount: 100,
					lastEvaluatedAt: NOW - 1_000,
					dedupeKey: `${ORG}:${RULE_ID}:__total__`,
					lastDeliveredEventType: null,
					lastNotifiedAt: null,
					holdReason: null,
					heldSince: null,
					acknowledgedAt: null,
					acknowledgedByUserId: null,
					acknowledgedByName: null,
					acknowledgedVia: null,
					firstAcknowledgedAt: null,
					quietSince: null,
					errorIssueId: null,
					anomalyIncidentId: null,
					groupLabel: null,
					labelsJson: null,
					silenceId: null,
					silencedAt: null,
					flowId: null,
					flowRunId: null,
					createdAt: NOW - 1_000,
					updatedAt: NOW - 1_000,
				}),
			)
			yield* db.run(
				PG.insertInto(AlertMemberNotifications).values({
					id: NOTIF_ID,
					orgId: ORG,
					runId: RUN_ID,
					incidentId: INCIDENT_ID,
					userId: USER,
					channel: "email",
					status: QUEUED,
					attemptNumber: 1,
					scheduledAt: NOW - 1_000,
					claimedAt: null,
					claimExpiresAt: null,
					payloadJson: {
						eventType: "trigger",
						dedupeKey: `${ORG}:${RULE_ID}:__total__`,
						linkUrl: "https://app.maple.dev/alerts",
						rule: {
							id: RULE_ID,
							name: "Checkout error rate",
							signalType,
							severity: "critical",
							groupKey: "__total__",
							comparator: "gt",
							threshold: 5,
							thresholdUpper: null,
							windowMinutes: 5,
						},
						observed: {
							value: 12,
							sampleCount: 100,
							detail: null,
						},
						recipient: {},
					},
					dedupeKey: `${RUN_ID}:0:0:${USER}:email`,
					errorMessage: null,
					attemptedAt: null,
					createdAt: NOW - 1_000,
					updatedAt: NOW - 1_000,
				}),
			)
		}),
	)
})

describe("AlertMemberNotifier", () => {
	it.effect("does not page a person from a critical chain once the incident is a warning", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const pages = yield* Ref.make(0)
			yield* Effect.gen(function* () {
				yield* seedPage("error_rate")
				const database = yield* Database
				yield* database.execute((db) =>
					Effect.gen(function* () {
						// The warning tier ran the same chain first, which does not keep the critical run's pages.
						yield* db.run(
							PG.insertInto(AlertEscalationRuns).values(
								Arr.map(
									[
										{ id: RUN_ID, severity: "critical" as const },
										{ id: WARNING_RUN_ID, severity: "warning" as const },
									],
									(run) => ({
										...run,
										orgId: ORG,
										incidentId: INCIDENT_ID,
										chainId: EscalationChainId.make(
											"99999999-9999-4999-8999-999999999999",
										),
										chainName: "Page chain",
										stepsJson: [
											{
												targets: [{ type: "user" as const, userId: USER }],
												waitMinutes: 10,
											},
										],
										repeatCount: 0,
										stepIndex: 0,
										passIndex: 0,
										nextStepAt: NOW,
										status: "exhausted" as const,
										payloadJson: {},
										stepsSent: 1,
										lastStepAt: NOW - 1_000,
										endedAt: NOW - 1_000,
										createdAt: NOW - 1_000,
										updatedAt: NOW - 1_000,
									}),
								),
							),
						)
						yield* db.run(
							PG.update(AlertIncidents)
								.set({ severity: "warning" })
								.where(($) => [$.id.eq(INCIDENT_ID)]),
						)
					}),
				)
				const notifier = yield* AlertMemberNotifier
				yield* notifier.drain
				const [row] = yield* database.execute((db) =>
					db.run(PG.from(AlertMemberNotifications).select("status", "errorMessage")),
				)
				assert.strictEqual(row?.status, "skipped")
				assert.include(row?.errorMessage ?? "", "dropped to a lower severity")
			}).pipe(Effect.provide(notifierLayer(testDb, () => Ref.update(pages, Num.increment))))
			assert.strictEqual(yield* Ref.get(pages), 0)
		})
	})

	it.effect("preserves fiber interruption inside drainBatch instead of swallowing it as failed", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const started = yield* Deferred.make<void>()
			const gate = yield* Deferred.make<void>()

			const layer = notifierLayer(testDb, () =>
				Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
			)

			yield* Effect.gen(function* () {
				yield* seedPage("error_rate")
				const notifier = yield* AlertMemberNotifier
				const fiber = yield* Effect.forkChild(notifier.drain)
				yield* Deferred.await(started)
				yield* Fiber.interrupt(fiber)
				const exit = yield* Fiber.await(fiber)
				assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
			}).pipe(Effect.provide(layer))
		})
	})

	it.effect("names what a query rule measures in the page, with its unit", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const pages = yield* Ref.make<ReadonlyArray<string>>([])
			yield* Effect.gen(function* () {
				yield* seedPage("builder_query", {
					queryBuilderDraftJson: {
						id: "q",
						name: "A",
						dataSource: "traces",
						aggregation: "error_rate",
					},
				})
				const notifier = yield* AlertMemberNotifier
				yield* notifier.drain
			}).pipe(
				Effect.provide(
					notifierLayer(testDb, (_to, _subject, html) => Ref.update(pages, Arr.append(html))),
				),
			)
			const [page = ""] = yield* Ref.get(pages)
			assert.include(page, "1200%")
			assert.notInclude(page, "Builder query")
		})
	})
})
