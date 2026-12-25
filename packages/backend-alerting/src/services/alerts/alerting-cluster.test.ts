import { assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIssueVerifications, StatusPageCustomDomains, StatusPages } from "@maple/db/tables"
import { VerificationStatus } from "@maple/domain/http"
import {
	AlertDestinationId,
	AlertFlowRunId,
	AlertRuleId,
	ErrorIssueId,
	ErrorIssuePullRequestId,
	ErrorIssueVerificationId,
	IssueEscalationId,
	OrgId,
	StatusPageCustomDomainStatus,
	StatusPageId,
	UserId,
} from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { Array as Arr, Clock, Effect, Layer, Number as Num, Schema, String as Str } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import {
	dispatchAlertingClusterTrigger,
	listOverdueAiAlertingTriggers,
	makeAlertingClusterLayers,
} from "./alerting-cluster"

const freshDb = useFreshTestDb()

const ORG_1 = OrgId.make("org_1")
const VER_1 = ErrorIssueVerificationId.make("00000000-0000-4000-8000-000000000001")
const PAGE_1 = StatusPageId.make("00000000-0000-4000-8000-000000000002")
const RUN_1 = AlertFlowRunId.make("00000000-0000-4000-8000-000000000003")
const DEST_1 = AlertDestinationId.make("00000000-0000-4000-8000-000000000004")
const RULE_1 = AlertRuleId.make("00000000-0000-4000-8000-000000000006")
const RULE_2 = AlertRuleId.make("00000000-0000-4000-8000-000000000007")
const ESC_1 = IssueEscalationId.make("00000000-0000-4000-8000-000000000005")

describe("alerting-cluster entities", () => {
	it.effect(
		"sleeps FixVerificationEntity until verifyAfter, loops past 48 steps, and stops on null",
		() => {
			const calls: Array<string> = []
			const targetSteps = 55
			const layer = makeAlertingClusterLayers({
				fixVerification: (orgId, verificationId) =>
					Clock.currentTimeMillis.pipe(
						Effect.map((now) => {
							calls.push(`${orgId}:${verificationId}`)
							return { nextAtMs: calls.length < targetSteps ? Num.sum(now, 60_000) : null }
						}),
					),
				customDomain: () => Effect.succeed({ nextAtMs: null }),
				alertFlowRun: () => Effect.succeed({ nextWakeAt: null }),
				alertDelivery: () => Effect.succeed({ nextAtMs: null }),
				alertMemberDelivery: () => Effect.succeed({ nextAtMs: null }),
				issueEscalation: () => Effect.succeed({ nextAtMs: null }),
				smartAlerts: () => Effect.succeed({ nextAtMs: null }),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				yield* dispatchAlertingClusterTrigger({
					_tag: "FixVerification",
					orgId: ORG_1,
					verificationId: VER_1,
					attempt: 0,
					verifyAfter: 60_000,
				})
				yield* TestClock.adjust("59 seconds")
				assert.deepStrictEqual(calls, [])

				yield* TestClock.adjust("2 seconds")
				assert.deepStrictEqual(calls, [`${ORG_1}:${VER_1}`])

				for (let i = 1; i < targetSteps; i = Num.increment(i)) {
					yield* TestClock.adjust("65 seconds")
				}
				assert.lengthOf(calls, targetSteps)

				// Terminal once null returned.
				yield* TestClock.adjust("5 minutes")
				assert.lengthOf(calls, targetSteps)
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect(
		"dispatches CustomDomain, AlertFlowRun, AlertDelivery, MemberDelivery, Escalation, and SmartAlerts",
		() => {
			const seen: Array<string> = []
			const layer = makeAlertingClusterLayers({
				fixVerification: () => Effect.succeed({ nextAtMs: null }),
				customDomain: ({ orgId, pageId, hostname, revalidate }) =>
					Effect.sync(() => {
						seen.push(`domain:${orgId}:${pageId}:${hostname}:${revalidate}`)
						return { nextAtMs: null }
					}),
				alertFlowRun: (orgId, runId, options) =>
					Effect.sync(() => {
						seen.push(`flow:${orgId}:${runId}:force=${String(options?.force === true)}`)
						return { nextWakeAt: null }
					}),
				alertDelivery: (orgId, destinationId) =>
					Effect.sync(() => {
						seen.push(`delivery:${orgId}:${destinationId}`)
						return { nextAtMs: null }
					}),
				alertMemberDelivery: (orgId) =>
					Effect.sync(() => {
						seen.push(`member:${orgId}`)
						return { nextAtMs: null }
					}),
				issueEscalation: (orgId, escalationId) =>
					Effect.sync(() => {
						seen.push(`escalation:${orgId}:${escalationId}`)
						return { nextAtMs: null }
					}),
				smartAlerts: (orgId) =>
					Effect.sync(() => {
						seen.push(`smart:${orgId}`)
						return { nextAtMs: null }
					}),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				yield* dispatchAlertingClusterTrigger({
					_tag: "CustomDomain",
					orgId: ORG_1,
					pageId: PAGE_1,
					hostname: "status.example.com",
					immediate: true,
					revalidate: true,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "AlertFlowRun",
					orgId: ORG_1,
					runId: RUN_1,
					immediate: true,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "AlertDeliveryDestination",
					orgId: ORG_1,
					destinationId: DEST_1,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "AlertMemberNotifications",
					orgId: ORG_1,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "IssueEscalation",
					orgId: ORG_1,
					escalationId: ESC_1,
				})
				yield* dispatchAlertingClusterTrigger({
					_tag: "SmartAlertsNotify",
					orgId: ORG_1,
				})

				yield* TestClock.adjust("1 second")
				assert.sameMembers(seen, [
					`domain:${ORG_1}:${PAGE_1}:status.example.com:true`,
					`flow:${ORG_1}:${RUN_1}:force=true`,
					`delivery:${ORG_1}:${DEST_1}`,
					`member:${ORG_1}`,
					`escalation:${ORG_1}:${ESC_1}`,
					`smart:${ORG_1}`,
				])
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect("runs every rule's delivery wake, and follows up on the whole destination", () => {
		const seen: Array<string> = []
		const layer = makeAlertingClusterLayers({
			fixVerification: () => Effect.succeed({ nextAtMs: null }),
			customDomain: () => Effect.succeed({ nextAtMs: null }),
			alertFlowRun: () => Effect.succeed({ nextWakeAt: null }),
			alertDelivery: (_orgId, _destinationId, ruleId) =>
				Clock.currentTimeMillis.pipe(
					Effect.map((now) => {
						seen.push(ruleId ?? "destination")
						// The second rule leaves a retry behind.
						return { nextAtMs: ruleId === RULE_2 ? Num.sum(now, 30_000) : null }
					}),
				),
			alertMemberDelivery: () => Effect.succeed({ nextAtMs: null }),
			issueEscalation: () => Effect.succeed({ nextAtMs: null }),
			smartAlerts: () => Effect.succeed({ nextAtMs: null }),
		}).pipe(Layer.provideMerge(TestRunner.layer))
		const wake = { _tag: "AlertDeliveryDestination", orgId: ORG_1, destinationId: DEST_1 } as const

		return Effect.gen(function* () {
			// All within one five-second slot, where slot-keyed wakes would collapse into one.
			yield* dispatchAlertingClusterTrigger({ ...wake, ruleId: RULE_1 })
			yield* TestClock.adjust("1 second")
			yield* dispatchAlertingClusterTrigger({ ...wake, ruleId: RULE_2 })
			yield* TestClock.adjust("1 second")
			yield* dispatchAlertingClusterTrigger(wake)
			yield* TestClock.adjust("1 second")
			assert.deepStrictEqual(seen, [RULE_1, RULE_2, "destination"])

			yield* TestClock.adjust("1 minute")
			assert.deepStrictEqual(seen, [RULE_1, RULE_2, "destination", "destination"])
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"reschedules a retry wake instead of ending the chain when a handler dies with a defect",
		() => {
			let attempts = 0
			const layer = makeAlertingClusterLayers({
				fixVerification: () => Effect.succeed({ nextAtMs: null }),
				customDomain: () => Effect.succeed({ nextAtMs: null }),
				alertFlowRun: () => Effect.succeed({ nextWakeAt: null }),
				alertDelivery: () => Effect.succeed({ nextAtMs: null }),
				alertMemberDelivery: () => Effect.succeed({ nextAtMs: null }),
				issueEscalation: () => Effect.succeed({ nextAtMs: null }),
				smartAlerts: () =>
					Effect.suspend(() => {
						attempts += 1
						if (attempts === 1) return Effect.die(new Error("transient handler defect"))
						return Effect.succeed({ nextAtMs: null })
					}),
			}).pipe(Layer.provideMerge(TestRunner.layer))

			return Effect.gen(function* () {
				yield* dispatchAlertingClusterTrigger({
					_tag: "SmartAlertsNotify",
					orgId: ORG_1,
				})
				yield* TestClock.adjust("1 second")
				assert.strictEqual(attempts, 1)

				yield* TestClock.adjust("65 seconds")
				assert.strictEqual(attempts, 2)

				yield* TestClock.adjust("5 minutes")
				assert.strictEqual(attempts, 2)
			}).pipe(Effect.provide(layer))
		},
	)

	it.effect(
		"listOverdueAiAlertingTriggers includes due fix verifications and due non-terminal custom domains",
		() => {
			const testDb = freshDb()
			const nowMs = Date.parse("2026-08-11T12:00:00.000Z")
			const verDue = ErrorIssueVerificationId.make("00000000-0000-4000-8000-000000000101")
			const verFuture = ErrorIssueVerificationId.make("00000000-0000-4000-8000-000000000102")
			const verRunning = ErrorIssueVerificationId.make("00000000-0000-4000-8000-000000000103")
			const verDone = ErrorIssueVerificationId.make("00000000-0000-4000-8000-000000000104")
			const asIssueId = Schema.decodeSync(ErrorIssueId)
			const asPrId = Schema.decodeSync(ErrorIssuePullRequestId)
			const asVerStatus = Schema.decodeSync(VerificationStatus)
			const asDomainStatus = Schema.decodeSync(StatusPageCustomDomainStatus)
			const pageNeverChecked = StatusPageId.make("00000000-0000-4000-8000-000000000201")
			const pageFreshDue = StatusPageId.make("00000000-0000-4000-8000-000000000202")
			const pageFreshNotDue = StatusPageId.make("00000000-0000-4000-8000-000000000203")
			const pageOlderDue = StatusPageId.make("00000000-0000-4000-8000-000000000204")
			const pageActive = StatusPageId.make("00000000-0000-4000-8000-000000000205")
			const pageFailed = StatusPageId.make("00000000-0000-4000-8000-000000000206")

			return Effect.gen(function* () {
				const database = yield* Database
				const seedPage = (pageId: StatusPageId, slug: string) =>
					database.execute((db) =>
						db.run(
							PG.insertInto(StatusPages).values({
								id: pageId,
								orgId: ORG_1,
								slug,
								name: slug,
								createdBy: Schema.decodeSync(UserId)("user_1"),
								createdAt: nowMs,
								updatedAt: nowMs,
							}),
						),
					)

				yield* seedPage(pageNeverChecked, "p-never")
				yield* seedPage(pageFreshDue, "p-fresh-due")
				yield* seedPage(pageFreshNotDue, "p-fresh-recent")
				yield* seedPage(pageOlderDue, "p-older-due")
				yield* seedPage(pageActive, "p-active")
				yield* seedPage(pageFailed, "p-failed")

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueVerifications).values([
							{
								id: verDue,
								orgId: ORG_1,
								issueId: asIssueId("00000000-0000-4000-8000-000000000301"),
								pullRequestId: asPrId("00000000-0000-4000-8000-000000000401"),
								status: asVerStatus("waiting"),
								mergedAt: nowMs - 60_000,
								verifyAfter: nowMs - 1_000,
								attempt: 1,
								createdAt: nowMs - 60_000,
								updatedAt: nowMs - 60_000,
							},
							{
								id: verFuture,
								orgId: ORG_1,
								issueId: asIssueId("00000000-0000-4000-8000-000000000302"),
								pullRequestId: asPrId("00000000-0000-4000-8000-000000000402"),
								status: asVerStatus("waiting"),
								mergedAt: nowMs - 60_000,
								verifyAfter: nowMs + 60_000,
								attempt: 0,
								createdAt: nowMs - 60_000,
								updatedAt: nowMs - 60_000,
							},
							{
								id: verRunning,
								orgId: ORG_1,
								issueId: asIssueId("00000000-0000-4000-8000-000000000303"),
								pullRequestId: asPrId("00000000-0000-4000-8000-000000000403"),
								status: asVerStatus("running"),
								mergedAt: nowMs - 120_000,
								verifyAfter: nowMs - 60_000,
								attempt: 0,
								createdAt: nowMs - 120_000,
								updatedAt: nowMs - 60_000,
							},
							{
								id: verDone,
								orgId: ORG_1,
								issueId: asIssueId("00000000-0000-4000-8000-000000000304"),
								pullRequestId: asPrId("00000000-0000-4000-8000-000000000404"),
								status: asVerStatus("verified"),
								mergedAt: nowMs - 120_000,
								verifyAfter: nowMs - 60_000,
								attempt: 0,
								createdAt: nowMs - 120_000,
								updatedAt: nowMs - 60_000,
							},
						]),
					),
				)

				yield* database.execute((db) =>
					db.run(
						PG.insertInto(StatusPageCustomDomains).values([
							{
								pageId: pageNeverChecked,
								orgId: ORG_1,
								hostname: "never.example.com",
								status: asDomainStatus("pending_dns"),
								cloudflareHostnameId: null,
								cloudflareRouteId: null,
								lastError: null,
								lastCheckedAt: null,
								activatedAt: null,
								createdAt: nowMs - 5_000,
								updatedAt: nowMs - 5_000,
							},
							{
								pageId: pageFreshDue,
								orgId: ORG_1,
								hostname: "fresh-due.example.com",
								status: asDomainStatus("pending_ssl"),
								cloudflareHostnameId: "cf_1",
								cloudflareRouteId: null,
								lastError: null,
								lastCheckedAt: nowMs - 65_000,
								activatedAt: null,
								createdAt: nowMs - 10 * 60_000,
								updatedAt: nowMs - 65_000,
							},
							{
								pageId: pageFreshNotDue,
								orgId: ORG_1,
								hostname: "fresh-recent.example.com",
								status: asDomainStatus("pending_dns"),
								cloudflareHostnameId: null,
								cloudflareRouteId: null,
								lastError: null,
								lastCheckedAt: nowMs - 10_000,
								activatedAt: null,
								createdAt: nowMs - 10 * 60_000,
								updatedAt: nowMs - 10_000,
							},
							{
								pageId: pageOlderDue,
								orgId: ORG_1,
								hostname: "older-due.example.com",
								status: asDomainStatus("pending_dns"),
								cloudflareHostnameId: null,
								cloudflareRouteId: null,
								lastError: null,
								lastCheckedAt: nowMs - 11 * 60_000,
								activatedAt: null,
								createdAt: nowMs - 3 * 60 * 60_000,
								updatedAt: nowMs - 11 * 60_000,
							},
							{
								pageId: pageActive,
								orgId: ORG_1,
								hostname: "active.example.com",
								status: asDomainStatus("active"),
								cloudflareHostnameId: "cf_2",
								cloudflareRouteId: "route_2",
								lastError: null,
								lastCheckedAt: null,
								activatedAt: nowMs - 60_000,
								createdAt: nowMs - 120_000,
								updatedAt: nowMs - 60_000,
							},
							{
								pageId: pageFailed,
								orgId: ORG_1,
								hostname: "failed.example.com",
								status: asDomainStatus("failed"),
								cloudflareHostnameId: null,
								cloudflareRouteId: null,
								lastError: "blocked",
								lastCheckedAt: null,
								activatedAt: null,
								createdAt: nowMs - 120_000,
								updatedAt: nowMs - 60_000,
							},
						]),
					),
				)

				const triggers = yield* database.execute((db) => listOverdueAiAlertingTriggers(db, nowMs))
				const verificationTriggers = Arr.filter(
					triggers,
					(trigger) => trigger._tag === "FixVerification",
				)
				const domainTriggers = Arr.filter(triggers, (trigger) => trigger._tag === "CustomDomain")

				assert.sameMembers(
					Arr.map(verificationTriggers, (trigger) => trigger.verificationId),
					[verDue, verRunning],
				)
				assert.sameMembers(
					Arr.map(domainTriggers, (trigger) => trigger.hostname),
					["never.example.com", "fresh-due.example.com", "older-due.example.com"],
				)
			}).pipe(Effect.provide(testDb.layer))
		},
	)

	it.effect(
		"listOverdueAiAlertingTriggers still emits due waiting verifications when >=50 older running rows exist",
		() => {
			const testDb = freshDb()
			const nowMs = Date.parse("2026-08-11T12:00:00.000Z")
			const asIssueId = Schema.decodeSync(ErrorIssueId)
			const asPrId = Schema.decodeSync(ErrorIssuePullRequestId)
			const asVerStatus = Schema.decodeSync(VerificationStatus)
			const verWaitingDue = ErrorIssueVerificationId.make("00000000-0000-4000-8000-000000009999")

			return Effect.gen(function* () {
				const database = yield* Database
				const runningRows = Arr.makeBy(55, (i) => {
					const suffix = Str.padStart(4, "0")(String(Num.sum(i, 1)))
					return {
						id: ErrorIssueVerificationId.make(`00000000-0000-4000-8000-00000001${suffix}`),
						orgId: ORG_1,
						issueId: asIssueId(`00000000-0000-4000-8000-00000002${suffix}`),
						pullRequestId: asPrId(`00000000-0000-4000-8000-00000003${suffix}`),
						status: asVerStatus("running"),
						mergedAt: Num.subtract(nowMs, 1_200_000),
						verifyAfter: Num.subtract(nowMs, Num.subtract(600_000, Num.multiply(i, 1_000))),
						attempt: 0,
						createdAt: Num.subtract(nowMs, 1_200_000),
						updatedAt: Num.subtract(nowMs, 600_000),
					}
				})
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorIssueVerifications).values([
							...runningRows,
							{
								id: verWaitingDue,
								orgId: ORG_1,
								issueId: asIssueId("00000000-0000-4000-8000-000000029999"),
								pullRequestId: asPrId("00000000-0000-4000-8000-000000039999"),
								status: asVerStatus("waiting"),
								mergedAt: Num.subtract(nowMs, 60_000),
								verifyAfter: Num.subtract(nowMs, 1_000),
								attempt: 0,
								createdAt: Num.subtract(nowMs, 60_000),
								updatedAt: Num.subtract(nowMs, 60_000),
							},
						]),
					),
				)

				const triggers = yield* database.execute((db) => listOverdueAiAlertingTriggers(db, nowMs))
				const verificationIds = Arr.map(
					Arr.filter(triggers, (trigger) => trigger._tag === "FixVerification"),
					(trigger) => trigger.verificationId,
				)

				assert.include(verificationIds, verWaitingDue)
				assert.lengthOf(verificationIds, 51)
			}).pipe(Effect.provide(testDb.layer))
		},
	)
})
