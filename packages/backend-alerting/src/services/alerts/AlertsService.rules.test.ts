// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
// BOUNDARY: Test doubles preserve opaque values so the consuming boundary can be exercised.
import {
	AlertValidationError,
	EmailAlertDestinationConfig,
	PagerDutyAlertDestinationConfig,
	WebhookAlertDestinationConfig,
} from "@maple/domain/http"

import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema, String as Str, DateTime } from "effect"
import { TestClock } from "effect/testing"
import {
	AlertDestinationInUseError,
	AlertForbiddenError,
	AlertRecipientSelectionError,
	type AlertDestinationId,
	AlertRulePreviewRequest,
	AlertRuleUpsertRequest,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"

import { useFreshTestDb, executeSql } from "@maple/backend-testing/test-pglite"
import {
	getError,
	emptyWarehouseRows,
	makeWarehouseStub,
	DEFAULT_CLOCK_EPOCH_MS,
	makeLayer,
	asOrgId,
	asUserId,
	adminGrants,
	asRoleName,
	memberGrants,
	createWebhookDestination,
	createErrorRateRule,
	okFetch,
	alertServices,
} from "./alerts-service-test-support"

/** Fetch bodies arrive as a string or, from the Effect HTTP client, as bytes. */
const requestBodyText = (body: RequestInit["body"]): string =>
	body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === "string" ? body : ""

const freshDb = useFreshTestDb()

describe("AlertsService", () => {
	it.effect("evaluates a builder_query rule once, whatever service scope it carries", () => {
		const testDb = freshDb()
		const request = (serviceNames: ReadonlyArray<string>, destinationId: AlertDestinationId) =>
			new AlertRuleUpsertRequest({
				name: "Error logs",
				severity: "critical",
				enabled: true,
				serviceNames: [...serviceNames],
				signalType: "builder_query",
				queryBuilderDraft: {
					id: "q",
					name: "A",
					dataSource: "logs",
					aggregation: "count",
					whereClause: 'severity = "error"',
				},
				comparator: "gt",
				threshold: 10,
				windowMinutes: 5,
				minimumSampleCount: 1,
				consecutiveBreachesRequired: 1,
				consecutiveHealthyRequired: 2,
				renotifyIntervalMinutes: 30,
				destinationIds: [destinationId],
			})

		return Effect.gen(function* () {
			yield* TestClock.setTime(DEFAULT_CLOCK_EPOCH_MS)
			const alerts = yield* alertServices
			const orgId = asOrgId("org_builder_scope")
			const userId = asUserId("user_builder_scope")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)

			// The draft owns the scope, so a write drops the service fields.
			const rule = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				request(["checkout", "payments"], destination.id),
			)
			assert.deepStrictEqual([...rule.serviceNames], [])

			// A row stored with them anyway evaluates once: one incident per breach,
			// not one per listed service.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`update alert_rules set service_names_json = '["checkout","payments"]'::jsonb where id = $1`,
					[rule.id],
				),
			)
			yield* alerts.runSchedulerTick()

			const incidents = yield* alerts.listIncidents(orgId)
			assert.lengthOf(incidents.incidents, 1)
		}).pipe(
			Effect.provide(
				makeLayer(
					testDb,
					makeWarehouseStub({
						logsAggregateRows: [
							{
								bucket: Str.slice(
									0,
									19,
								)(
									Str.replace(
										"T",
										" ",
									)(DateTime.formatIso(DateTime.makeUnsafe(DEFAULT_CLOCK_EPOCH_MS))),
								),
								groupName: "all",
								count: 42,
							},
						],
					}),
					{ fetch: okFetch },
				),
			),
		)
	})

	it.effect("refuses raw SQL rules to someone who manages alerts but cannot run SQL", () => {
		const testDb = freshDb()
		const alertsOnly = Policy.grantsOf([asRoleName("org:custom")], ["telemetry:read", "alerts:manage"])
		const rawRule = new AlertRuleUpsertRequest({
			name: "Raw SQL alert",
			severity: "critical",
			signalType: "raw_query",
			rawQuerySql:
				"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			comparator: "gt",
			threshold: 100,
			windowMinutes: 5,
			destinationIds: [],
		})

		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_raw_sql_denied")
			const userId = asUserId("user_raw_sql_denied")
			const destination = yield* createWebhookDestination(alerts, orgId, userId)
			const builderRule = yield* createErrorRateRule(alerts, orgId, userId, destination.id)

			const refusals = yield* Effect.all([
				alerts.createRule(orgId, userId, alertsOnly, rawRule).pipe(Effect.flip),
				alerts.updateRule(orgId, userId, alertsOnly, builderRule.id, rawRule).pipe(Effect.flip),
				alerts.testRule(orgId, userId, alertsOnly, rawRule).pipe(Effect.flip),
				alerts
					.previewRule(
						orgId,
						alertsOnly,
						Schema.decodeSync(AlertRulePreviewRequest)({
							rule: rawRule,
							startTime: "2026-01-01T00:00:00.000Z",
							endTime: "2026-01-01T00:30:00.000Z",
						}),
					)
					.pipe(Effect.flip),
			])
			for (const refusal of refusals) {
				assert.instanceOf(refusal, AlertForbiddenError)
				assert.strictEqual(refusal.message, Policy.denialFor("query:sql").message)
			}
			// The same person still writes a builder rule; only raw SQL takes `query:sql`.
			const renamed = yield* alerts.updateRule(
				orgId,
				userId,
				alertsOnly,
				builderRule.id,
				new AlertRuleUpsertRequest({
					name: "Renamed error rate",
					severity: "critical",
					serviceNames: ["checkout"],
					signalType: "error_rate",
					comparator: "gt",
					threshold: 5,
					windowMinutes: 5,
					destinationIds: [destination.id],
				}),
			)
			assert.deepStrictEqual([renamed.name, renamed.signalType], ["Renamed error rate", "error_rate"])
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }))),
		)
	})

	const VALID_PD_KEY = "e93facc04764012d7bfb002500d5d1a6" // 32 hex chars
	const REST_API_TOKEN = "u+0123456789abcdefgh" // 20 chars, '+' — the common wrong paste

	it.effect("rejects a PagerDuty key of the wrong shape without calling PagerDuty", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const requests: string[] = []
				const fetchImpl = (async (input: RequestInfo | URL) => {
					requests.push(String(input instanceof Request ? input.url : input))
					return new Response("", { status: 202 })
				}) as typeof fetch

				const exit = yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					return yield* alerts.createDestination(
						asOrgId("org_pd_shape"),
						asUserId("user_pd_shape"),
						adminGrants,
						new PagerDutyAlertDestinationConfig({
							type: "pagerduty",
							name: "Paging",
							enabled: true,
							integrationKey: REST_API_TOKEN,
						}),
					)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
							fetch: fetchImpl,
						}),
					),
					Effect.exit,
				)

				assert.isTrue(Exit.isFailure(exit))
				const failure = getError(exit)
				assert.instanceOf(failure, AlertValidationError)
				assert.include(failure.message, "32-character Events API v2 routing key")
				// Format check short-circuits before any network call.
				assert.lengthOf(requests, 0)
			}
			{
				// rejects a well-formed PagerDuty key that PagerDuty reports invalid
				const testDb = freshDb()
				const requests: Array<{ url: string; body: string }> = []
				const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
					requests.push({
						url: String(input instanceof Request ? input.url : input),
						body: requestBodyText(init?.body),
					})
					return new Response(
						JSON.stringify({
							status: "invalid event",
							message: "Event object is invalid",
							errors: ["Invalid routing key"],
						}),
						{ status: 400 },
					)
				}) as typeof fetch

				const exit = yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					return yield* alerts.createDestination(
						asOrgId("org_pd_invalid"),
						asUserId("user_pd_invalid"),
						adminGrants,
						new PagerDutyAlertDestinationConfig({
							type: "pagerduty",
							name: "Paging",
							enabled: true,
							integrationKey: VALID_PD_KEY,
						}),
					)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }), {
							fetch: fetchImpl,
						}),
					),
					Effect.exit,
				)

				assert.isTrue(Exit.isFailure(exit))
				const failure = getError(exit)
				assert.instanceOf(failure, AlertValidationError)
				assert.include(failure.message, "Invalid routing key")
				assert.lengthOf(requests, 1)
				assert.strictEqual(requests[0]?.url, "https://events.pagerduty.com/v2/enqueue")
				// Validation uses a no-op resolve so it never creates an incident.
				assert.include(requests[0]?.body ?? "", '"event_action":"resolve"')
			}
		}),
	)

	it.effect("rejects email destinations targeting users outside the workspace", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()

				const exit = yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					return yield* alerts.createDestination(
						asOrgId("org_email_invalid"),
						asUserId("user_email_invalid"),
						adminGrants,
						new EmailAlertDestinationConfig({
							type: "email",
							name: "Bad",
							enabled: true,
							memberUserIds: [asUserId("user_stranger")],
						}),
					)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })),
					),
					Effect.exit,
				)

				assert.isTrue(Exit.isFailure(exit))
				const failure = getError(exit)
				assert.instanceOf(failure, AlertRecipientSelectionError)
				assert.include(failure.message, "not members")
				assert.deepStrictEqual(failure.unknownUserIds, [asUserId("user_stranger")])
			}
			{
				// blocks destination deletion when rules still reference it
				const testDb = freshDb()

				const exit = yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					const orgId = asOrgId("org_delete_guard")
					const userId = asUserId("user_delete_guard")
					const destination = yield* createWebhookDestination(alerts, orgId, userId)
					yield* createErrorRateRule(alerts, orgId, userId, destination.id)
					return yield* alerts.deleteDestination(orgId, adminGrants, destination.id)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })),
					),
					Effect.exit,
				)

				const failure = getError(exit)
				assert.isTrue(Exit.isFailure(exit))
				assert.instanceOf(failure, AlertDestinationInUseError)
				assert.isString((failure as { destinationId: unknown }).destinationId)
				assert.deepStrictEqual((failure as { ruleNames: ReadonlyArray<string> }).ruleNames, [
					"Checkout error rate",
				])
			}
			{
				// rejects destination creation for non-admin members
				const testDb = freshDb()

				const exit = yield* Effect.gen(function* () {
					const alerts = yield* alertServices
					return yield* alerts.createDestination(
						asOrgId("org_forbidden"),
						asUserId("user_forbidden"),
						memberGrants,
						new WebhookAlertDestinationConfig({
							type: "webhook",
							name: "Member webhook",
							enabled: true,
							url: "https://example.com/member",
						}),
					)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows })),
					),
					Effect.exit,
				)

				const failure = getError(exit)

				assert.isTrue(Exit.isFailure(exit))
				assert.instanceOf(failure, AlertForbiddenError)
			}
		}),
	)

	it.effect("dedupes destinationIds on create and update, preserving selection order", () => {
		const testDb = freshDb()

		return Effect.gen(function* () {
			const alerts = yield* alertServices
			const orgId = asOrgId("org_dedupe_destinations")
			const userId = asUserId("user_dedupe_destinations")

			const primary = yield* createWebhookDestination(alerts, orgId, userId)
			const secondary = yield* alerts.createDestination(
				orgId,
				userId,
				adminGrants,
				new WebhookAlertDestinationConfig({
					type: "webhook",
					name: "Secondary webhook",
					enabled: true,
					url: "https://example.com/secondary",
					signingSecret: "webhook-secret-2",
				}),
			)

			const baseRule = {
				name: "Duplicate destination rule",
				severity: "warning",
				enabled: true,
				serviceNames: ["checkout"],
				signalType: "error_rate",
				comparator: "gt",
				threshold: 5,
				windowMinutes: 5,
				minimumSampleCount: 10,
				consecutiveBreachesRequired: 2,
				consecutiveHealthyRequired: 2,
				renotifyIntervalMinutes: 30,
			} as const

			// Create with the same id repeated, interleaved with a distinct id — the
			// duplicates collapse but the first-seen order survives.
			const created = yield* alerts.createRule(
				orgId,
				userId,
				adminGrants,
				new AlertRuleUpsertRequest({
					...baseRule,
					destinationIds: [primary.id, secondary.id, primary.id],
				}),
			)
			assert.deepStrictEqual(created.destinationIds, [primary.id, secondary.id])

			// Updating with duplicates is deduped on the write path too.
			const updated = yield* alerts.updateRule(
				orgId,
				userId,
				adminGrants,
				created.id,
				new AlertRuleUpsertRequest({
					...baseRule,
					destinationIds: [secondary.id, secondary.id],
				}),
			)
			assert.deepStrictEqual(updated.destinationIds, [secondary.id])

			// The persisted row read back is deduped, not just the returned document.
			const rules = yield* alerts.listRules(orgId)
			assert.lengthOf(rules.rules, 1)
			assert.deepStrictEqual(rules.rules[0]?.destinationIds, [secondary.id])
		}).pipe(
			Effect.provide(makeLayer(testDb, makeWarehouseStub({ tracesAggregateRows: emptyWarehouseRows }))),
		)
	})
})
